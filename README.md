# Mid-Illinois Dumpster dashboard

Financials, A/R, revenue forecast, customers and services for Mid-Illinois Dumpster.

- **Data:** upload Docket exports (Sales by Invoice, Payments and Refunds, Expenses) and QuickBooks
  reports (Profit and Loss by month, A/R Aging Summary) on the Data page. Files are recognized by
  their columns; re-uploading a period updates it.
- **Live QuickBooks (optional):** set `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `QBO_REDIRECT_URI`
  (`https://<host>/qbo/callback`), then click Connect QuickBooks on the Data page. Read-only reports.
- **Login:** `DASHBOARD_PASSWORD` (and optionally `SESSION_SECRET`).
- **Storage:** `data/` (or `DATA_DIR`). On Railway, mount a volume at `/app/data`.

Run locally: `npm install && DASHBOARD_PASSWORD=... node index.js`
