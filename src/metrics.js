// Turns the imported records into the numbers the dashboard shows.
//
// Revenue here is Docket invoice totals less sales tax, by invoice date. QuickBooks
// is the books of record; when its P&L is available it's shown alongside, so the two
// can be compared.

const r2 = v => Math.round(v * 100) / 100;
const sum = (a, f = x => x) => a.reduce((s, x) => s + (f(x) || 0), 0);
const monthOf = d => String(d).slice(0, 7);
const PEERLESS = /peerless/i;

function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const daysIn = ym => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const revenueOf = inv => inv.total - (inv.tax || 0);

export function computeDashboard(db, today = new Date().toISOString().slice(0, 10)) {
  const invoices = Object.values(db.invoices);
  const payments = Object.values(db.payments);
  const expenses = Object.values(db.expenses);
  const thisMonth = monthOf(today);
  const lastMonth = addMonths(thisMonth, -1);
  const year = today.slice(0, 4);

  // Months we actually have invoices for. A month with no upload is "no data", not $0.
  const invMonths = new Set(invoices.map(i => monthOf(i.date)));
  const payMonths = new Set(payments.map(p => monthOf(p.date)));
  const expMonths = new Set(expenses.map(e => monthOf(e.date)));
  const allMonths = [...new Set([...invMonths, ...payMonths, ...expMonths])].sort();
  const firstMonth = allMonths[0] || thisMonth;
  const months = [];
  for (let m = firstMonth; m <= thisMonth && months.length < 36; m = addMonths(m, 1)) months.push(m);

  const monthly = months.map(m => {
    const inv = invoices.filter(i => monthOf(i.date) === m);
    const pay = payments.filter(p => monthOf(p.date) === m);
    const exp = expenses.filter(e => monthOf(e.date) === m);
    const revenue = invMonths.has(m) ? r2(sum(inv, revenueOf)) : null;
    const spent = expMonths.has(m) ? r2(sum(exp, e => e.amount)) : null;
    return {
      month: m,
      revenue, invoices: invMonths.has(m) ? inv.length : null,
      intercompany: invMonths.has(m) ? r2(sum(inv.filter(i => PEERLESS.test(i.customer)), revenueOf)) : null,
      collected: payMonths.has(m) ? r2(sum(pay, p => p.amount)) : null,
      expenses: spent,
      profit: revenue != null && spent != null ? r2(revenue - spent) : null,
      partial: m === thisMonth,
    };
  });
  const byMonth = Object.fromEntries(monthly.map(x => [x.month, x]));

  // ── A/R from Docket open balances, aged from the invoice date ──
  const open = invoices.filter(i => i.balance > 0.005);
  const bucket = age => age <= 30 ? 'current' : age <= 60 ? 'd31_60' : age <= 90 ? 'd61_90' : 'd90';
  const ar = { total: 0, current: 0, d31_60: 0, d61_90: 0, d90: 0, intercompany: 0, invoices: open.length };
  const arCust = new Map();
  for (const i of open) {
    const age = daysBetween(i.date, today), b = bucket(age);
    ar.total += i.balance; ar[b] += i.balance;
    if (PEERLESS.test(i.customer)) ar.intercompany += i.balance;
    const c = arCust.get(i.customer) || { customer: i.customer, total: 0, current: 0, d31_60: 0, d61_90: 0, d90: 0, invoices: 0, oldest: 0 };
    c.total += i.balance; c[b] += i.balance; c.invoices++; c.oldest = Math.max(c.oldest, age);
    arCust.set(i.customer, c);
  }
  for (const k of ['total', 'current', 'd31_60', 'd61_90', 'd90', 'intercompany']) ar[k] = r2(ar[k]);
  ar.customers = [...arCust.values()].map(c => ({ ...c, total: r2(c.total), current: r2(c.current), d31_60: r2(c.d31_60), d61_90: r2(c.d61_90), d90: r2(c.d90), intercompany: PEERLESS.test(c.customer) }))
    .sort((a, b) => b.total - a.total);
  const last90 = invoices.filter(i => daysBetween(i.date, today) >= 0 && daysBetween(i.date, today) < 90);
  const daily = sum(last90, revenueOf) / 90;
  ar.dso = daily > 0 ? Math.round(ar.total / daily) : null;
  // Docket balances are only as current as the last "Sales by Invoice" export.
  const lastInvUpload = (db.uploads || []).find(u => u.kind === 'docket-invoices');
  ar.balancesAsOf = lastInvUpload ? lastInvUpload.at.slice(0, 10) : null;
  ar.staleDays = lastInvUpload ? daysBetween(ar.balancesAsOf, today) : null;

  // ── Forecast ──
  const complete = monthly.filter(x => !x.partial && x.revenue != null);
  let forecast = null;
  if (complete.length) {
    const recent = complete.slice(-3);
    const base = sum(recent, x => x.revenue) / recent.length;
    const vals = complete.slice(-12).map(x => x.revenue);
    const mean = sum(vals) / vals.length;
    const sd = vals.length > 1 ? Math.sqrt(sum(vals, v => (v - mean) ** 2) / (vals.length - 1)) : 0;
    const spread = Math.max(0.10, mean ? sd / mean : 0.10);
    // Seasonality only once there's a year of history to learn it from.
    const lyAvg = recent.map(x => byMonth[addMonths(x.month, -12)]?.revenue).filter(v => v != null);
    const seasonal = lyAvg.length === recent.length;
    const ly = seasonal ? sum(lyAvg) / lyAvg.length : null;
    const project = m => {
      const prior = byMonth[addMonths(m, -12)]?.revenue;
      return seasonal && prior != null && ly > 0 ? base * (prior / ly) : base;
    };
    const cur = byMonth[thisMonth];
    const day = Number(today.slice(8, 10));
    const pace = cur?.revenue != null && day >= 5 ? (cur.revenue / day) * daysIn(thisMonth) : null;
    const rows = [{ month: thisMonth, expected: r2(pace ?? project(thisMonth)), basis: pace != null ? 'pace so far this month' : 'recent average' , toDate: cur?.revenue ?? null }];
    for (let k = 1; k <= 3; k++) { const m = addMonths(thisMonth, k); rows.push({ month: m, expected: r2(project(m)), basis: seasonal ? 'recent average × last year\'s pattern' : 'recent average' }); }
    for (const x of rows) { x.low = r2(x.expected * (1 - spread)); x.high = r2(x.expected * (1 + spread)); }
    forecast = {
      months: rows, next90: r2(sum(rows.slice(1), x => x.expected)), spreadPct: Math.round(spread * 100), seasonal,
      basedOn: recent.map(x => x.month),
      method: seasonal
        ? `Average of ${recent.length} recent full months, adjusted by the same months last year. Range = ±${Math.round(spread * 100)}% (how much monthly revenue usually varies).`
        : `Average of the last ${recent.length} full month${recent.length === 1 ? '' : 's'} uploaded. Seasonality is added once a year of history is uploaded. Range = ±${Math.round(spread * 100)}%.`,
    };
  }

  // ── Services ──
  const ytd = invoices.filter(i => i.date.startsWith(year));
  const svc = new Map();
  for (const i of ytd) for (const l of i.lines) {
    const s = svc.get(l.category) || { category: l.category, count: 0 };
    s.count += l.qty || 1; svc.set(l.category, s);
  }
  const ticket = new Map();
  for (const i of ytd) {
    const main = (i.lines.find(l => l.category === 'Rental (drop-off)') || i.lines.find(l => l.category === 'Exchange') || i.lines[0])?.category || 'Other';
    const t = ticket.get(main) || { category: main, invoices: 0, revenue: 0 };
    t.invoices++; t.revenue += revenueOf(i); ticket.set(main, t);
  }
  const services = [...svc.values()].sort((a, b) => b.count - a.count)
    .map(s => { const t = ticket.get(s.category); return { ...s, avgTicket: t ? r2(t.revenue / t.invoices) : null }; });

  // ── Customers ──
  const since = addMonths(thisMonth, -11);
  const cust = new Map(), firstSeen = new Map();
  for (const i of invoices) {
    const fs = firstSeen.get(i.customer);
    if (!fs || i.date < fs) firstSeen.set(i.customer, i.date);
    if (monthOf(i.date) < since) continue;
    const c = cust.get(i.customer) || { customer: i.customer, revenue: 0, invoices: 0, last: '' };
    c.revenue += revenueOf(i); c.invoices++; if (i.date > c.last) c.last = i.date;
    cust.set(i.customer, c);
  }
  const custList = [...cust.values()].map(c => ({ ...c, revenue: r2(c.revenue), open: arCust.get(c.customer) ? r2(arCust.get(c.customer).total) : 0, intercompany: PEERLESS.test(c.customer) }))
    .sort((a, b) => b.revenue - a.revenue);
  const totalRev12 = sum(custList, c => c.revenue);
  const newByMonth = {};
  for (const [, d] of firstSeen) newByMonth[monthOf(d)] = (newByMonth[monthOf(d)] || 0) + 1;
  const repeat = custList.filter(c => c.invoices > 1).length;

  // ── Payments & expenses ──
  const pay90 = payments.filter(p => daysBetween(p.date, today) < 90 && daysBetween(p.date, today) >= 0);
  const methods = new Map();
  for (const p of pay90) {
    const m = methods.get(p.method) || { method: p.method, count: 0, amount: 0, fees: 0 };
    m.count++; m.amount += p.amount; m.fees += p.processingFee || 0; methods.set(p.method, m);
  }
  const expCats = new Map();
  for (const e of expenses.filter(e => e.date.startsWith(year))) {
    const c = expCats.get(e.category) || { category: e.category, amount: 0, count: 0 };
    c.amount += e.amount; c.count++; expCats.set(e.category, c);
  }

  // ── Headline numbers ──
  const mtd = byMonth[thisMonth] || {}, lm = byMonth[lastMonth] || {};
  const ytdRevenue = invMonths.size ? r2(sum(ytd, revenueOf)) : null;
  const kpis = {
    revenueMTD: mtd.revenue ?? null, revenueLastMonth: lm.revenue ?? null, revenueYTD: ytdRevenue,
    ytdMonthsWithData: [...invMonths].filter(m => m.startsWith(year)).length,
    collectedMTD: mtd.collected ?? null, expensesMTD: mtd.expenses ?? null,
    avgTicket90: last90.length ? r2(sum(last90, revenueOf) / last90.length) : null,
    invoicesMTD: mtd.invoices ?? null,
    arTotal: ar.total, arOver30: r2(ar.d31_60 + ar.d61_90 + ar.d90), dso: ar.dso,
    forecastNext90: forecast?.next90 ?? null,
    intercompanyShare12: totalRev12 ? Math.round(sum(custList.filter(c => c.intercompany), c => c.revenue) / totalRev12 * 100) : null,
  };

  return {
    today, kpis, monthly, forecast, ar,
    services,
    customers: { top: custList.slice(0, 15), count12: custList.length, repeat, newByMonth, totalRevenue12: r2(totalRev12) },
    payments: [...methods.values()].map(m => ({ ...m, amount: r2(m.amount), fees: r2(m.fees) })).sort((a, b) => b.amount - a.amount),
    expensesByCategory: [...expCats.values()].map(c => ({ ...c, amount: r2(c.amount) })).sort((a, b) => b.amount - a.amount),
    coverage: {
      invoiceMonths: [...invMonths].sort(), paymentMonths: [...payMonths].sort(), expenseMonths: [...expMonths].sort(),
      missingInvoiceMonths: months.filter(m => !invMonths.has(m)),
    },
    books: db.qboLive?.pnl ? { ...db.qboLive.pnl, source: 'live', updatedAt: db.qboLive.updatedAt } : db.qboPnl,
    booksBalance: db.qboLive?.balance ? { ...db.qboLive.balance, source: 'live', updatedAt: db.qboLive.updatedAt } : db.qboBalance,
    booksCashFlow: db.qboLive?.cashflow ? { ...db.qboLive.cashflow, source: 'live', updatedAt: db.qboLive.updatedAt } : db.qboCashFlow,
    booksAging: db.qboLive?.aging ? { ...db.qboLive.aging, source: 'live', updatedAt: db.qboLive.updatedAt } : db.qboAging,
    uploads: db.uploads.slice(0, 20),
  };
}
