// Reads the exports Mid-Illinois Dumpster already pulls, and works out which is which
// from the column headers, so staff can drop in any mix of files:
//
//   Docket  "Sales by Invoice"        → invoices (totals, payments, open balances)
//   Docket  "Payments and Refunds"    → payments
//   Docket  expense report            → expenses
//   Docket reconciliation workbook    → invoices (its "YTD Invoice Detail" sheet)
//   QuickBooks "Profit and Loss"      → monthly P&L (books)
//   QuickBooks "A/R Aging Summary"    → receivables by customer and age
//   QuickBooks "Balance Sheet"        → assets, liabilities and equity on a date
//   QuickBooks "Statement of Cash Flows" → cash in and out by month
//
// Each parser returns plain records; store.js merges them so re-uploading a period
// updates it instead of double-counting.

import * as XLSX from 'xlsx';

const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const low = s => norm(s).toLowerCase();

export function toNumber(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  let s = String(v).trim();
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s);
  s = s.replace(/[()$,\s-]/g, '');
  const n = parseFloat(s);
  return isFinite(n) ? (neg ? -n : n) : 0;
}

// Dates arrive as JS Dates (xlsx), Excel serials, ISO text or US m/d/yyyy text.
export function toISODate(v) {
  if (v == null || v === '') return null;
  // Local calendar date (on the server TZ is UTC, matching how SheetJS builds the Date).
  if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = XLSX.SSF.parse_date_code(v);
    return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : null;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; }
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

// Every sheet as an array of row arrays (blank cells → null).
export function readWorkbook(buffer, filename = '') {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true, raw: /\.csv$/i.test(filename) ? false : undefined });
  return wb.SheetNames.map(name => ({
    name,
    rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: null, raw: true, blankrows: false }),
  }));
}

// The first row (within the top 15) holding all the required headers.
function findHeader(rows, required) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const cells = (rows[i] || []).map(low);
    if (required.every(r => cells.some(c => c === r || c.startsWith(r + ' (') || c.startsWith(r + ' $')))) return i;
  }
  return -1;
}
function records(rows, headerIdx) {
  const head = rows[headerIdx].map(low);
  const col = name => head.findIndex(h => h === name || h.startsWith(name + ' (') || h.startsWith(name + ' $'));
  return { col, data: rows.slice(headerIdx + 1).filter(r => r && r.some(c => c != null && c !== '')) };
}

// ── Docket ───────────────────────────────────────────────────────────

const firstLine = s => norm(String(s ?? '').split('\n')[0]);

// "1 Quantity: 15 Yard Dumpster - Drop Off - 405 Day Rate" → item + category
export function serviceLines(details) {
  return String(details || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^([\d.]+)\s*Quantity:\s*(.+)$/i);
    const qty = m ? toNumber(m[1]) : 1;
    const item = norm(m ? m[2] : l).replace(/\s*-\s*[\d.]+(\s*Day Rate)?\s*$/i, '');
    return { qty, item, category: serviceCategory(item) };
  });
}
export function serviceCategory(item) {
  const s = low(item);
  if (/exchange|swap|dump\s*&\s*return|dump and return/.test(s)) return 'Exchange';
  if (/overweight|over weight|tonnage|\bton\b/.test(s)) return 'Overweight';
  if (/fuel/.test(s)) return 'Fuel fee';
  if (/convenience/.test(s)) return 'Convenience fee';
  if (/mattress|tire|appliance|extra item|surcharge/.test(s)) return 'Item fees';
  if (/extra day|additional day|per day|extension/.test(s)) return 'Extra days';
  if (/pick\s*-?\s*up|removal/.test(s)) return 'Pick-up';   // a $0 record line; the dump itself
  if (/drop|dumpster|yard|day dump|rolloff|roll off|dupster/.test(s)) return 'Rental (drop-off)';
  return 'Other';
}
export function dumpsterSize(item) {
  const m = low(item).match(/(\d+)\s*(yard|yd)/);
  return m ? `${m[1]} yard` : null;
}

