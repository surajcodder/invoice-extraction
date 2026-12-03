sap.ui.define([
    "sap/ui/core/mvc/Controller",
    "sap/ui/model/json/JSONModel",
    "sap/m/MessageToast",
    "sap/m/MessageBox"
], (Controller, JSONModel, MessageToast, MessageBox) => {
    "use strict";

    const ACTIONS = ["ADD_LINES", "UPDATE_LINES", "DELETE_LINES"];
    const STATUS = {
        PENDING_REVIEW: { text: "Pending review", state: "Warning" },
        APPROVED: { text: "Approved", state: "Success" },
        SENT_TO_SAP: { text: "Sent to SAP", state: "Information" }
    };
    const RESULT = {
        MATCH: { text: "Match", state: "Success" },
        ADD: { text: "Missing in SAP", state: "Error" },
        UPDATE: { text: "Amount differs", state: "Warning" },
        DELETE: { text: "Not on invoice", state: "Error" }
    };

    const fmt = (n) => (n === null || n === undefined ? "-"
        : Number(n).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

    /** fetch wrapper: relative URLs, so it works wherever the backend serves this app. */
    async function api(path, options) {
        const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
        if (!res.ok) {
            let detail = res.statusText;
            try {
                const body = await res.json();
                detail = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
            } catch {
                // keep statusText
            }
            throw new Error(`${res.status}: ${detail}`);
        }
        return res.json();
    }

    /** Returns an error message, or "" when the text is a valid SAP action list. */
    function validateActions(text) {
        let actions;
        try {
            actions = JSON.parse(text);
        } catch (e) {
            return `Not valid JSON: ${e.message}`;
        }
        if (!Array.isArray(actions)) {
            return "Must be a JSON array of actions.";
        }
        for (const [i, a] of actions.entries()) {
            const at = `Action ${i + 1}`;
            if (a?.v !== 1) {
                return `${at}: "v" must be 1.`;
            }
            if (!ACTIONS.includes(a.act)) {
                return `${at}: "act" must be one of ${ACTIONS.join(", ")}.`;
            }
            if (!Array.isArray(a.lines) || !a.lines.length) {
                return `${at}: "lines" must be a non-empty array.`;
            }
            for (const [j, l] of a.lines.entries()) {
                const where = `${at}, line ${j + 1}`;
                if (!/^\d{10}$/.test(l?.po ?? "")) {
                    return `${where}: "po" must be a 10-digit string.`;
                }
                if (!/^\d{5}$/.test(l.item ?? "")) {
                    return `${where}: "item" must be a 5-digit string such as "00010".`;
                }
                if (typeof l.amt !== "number" || !Number.isFinite(l.amt)) {
                    return `${where}: "amt" must be a number.`;
                }
            }
        }
        return "";
    }

    /** Adds display-only fields to an invoice returned by the API. */
    function decorate(inv) {
        const st = STATUS[inv.status] || { text: inv.status, state: "None" };
        return {
            ...inv,
            statusText: st.text,
            statusState: st.state,
            totalNetText: fmt(inv.total_net),
            summary: `${inv.actions.length} action(s)`,
            comparison: inv.comparison.map((c) => ({
                ...c,
                statusText: RESULT[c.status].text,
                statusState: RESULT[c.status].state,
                invoiceAmtText: fmt(c.invoice_amt),
                sapAmtText: fmt(c.sap_amt)
            }))
        };
    }

    return Controller.extend("tiffextraction.controller.Invoices", {
        onInit() {
            this._model = new JSONModel({
                busy: false, error: "", filter: "PENDING_REVIEW",
                invoices: [], list: [], selectedId: "", selected: null,
                pageIndex: 0, pageCount: 0, imageSrc: "",
                actionsText: "", actionsError: "", editable: false
            });
            this.getView().setModel(this._model, "inv");
            this._load();
        },

        onRefresh() {
            this._load();
        },

        onFilterChange() {
            this._applyFilter();
        },

        onSelect(oEvent) {
            const id = oEvent.getParameter("listItem").getBindingContext("inv").getProperty("doc_id");
            this._select(id);
        },

        onPrevPage() {
            this._showPage(this._model.getProperty("/pageIndex") - 1);
        },

        onNextPage() {
            this._showPage(this._model.getProperty("/pageIndex") + 1);
        },

        onJsonChange(oEvent) {
            this._model.setProperty("/actionsError", validateActions(oEvent.getParameter("value")));
        },

        onReset() {
            this._resetActions();
        },

        async onApprove() {
            const m = this._model;
            const error = validateActions(m.getProperty("/actionsText"));
            if (error) {
                m.setProperty("/actionsError", error);
                return;
            }
            const docId = m.getProperty("/selectedId");
            m.setProperty("/busy", true);
            try {
                await api("api/ui/approve", {
                    method: "POST",
                    body: JSON.stringify({ doc_id: docId, actions: JSON.parse(m.getProperty("/actionsText")) })
                });
                MessageToast.show(`${docId} approved - SAP can now pull it`);
                await this._load();
            } catch (e) {
                MessageBox.error(`Could not approve: ${e.message}`);
            } finally {
                m.setProperty("/busy", false);
            }
        },

        async _load() {
            const m = this._model;
            m.setProperty("/busy", true);
            try {
                const invoices = (await api("api/ui/invoices")).map(decorate);
                m.setProperty("/invoices", invoices);
                m.setProperty("/error", "");
                this._applyFilter();
                const current = m.getProperty("/selectedId");
                if (current && invoices.some((i) => i.doc_id === current)) {
                    this._select(current, true);
                } else {
                    this._clearSelection();
                }
            } catch (e) {
                m.setProperty("/error", `Could not load invoices: ${e.message}`);
            } finally {
                m.setProperty("/busy", false);
            }
        },

        _applyFilter() {
            const filter = this._model.getProperty("/filter");
            const all = this._model.getProperty("/invoices");
            this._model.setProperty("/list",
                filter === "ALL" ? all : all.filter((i) => i.status === "PENDING_REVIEW"));
        },

        _clearSelection() {
            this._model.setProperty("/selectedId", "");
            this._model.setProperty("/selected", null);
        },

        /** @param {boolean} [keepEdits] when refreshing, keep the reviewer's unsaved JSON */
        _select(docId, keepEdits) {
            const m = this._model;
            const inv = m.getProperty("/invoices").find((i) => i.doc_id === docId);
            if (!inv) {
                return;
            }
            const sameDoc = m.getProperty("/selectedId") === docId;
            m.setProperty("/selectedId", docId);
            m.setProperty("/selected", inv);
            m.setProperty("/pageCount", inv.pages.length);
            m.setProperty("/editable", inv.status !== "SENT_TO_SAP");
            this._showPage(keepEdits && sameDoc ? m.getProperty("/pageIndex") : 0);
            if (!(keepEdits && sameDoc) || inv.status === "SENT_TO_SAP") {
                this._resetActions();
            }
        },

        _showPage(index) {
            const m = this._model;
            const pages = m.getProperty("/selected/pages") || [];
            const i = Math.min(Math.max(index, 0), Math.max(pages.length - 1, 0));
            m.setProperty("/pageIndex", i);
            m.setProperty("/imageSrc", pages.length ? `data:image/png;base64,${pages[i]}` : "");
        },

        _resetActions() {
            const actions = this._model.getProperty("/selected/actions") || [];
            this._model.setProperty("/actionsText", JSON.stringify(actions, null, 2));
            this._model.setProperty("/actionsError", "");
        }
    });
});
