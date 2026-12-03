# Invoice TIFF Reconciliation

SAP pushes an invoice **TIFF** plus the lines it currently holds. The backend converts the TIFF to PNG,
extracts the invoice lines with **Gemini** (structured output), compares them with SAP's lines and proposes
SAP actions. A reviewer checks the PNG next to the proposed JSON in an **OpenUI5** app, edits it if needed and
approves it; SAP then pulls the approved actions.

```
SAP ──POST /api/sap/push-invoice──▶ FastAPI ──▶ Pillow (TIFF→PNG) ──▶ Gemini (extract)
                                       │                                   │
                                       ▼                                   ▼
                                SQLite (invoices.db) ◀── reconciler (match on po+item)
                                       ▲
 Browser (OpenUI5) ── GET /api/ui/invoices, POST /api/ui/approve
 SAP ───────────────── GET /api/sap/pull-approved  (marks items SENT_TO_SAP)
```

No SAP server, launchpad or Cloud Connector is needed. One process serves the API and the UI on one port.

## Layout

```
webapp/        OpenUI5 frontend (loaded from the OpenUI5 CDN, theme sap_horizon)
backend/       FastAPI app: main.py, extractor.py, reconciler.py
.env.example   copy to .env and fill in
```

## Run locally (VS Code terminal)

Requires Python 3.10+ and internet access (OpenUI5 is loaded from `sdk.openui5.org`).

**macOS / Linux**
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
cp .env.example .env            # then edit: GEMINI_API_KEY and API_SECRET_KEY
cd backend
uvicorn main:app --reload
```

**Windows (PowerShell)**
```powershell
py -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r backend\requirements.txt
copy .env.example .env          # then edit: GEMINI_API_KEY and API_SECRET_KEY
cd backend
uvicorn main:app --reload
```

Open <http://127.0.0.1:8000/>. In VS Code pick the `.venv` interpreter (Ctrl/Cmd+Shift+P → *Python: Select Interpreter*).

Get a Gemini key at <https://aistudio.google.com/apikey>. Generate a secret for `API_SECRET_KEY` with
`python -c "import secrets; print(secrets.token_urlsafe(32))"`.

## Real-time flow (no mock data)

The app starts empty. Invoices appear only when **SAP pushes them**; there is no sample data in the code.
SAP (or any HTTP client) calls the backend with the invoice TIFF and the invoice lines SAP currently holds:

```bash
curl -X POST http://127.0.0.1:8000/api/sap/push-invoice \
  -H "X-API-Key: $API_SECRET_KEY" -H "Content-Type: application/json" \
  -d "{\"doc_id\": \"<SAP document id>\",
       \"tiff_base64\": \"$(base64 -w0 invoice.tiff)\",
       \"lines\": [{\"po\": \"<10 digits>\", \"item\": \"<5 digits>\", \"amt\": <number>}]}"
```
(On macOS use `base64 -i invoice.tiff` instead of `base64 -w0 invoice.tiff`.)

Then reload the browser, open the invoice, review the PNG next to the proposed JSON, edit if needed and press
**Approve & submit**. SAP collects approved actions with
`curl -H "X-API-Key: $API_SECRET_KEY" http://127.0.0.1:8000/api/sap/pull-approved`.

## API

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/sap/push-invoice` | `X-API-Key` | `{"doc_id","tiff_base64","lines":[{"po","item","amt"}]}` → extract, reconcile, store. Status `PENDING_REVIEW` if actions exist, `APPROVED` on an exact match. |
| `GET /api/ui/invoices` | – | Stored invoices (with base64 PNG `pages`, `comparison`, `actions`). Optional `?status=`. |
| `POST /api/ui/approve` | – | `{"doc_id","actions":[…]}` → replaces the actions, status `APPROVED`. `409` once sent to SAP. |
| `GET /api/sap/pull-approved` | `X-API-Key` | All `APPROVED` items; flips them to `SENT_TO_SAP`. |

Action messages (SAP contract):

```json
{"v": 1, "act": "ADD_LINES",    "lines": [{"po": "4005078317", "item": "00010", "amt": 60.0}]}
{"v": 1, "act": "UPDATE_LINES", "lines": [{"po": "4004947434", "item": "00010", "amt": 1160.0}]}
{"v": 1, "act": "DELETE_LINES", "lines": [{"po": "4009999999", "item": "00010", "amt": 10.0}]}
```

Lines are matched on `(po, item)` (`item` is zero-padded to 5 digits; amounts are compared to the cent; repeated
`(po, item)` pairs are summed). The server refuses the SAP endpoints with `503` if `API_SECRET_KEY` is not set.

## Deploy to Render

1. Push this repo to GitHub, create a **Web Service** on Render.
2. Build command: `pip install -r backend/requirements.txt`
3. Start command: `cd backend && uvicorn main:app --host 0.0.0.0 --port $PORT`
4. Environment: `GEMINI_API_KEY`, `API_SECRET_KEY`.
5. **Persistence:** Render's filesystem is ephemeral, so `invoices.db` is lost on every deploy/restart. Attach a
   persistent disk (paid plans) and set `DB_PATH=/var/data/invoices.db`, or move to a hosted database.

The UI endpoints (`/api/ui/*`) are **not** authenticated, so anyone who can reach the URL can see invoices and approve
them. Put the service behind a login/VPN or add auth before exposing it publicly.