function parseDocketSales(rows) {
  const h = findHeader(rows, ['invoice', 'invoice date', 'total', 'balance']);
  if (h < 0) return null;
  const { col, data } = records(rows, h);
  const c = { id: col('invoice id'), inv: col('invoice'), date: col('invoice date'), client: col('client'), addr: col('service address'),
    details: col('details'), sub: col('subtotal'), conv: col('convenience fees'), fuel: col('fuel surcharges'), tax: col('taxes'),
    total: col('total'), paid: col('payment'), bal: col('balance') };
  const invoices = data.map(r => {
    const number = norm(r[c.inv]).replace(/^#/, '');
    const date = toISODate(r[c.date]);
    if (!number || !date) return null;
    return {
      key: norm(r[c.id]) || number, number, date,
      customer: firstLine(r[c.client]) || 'Unknown',
      city: (String(r[c.addr] ?? '').split('\n')[1] || '').split(',')[0].trim() || null,
      lines: serviceLines(r[c.details]),
      subtotal: toNumber(r[c.sub]), convenienceFee: toNumber(r[c.conv]), fuelSurcharge: toNumber(r[c.fuel]), tax: toNumber(r[c.tax]),
      total: toNumber(r[c.total]), paid: toNumber(r[c.paid]), balance: toNumber(r[c.bal]),
    };
  }).filter(Boolean);
  return { kind: 'docket-invoices', label: 'Docket — Sales by Invoice', invoices };
}

function parseDocketPayments(rows) {
  const h = findHeader(rows, ['date', 'invoice number', 'type', 'amount']);
  if (h < 0) return null;
  const { col, data } = records(rows, h);
  const c = { date: col('date'), inv: col('invoice number'), id: col('invoice id'), client: col('client name'), type: col('type'),
    refund: col('refund'), void: col('void'), amount: col('amount'), fee: col('processing fee'), net: col('net') };
  const payments = data.map(r => {
    const date = toISODate(r[c.date]);
    if (!date) return null;
    const voided = c.void >= 0 && r[c.void] != null && r[c.void] !== '' && !/^(no|false|0)$/i.test(String(r[c.void]));
    if (voided) return null;
    const isRefund = c.refund >= 0 && r[c.refund] != null && r[c.refund] !== '' && !/^(no|false|0)$/i.test(String(r[c.refund]));
    const amt = Math.abs(toNumber(r[c.amount]));
    const stamp = String(r[c.date] instanceof Date ? r[c.date].toISOString() : r[c.date]);
    return {
      key: `${stamp}|${norm(r[c.inv])}|${amt}|${isRefund ? 'R' : 'P'}`,
      date, invoice: norm(r[c.inv]).replace(/^#/, ''), customer: norm(r[c.client]) || 'Unknown',
      method: norm(r[c.type]) || 'Other', amount: isRefund ? -amt : amt,
      processingFee: Math.abs(toNumber(c.fee >= 0 ? r[c.fee] : 0)), refund: isRefund,
    };
  }).filter(Boolean);
  return { kind: 'docket-payments', label: 'Docket — Payments and Refunds', payments };
}

function parseDocketExpenses(rows) {
  const h = findHeader(rows, ['date', 'category', 'amount']);
  if (h < 0) return null;
  const { col, data } = records(rows, h);
  const c = { date: col('date'), cat: col('category'), desc: col('description'), by: col('created by'), amount: col('amount') };
  const expenses = data.map(r => {
    const date = toISODate(r[c.date]);
    const amount = toNumber(r[c.amount]);
    if (!date || !amount) return null;
    const stamp = String(r[c.date] instanceof Date ? r[c.date].toISOString() : r[c.date]);
    return { key: `${stamp}|${norm(r[c.cat])}|${norm(r[c.desc])}|${amount}`, date, category: norm(r[c.cat]) || 'Uncategorized', description: norm(r[c.desc]), amount };
  }).filter(Boolean);
  return { kind: 'docket-expenses', label: 'Docket — Expenses', expenses };
}

// The reconciliation workbook built from Docket pulls: one "YTD Invoice Detail" sheet
// (Invoice # | Invoice Date | Client | Service Address | Job Details | Invoice Total ($) |
// Amount Collected ($) | Payment Method | Last Payment Date | Payment Status), then a sheet
// per month repeating the same invoices. Only the YTD sheet is read. It has no invoice id,
// so invoices are keyed by number, as Docket's own export does when the id is blank.
// Payments aren't itemized here: upload Docket "Payments and Refunds" for those.
export function parseReconInvoiceRows(rows) {
  const h = findHeader(rows, ['invoice #', 'invoice date', 'client', 'invoice total', 'amount collected']);
  if (h < 0) return null;
  const { col, data } = records(rows, h);
  const c = { inv: col('invoice #'), date: col('invoice date'), client: col('client'), details: col('job details'),
    total: col('invoice total'), paid: col('amount collected') };
  const invoices = data.map(r => {
    const number = norm(r[c.inv]).replace(/^#/, '');
    const date = toISODate(r[c.date]);
    if (!number || !date || /^total$/i.test(number)) return null;
    const total = toNumber(r[c.total]), paid = toNumber(r[c.paid]);
    return {
      key: number, number, date, customer: firstLine(r[c.client]) || 'Unknown', city: null,
      lines: serviceLines(String(r[c.details] ?? '').replace(/;\s*/g, '\n')),
      subtotal: total, convenienceFee: 0, fuelSurcharge: 0, tax: 0,
      total, paid, balance: Math.round((total - paid) * 100) / 100,
    };
  }).filter(Boolean);
  return invoices.length ? invoices : null;
}

function parseReconciliation(sheets) {
  const ytd = sheets.find(s => /ytd invoice detail/i.test(s.name));
  const invoices = ytd && parseReconInvoiceRows(ytd.rows);
  if (!invoices) return null;
  return { kind: 'docket-invoices', label: 'Docket — Reconciliation workbook (invoices)', invoices };
}

// ── QuickBooks ───────────────────────────────────────────────────────

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// "Jan 2026", "January 2026", "Jan 1 - Jan 31, 2026", "Dec 1-10, 2026", "Jan. 2026" → "2026-01"
export function monthKey(label) {
  const s = low(label);
  const m = s.match(/([a-z]{3})[a-z.]*\s*(?:\d{1,2}\s*-\s*(?:[a-z]{3}[a-z.]*\s*)?\d{1,2},?\s*)?(\d{4})/);
  if (!m) return null;
  const i = MONTHS.indexOf(m[1]);
  return i < 0 ? null : `${m[2]}-${String(i + 1).padStart(2, '0')}`;
}

const SECTION = [
  [/^(total )?income$|^revenue$|^sales$/, 'income'],
  [/^(total )?cost of goods sold$|^cost of sales$|^cogs$/, 'cogs'],
  [/^(total )?expenses?$|^operating expenses$/, 'expenses'],
  [/^(total )?other income$/, 'otherIncome'],
  [/^(total )?other expenses?$/, 'otherExpenses'],
];
const TOTALS = {
  'total income': 'income', 'total revenue': 'income', 'total cost of goods sold': 'cogs', 'gross profit': 'grossProfit',
  'total expenses': 'expenses', 'net operating income': 'operatingIncome', 'total other income': 'otherIncome',
  'total other expenses': 'otherExpenses', 'net other income': 'netOther', 'net income': 'netIncome',
};

// The header row of a by-month report has months past column A. The report's date line
// ("January 1 - December 10, 2026") sits in column A, so it isn't mistaken for the header;
// take the row with the most month columns.
function monthHeader(rows) {
  let h = -1, months = [];
  for (let i = 0; i < Math.min(rows.length, 12); i++) {
    const ks = (rows[i] || []).map((c, j) => ({ j, k: j > 0 ? monthKey(c) : null })).filter(x => x.k);
    if (ks.length > months.length) { h = i; months = ks; }
  }
  return { h, months };
}

// Profit and Loss with one column per month (QuickBooks: "Display columns by: Months").
export function parseQboPnlRows(rows) {
  const { h, months } = monthHeader(rows);
  if (h < 0) return null;
  const totals = {}, accounts = [];
  let section = null;
  for (const r of rows.slice(h + 1)) {
    const label = norm(r?.[0]);
    if (!label) continue;
    const l = label.toLowerCase();
    const vals = Object.fromEntries(months.map(({ j, k }) => [k, toNumber(r[j])]));
    const hasNums = months.some(({ j }) => r[j] != null && r[j] !== '');
    const sec = SECTION.find(([re]) => re.test(l));
    if (sec && !hasNums) { section = sec[1]; continue; }
    if (TOTALS[l]) { totals[TOTALS[l]] = vals; continue; }
    if (/^total /.test(l) || !hasNums) continue;           // sub-account totals and group headers
    accounts.push({ section: section || 'expenses', account: label, values: vals });
  }
  return { months: months.map(m => m.k), totals, accounts };
}

function parseQboPnl(rows, sheetText) {
  if (!/profit\s*(and|&)\s*loss|income statement/i.test(sheetText)) return null;
  const pnl = parseQboPnlRows(rows);
  if (!pnl || !pnl.months.length) return null;
  return { kind: 'qbo-pnl', label: 'QuickBooks — Profit and Loss', pnl };
}

// Balance Sheet as of one date (QuickBooks: "Display columns by: Total only"). Rows keep
// their order and nesting: a section header is a row with no amount that a later
// "Total <section>" row closes, which is how QuickBooks lays out both the export and the API.
// With several columns (balance by month), the last one is used.
export function parseQboBalanceRows(rows) {
  let h = -1;
  for (let i = 0; i < Math.min(rows.length, 12); i++) {
    const r = rows[i] || [];
    if (r.slice(1).some(c => typeof c === 'string' && norm(c))) { h = i; break; }
  }
  if (h < 0) return null;
  let col = -1;
  rows[h].forEach((c, j) => { if (j > 0 && norm(c)) col = j; });
  const data = rows.slice(h + 1).filter(r => norm(r?.[0]));
  const closers = new Set(data.map(r => low(r[0])).filter(l => l.startsWith('total ')).map(l => l.slice(6)));
  const stack = [], lines = [], totals = {};
  for (const r of data) {
    const label = norm(r[0]), l = label.toLowerCase();
    const blank = r[col] == null || r[col] === '';
    const amount = blank ? null : toNumber(r[col]);
    if (blank && closers.has(l)) { lines.push({ kind: 'header', label, depth: stack.length }); stack.push(l); continue; }
    if (l.startsWith('total ')) {
      if (stack.at(-1) === l.slice(6)) stack.pop();
      lines.push({ kind: 'total', label, amount, depth: stack.length });
      totals[l.slice(6)] = amount;
      continue;
    }
    lines.push({ kind: 'account', label, amount, depth: stack.length });
  }
  if (!lines.length || totals.assets == null) return null;
  return { lines, totals, column: norm(rows[h][col]) };
}

function parseQboBalance(rows, sheetText) {
  if (!/balance sheet/i.test(sheetText)) return null;
  const balance = parseQboBalanceRows(rows);
  if (!balance) return null;
  const asOf = toISODate((sheetText.match(/as of ([a-z]+ \d{1,2},? \d{4})/i) || [])[1]) || toISODate(balance.column);
  return { kind: 'qbo-balance', label: 'QuickBooks — Balance Sheet', balance: { ...balance, asOf } };
}

// Statement of Cash Flows with one column per month. Lines are kept by section
// (operating, investing, financing); the net-cash rows become totals.
const CF_SECTION = [[/operating activities/, 'operating'], [/investing activities/, 'investing'], [/financing activities/, 'financing']];
const CF_TOTALS = [
  [/^net cash (provided|used) by operating/, 'operating'], [/^net cash (provided|used) by investing/, 'investing'],
  [/^net cash (provided|used) by financing/, 'financing'],
  [/^net cash (increase|decrease)|^net (increase|decrease|change) in cash/, 'netChange'],
  [/^cash at beginning of period/, 'cashBegin'], [/^cash at end of period/, 'cashEnd'],
];
export function parseQboCashFlowRows(rows) {
  const { h, months } = monthHeader(rows);
  if (h < 0) return null;
  const totals = {}, lines = [];
  let section = null;
  for (const r of rows.slice(h + 1)) {
    const label = norm(r?.[0]);
    if (!label) continue;
    const l = label.toLowerCase();
    const vals = Object.fromEntries(months.map(({ j, k }) => [k, toNumber(r[j])]));
    const hasNums = months.some(({ j }) => r[j] != null && r[j] !== '');
    const tot = CF_TOTALS.find(([re]) => re.test(l));
    if (tot) { totals[tot[1]] = vals; continue; }
    const sec = CF_SECTION.find(([re]) => re.test(l));
    if (sec && !hasNums) { section = sec[1]; continue; }
    if (/^total /.test(l) || !hasNums) continue;
    lines.push({ section: section || 'operating', label, values: vals });
  }
  if (!totals.netChange && !lines.length) return null;
  return { months: months.map(m => m.k), totals, lines };
}

function parseQboCashFlow(rows, sheetText) {
  if (!/cash flows?/i.test(sheetText)) return null;
  const cashflow = parseQboCashFlowRows(rows);
  if (!cashflow || !cashflow.months.length) return null;
  return { kind: 'qbo-cashflow', label: 'QuickBooks — Statement of Cash Flows', cashflow };
}

// A/R Aging Summary: Customer | Current | 1 - 30 | 31 - 60 | 61 - 90 | 91 and over | Total
export function parseQboAgingRows(rows) {
  let h = -1;
  for (let i = 0; i < Math.min(rows.length, 12); i++) {
    const cells = (rows[i] || []).map(low);
    if (cells.includes('current') && cells.includes('total')) { h = i; break; }
  }
  if (h < 0) return null;
  const head = rows[h].map(low);
  const bucketOf = s => s === 'current' ? 'current' : /^1\s*-\s*30/.test(s) ? 'd1_30' : /^31\s*-\s*60/.test(s) ? 'd31_60'
    : /^61\s*-\s*90/.test(s) ? 'd61_90' : /^91|over|older/.test(s) ? 'd91' : s === 'total' ? 'total' : null;
  const cols = head.map((s, j) => ({ j, b: bucketOf(s) })).filter(x => x.b);
  const customers = [];
  let total = null;
  for (const r of rows.slice(h + 1)) {
    const name = norm(r?.[0]);
    if (!name) continue;
    const row = Object.fromEntries(cols.map(({ j, b }) => [b, toNumber(r[j])]));
    if (/^total$/i.test(name)) { total = row; continue; }
    if (cols.every(({ j }) => r[j] == null || r[j] === '')) continue;
    customers.push({ customer: name, ...row });
  }
  return { customers, total };
}

function parseQboAging(rows, sheetText) {
  if (!/a\/r aging|accounts receivable aging|receivable aging/i.test(sheetText)) return null;
  const aging = parseQboAgingRows(rows);
  if (!aging) return null;
  const asOf = toISODate((sheetText.match(/as of ([a-z]+ \d{1,2},? \d{4})/i) || [])[1]);
  return { kind: 'qbo-aging', label: 'QuickBooks — A/R Aging Summary', aging: { ...aging, asOf } };
}

// ── Detection ────────────────────────────────────────────────────────

// ── Our own logs (bulk entry from a spreadsheet) ─────────────────────
// Tonnage: one row per dump ticket. Truck: one row per fuel fill, repair or bill.
export const TRUCK_TYPES = ['Fuel', 'Maintenance', 'Repair', 'Tires', 'Insurance', 'Registration & taxes', 'Loan payment', 'Driver pay', 'Dumpster repair', 'Other'];
export function truckType(v) {
  const s = low(v);
  if (/fuel|diesel|gas/.test(s)) return 'Fuel';
  if (/tire/.test(s)) return 'Tires';
  if (/insur/.test(s)) return 'Insurance';
  if (/regist|plate|tax|rut|permit|dot/.test(s)) return 'Registration & taxes';
  if (/loan|note|lease|payment/.test(s)) return 'Loan payment';
  if (/driver|wage|pay|labor/.test(s)) return 'Driver pay';
  if (/dumpster|container|can\b/.test(s)) return 'Dumpster repair';
  if (/repair|fix|breakdown|tow/.test(s)) return 'Repair';
  if (/maint|oil|service|grease|filter|inspect/.test(s)) return 'Maintenance';
  return 'Other';
}
export function cleanTonnage(r) {
  const date = toISODate(r.date), tons = toNumber(r.tons), customer = norm(r.customer), ticketNo = norm(r.ticket);
  // A landfill ticket can come without a customer: the dashboard matches it to one when it can.
  if (!date || !(tons > 0) || tons > 40 || (!customer && !ticketNo)) return null;
  const size = parseInt(String(r.size ?? '').match(/\d+/)?.[0], 10) || null;
  const ticket = norm(r.ticket).slice(0, 40), invoice = norm(r.invoice).slice(0, 40);
  return { key: ticket ? `t|${ticket}` : `${date}|${low(customer)}|${tons}`, date, customer: customer.slice(0, 120), size, tons: Math.round(tons * 100) / 100,
    ticket, invoice, vehicle: norm(r.vehicle).slice(0, 40), note: norm(r.note).slice(0, 200) };
}
export function cleanTruck(r) {
  const date = toISODate(r.date), amount = toNumber(r.amount) || 0, odometer = toNumber(r.odometer) || null, gallons = toNumber(r.gallons) || null;
  if (!date || (!amount && !odometer)) return null;
  const truck = norm(r.truck).slice(0, 40) || 'Truck 1';
  const type = TRUCK_TYPES.includes(r.type) ? r.type : truckType(r.type);
  return { key: `${date}|${low(truck)}|${type}|${amount}|${odometer ?? ''}|${gallons ?? ''}`, date, truck, type, amount: Math.round(amount * 100) / 100,
    gallons, odometer, vendor: norm(r.vendor).slice(0, 80), note: norm(r.note).slice(0, 200) };
}
function parseTonnageLog(rows) {
  // Our own log (Date, Customer, Tons, ...) or a landfill ticket history (Date, Ticket #, Tons, ...).
  const h = findHeader(rows, ['date', 'tons']);
  if (h < 0) return null;
  const { col, data } = records(rows, h);
  const pick = (...names) => names.map(col).find(i => i >= 0) ?? -1;
  const c = { date: col('date'), customer: col('customer'), tons: col('tons'), size: col('size'), ticket: pick('ticket', 'ticket #', 'ticket no', 'ticket number'),
    invoice: col('invoice'), vehicle: col('vehicle'), note: col('note') };
  if (c.customer < 0 && c.ticket < 0) return null;
  const tonnage = data.map(r => cleanTonnage(Object.fromEntries(Object.entries(c).map(([k, i]) => [k, i >= 0 ? r[i] : null])))).filter(Boolean);
  return tonnage.length ? { kind: 'tonnage-log', label: c.customer >= 0 ? 'Tonnage log (dump tickets)' : 'Landfill tickets', tonnage } : null;
}
function parseTruckLog(rows) {
  const h = findHeader(rows, ['date', 'type', 'amount']);
  if (h < 0) return null;
  const { col, data } = records(rows, h);
  if (col('odometer') < 0 && col('truck') < 0 && col('gallons') < 0) return null;
  const c = { date: col('date'), truck: col('truck'), type: col('type'), amount: col('amount'), gallons: col('gallons'), odometer: col('odometer'), vendor: col('vendor'), note: col('note') };
  const truckLog = data.map(r => cleanTruck(Object.fromEntries(Object.entries(c).map(([k, i]) => [k, i >= 0 ? r[i] : null])))).filter(Boolean);
  return truckLog.length ? { kind: 'truck-log', label: 'Truck log', truckLog } : null;
}

// ── Peerless's Sage books: the dumpster division (dept 70) income statement ──
// The accountant's monthly "Detailed P&L Prior Year Comparison" workbook has a sheet per
// department. Only the dumpster sheet is read; every other sheet is Peerless's own numbers
// and is ignored, so none of it reaches this app.
const SAGE_MONTH = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
export function parseSageDivisionRows(rows, sheetName = '') {
  const top = rows.slice(0, 12).flat().map(String).join(' ');
  if (!/dumpster/i.test(top + ' ' + sheetName) || !/income statement/i.test(top)) return null;
  const pe = top.match(/period ending\s+([a-z]+)\s+(\d{1,2}),\s*(\d{4})/i);
  if (!pe || !SAGE_MONTH[pe[1].toLowerCase()]) return null;
  const month = `${pe[3]}-${String(SAGE_MONTH[pe[1].toLowerCase()]).padStart(2, '0')}`;
  const periodEnd = `${month}-${String(pe[2]).padStart(2, '0')}`;
  const h = rows.findIndex(r => r && low(r[2]) === 'ptd' && rows[0] !== r);
  if (h < 0) return null;
  const head = rows[h].map(low), ptdC = head.indexOf('ptd'), ytdC = head.indexOf('ytd');
  if (ptdC < 0 || ytdC < 0) return null;
  const lines = [], totals = {};
  let section = 'revenue';
  const TOT = { 'total revenue': 'revenue', 'total cost of sales': 'cos', 'gross profit': 'grossProfit', 'total operating expenses': 'opex', 'net income/loss': 'netIncome', 'net income': 'netIncome' };
  for (const r of rows.slice(h)) {
    const acct = norm(r?.[0]), label = norm(r?.[1]), l = label.toLowerCase();
    if (acct.toLowerCase() === 'check') break;
    if (/^revenue$/.test(l)) { section = 'revenue'; continue; }
    if (/^cost of sales$/.test(l)) { section = 'cos'; continue; }
    if (/^operating expenses$/.test(l)) { section = 'opex'; continue; }
    if (TOT[l]) { totals[TOT[l]] = { ptd: toNumber(r[ptdC]) || 0, ytd: toNumber(r[ytdC]) || 0 }; continue; }
    if (!/^\d{4}$/.test(acct)) continue;
    const ptd = toNumber(r[ptdC]) || 0, ytd = toNumber(r[ytdC]) || 0;
    if (!ptd && !ytd) continue;
    lines.push({ section, account: acct, name: label, ptd, ytd });
  }
  if (totals.revenue == null || totals.netIncome == null) return null;
  return { month, periodEnd, lines, totals };
}
function parseSageDivision(sheets) {
  const sheet = sheets.find(s => /dumpster/i.test(s.name)) || sheets.find(s => parseSageDivisionRows(s.rows));
  const sage = sheet && parseSageDivisionRows(sheet.rows, sheet.name);
  return sage ? { kind: 'sage-div70', label: 'Peerless books (Sage) — dumpster division', sage } : null;
}

export function parseUpload(buffer, filename) {
  const sheets = readWorkbook(buffer, filename);
  const recon = parseReconciliation(sheets);
  if (recon) return recon;
  const sage = parseSageDivision(sheets);
  if (sage) return sage;
  for (const { rows } of sheets) {
    const top = rows.slice(0, 6).flat().filter(Boolean).map(String).join(' ');
    const found = parseTonnageLog(rows) || parseTruckLog(rows) || parseQboPnl(rows, top) || parseQboBalance(rows, top) || parseQboCashFlow(rows, top) || parseQboAging(rows, top)
      || parseDocketSales(rows) || parseDocketPayments(rows) || parseDocketExpenses(rows);
    if (found) return found;
  }
  return null;
}
