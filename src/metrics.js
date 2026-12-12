// Turns the imported records into the numbers the dashboard shows.
//
// Revenue here is Docket invoice totals less sales tax, by invoice date. QuickBooks
// is the books of record; when its P&L is available it's shown alongside, so the two
// can be compared.

import * as BM from './benchmarks.js';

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

  const costs = operatingCosts(Object.values(db.invoices), db.qboLive?.pnl || db.qboPnl, today);
  const trucks = truckTracker(Object.values(db.truckLog || {}), Object.values(db.invoices), costs, today);
  const tonnage = tonnageTracker(Object.values(db.invoices), Object.values(db.tonnage || {}), rates(db.settings), costs, trucks);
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
    industry: industryCompare(Object.values(db.invoices)),
    costs, tonnage, trucks,
    uploads: db.uploads.slice(0, 20),
  };
}

// ── Industry comparison ──────────────────────────────────────────────
// Mid-Illinois figures shaped like the benchmark report's, from Docket invoices.
// Invoices say what was done (drop-off, exchange, overweight) and the size, but not how
// long a dumpster stayed out or how the order came in, so those comparisons are left out.

// Customer type from the name. Docket has no customer-type field, so this reads business
// words in the name; anyone without one counts as residential, which overstates residential
// a little (sole-proprietor contractors billed under a person's name).
const BROKER = /dumpster|disposal|waste|junk|haul/i;
const CONTRACTOR = /roof|construct|contract|build|remodel|restor|renovat|handyman|painting|plumbing|electric|landscap|excavat|demoli|homes?\b|siding|gutter|concrete|flooring|carpentry|hvac|heating|cooling|cabinet|drywall|masonry|exteriors?|interiors?/i;
const COMMERCIAL = /\b(llc|inc|corp|co|company|ltd)\b\.?|industr|services?\b|realty|real estate|propert|management|apartments?|suite|church|school|city of|village of|county|bank|hotel|motel|restaurant|clinic|hospital|association|partners|group|enterprises?|commercial|place\b/i;
export function customerType(name) {
  const n = String(name || '');
  if (PEERLESS.test(n)) return 'peerless';
  if (BROKER.test(n)) return 'broker';
  if (CONTRACTOR.test(n)) return 'contractor';
  if (COMMERCIAL.test(n)) return 'commercial';
  return 'residential';
}

const sizeOf = item => { const m = String(item).toLowerCase().match(/(\d+)\s*(yard|yd)/); return m ? Number(m[1]) : null; };
const ADDON_OF = l => {
  if (l.category === 'Overweight') return 'overweight';
  if (l.category === 'Fuel fee') return 'fuel';
  if (/extension|extra day|additional day/i.test(l.item)) return 'extension';
  if (/trip|dry run/i.test(l.item)) return 'trip';
  if (/relocat|reposition|move/i.test(l.item)) return 'relocation';
  return null;
};
const quantile = (sorted, q) => { if (!sorted.length) return null; const i = (sorted.length - 1) * q, lo = Math.floor(i); return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (i - lo); };
function weekdaysBetween(a, b) {
  let n = 0; const d = new Date(a + 'T12:00:00Z'), end = new Date(b + 'T12:00:00Z');
  for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w > 0 && w < 6) n++; }
  return n;
}

// Mid-Illinois runs one driver and one truck (confirmed by Andrew, 2026-12-11).
const DRIVERS = 1;

