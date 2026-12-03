sap.ui.define([], () => {
    "use strict";

    const key = (l) => `${String(l.po).trim()}|${String(l.item ?? "").trim().replace(/^0+/, "")}`;
    const cents = (n) => Math.round(Number(n) * 100);
    const byKey = (lines) => {
        const map = new Map();
        lines.forEach((l) => map.has(key(l)) || map.set(key(l), l)); // first occurrence wins
        return map;
    };

    /**
     * Compares invoice lines with system lines on (po, item).
     * lines: [{po, item, amt}] -> [{status, po, item, invoiceAmt, systemAmt}]
     * status: MATCH | ADD (on invoice only) | UPDATE (amt differs) | DELETE (system only)
     */
    function reconcile(invoiceLines, systemLines) {
        const inv = byKey(invoiceLines);
        const sys = byKey(systemLines);
        const result = [];
        inv.forEach((l, k) => {
            const s = sys.get(k);
            let status = "ADD";
            if (s) {
                status = cents(l.amt) === cents(s.amt) ? "MATCH" : "UPDATE";
            }
            result.push({ status, po: l.po, item: l.item, invoiceAmt: l.amt, systemAmt: s ? s.amt : null });
        });
        sys.forEach((s, k) => {
            if (!inv.has(k)) {
                result.push({ status: "DELETE", po: s.po, item: s.item, invoiceAmt: null, systemAmt: s.amt });
            }
        });
        return result;
    }

    /** Builds the action messages {"v":1,"act":"...","lines":[...]}; none for exact matches. */
    function buildActions(recon) {
        const lines = (status, pick) => recon.filter((r) => r.status === status).map(pick);
        const actions = [
            { act: "ADD_LINES", lines: lines("ADD", (r) => ({ po: r.po, item: r.item, amt: r.invoiceAmt })) },
            { act: "UPDATE_LINES", lines: lines("UPDATE", (r) => ({ po: r.po, item: r.item, amt: r.invoiceAmt })) },
            { act: "DELETE_LINES", lines: lines("DELETE", (r) => ({ po: r.po, item: r.item })) }
        ];
        return actions.filter((a) => a.lines.length).map((a) => ({ v: 1, act: a.act, lines: a.lines }));
    }

    return { reconcile, buildActions };
});
