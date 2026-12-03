sap.ui.define([], () => {
    "use strict";

    // PO: 10 digits starting with 4, optionally followed by "-<material/item>" e.g. 4004947434-00010
    const PO_REGEX = /(?<![\d])(4\d{9})(?!\d)(?:\s*[-–—]\s*(\d{3,6}))?/g;
    // German-formatted money: 1.160,00 (also tolerates 1160,00)
    const MONEY_REGEX = /(?<![\d.,])(\d{1,3}(?:\.\d{3})+|\d+),(\d{2})(?!\d)/g;
    const CURRENCY_REGEX = /\b(EUR|USD|PLN|GBP|CHF)\b|€/;

    function moneyIn(text) {
        return Array.from(text.matchAll(MONEY_REGEX), (m) => m[0]);
    }

    /**
     * Finds PO / material / amount triples in OCR text.
     * The amount is the last money value on the PO line (the "Gesamtpreis" column),
     * or, when the line has none, the first one on the following lines before the next PO.
     */
    function parse(text) {
        const lines = text.split(/\r?\n/);
        const rows = [];
        lines.forEach((line, i) => {
            for (const m of line.matchAll(PO_REGEX)) {
                const rest = line.slice(m.index + m[0].length); // only values right of the PO (skips Menge)
                let amounts = moneyIn(rest);
                let context = rest;
                for (let j = i + 1; !amounts.length && j <= i + 3 && j < lines.length; j++) {
                    PO_REGEX.lastIndex = 0;
                    if (PO_REGEX.test(lines[j])) {
                        break;
                    }
                    amounts = moneyIn(lines[j]);
                    context = lines[j];
                }
                const cur = CURRENCY_REGEX.exec(context);
                rows.push({
                    po: m[1],
                    material: m[2] || "",
                    amount: amounts.length ? amounts[amounts.length - 1] : "",
                    currency: cur ? (cur[1] || "EUR") : ""
                });
            }
        });
        return rows;
    }

    /** "1.160,00" -> 1160 */
    function toNumber(germanAmount) {
        return germanAmount ? Number(germanAmount.replace(/\./g, "").replace(",", ".")) : null;
    }

    /** Invoice number after "Rechnung Nr." (OCR tolerant of spacing / missing dot). */
    function parseInvoiceNumber(text) {
        const m = /Rechnung\s*(?:Nr|Nt|Mr)?\.?\s*:?\s*(\d{5,})/i.exec(text);
        return m ? m[1] : "";
    }

    return { parse, toNumber, parseInvoiceNumber };
});