export function industryCompare(invoices) {
  const inv = invoices.filter(i => i.total > 0);
  if (!inv.length) return null;
  const dates = inv.map(i => i.date).sort();
  const from = dates[0], to = dates.at(-1);
  const isRental = i => i.lines.some(l => l.category === 'Rental (drop-off)');
  const isExchange = i => i.lines.some(l => l.category === 'Exchange');

  // Dumpster sizes: drop-offs and exchanges that name a size.
  const sizes = {};
  let sized = 0;
  for (const i of inv) for (const l of i.lines) {
    if (l.category !== 'Rental (drop-off)' && l.category !== 'Exchange') continue;
    const s = sizeOf(l.item); if (!s) continue;
    sizes[s] = (sizes[s] || 0) + 1; sized++;
  }
  const sizeMix = Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, r2(v / sized * 100)]));

  // Price per rental: invoices for one drop-off of one size, with nothing else on them but
  // fuel or convenience fees (overweight or extra days would inflate the price). Peerless is
  // left out: intercompany billing isn't market pricing.
  const pricesBySize = {};
  for (const i of inv) {
    if (PEERLESS.test(i.customer)) continue;
    const drops = i.lines.filter(l => l.category === 'Rental (drop-off)');
    if (drops.length !== 1 || i.lines.some(l => !['Rental (drop-off)', 'Fuel fee', 'Convenience fee'].includes(l.category))) continue;
    const s = sizeOf(drops[0].item); if (!s) continue;
    (pricesBySize[s] = pricesBySize[s] || []).push(i.total);
  }
  const pricing = Object.entries(pricesBySize).filter(([, v]) => v.length >= 5).map(([size, v]) => {
    const s = v.sort((a, b) => a - b);
    return { size: Number(size), count: s.length, median: r2(quantile(s, 0.5)), p25: r2(quantile(s, 0.25)), p75: r2(quantile(s, 0.75)),
      midwest: BM.PRICES.midwest[size] || null, national: BM.PRICES.national[size] || null };
  }).sort((a, b) => a.size - b.size);

  // Customer mix, by rentals (the report's measure) and by revenue.
  const mix = {}, tot = { rentals: 0, revenue: 0 };
  for (const i of inv) {
    const t = customerType(i.customer);
    const m = mix[t] = mix[t] || { rentals: 0, revenue: 0, customers: new Set() };
    const n = i.lines.filter(l => l.category === 'Rental (drop-off)' || l.category === 'Exchange').length;
    m.rentals += n; tot.rentals += n; m.revenue += i.total; tot.revenue += i.total; m.customers.add(i.customer);
  }
  const customerMix = Object.fromEntries(Object.entries(mix).map(([k, m]) => [k, {
    rentalsPct: tot.rentals ? r2(m.rentals / tot.rentals * 100) : 0, revenuePct: r2(m.revenue / tot.revenue * 100),
    customers: m.customers.size, examples: [...m.customers].slice(0, 6),
  }]));

  // Add-on fees: how often each is charged (the invoices don't split a mixed invoice's total
  // by line, so this is a count of charges, not dollars), and how often a rental draws an
  // overweight charge.
  const addonCounts = { overweight: 0, fuel: 0, extension: 0, trip: 0, relocation: 0 };
  let addonOnlyOverweight = 0, overweightInvoices = 0;
  for (const i of inv) {
    let ow = false;
    for (const l of i.lines) { const a = ADDON_OF(l); if (a) addonCounts[a] += l.qty || 1; if (a === 'overweight') ow = true; }
    if (ow) { overweightInvoices++; if (i.lines.every(l => l.category === 'Overweight')) addonOnlyOverweight += i.total; }
  }
  const rentals = inv.filter(isRental).length, exchanges = inv.filter(isExchange).length;
  const overweightCharged = inv.filter(i => i.lines.some(l => l.category === 'Overweight') && i.lines.every(l => l.category === 'Overweight'));
  const owSorted = overweightCharged.map(i => i.total).sort((a, b) => a - b);

  // Driver work: each drop-off is later picked up, so tasks ≈ drop-offs × 2 + exchanges.
  // Pick-ups aren't invoiced, so they're estimated. Per weekday in the period.
  const weekdays = weekdaysBetween(from, to);
  const tasks = rentals * 2 + exchanges;

  return {
    from, to, invoices: inv.length, rentals, exchanges,
    sizeMix, sizedRentals: sized,
    pricing,
    customerMix, mixBasis: tot.rentals,
    addons: { counts: addonCounts, overweightInvoices, overweightPerRental: rentals ? r2(overweightInvoices / rentals * 100) : null,
      overweightMedian: owSorted.length ? r2(quantile(owSorted, 0.5)) : null, overweightOnlyRevenue: r2(addonOnlyOverweight) },
    tasks: { total: tasks, weekdays, perWeekday: weekdays ? r2(tasks / weekdays) : null, drivers: DRIVERS,
      perDriver: weekdays ? r2(tasks / weekdays / DRIVERS) : null,
      dropOffs: rentals, exchanges, pickUpsEstimated: rentals },
    bench: { source: BM.SOURCE, customerMix: BM.CUSTOMER_MIX, sizeMix: BM.SIZE_MIX, rentalDays: BM.RENTAL_DAYS, addons: BM.ADDONS,
      tasksPerDriverDay: BM.TASKS_PER_DRIVER_DAY, onlineBooking: BM.ONLINE_BOOKING_PCT },
  };
}

