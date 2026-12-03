/* global Promise */
sap.ui.define([
    "sap/ui/core/mvc/Controller",
    "sap/ui/model/json/JSONModel",
    "sap/ui/dom/includeScript",
    "sap/m/MessageToast",
    "tiffextraction/model/poParser",
    "tiffextraction/model/reconcile"
], (Controller, JSONModel, includeScript, MessageToast, poParser, reconcile) => {
    "use strict";

    const LIB = "tiffextraction/lib";
    // absolute URLs: the OCR web worker cannot resolve relative paths reliably
    const url = (path) => new URL(sap.ui.require.toUrl(`${LIB}/${path}`), document.baseURI).href;

    // Mock "current system" lines (stands in for the ERP payload until a real source exists)
    const MOCK_SYSTEM_LINES = [
        { po: "4004947434", item: "00010", amt: 1100.0 },
        { po: "4009999999", item: "00010", amt: 10.0 }
    ];

    return Controller.extend("tiffextraction.controller.Tiff", {
        onInit() {
            this.getView().setModel(new JSONModel({
                busy: false, status: "", error: "", fileName: "", rows: [], ocrText: "",
                invoiceNumber: "", systemJson: JSON.stringify(MOCK_SYSTEM_LINES, null, 2), systemError: "",
                recon: [], actionsJson: "", actionCount: 0, sendStatus: ""
            }), "tiff");
            // TIFF decoder bundle (window.TiffLib) and OCR library (window.Tesseract)
            this._libsReady = Promise.all([
                includeScript(url("tiff.bundle.js")),
                includeScript(url("tesseract/tesseract.min.js"))
            ]);
        },

        async onFileChange(oEvent) {
            const oFile = oEvent.getParameter("files")?.[0];
            if (!oFile) {
                return;
            }
            const oModel = this.getView().getModel("tiff");
            oModel.setData({
                ...oModel.getData(), busy: true, status: "Reading file...", error: "", fileName: oFile.name,
                rows: [], ocrText: "", invoiceNumber: "", recon: [], actionsJson: "", actionCount: 0, sendStatus: ""
            });
            try {
                await this._libsReady;
                const ifds = this._decode(await this._readAsBytes(oFile));
                const rows = [];
                let fullText = "";
                const worker = await this._createWorker();
                try {
                    for (let i = 0; i < ifds.length; i++) {
                        oModel.setProperty("/status", `Running OCR on page ${i + 1} of ${ifds.length}...`);
                        const { data } = await worker.recognize(this._toCanvas(ifds[i]));
                        fullText += `----- Page ${i + 1} -----\n${data.text}\n`;
                        poParser.parse(data.text).forEach((r) => rows.push({
                            page: i + 1, ...r, item: r.material, amt: poParser.toNumber(r.amount)
                        }));
                    }
                } finally {
                    await worker.terminate();
                }
                oModel.setProperty("/rows", rows);
                oModel.setProperty("/invoiceNumber", poParser.parseInvoiceNumber(fullText));
                this.onReconcile();
                oModel.setProperty("/ocrText", fullText);
                oModel.setProperty("/status", `${rows.length} PO line(s) found in ${ifds.length} page(s)`);
                MessageToast.show(`${rows.length} PO line(s) found`);
            } catch (e) {
                oModel.setProperty("/error", `Error: ${e.message || e}`);
                oModel.setProperty("/status", "");
            } finally {
                oModel.setProperty("/busy", false);
            }
        },

        /** Compares extracted invoice lines with the (mock) system lines and builds the action JSON. */
        onReconcile() {
            const oModel = this.getView().getModel("tiff");
            let systemLines;
            try {
                systemLines = JSON.parse(oModel.getProperty("/systemJson"));
                if (!Array.isArray(systemLines)) {
                    throw new Error("must be a JSON array of {po, item, amt}");
                }
                oModel.setProperty("/systemError", "");
            } catch (e) {
                oModel.setProperty("/systemError", `Invalid system payload: ${e.message}`);
                return;
            }
            const invoiceLines = oModel.getProperty("/rows").filter((r) => r.amt !== null);
            const recon = reconcile.reconcile(invoiceLines, systemLines);
            const actions = reconcile.buildActions(recon);
            oModel.setProperty("/recon", recon.map((r) => ({
                ...r, invoiceAmtText: this._fmt(r.invoiceAmt), systemAmtText: this._fmt(r.systemAmt)
            })));
            oModel.setProperty("/actionCount", actions.length);
            oModel.setProperty("/actionsJson", actions.length ? JSON.stringify(actions, null, 2) : "");
            oModel.setProperty("/sendStatus", "");
        },

        /** Mock dispatch: this is where the HTTP POST to the ERP middleware will go. */
        onSend() {
            const oModel = this.getView().getModel("tiff");
            const n = oModel.getProperty("/actionCount");
            oModel.setProperty("/sendStatus",
                `MOCK: would POST ${n} message(s) to /api/invoice-actions (nothing was sent)`);
            MessageToast.show("Mock dispatch done");
        },

        _fmt(n) {
            return n === null || n === undefined ? "–"
                : Number(n).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        },

        /** File -> base64 (data URL) -> bytes */
        _readAsBytes(oFile) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = () => reject(new Error("Could not read the file."));
                reader.onload = () => {
                    const bin = atob(String(reader.result).split(",")[1] || "");
                    const bytes = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) {
                        bytes[i] = bin.charCodeAt(i);
                    }
                    resolve(bytes);
                };
                reader.readAsDataURL(oFile);
            });
        },

        _createWorker() {
            return window.Tesseract.createWorker("eng", 1, {
                workerPath: url("tesseract/worker.min.js"),
                corePath: url("tesseract/core"),
                langPath: url("tesseract/lang"),
                gzip: true
            });
        },

        /**
         * Decodes with the `tiff` package; falls back to UTIF.js for formats it lacks
         * (e.g. CCITT Group 3/4 fax compression). Returns [{width,height,components,data}].
         */
        _decode(bytes) {
            try {
                return window.TiffLib.decode(bytes);
            } catch {
                const { UTIF } = window.TiffLib;
                const buf = bytes.buffer;
                return UTIF.decode(buf).map((page) => {
                    UTIF.decodeImage(buf, page);
                    const rgba = UTIF.toRGBA8(page);
                    const gray = new Uint8Array(page.width * page.height);
                    for (let i = 0; i < gray.length; i++) {
                        gray[i] = rgba[i * 4]; // bilevel/grayscale: R == G == B
                    }
                    return { width: page.width, height: page.height, components: 1, data: gray };
                });
            }
        },

        /** Pixel data -> off-screen canvas (the input format OCR needs). */
        _toCanvas({ width, height, components, data }) {
            const shift = data instanceof Uint16Array ? 8 : 0; // 16-bit -> 8-bit
            // eslint-disable-next-line @sap-ux/fiori-tools/sap-no-element-creation -- off-screen canvas only
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext("2d");
            const img = ctx.createImageData(width, height);
            const out = img.data;
            for (let i = 0, n = width * height; i < n; i++) {
                const s = i * components;
                const r = data[s] >> shift;
                out[i * 4] = r;
                out[i * 4 + 1] = components >= 3 ? data[s + 1] >> shift : r;
                out[i * 4 + 2] = components >= 3 ? data[s + 2] >> shift : r;
                out[i * 4 + 3] = components === 4 ? data[s + 3] >> shift : 255;
            }
            ctx.putImageData(img, 0, 0);
            return canvas;
        }
    });
});
