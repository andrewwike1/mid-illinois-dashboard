// Everything imported, kept in data/store.json (on the Railway volume in production).
//
// Records are merged by key, so uploading the same period twice updates it rather
// than double-counting: an invoice's balance drops once it's paid, a payment or
// expense already seen is simply replaced.

import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { serviceCategory, expenseKey } from './importers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'store.json');

let db = blank();
function blank() {
  return { invoices: {}, payments: {}, expenses: {}, qboPnl: null, qboAging: null, qboBalance: null, qboCashFlow: null, qboLive: null, uploads: [], tonnage: {}, truckLog: {}, settings: {}, sage: {}, summaries: {} };
}

export async function loadStore() {
  try { db = { ...blank(), ...JSON.parse(await fs.readFile(FILE, 'utf8')) }; }
  catch { db = blank(); }
  // Categories are re-derived on load, so a rule change reaches invoices imported earlier.
  for (const i of Object.values(db.invoices)) for (const l of i.lines || []) l.category = serviceCategory(l.item);
  migrate();
  console.log(`[Store] ${Object.keys(db.invoices).length} invoices, ${Object.keys(db.payments).length} payments, ${Object.keys(db.expenses).length} expenses`);
}

// One key per invoice (its number) and per expense (date|category|description|amount), whatever file
// it came from, so uploading the same thing from two Docket reports can't count it twice.
function migrate() {
  const inv = {};
  for (const [k, i] of Object.entries(db.invoices)) {
    const key = i.number || k;
    const rec = { ...i, key, docketId: i.docketId || (k !== key ? k : null) };
    // Docket's Sales by Invoice export (it has Docket's own ID) beats a reconciliation workbook row.
    const rich = x => x.src === 'sales' || (x.src !== 'recon' && !!x.docketId);
    if (!inv[key] || (rich(rec) && !rich(inv[key]))) inv[key] = rec;
  }
  db.invoices = inv;
  const exp = {}, seen = new Map();
  for (const e of Object.values(db.expenses).sort((a, b) => a.key < b.key ? -1 : 1)) {
    if (!e.date || e.date < '2000-01-01' || !e.category) continue;
    const key = expenseKey(e.date, e.category, e.description, e.amount, seen);
    exp[key] = { ...e, key };
  }
  db.expenses = exp;
}

let saving = Promise.resolve();
function save() {
  saving = saving.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(db));
    await fs.rename(tmp, FILE);
  }).catch(err => console.error('[Store] save error:', err.message));
  return saving;
}

export function getDb() { return db; }

export async function applyImport(parsed, filename) {
  let added = 0, updated = 0;
  const merge = (bucket, list) => {
    for (const r of list) {
      if (db[bucket][r.key]) updated++; else added++;
      db[bucket][r.key] = r;
    }
  };
  let removed = [];
  // Only Docket's own Sales by Invoice export: reconciliation workbooks can leave invoices out on purpose.
  if (parsed.invoices?.length && parsed.invoices.every(r => r.src === 'sales')) {
    // An export lists every invoice in its date range: one we hold in that range that it no longer
    // lists was voided or deleted in Docket. Set aside (db.removedInvoices), not counted.
    const dates = parsed.invoices.map(r => r.date).sort(), from = dates[0], to = dates.at(-1);
    const listed = new Set(parsed.invoices.map(r => r.key));
    db.removedInvoices = db.removedInvoices || {};
    for (const [k, i] of Object.entries(db.invoices)) {
      if (i.date >= from && i.date <= to && !listed.has(k)) {
        db.removedInvoices[k] = { ...i, removedAt: new Date().toISOString(), removedBy: String(filename).slice(0, 120) };
        delete db.invoices[k]; removed.push(i.number);
      }
    }
  }
  if (parsed.invoices) {
    // A reconciliation workbook knows less than Docket's Sales by Invoice export: for an invoice
    // already loaded from the export, take only what was paid.
    for (const r of parsed.invoices) {
      const old = db.invoices[r.key];
      if (old) updated++; else added++;
      db.invoices[r.key] = old && r.src === 'recon' && old.src !== 'recon'
        ? { ...old, paid: r.paid, balance: Math.round((old.total - r.paid) * 100) / 100 }
        : r;
    }
  }
  if (parsed.payments) merge('payments', parsed.payments);
  if (parsed.expenses) merge('expenses', parsed.expenses);
  if (parsed.pnl) db.qboPnl = { ...parsed.pnl, source: 'upload', updatedAt: new Date().toISOString() };
  if (parsed.balance) db.qboBalance = { ...parsed.balance, source: 'upload', updatedAt: new Date().toISOString() };
  if (parsed.cashflow) db.qboCashFlow = { ...parsed.cashflow, source: 'upload', updatedAt: new Date().toISOString() };
  if (parsed.tonnage) merge('tonnage', parsed.tonnage);
  if (parsed.truckLog) merge('truckLog', parsed.truckLog);
  for (const sm of parsed.summaries || (parsed.summary ? [parsed.summary] : [])) { db.summaries[sm.key] = { ...sm, updatedAt: new Date().toISOString() }; added++; }
  if (parsed.sage) db.sage[parsed.sage.month] = { ...parsed.sage, updatedAt: new Date().toISOString() };
  if (parsed.aging) db.qboAging = { ...parsed.aging, source: 'upload', updatedAt: new Date().toISOString() };
  const list = parsed.invoices || parsed.payments || parsed.expenses || parsed.tonnage || parsed.truckLog || (parsed.sage ? [{ date: parsed.sage.periodEnd }] : []);
  const dates = list.map(r => r.date).filter(Boolean).sort();
  const entry = {
    at: new Date().toISOString(), file: String(filename).slice(0, 120), kind: parsed.kind, label: parsed.label,
    added, updated, removed: removed.length ? removed : undefined, from: dates[0] || null, to: dates.at(-1) || null,
  };
  db.uploads = [entry, ...db.uploads].slice(0, 100);
  await save();
  return entry;
}

// Live QuickBooks reports replace uploaded ones while the connection works.
export async function setQboLive(live) {
  db.qboLive = live;
  await save();
}

// Single entries from the dashboard's forms. bucket is 'tonnage' or 'truckLog'.
export async function addEntry(bucket, rec) {
  db[bucket][rec.key] = { ...rec, enteredAt: new Date().toISOString() };
  await save();
  return db[bucket][rec.key];
}
export async function removeEntry(bucket, key) {
  const had = !!db[bucket][key];
  delete db[bucket][key];
  if (had) await save();
  return had;
}
export async function setSettings(patch) {
  db.settings = { ...db.settings, ...patch };
  await save();
  return db.settings;
}