// ── Operating costs: landfill (tonnage) and truck ────────────────────
// Costs come from the QuickBooks P&L by account; activity (drop-offs, exchanges, overweight
// charges) from Docket invoices. QuickBooks only records the dollars paid to Waste Management
// and Republic, not tons, so cost per ton needs the haulers' ticket detail.
const DISPOSAL_ACCT = /waste disposal|landfill|tipping|dump fee|disposal/i;
const TRUCK_ACCT = /vehicle|truck|fuel|\bgas\b|diesel|tires?|auto\b/i;
// Jan–Sep 2026 went into QuickBooks as one opening entry dated Sep 30, so months before
// October can't be split. Per-unit averages use complete months from here on.
const BOOKS_CLEAN_FROM = '2026-10';

export function operatingCosts(invoices, pnl, today) {
  if (!pnl?.accounts) return null;
  const pick = re => pnl.accounts.filter(a => (a.section === 'cogs' || a.section === 'expenses') && re.test(a.account));
  const disposalAccts = pick(DISPOSAL_ACCT), truckAccts = pick(TRUCK_ACCT);
  const sumAt = (accts, m) => accts.reduce((t, a) => t + (a.values[m] || 0), 0);
  const thisMonth = today.slice(0, 7);

  const act = {};
  for (const i of invoices) {
    if (!(i.total > 0)) continue;
    const m = i.date.slice(0, 7), a = act[m] = act[m] || { dropOffs: 0, exchanges: 0, overweight: 0, overweightBilled: 0, revenue: 0 };
    if (i.lines.some(l => l.category === 'Rental (drop-off)')) a.dropOffs++;
    if (i.lines.some(l => l.category === 'Exchange')) a.exchanges++;
    if (i.lines.some(l => l.category === 'Overweight')) {
      a.overweight++;
      if (i.lines.every(l => l.category === 'Overweight')) a.overweightBilled += i.total;
    }
    a.revenue += i.total;
  }
  const months = [...new Set([...Object.keys(act), ...pnl.months.filter(m => sumAt(disposalAccts, m) || sumAt(truckAccts, m))])].sort();
  const rows = months.map(m => {
    const a = act[m] || { dropOffs: 0, exchanges: 0, overweight: 0, overweightBilled: 0, revenue: 0 };
    const disposal = r2(sumAt(disposalAccts, m)), truck = r2(sumAt(truckAccts, m));
    const hauls = a.dropOffs + a.exchanges;          // each one is a full can going to the landfill
    const tasks = a.dropOffs * 2 + a.exchanges;      // pick-ups aren't invoiced: one per drop-off
    const clean = m >= BOOKS_CLEAN_FROM, complete = m < thisMonth;
    return { month: m, ...a, revenue: r2(a.revenue), overweightBilled: r2(a.overweightBilled), hauls, tasks, disposal, truck,
      disposalPerHaul: clean && complete && hauls ? r2(disposal / hauls) : null, truckPerTask: clean && complete && tasks ? r2(truck / tasks) : null,
      lumped: !clean, partial: !complete };
  });
  const avgRows = rows.filter(r => !r.lumped && !r.partial);
  const tot = k => avgRows.reduce((t, r) => t + r[k], 0);
  const avg = avgRows.length ? {
    months: avgRows.map(r => r.month),
    disposalPerHaul: tot('hauls') ? r2(tot('disposal') / tot('hauls')) : null,
    disposalPctRevenue: tot('revenue') ? r2(tot('disposal') / tot('revenue') * 100) : null,
    truckPerTask: tot('tasks') ? r2(tot('truck') / tot('tasks')) : null,
    truckPerMonth: r2(tot('truck') / avgRows.length),
    disposalPerMonth: r2(tot('disposal') / avgRows.length),
    overweightPerHaul: tot('hauls') ? r2(tot('overweight') / tot('hauls') * 100) : null,
  } : null;
  const byAccount = accts => accts.map(a => ({ account: a.account, total: r2(Object.values(a.values).reduce((t, v) => t + v, 0)) }));
  return { rows, avg, cleanFrom: BOOKS_CLEAN_FROM, disposalAccounts: byAccount(disposalAccts), truckAccounts: byAccount(truckAccts),
    source: pnl.source || 'upload' };
}

