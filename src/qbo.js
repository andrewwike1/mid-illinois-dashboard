// Live QuickBooks Online connection (optional).
//
// Needs an Intuit Developer app. Set QBO_CLIENT_ID, QBO_CLIENT_SECRET and
// QBO_REDIRECT_URI (https://<this app>/qbo/callback) on the service, then click
// "Connect QuickBooks" on the Data page and sign in once. The refresh token is kept
// in data/qbo-token.json on the volume; Intuit rotates it on every refresh and it
// lapses after 100 days without use, so the app refreshes the reports every few hours.
//
// Read-only: only reports are requested (Profit and Loss, Balance Sheet, Statement of
// Cash Flows, A/R Aging Summary).

import { promises as fs } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { parseQboPnlRows, parseQboAgingRows, parseQboBalanceRows, parseQboCashFlowRows } from './importers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'qbo-token.json');
const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const API = () => (process.env.QBO_ENV === 'sandbox' ? 'https://sandbox-quickbooks.api.intuit.com' : 'https://quickbooks.api.intuit.com');
const MINOR = 75;

export const qboConfigured = () => !!(process.env.QBO_CLIENT_ID && process.env.QBO_CLIENT_SECRET && process.env.QBO_REDIRECT_URI);

let token = null;
export async function loadToken() {
  try { token = JSON.parse(await fs.readFile(TOKEN_FILE, 'utf8')); } catch { token = null; }
}
async function saveToken(t) {
  token = t;
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(TOKEN_FILE, JSON.stringify(t), { mode: 0o600 });
}
export async function disconnect() {
  token = null;
  await fs.rm(TOKEN_FILE, { force: true });
}
export const qboStatus = () => ({
  configured: qboConfigured(), connected: !!token?.refresh_token, realmId: token?.realmId || null,
  connectedAt: token?.connectedAt || null, refreshExpires: token?.refreshExpires || null,
});

const pending = new Map(); // state → created time
export function authorizeUrl() {
  const state = crypto.randomBytes(16).toString('hex');
  pending.set(state, Date.now());
  for (const [s, t] of pending) if (Date.now() - t > 15 * 60000) pending.delete(s);
  const q = new URLSearchParams({
    client_id: process.env.QBO_CLIENT_ID, response_type: 'code', scope: 'com.intuit.quickbooks.accounting',
    redirect_uri: process.env.QBO_REDIRECT_URI, state,
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(params) {
  const basic = Buffer.from(`${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`QuickBooks sign-in failed (${res.status}${body.error ? `: ${body.error}` : ''})`);
  return body;
}

export async function handleCallback({ code, state, realmId }) {
  if (!state || !pending.has(state)) throw new Error('This sign-in link expired. Click Connect QuickBooks again.');
  pending.delete(state);
  if (!code || !realmId) throw new Error('QuickBooks didn\'t return a company. Try again.');
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: process.env.QBO_REDIRECT_URI });
  await saveToken(withExpiry({ ...t, realmId, connectedAt: new Date().toISOString() }));
}

function withExpiry(t) {
  return {
    ...t,
    accessExpires: Date.now() + (t.expires_in || 3600) * 1000 - 60000,
    refreshExpires: new Date(Date.now() + (t.x_refresh_token_expires_in || 8640000) * 1000).toISOString(),
  };
}

async function accessToken() {
  if (!token?.refresh_token) throw new Error('QuickBooks isn\'t connected.');
  if (token.access_token && Date.now() < token.accessExpires) return token.access_token;
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh_token });
  await saveToken(withExpiry({ ...token, ...t }));
  return token.access_token;
}

async function report(name, params) {
  const q = new URLSearchParams({ ...params, minorversion: String(MINOR) });
  const res = await fetch(`${API()}/v3/company/${token.realmId}/reports/${name}?${q}`, {
    headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json' },
  });
  if (res.status === 401) { token.accessExpires = 0; throw new Error('QuickBooks rejected the sign-in. Reconnect it on the Data page.'); }
  if (!res.ok) throw new Error(`QuickBooks ${name} report failed (${res.status})`);
  return res.json();
}

// QuickBooks report JSON → the same row arrays the spreadsheet importer reads, so
// one parser handles both the live report and an uploaded export.
export function reportToRows(rep) {
  const cols = (rep.Columns?.Column || []).map(c => c.ColTitle || '');
  const rows = [cols];
  const cell = cd => (cd?.value ?? '');
  const walk = list => {
    for (const r of list || []) {
      if (r.Header) rows.push(r.Header.ColData.map(cell));
      if (r.Rows) walk(r.Rows.Row);
      if (r.ColData) rows.push(r.ColData.map(cell));
      if (r.Summary) rows.push(r.Summary.ColData.map(cell));
    }
  };
  walk(rep.Rows?.Row);
  return rows;
}

export async function fetchLiveReports(today = new Date()) {
  const y = today.getFullYear();
  const end = today.toISOString().slice(0, 10);
  const pnlRep = await report('ProfitAndLoss', { start_date: `${y - 1}-01-01`, end_date: end, summarize_column_by: 'Month', accounting_method: 'Accrual' });
  const agingRep = await report('AgedReceivables', { report_date: end, aging_method: 'Report_Date' });
  const pnl = parseQboPnlRows(reportToRows(pnlRep));
  const aging = parseQboAgingRows(reportToRows(agingRep));
  if (!pnl) throw new Error('Couldn\'t read the QuickBooks Profit and Loss report.');
  // The balance sheet and cash flow are extras: if either fails, keep the P&L and aging.
  const optional = async (name, params, parse) => { try { return parse(reportToRows(await report(name, params))); } catch (err) { console.error(`[QBO] ${name}:`, err.message); return null; } };
  const balance = await optional('BalanceSheet', { start_date: end, end_date: end, accounting_method: 'Accrual' }, parseQboBalanceRows);
  const cashflow = await optional('CashFlow', { start_date: `${y - 1}-01-01`, end_date: end, summarize_column_by: 'Month' }, parseQboCashFlowRows);
  return { pnl, aging: aging ? { ...aging, asOf: end } : null, balance: balance ? { ...balance, asOf: end } : null, cashflow, updatedAt: new Date().toISOString() };
}
