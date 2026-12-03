"""TIFF -> PNG conversion and invoice data extraction with Gemini structured outputs."""
from __future__ import annotations

import base64
import io
import os
import time
from typing import Optional

from PIL import Image, ImageSequence
from pydantic import BaseModel, Field

from reconciler import norm_item, norm_po

# gemini-2.5-flash is closed to new API keys. Override with GEMINI_MODEL (e.g. gemini-3.5-flash) if you want a larger model.
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")

PROMPT = """You are reading a (German) supplier invoice. Extract:

- invoice_number: the number after "Rechnung Nr." (digits only).
- total_net: the net total ("Gesamt Netto") as a number, or null if absent.
- lines: one entry per invoice line item that references a purchase order.
    * po:   the 10-digit purchase-order number (starts with 4), e.g. "4004947434".
    * item: the 5-digit item number that follows the PO after a hyphen, zero padded,
            e.g. "4004947434-00010" -> "00010".
    * amt:  the line's net total price ("Gesamtpreis", the right-most amount of that row,
            NOT the unit price "Einzelpreis"), as a plain number with a decimal point:
            "1.160,00 EUR" -> 1160.0.

Read every page. Do not invent lines. Ignore phone numbers, customer numbers, IBANs and
"LEB ..." reference numbers."""


class ExtractedLine(BaseModel):
    po: str = Field(description="10-digit purchase order number starting with 4")
    item: str = Field(description="5-digit zero-padded item number, e.g. 00010")
    amt: float = Field(description="Net line amount as a plain number, e.g. 1160.0")


class ExtractedInvoice(BaseModel):
    invoice_number: str = Field(description="Invoice number (Rechnung Nr.)")
    total_net: Optional[float] = Field(default=None, description="Total net amount (Gesamt Netto)")
    lines: list[ExtractedLine]


class ExtractionError(RuntimeError):
    pass


def tiff_to_png_pages(tiff_bytes: bytes) -> list[bytes]:
    """Convert every frame of a (multi-page) TIFF to PNG bytes."""
    try:
        img = Image.open(io.BytesIO(tiff_bytes))
        pages: list[bytes] = []
        for frame in ImageSequence.Iterator(img):
            if frame.mode.startswith("I"):  # 16/32-bit gray -> 8-bit
                frame = frame.point(lambda v: v * (1 / 256)).convert("L")
            elif frame.mode == "1":  # bilevel scans (CCITT G4): 8-bit gray reads better
                frame = frame.convert("L")
            elif frame.mode not in ("L", "RGB", "RGBA"):
                frame = frame.convert("RGB")
            buf = io.BytesIO()
            frame.save(buf, format="PNG", optimize=True)
            pages.append(buf.getvalue())
    except Exception as exc:  # noqa: BLE001 - Pillow raises many different types
        raise ExtractionError(f"Could not read TIFF: {exc}") from exc
    if not pages:
        raise ExtractionError("TIFF contains no pages")
    return pages


def _call_gemini(pages: list[bytes]) -> ExtractedInvoice:
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise ExtractionError("GEMINI_API_KEY is not set")
    from google import genai  # imported lazily so the rest of the app works without it
    from google.genai import types

    client = genai.Client(api_key=api_key)
    parts = [types.Part.from_bytes(data=p, mime_type="image/png") for p in pages]
    config = types.GenerateContentConfig(
        response_mime_type="application/json",
        response_schema=ExtractedInvoice,
        temperature=0,
    )
    response = None
    for attempt in range(1, 5):
        try:
            response = client.models.generate_content(
                model=os.environ.get("GEMINI_MODEL", MODEL), contents=[*parts, PROMPT], config=config
            )
            break
        except Exception as exc:  # noqa: BLE001
            transient = any(code in str(exc) for code in ("429", "503", "UNAVAILABLE", "RESOURCE_EXHAUSTED"))
            if transient and attempt < 4:
                time.sleep(2 ** attempt)  # 2s, 4s, 8s
                continue
            raise ExtractionError(f"Gemini request failed: {exc}") from exc

    parsed = response.parsed
    if isinstance(parsed, ExtractedInvoice):
        return parsed
    try:
        return ExtractedInvoice.model_validate_json(response.text)
    except Exception as exc:  # noqa: BLE001
        raise ExtractionError(f"Gemini returned unusable output: {exc}") from exc


def extract_invoice(tiff_bytes: bytes) -> dict:
    """Returns {invoice_number, total_net, lines, pages_png_b64}."""
    pages = tiff_to_png_pages(tiff_bytes)
    data = _call_gemini(pages)

    lines = []
    for line in data.lines:
        po, item = norm_po(line.po), norm_item(line.item)
        if len(po) != 10:  # not a PO number -> ignore rather than guess
            continue
        lines.append({"po": po, "item": item, "amt": round(line.amt, 2)})

    return {
        "invoice_number": data.invoice_number,
        "total_net": data.total_net,
        "lines": lines,
        "pages_png_b64": [base64.b64encode(p).decode("ascii") for p in pages],
    }