// ── Tonnage per customer ─────────────────────────────────────────────
// What each customer's dumps cost us at the landfill against what they paid. Neither Docket
// nor QuickBooks records weight, so tons come from two places:
//  · dump tickets logged on the dashboard (actual), and
//  · for hauls with no ticket, an estimate: an overweight fee means allowance + fee ÷ rate
//    tons; a haul without one is counted at the allowance, the most it can weigh unbilled.
export function rates(settings = {}) {
  return { landfillPerTon: settings.landfillPerTon ?? 76.55, overweightPerTon: settings.overweightPerTon ?? 85,
    allowance15: settings.allowance15 ?? 2, allowance20: settings.allowance20 ?? 3 };
}
const allowanceFor = (R, size) => (size && size >= 20 ? R.allowance20 : R.allowance15);
const custKey = n => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

// Rates seen on past overweight invoices besides the base fee: $85 plus a card fee ($87.39),
// and $95.68 on a run of invoices in Aug–Sep 2026. Used only to match invoices to tickets.
const PAST_OW_RATES = [87.39, 95.68];

// Match overweight invoices to landfill tickets by weight: an invoice for fee F over an
// allowance A means a ticket of A + F ÷ rate tons, dumped in the 3 weeks before the invoice.
function matchTickets(tickets, inv, R) {
  const open = tickets.filter(t => !t.customer).sort((a, b) => a.date.localeCompare(b.date));
  const used = new Set(), matches = new Map();
  const ows = inv.filter(i => i.lines.some(l => l.category === 'Overweight') && i.lines.every(l => l.category === 'Overweight' || l.category === 'Pick-up'))
    .sort((a, b) => a.date.localeCompare(b.date));
  const rates = [R.overweightPerTon, ...PAST_OW_RATES];
  for (const i of ows) {
    const fee = i.subtotal || i.total, from = addDays(i.date, -21), to = addDays(i.date, 1);
    const size = i.lines.map(l => sizeOf(l.item)).find(Boolean);
    const allows = size ? [allowanceFor(R, size)] : [R.allowance15, R.allowance20];
    let best = null;
    for (const rate of rates) for (const allow of allows) {
      const want = allow + fee / rate;
      for (const t of open) {
        if (used.has(t.key) || t.date < from || t.date > to || Math.abs(t.tons - want) > 0.03) continue;
        const score = Math.abs(t.tons - want) * 10 + (rate === R.overweightPerTon ? 0 : 0.05) + daysBetween(t.date, i.date) / 100;
        if (!best || score < best.score) best = { t, score, allow, rate };
      }
    }
    if (best) { used.add(best.t.key); matches.set(best.t.key, { customer: i.customer, invoice: i.number, allowance: best.allow, fee, rate: best.rate }); i._matched = true; }
  }
  return matches;
}

