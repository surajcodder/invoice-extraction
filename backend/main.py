"""Invoice TIFF reconciliation service.

Run (from this folder):  uvicorn main:app --reload
Serves the JSON API under /api and the OpenUI5 frontend (../webapp) at /.
"""
from __future__ import annotations

import base64
import binascii
import json
import os
import secrets
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

BASE_DIR = Path(__file__).resolve().parent
WEBAPP_DIR = BASE_DIR.parent / "webapp"


def _load_dotenv() -> None:
    """Minimal .env loader (project root or backend/); real environment variables win."""
    for path in (BASE_DIR.parent / ".env", BASE_DIR / ".env"):
        if not path.is_file():
            continue
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and "=" in line:
                key, _, value = line.partition("=")
                os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


_load_dotenv()

import extractor  # noqa: E402
import reconciler  # noqa: E402

DB_PATH = os.environ.get("DB_PATH", str(BASE_DIR / "invoices.db"))

PENDING, APPROVED, SENT = "PENDING_REVIEW", "APPROVED", "SENT_TO_SAP"


def auto_approve_enabled() -> bool:
    """AUTO_APPROVE=true: skip human review; the POST response is the final answer."""
    return os.environ.get("AUTO_APPROVE", "").strip().lower() in ("1", "true", "yes", "on")


# --------------------------------------------------------------------------- database
def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with closing(db()) as conn, conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS invoices (
                doc_id          TEXT PRIMARY KEY,
                status          TEXT NOT NULL,
                invoice_number  TEXT,
                total_net       REAL,
                extracted_lines TEXT NOT NULL,
                sap_lines       TEXT NOT NULL,
                comparison      TEXT NOT NULL,
                actions         TEXT NOT NULL,
                pages_png_b64   TEXT NOT NULL,
                created_at      TEXT NOT NULL,
                updated_at      TEXT NOT NULL
            )"""
        )


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def row_to_dict(row: sqlite3.Row) -> dict:
    return {
        "doc_id": row["doc_id"],
        "status": row["status"],
        "invoice_number": row["invoice_number"],
        "total_net": row["total_net"],
        "extracted_lines": json.loads(row["extracted_lines"]),
        "sap_lines": json.loads(row["sap_lines"]),
        "comparison": json.loads(row["comparison"]),
        "actions": json.loads(row["actions"]),
        "pages": json.loads(row["pages_png_b64"]),  # base64 PNGs, one per TIFF page
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


# --------------------------------------------------------------------------- models
class Line(BaseModel):
    po: str
    item: str
    amt: float


class DocLine(BaseModel):
    """A line currently on the SAP PD document (only the fields we use are typed)."""
    model_config = ConfigDict(extra="allow")
    po_number: str | None = None
    po_item: str | None = None
    amount: float | None = None


class OpenItem(BaseModel):
    model_config = ConfigDict(extra="allow")
    po_item: str | None = None


class OpenPo(BaseModel):
    model_config = ConfigDict(extra="allow")
    po_number: str
    items: list[OpenItem] = []


class Signals(BaseModel):
    model_config = ConfigDict(extra="allow")
    ref_number: str | None = None
    doc_lines: list[DocLine] = []
    vendor_open_pos: list[OpenPo] = []


class PushInvoice(BaseModel):
    """Either the simple form (doc_id + tiff_base64 + lines) or SAP's exc/signals form."""
    doc_id: str | None = Field(default=None, max_length=100)
    tiff_base64: str = Field(min_length=1)
    lines: list[Line] = []
    exc: str | None = None
    signals: Signals | None = None


class Action(BaseModel):
    v: Literal[1]
    act: Literal["ADD_LINES", "UPDATE_LINES", "DELETE_LINES"]
    lines: list[Line] = Field(min_length=1)


class Approve(BaseModel):
    doc_id: str = Field(min_length=1)
    actions: list[Action]


# --------------------------------------------------------------------------- auth
def require_api_key(x_api_key: str | None = Header(default=None)) -> None:
    expected = os.environ.get("API_SECRET_KEY")
    if not expected:  # fail closed: never run the SAP endpoints unprotected
        raise HTTPException(503, "API_SECRET_KEY is not configured on the server")
    if not x_api_key or not secrets.compare_digest(x_api_key, expected):
        raise HTTPException(401, "Invalid or missing X-API-Key")


# --------------------------------------------------------------------------- app
app = FastAPI(title="Invoice TIFF Reconciliation")
init_db()


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "auto_approve": auto_approve_enabled()}


def _warnings(actions: list[dict], signals: Signals | None) -> list[str]:
    """Flag ADD/UPDATE lines whose PO item is not among the vendor's open PO items."""
    if not signals or not signals.vendor_open_pos:
        return []
    open_keys = {
        (reconciler.norm_po(p.po_number), reconciler.norm_item(i.po_item))
        for p in signals.vendor_open_pos for i in p.items
    }
    out = []
    for action in actions:
        if action["act"] == "DELETE_LINES":
            continue
        for line in action["lines"]:
            if (line["po"], line["item"]) not in open_keys:
                out.append(f"{line['po']}-{line['item']} is not an open PO item of this vendor")
    return out


