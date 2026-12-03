"""Compare the lines extracted from an invoice with the lines currently in SAP.

Lines are matched on (po, item). The result is
  * a per-line `comparison` list (for the UI), and
  * the SAP action messages {"v": 1, "act": ..., "lines": [...]}.
"""
from __future__ import annotations

import re
from typing import Any

ACTIONS = ("ADD_LINES", "UPDATE_LINES", "DELETE_LINES")


def norm_po(po: Any) -> str:
    return re.sub(r"\D", "", str(po or ""))


def norm_item(item: Any) -> str:
    """'10' / '00010' / ' 10 ' -> '00010' (5 digits, zero padded)."""
    return re.sub(r"\D", "", str(item or "")).zfill(5)


def _cents(amount: float) -> int:
    return round(float(amount) * 100)


def _collapse(lines: list[dict]) -> dict[tuple[str, str], dict]:
    """Index lines by (po, item). Repeated keys are summed."""
    out: dict[tuple[str, str], dict] = {}
    for line in lines:
        key = (norm_po(line["po"]), norm_item(line["item"]))
        if key in out:
            out[key]["amt"] = round(out[key]["amt"] + float(line["amt"]), 2)
        else:
            out[key] = {"po": key[0], "item": key[1], "amt": round(float(line["amt"]), 2)}
    return out


def reconcile(invoice_lines: list[dict], sap_lines: list[dict]) -> dict[str, list[dict]]:
    invoice = _collapse(invoice_lines)
    sap = _collapse(sap_lines)

    comparison: list[dict] = []
    add, update, delete = [], [], []

    for key, line in invoice.items():
        sap_line = sap.get(key)
        if sap_line is None:
            status = "ADD"
            add.append({"po": line["po"], "item": line["item"], "amt": line["amt"]})
        elif _cents(line["amt"]) != _cents(sap_line["amt"]):
            status = "UPDATE"
            update.append({"po": line["po"], "item": line["item"], "amt": line["amt"]})
        else:
            status = "MATCH"
        comparison.append({
            "status": status, "po": line["po"], "item": line["item"],
            "invoice_amt": line["amt"], "sap_amt": sap_line["amt"] if sap_line else None,
        })

    for key, line in sap.items():
        if key not in invoice:
            delete.append({"po": line["po"], "item": line["item"], "amt": line["amt"]})
            comparison.append({
                "status": "DELETE", "po": line["po"], "item": line["item"],
                "invoice_amt": None, "sap_amt": line["amt"],
            })

    actions = [
        {"v": 1, "act": act, "lines": lines}
        for act, lines in (("ADD_LINES", add), ("UPDATE_LINES", update), ("DELETE_LINES", delete))
        if lines
    ]
    return {"comparison": comparison, "actions": actions}