export function tonnageTracker(invoices, tickets, R, costs, trucks) {
  const inv = invoices.filter(i => i.total > 0 || i.lines.some(l => l.category === 'Overweight')).map(i => ({ ...i }));
  if (!inv.length) return null;
  const truckPerTask = trucks?.perTask ?? costs?.avg?.truckPerTask ?? null;
  const truckBasis = trucks?.perTask != null ? 'truck log' : costs?.avg?.truckPerTask != null ? 'QuickBooks vehicle accounts' : null;
  const matches = matchTickets(tickets, inv, R);
  const tix = tickets.map(t => matches.has(t.key) ? { ...t, customer: matches.get(t.key).customer, matched: matches.get(t.key) } : t);
  const ticketMonths = [...new Set(tix.map(t => t.date.slice(0, 7)))].sort();
  const lastTicket = tix.map(t => t.date).sort().at(-1) || null;

  const C = new Map();
  const get = name => {
    const k = custKey(name);
    if (!C.has(k)) C.set(k, { customer: name, peerless: PEERLESS.test(name), hauls: 0, dropOffs: 0, exchanges: 0, sizes: {}, revenue: 0,
      owEvents: 0, owBilled: 0, owUnpriced: 0, owEst: [], owDates: [], tickets: [] });
    return C.get(k);
  };
  for (const i of inv) {
    const c = get(i.customer);
    c.revenue += i.total;
    for (const l of i.lines) {
      if (l.category !== 'Rental (drop-off)' && l.category !== 'Exchange') continue;
      const n = l.qty > 0 && l.qty < 20 ? l.qty : 1, sz = sizeOf(l.item) || 15;
      c.hauls += n; c.sizes[sz] = (c.sizes[sz] || 0) + n;
      if (l.category === 'Exchange') c.exchanges += n; else c.dropOffs += n;
    }
  }
  for (const c of C.values()) c.mainSize = Number(Object.entries(c.sizes).sort((a, b) => b[1] - a[1])[0]?.[0]) || 15;
  for (const i of inv) {
    if (!i.lines.some(l => l.category === 'Overweight')) continue;
    const c = get(i.customer), sz = i.lines.map(l => sizeOf(l.item)).find(Boolean) || c.mainSize;
    c.owEvents++; c.owDates.push(i.date);
    const feeKnown = i.lines.every(l => l.category === 'Overweight' || l.category === 'Pick-up');
    const fee = feeKnown ? (i.subtotal || i.total) : 0;
    if (feeKnown) c.owBilled += fee; else c.owUnpriced++;
    if (!i._matched) c.owEst.push(allowanceFor(R, sz) + fee / R.overweightPerTon);  // matched ones have a real ticket
  }

  // Weight of a haul with no ticket and no overweight charge. With landfill tickets: the average
  // ticket that no overweight invoice explains. Without: worked out from the landfill bills.
  const unmatched = tix.filter(t => !t.customer);
  let plainTons = null, plainBasis = null, calib = null;
  if (unmatched.length >= 20) {
    plainTons = unmatched.reduce((t, x) => t + x.tons, 0) / unmatched.length;
    plainBasis = 'tickets';
  } else if (costs?.avg) {
    const ms = new Set(costs.avg.months);
    let owTons = 0, owHauls = 0, hauls = 0;
    for (const i of inv) {
      if (!ms.has(i.date.slice(0, 7))) continue;
      const ow = i.lines.some(l => l.category === 'Overweight'), feeKnown = ow && i.lines.every(l => l.category === 'Overweight' || l.category === 'Pick-up');
      if (ow) { owHauls++; owTons += allowanceFor(R, i.lines.map(l => sizeOf(l.item)).find(Boolean) || 15) + (feeKnown ? (i.subtotal || i.total) / R.overweightPerTon : 0); }
      for (const l of i.lines) if (l.category === 'Rental (drop-off)' || l.category === 'Exchange') hauls++;
    }
    const paid = costs.rows.filter(r => ms.has(r.month)).reduce((t, r) => t + r.disposal, 0);
    const plain = Math.max(0, hauls - owHauls);
    plainTons = plain ? Math.max(0, paid / R.landfillPerTon - owTons) / plain : R.allowance15;
    plainBasis = 'bills';
    calib = { months: costs.avg.months, landfillPaid: r2(paid), tonsPaid: r2(paid / R.landfillPerTon), owHauls, owTons: r2(owTons), plainHauls: plain };
  } else { plainTons = R.allowance15; plainBasis = 'allowance'; }

  // Logged tickets per customer (typed in, or matched by weight).
  const flagged = [];
  for (const t of tix) {
    if (!t.customer) continue;
    const c = get(t.customer), allow = t.matched ? t.matched.allowance : allowanceFor(R, t.size || c.mainSize);
    const owed = Math.max(0, t.tons - allow) * R.overweightPerTon;
    const billed = !!t.matched || c.owDates.some(d => d >= addDays(t.date, -3) && d <= addDays(t.date, 30));
    const row = { ...t, allowance: allow, owed: r2(owed), billed, landfill: r2(t.tons * R.landfillPerTon) };
    c.tickets.push(row);
    if (owed > 0 && !billed) flagged.push({ ...row, customer: c.customer });
  }
  const customers = [...C.values()].filter(c => c.hauls || c.tickets.length).map(c => {
    const logged = c.tickets.length, loggedTons = c.tickets.reduce((t, x) => t + x.tons, 0);
    const owLeft = c.owEst.slice(0, Math.max(0, c.hauls - logged));
    const plainLeft = Math.max(0, c.hauls - logged - owLeft.length);
    const tons = loggedTons + owLeft.reduce((t, v) => t + v, 0) + plainLeft * plainTons;
    const landfill = tons * R.landfillPerTon;
    const tasks = c.dropOffs * 2 + c.exchanges;
    const truck = truckPerTask != null ? tasks * truckPerTask : 0;
    const margin = c.revenue - landfill - truck;
    const unbilled = c.tickets.filter(x => x.owed > 0 && !x.billed).reduce((t, x) => t + x.owed, 0);
    return { customer: c.customer, peerless: c.peerless, hauls: c.hauls, mainSize: c.mainSize, revenue: r2(c.revenue),
      tons: r2(tons), tonsPerHaul: c.hauls ? r2(tons / c.hauls) : null, loggedTickets: logged, loggedTons: r2(loggedTons),
      tonsBasis: !logged ? 'estimated' : logged >= c.hauls ? 'tickets' : 'mixed',
      landfill: r2(landfill), truck: r2(truck), margin: r2(margin), marginPerHaul: c.hauls ? r2(margin / c.hauls) : null,
      revenuePerHaul: c.hauls ? r2(c.revenue / c.hauls) : null,
      owEvents: c.owEvents, owBilled: r2(c.owBilled), owUnpriced: c.owUnpriced, unbilled: r2(unbilled) };
  }).sort((a, b) => (a.marginPerHaul ?? 1e9) - (b.marginPerHaul ?? 1e9));

  // What the landfill tickets say, month by month: loads and tons against Docket hauls and
  // overweight invoices. Heavy loads (over the 15-yard allowance) with no overweight invoice
  // are lost fees, whoever the customer was.
  let landfill = null;
  if (tix.length) {
    const lastInv = inv.map(i => i.date).sort().at(-1);
    const settled = addDays(lastInv, -14);   // overweight is billed after the dump: give it two weeks
    const months = ticketMonths.map(m => {
      const mt = tix.filter(t => t.date.slice(0, 7) === m);
      const heavy = mt.filter(t => t.tons > R.allowance15);
      const owInv = inv.filter(i => i.date.slice(0, 7) === m && i.lines.some(l => l.category === 'Overweight')).length;
      const hauls = inv.filter(i => i.date.slice(0, 7) === m).reduce((t, i) => t + i.lines.filter(l => l.category === 'Rental (drop-off)' || l.category === 'Exchange').length, 0);
      const tons = mt.reduce((t, x) => t + x.tons, 0);
      const paid = costs?.rows?.find(r => r.month === m && !r.lumped)?.disposal ?? null;
      return { month: m, loads: mt.length, tons: r2(tons), avgTons: r2(tons / mt.length), maxTons: Math.max(...mt.map(t => t.tons)),
        heavy: heavy.length, heavyMatched: heavy.filter(t => t.matched).length, owInvoices: owInv, hauls,
        cost: r2(tons * R.landfillPerTon), paid, partial: m === lastTicket.slice(0, 7) || mt.some(t => t.date > settled) };
    });
    const full = months.filter(m => !m.partial);
    const heavyUnbilled = tix.filter(t => !t.customer && t.tons > R.allowance15 && t.date <= settled);
    const gapLoads = full.reduce((t, m) => t + Math.max(0, m.heavy - m.owInvoices), 0);
    const avgExcess = heavyUnbilled.length ? heavyUnbilled.reduce((t, x) => t + (x.tons - R.allowance15), 0) / heavyUnbilled.length : 0;
    // Cost per ton actually paid: QuickBooks landfill payments ÷ ticket tons, in months the tickets cover in full.
    const paidMonths = months.filter(m => m.paid != null && m.paid > 0 && m.month < lastTicket.slice(0, 7));
    const paidTot = paidMonths.reduce((t, m) => t + m.paid, 0), paidTons = paidMonths.reduce((t, m) => t + m.tons, 0);
    landfill = { months, from: tix.map(t => t.date).sort()[0], to: lastTicket, loads: tix.length, tons: r2(tix.reduce((t, x) => t + x.tons, 0)),
      matched: matches.size, owInvoicesPriced: inv.filter(i => i.lines.some(l => l.category === 'Overweight') && i.lines.every(l => l.category === 'Overweight' || l.category === 'Pick-up') && i.date >= (tix.map(t => t.date).sort()[0])).length,
      heavyLoads: full.reduce((t, m) => t + m.heavy, 0), owInvoices: full.reduce((t, m) => t + m.owInvoices, 0), fullMonths: full.map(m => m.month),
      gapLoads, avgExcess: r2(avgExcess), gapValue: r2(gapLoads * avgExcess * R.overweightPerTon),
      over20: heavyUnbilled.filter(t => t.tons > R.allowance20 && full.some(m => m.month === t.date.slice(0, 7))).length,
      biggest: heavyUnbilled.sort((a, b) => b.tons - a.tons).slice(0, 15).map(t => ({ date: t.date, ticket: t.ticket, tons: t.tons, vehicle: t.vehicle, excess: r2(t.tons - R.allowance15), fee: r2((t.tons - R.allowance15) * R.overweightPerTon) })),
      effectivePerTon: paidTons ? r2(paidTot / paidTons) : null, effectiveMonths: paidMonths.map(m => m.month), effectivePaid: r2(paidTot), effectiveTons: r2(paidTons),
      plainTons: r2(plainTons) };
  }
  const all = customers.reduce((t, c) => ({ revenue: t.revenue + c.revenue, landfill: t.landfill + c.landfill, truck: t.truck + c.truck, tons: t.tons + c.tons, hauls: t.hauls + c.hauls }), { revenue: 0, landfill: 0, truck: 0, tons: 0, hauls: 0 });
  return { rates: R, includedCost: { 15: r2(R.allowance15 * R.landfillPerTon), 20: r2(R.allowance20 * R.landfillPerTon) },
    overweightMarginPerTon: r2(R.overweightPerTon - R.landfillPerTon), truckPerTask: truckPerTask != null ? r2(truckPerTask) : null, truckBasis,
    plainTons: r2(plainTons), plainBasis, calib, landfill,
    customers, flagged: flagged.sort((a, b) => b.owed - a.owed),
    totals: { ...Object.fromEntries(Object.entries(all).map(([k, v]) => [k, r2(v)])), losing: customers.filter(c => c.margin < 0).length,
      tickets: tix.filter(t => t.customer).length, allTickets: tix.length, unbilled: r2(flagged.reduce((t, x) => t + x.owed, 0)) },
    recentTickets: [...tix].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 25).map(t => ({ ...t, matched: !!t.matched })) };
}