# "/" is also accepted: some SAP programs post to the bare host URL.
@app.post("/", dependencies=[Depends(require_api_key)], include_in_schema=False)
@app.post("/api/sap/push-invoice", dependencies=[Depends(require_api_key)])
def push_invoice(body: PushInvoice) -> dict:
    """SAP pushes an invoice TIFF plus its current lines; we extract, reconcile and store.

    The response already contains the proposed SAP actions, so SAP can use it directly;
    the reviewed/edited version is available later from /api/sap/pull-approved.
    """
    doc_id = body.doc_id or (body.signals.ref_number if body.signals else None)
    if not doc_id:
        raise HTTPException(422, "doc_id is required (or signals.ref_number as a fallback)")
    try:
        # tolerate a data-URL prefix and line breaks (some SAP base64 encoders wrap lines)
        tiff = base64.b64decode("".join(body.tiff_base64.split(",")[-1].split()), validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "tiff_base64 is not valid base64") from None

    try:
        extracted = extractor.extract_invoice(tiff)
    except extractor.ExtractionError as exc:
        raise HTTPException(502, str(exc)) from exc

    if body.signals and body.signals.doc_lines:
        # lines already on the PD document; ones without a PO reference cannot be matched
        sap_lines = [
            {"po": line.po_number, "item": line.po_item, "amt": line.amount or 0.0}
            for line in body.signals.doc_lines if line.po_number and line.po_item
        ]
    else:
        sap_lines = [line.model_dump() for line in body.lines]
    result = reconciler.reconcile(extracted["lines"], sap_lines)
    warnings = _warnings(result["actions"], body.signals)
    if auto_approve_enabled() and not warnings:
        # automatic mode: the actions go back in this response, so nothing is left to pull
        status = SENT
    else:
        # review needed: proposed actions exist (or auto mode was held back by a warning)
        status = PENDING if result["actions"] else APPROVED
    ts = now()

    with closing(db()) as conn, conn:
        conn.execute(
            """INSERT INTO invoices (doc_id, status, invoice_number, total_net, extracted_lines,
                   sap_lines, comparison, actions, pages_png_b64, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(doc_id) DO UPDATE SET
                   status=excluded.status, invoice_number=excluded.invoice_number,
                   total_net=excluded.total_net, extracted_lines=excluded.extracted_lines,
                   sap_lines=excluded.sap_lines, comparison=excluded.comparison,
                   actions=excluded.actions, pages_png_b64=excluded.pages_png_b64,
                   updated_at=excluded.updated_at""",
            (
                doc_id, status, extracted["invoice_number"], extracted["total_net"],
                json.dumps(extracted["lines"]), json.dumps(sap_lines),
                json.dumps(result["comparison"]), json.dumps(result["actions"]),
                json.dumps(extracted["pages_png_b64"]), ts, ts,
            ),
        )
    return {
        "doc_id": doc_id,
        "status": status,
        "invoice_number": extracted["invoice_number"],
        "action_count": len(result["actions"]),
        "actions": result["actions"],
        "warnings": warnings,
        "auto_approved": status == SENT,
    }


@app.get("/api/ui/invoices")
def list_invoices(status: str | None = None) -> list[dict]:
    """Stored invoices for the frontend (newest first). Optional ?status=PENDING_REVIEW."""
    sql, args = "SELECT * FROM invoices", ()
    if status:
        sql, args = sql + " WHERE status = ?", (status,)
    with closing(db()) as conn:
        rows = conn.execute(sql + " ORDER BY created_at DESC", args).fetchall()
    return [row_to_dict(r) for r in rows]


@app.post("/api/ui/approve")
def approve(body: Approve) -> dict:
    """The reviewer's (possibly edited) actions replace the proposed ones and are approved."""
    with closing(db()) as conn, conn:
        row = conn.execute("SELECT status FROM invoices WHERE doc_id = ?", (body.doc_id,)).fetchone()
        if row is None:
            raise HTTPException(404, f"Unknown doc_id {body.doc_id}")
        if row["status"] == SENT:
            raise HTTPException(409, "Invoice was already sent to SAP")
        actions = [a.model_dump() for a in body.actions]
        conn.execute(
            "UPDATE invoices SET actions = ?, status = ?, updated_at = ? WHERE doc_id = ?",
            (json.dumps(actions), APPROVED, now(), body.doc_id),
        )
    return {"doc_id": body.doc_id, "status": APPROVED}


@app.get("/api/sap/pull-approved", dependencies=[Depends(require_api_key)])
def pull_approved() -> dict:
    """SAP fetches every APPROVED invoice; they are flipped to SENT_TO_SAP atomically."""
    with closing(db()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            rows = conn.execute(
                "SELECT doc_id, invoice_number, actions FROM invoices WHERE status = ? ORDER BY created_at",
                (APPROVED,),
            ).fetchall()
            conn.executemany(
                "UPDATE invoices SET status = ?, updated_at = ? WHERE doc_id = ?",
                [(SENT, now(), r["doc_id"]) for r in rows],
            )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
    return {
        "items": [
            {"doc_id": r["doc_id"], "invoice_number": r["invoice_number"], "actions": json.loads(r["actions"])}
            for r in rows
        ]
    }


# Must be last: serves the OpenUI5 app (index.html) at "/" without shadowing /api routes.
app.mount("/", StaticFiles(directory=str(WEBAPP_DIR), html=True), name="webapp")
