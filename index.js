// Mid-Illinois Dumpster dashboard: financials, A/R, forecast and operations.
//
// Data comes from the exports staff already pull (Docket and QuickBooks), uploaded on
// the Data page, and — once an Intuit Developer app is set up — live QuickBooks reports.

import express from 'express';
import multer from 'multer';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import * as XLSX from 'xlsx';
import { parseUpload, cleanTonnage, cleanTruck, TRUCK_TYPES } from './src/importers.js';
import { loadStore, getDb, applyImport, setQboLive, addEntry, removeEntry, setSettings } from './src/store.js';
import { computeDashboard } from './src/metrics.js';
import { qboConfigured, qboStatus, loadToken, authorizeUrl, handleCallback, fetchLiveReports, disconnect } from './src/qbo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.DASHBOARD_PASSWORD || 'midillinois2026';
const SECRET = process.env.SESSION_SECRET || PASSWORD;
if (!process.env.DASHBOARD_PASSWORD) console.warn('[Auth] DASHBOARD_PASSWORD is not set; using the default password. Set it on Railway.');

const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: '1mb' }));

// ── Login ────────────────────────────────────────────────────────────
const COOKIE = 'mi_dash';
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const sessionValue = () => { const exp = Date.now() + 30 * 86400000; return `${exp}.${sign(String(exp))}`; };
function validSession(raw) {
  const [exp, sig] = String(raw || '').split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));

const attempts = new Map();
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.post('/login', (req, res) => {
  const ip = req.ip;
  const a = attempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) return res.redirect('/login?e=locked');
  const given = Buffer.from(String(req.body.password || ''));
  const want = Buffer.from(PASSWORD);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    a.n++; attempts.set(ip, a);
    return res.redirect('/login?e=1');
  }
  attempts.delete(ip);
  res.setHeader('Set-Cookie', `${COOKIE}=${sessionValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${req.secure ? '; Secure' : ''}`);
  res.redirect('/');
});
app.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.redirect('/login');
});
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  if (validSession(cookies(req)[COOKIE])) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please log in again.' });
  res.redirect('/login');
});
app.get('/health', (req, res) => res.json({ ok: true }));

// ── Pages & data ─────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/api/dashboard', (req, res) => {
  res.json({ ...computeDashboard(getDb()), qbo: { ...qboStatus(), lastError: qboLastError } });
});

// ── Our own logs: tonnage (dump tickets) and truck costs ─────────────
const LOGS = { tonnage: { bucket: 'tonnage', clean: cleanTonnage }, truck: { bucket: 'truckLog', clean: cleanTruck } };
app.post('/api/log/:kind', async (req, res) => {
  const L = LOGS[req.params.kind]; if (!L) return res.status(404).json({ error: 'Unknown log.' });
  const rec = L.clean(req.body || {});
  if (!rec) return res.status(400).json({ error: req.params.kind === 'tonnage' ? 'Needs a date, a customer and tons.' : 'Needs a date and an amount or odometer reading.' });
  res.json({ ok: true, entry: await addEntry(L.bucket, rec) });
});
app.delete('/api/log/:kind/:key', async (req, res) => {
  const L = LOGS[req.params.kind]; if (!L) return res.status(404).json({ error: 'Unknown log.' });
  res.json({ ok: await removeEntry(L.bucket, req.params.key) });
});
app.post('/api/settings', async (req, res) => {
  const b = req.body || {}, num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : undefined; };
  const patch = { landfillPerTon: num(b.landfillPerTon, 1, 1000), overweightPerTon: num(b.overweightPerTon, 1, 1000),
    allowance15: num(b.allowance15, 0, 20), allowance20: num(b.allowance20, 0, 20) };
  for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
  res.json({ ok: true, settings: await setSettings(patch) });
});
// Blank spreadsheets for entering a batch of tickets or truck costs, then uploading on the Data page.
app.get('/api/template/:kind', (req, res) => {
  const t = {
    tonnage: { name: 'Tonnage log', rows: [['Date', 'Customer', 'Size', 'Tons', 'Ticket', 'Invoice', 'Note']] },
    truck: { name: 'Truck log', rows: [['Date', 'Truck', 'Type', 'Amount', 'Gallons', 'Odometer', 'Vendor', 'Note'],
      [], ['Types:', TRUCK_TYPES.join(', ')]] },
  }[req.params.kind];
  if (!t) return res.status(404).end();
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(t.rows), t.name);
  res.setHeader('Content-Disposition', `attachment; filename="${t.name}.xlsx"`);
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 20 } });
app.post('/api/upload', upload.array('files', 20), async (req, res) => {
  const results = [];
  for (const f of req.files || []) {
    try {
      if (!/\.(xlsx|xls|csv)$/i.test(f.originalname)) { results.push({ file: f.originalname, error: 'Not a spreadsheet (.xlsx, .xls or .csv).' }); continue; }
      const parsed = parseUpload(f.buffer, f.originalname);
      if (!parsed) { results.push({ file: f.originalname, error: 'Didn\'t recognize this file. Upload Docket "Sales by Invoice", "Payments and Refunds", "Expenses", "Weight Tickets", "Dumpster Rentals by Category", "Sales by Template" or a reconciliation workbook, or QuickBooks "Profit and Loss" (by month), "Balance Sheet", "Statement of Cash Flows" (by month) or "A/R Aging Summary".' }); continue; }
      results.push({ file: f.originalname, ...(await applyImport(parsed, f.originalname)) });
    } catch (err) {
      console.error(`[Upload] ${f.originalname}: ${err.message}`);
      results.push({ file: f.originalname, error: 'Couldn\'t read this file.' });
    }
  }
  res.json({ results });
});

// ── QuickBooks ───────────────────────────────────────────────────────
let qboLastError = null;
async function refreshQbo() {
  if (!qboStatus().connected) return;
  try {
    await setQboLive(await fetchLiveReports());
    qboLastError = null;
    console.log('[QBO] reports refreshed');
  } catch (err) {
    qboLastError = err.message;
    console.error('[QBO] refresh failed:', err.message);
  }
}
app.get('/qbo/connect', (req, res) => {
  if (!qboConfigured()) return res.status(400).send('QuickBooks isn\'t set up yet: add QBO_CLIENT_ID, QBO_CLIENT_SECRET and QBO_REDIRECT_URI on the service.');
  res.redirect(authorizeUrl());
});
app.get('/qbo/callback', async (req, res) => {
  try {
    await handleCallback(req.query);
    await refreshQbo();
    res.redirect('/#data');
  } catch (err) {
    const safe = String(err.message).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    res.status(400).send(`<p style="font-family:sans-serif">${safe}</p><p><a href="/#data">Back to the dashboard</a></p>`);
  }
});
app.post('/api/qbo/refresh', async (req, res) => {
  await refreshQbo();
  res.json({ ok: !qboLastError, error: qboLastError, status: qboStatus() });
});
app.post('/api/qbo/disconnect', async (req, res) => {
  await disconnect();
  await setQboLive(null);
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

await loadStore();
await loadToken();
app.listen(PORT, () => console.log(`Mid-Illinois dashboard on port ${PORT}`));
refreshQbo();
setInterval(refreshQbo, 4 * 3600000);