// ── Cost per truck ───────────────────────────────────────────────────
// From the truck log: fuel fills (gallons, odometer), maintenance and repairs, and fixed
// bills (insurance, registration, loan payments). Miles come from odometer readings.
const VARIABLE = ['Fuel', 'Maintenance', 'Repair', 'Tires'];
export function truckTracker(entries, invoices, costs, today) {
  const qboVehicle = costs?.avg ? { perMonth: costs.avg.truckPerMonth, perTask: costs.avg.truckPerTask, months: costs.avg.months } : null;
  if (!entries.length) return { trucks: [], perTask: null, qboVehicle, recent: [] };
  const tasksByMonth = {};
  for (const i of invoices) {
    if (!(i.total > 0)) continue;
    const m = i.date.slice(0, 7);
    if (i.lines.some(l => l.category === 'Rental (drop-off)')) tasksByMonth[m] = (tasksByMonth[m] || 0) + 2;
    if (i.lines.some(l => l.category === 'Exchange')) tasksByMonth[m] = (tasksByMonth[m] || 0) + 1;
  }
  const byTruck = new Map();
  for (const e of entries) { if (!byTruck.has(e.truck)) byTruck.set(e.truck, []); byTruck.get(e.truck).push(e); }
  const thisMonth = today.slice(0, 7);
  const trucks = [...byTruck.entries()].map(([truck, list]) => {
    list.sort((a, b) => a.date.localeCompare(b.date) || (a.odometer || 0) - (b.odometer || 0));
    const odos = list.filter(e => e.odometer).map(e => ({ date: e.date, odo: e.odometer }));
    const miles = odos.length > 1 ? odos.at(-1).odo - odos[0].odo : null;
    const byType = {};
    for (const e of list) byType[e.type] = r2((byType[e.type] || 0) + e.amount);
    const fills = list.filter(e => e.type === 'Fuel');
    const gallons = fills.reduce((t, e) => t + (e.gallons || 0), 0), fuelCost = fills.reduce((t, e) => t + e.amount, 0);
    const fillsOdo = fills.filter(e => e.odometer && e.gallons);
    // MPG: miles between the first and last fill over the gallons bought after the first.
    const mpg = fillsOdo.length > 1 ? (fillsOdo.at(-1).odometer - fillsOdo[0].odometer) / fillsOdo.slice(1).reduce((t, e) => t + e.gallons, 0) : null;
    const variable = VARIABLE.reduce((t, k) => t + (byType[k] || 0), 0);
    const total = Object.values(byType).reduce((t, v) => t + v, 0);
    const months = {};
    for (const e of list) {
      const m = e.date.slice(0, 7), M = months[m] = months[m] || { month: m, total: 0, fuel: 0, maintenance: 0, fixed: 0, gallons: 0, maxOdo: null };
      M.total += e.amount; M.gallons += e.gallons || 0;
      if (e.type === 'Fuel') M.fuel += e.amount; else if (VARIABLE.includes(e.type)) M.maintenance += e.amount; else M.fixed += e.amount;
      if (e.odometer) M.maxOdo = Math.max(M.maxOdo || 0, e.odometer);
    }
    const mlist = Object.values(months).sort((a, b) => a.month.localeCompare(b.month));
    let prev = odos[0]?.odo ?? null;
    for (const M of mlist) { M.miles = M.maxOdo && prev != null ? Math.max(0, M.maxOdo - prev) : null; if (M.maxOdo) prev = M.maxOdo;
      M.tasks = tasksByMonth[M.month] || 0; M.perMile = M.miles ? r2(M.total / M.miles) : null; M.partial = M.month >= thisMonth;
      for (const k of ['total', 'fuel', 'maintenance', 'fixed', 'gallons']) M[k] = r2(M[k]); }
    const lastOil = [...list].reverse().find(e => /oil/i.test(e.note) || /oil/i.test(e.vendor));
    const current = odos.at(-1)?.odo ?? null;
    const spanMonths = mlist.length;
    return { truck, entries: list.length, from: list[0].date, to: list.at(-1).date, currentOdometer: current, miles,
      gallons: r2(gallons), fuelCost: r2(fuelCost), pricePerGallon: gallons ? r2(fuelCost / gallons) : null, mpg: mpg ? r2(mpg) : null,
      byType, variable: r2(variable), total: r2(total),
      perMile: miles ? r2(total / miles) : null, variablePerMile: miles ? r2(variable / miles) : null, fuelPerMile: miles ? r2(fuelCost / miles) : null,
      perMonth: spanMonths ? r2(total / spanMonths) : null, months: mlist,
      oilChange: lastOil ? { date: lastOil.date, odometer: lastOil.odometer, milesSince: lastOil.odometer && current ? current - lastOil.odometer : null } : null };
  });
  // Truck cost per driver task across the fleet, over complete months that have log entries.
  const mset = new Set(trucks.flatMap(t => t.months.filter(m => !m.partial).map(m => m.month)));
  const cost = trucks.reduce((t, tr) => t + tr.months.filter(m => mset.has(m.month)).reduce((s, m) => s + m.total, 0), 0);
  const tasks = [...mset].reduce((t, m) => t + (tasksByMonth[m] || 0), 0);
  return { trucks, perTask: tasks && cost ? r2(cost / tasks) : null, perTaskMonths: [...mset].sort(), qboVehicle,
    recent: [...entries].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 25) };
}
