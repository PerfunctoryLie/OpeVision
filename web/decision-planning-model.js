import {weeklySales, forecastWeekly} from './sales-planning.js';

const DAY = 86400000;
const HK = 8 * 3600000;
export const isoDay = day => new Date(day * DAY).toISOString().slice(0, 10);
export const calendarDay = instant => Math.floor((instant + HK) / DAY);
const parseDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
  ? Date.parse(value + 'T00:00:00Z') / DAY : NaN;
const monday = day => day - ((day + 3) % 7 + 7) % 7;
const sum = values => values.reduce((a, b) => a + b, 0);
export const pairKey = (sku, warehouse) => JSON.stringify([sku, warehouse]);
export const defaultPolicy = Object.freeze({lead: 7, review: 7, moq: 1, pack: 1, safety: 0, z: 1.65, mode: 'automatic'});

export function demandStats(values) {
  const mean = values.length ? sum(values) / values.length : null;
  const sigma = values.length >= 2
    ? Math.sqrt(sum(values.map(v => (v - mean) ** 2)) / (values.length - 1)) : null;
  const nonzero = values.filter(v => v > 0).length;
  return {mean, sigma, cv: mean > 0 && sigma !== null ? sigma / mean : null, nonzero,
    usable: values.length >= 4 && nonzero >= Math.ceil(values.length / 2)};
}

export function procurementQuantity(gap, moq, pack) {
  return gap > 0 ? Math.ceil(Math.max(moq, gap) / pack) * pack : 0;
}

export function segmentSkus(products, orders, now) {
  // A common observation window preserves zero-demand products and makes volume comparable.
  const first = orders.reduce((min, order) => {
    const stamp = Date.parse(order.created_at);
    return Number.isFinite(stamp) && stamp <= now ? Math.min(min, monday(calendarDay(stamp))) : min;
  }, Infinity);
  const end = monday(calendarDay(now)), start = Math.max(end - 12 * 7, first);
  const weeks = Math.max(0, (end - start) / 7);
  const seriesBySku = new Map(products.map(product => [product.sku, Array(weeks || 0).fill(0)]));
  for (const order of orders) {
    const offset = (monday(calendarDay(Date.parse(order.created_at))) - start) / 7;
    const series = seriesBySku.get(order.sku);
    if (series && offset >= 0 && offset < weeks) series[offset] += Number(order.qty);
  }
  const rows = [...seriesBySku].map(([sku, series]) => ({sku, weeks, units: sum(series), ...demandStats(series)}));
  const cvs = rows.map(r => r.cv).filter(v => v !== null).sort((a, b) => a - b);
  const mid = Math.floor(cvs.length / 2);
  const threshold = cvs.length ? (cvs[(cvs.length - 1) >> 1] + cvs[mid]) / 2 : null;
  const ordered = rows.sort((a, b) => b.units - a.units || a.sku.localeCompare(b.sku));
  const total = sum(rows.map(r => r.units));
  let running = 0, previousUnits = null, highVolume = false;
  for (const row of ordered) {
    if (row.units !== previousUnits) highVolume = row.units > 0 && running < total * .8;
    row.highVolume = highVolume;
    row.variable = row.cv !== null && row.cv > threshold;
    previousUnits = row.units;
    running += row.units;
  }
  return {rows: ordered, threshold};
}

function arrivalSchedule(lines, today, disruption) {
  const arrivals = new Map();
  let overdue = 0, undated = 0, affected = 0, next = null;
  for (const line of lines) {
    const quantity = Number(line.open_qty);
    if (!(quantity > 0)) continue;
    let due = parseDate(line.expected_date);
    if (!Number.isFinite(due)) { undated += quantity; continue; }
    if (due < today) {
      overdue += quantity;
      due = today;
    }
    if (disruption && line.supplier_id === disruption.vendor && due < today + disruption.pause * 7) {
      affected += quantity;
      if (disruption.action === 'remove') continue;
      due += disruption.pause * 7;
    }
    arrivals.set(due, (arrivals.get(due) || 0) + quantity);
    next = next === null ? due : Math.min(next, due);
  }
  return {arrivals, next, overdue, affected, undated};
}

/** Day-by-day within Monday buckets: same-day receipts, due orders, residual forecast, closing stock. */
export function projectPair({sku, warehouse, onHand, orders, lines, policy = defaultPolicy, dueDates = {},
  now = Date.now(), horizonWeeks = 12, disruption = null}) {
  const today = calendarDay(now), start = monday(today);
  const history = weeklySales(orders, sku, now).weeks.map(w => w.qty);
  const stats = demandStats(history);
  const forecast = stats.usable ? forecastWeekly(history, 'mean').future : [];
  const protection = policy.lead + policy.review;
  const auto = stats.usable && policy.mode === 'automatic';
  const safety = auto ? Math.max(0,Math.ceil(policy.z * stats.sigma * Math.sqrt(protection / 7) - 1e-9)) : policy.safety;
  // Extend past the visible horizon to size one review cycle for its last possible trigger.
  const displayEnd = Math.max(start + horizonWeeks * 7, today + protection + 1);
  const end = displayEnd + policy.review;
  const known = new Map(), consumed = new Map();
  for (const order of orders) {
    const created = Date.parse(order.created_at);
    if (!Number.isFinite(created) || created > now) continue;
    const original = parseDate(dueDates[order.id] || order.due_date);
    const planned = Number.isFinite(original) ? original : calendarDay(created);
    const outstanding = Math.max(0, Number(order.qty) - Number(order.shipped_qty ?? (order.status === 'shipped' ? order.qty : 0)));
    // Shipped units already reduced today's on-hand. They consume a forecast bucket only once.
    if (planned >= start) consumed.set(monday(planned), (consumed.get(monday(planned)) || 0) + Number(order.qty) - outstanding);
    if (!outstanding) continue;
    const day = Math.max(today, planned);
    const list = known.get(day) || [];
    list.push({id: order.id, qty: outstanding, due: planned, created});
    known.set(day, list);
    const forecastDay=Number.isFinite(original)?planned:day;
    if(forecastDay>=start) consumed.set(monday(forecastDay), (consumed.get(monday(forecastDay)) || 0) + outstanding);
  }
  for (const list of known.values()) list.sort((a, b) => a.due - b.due || a.created - b.created || a.id.localeCompare(b.id));
  const inbound = arrivalSchedule(lines, today, disruption);
  const weeks = [], days = [], shortages = [];
  // A later receipt can postpone completion even when due-day shortages are identical.
  let inboundTotal=0;
  const supplyDates=[...inbound.arrivals].sort((a,b)=>a[0]-b[0]).map(([day,qty])=>[day,inboundTotal+=qty]);
  function readyDay(target) {
    let lo=0,hi=supplyDates.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(supplyDates[mid][1]<target)lo=mid+1;else hi=mid;}
    return supplyDates[lo]?.[0]??null;
  }
  let received=0,cumulativeForecast=0;
  let balance = onHand, breach = null, firstShort = null;
  for (let week = start; week < end; week += 7) {
    const opening = balance, first = Math.max(week, today), daysLeft = week + 7 - first;
    const index = (week - start) / 7;
    const fullDemand = forecast.length ? forecast[Math.min(index, forecast.length - 1)] : 0;
    const residualDemand = Math.max(0, Math.min(fullDemand * daysLeft / 7, fullDemand - (consumed.get(week) || 0)));
    const previousRounded = Math.round(cumulativeForecast);
    cumulativeForecast += residualDemand;
    const remaining = Math.round(cumulativeForecast) - previousRounded;
    let booked = 0, receipts = 0, forecastUsed = 0, minimum = opening;
    for (let day = first; day < Math.min(week + 7, end); day++) {
      const arrived = inbound.arrivals.get(day) || 0;
      receipts += arrived;
      received += arrived;
      balance += arrived;
      for (const order of known.get(day) || []) {
        const missing = Math.min(order.qty, Math.max(0, order.qty - Math.max(0, balance)));
        if (missing) shortages.push({id: order.id, day, missing, ready:readyDay(received+order.qty-balance)});
        balance -= order.qty;
        booked += order.qty;
      }
      // Spread whole units over remaining days. Differences of cumulative floors sum exactly to the bucket.
      const n = day - first;
      const residual = Math.floor(remaining * (n + 1) / daysLeft) - Math.floor(remaining * n / daysLeft);
      balance -= residual;
      forecastUsed += residual;
      minimum = Math.min(minimum, balance);
      days.push({day, balance});
      if (day < displayEnd && breach === null && balance < safety) breach = day;
      if (day < displayEnd && firstShort === null && balance < 0) firstShort = {day, gap: -balance};
    }
    if (week < displayEnd) weeks.push({week, opening, receipts, booked, residual: forecastUsed, closing: balance, minimum});
  }
  const deadline = breach === null ? null : breach - policy.lead;
  // Cover the deepest shortfall through lead + review, including pre-arrival shortages which need expediting.
  const coverThrough = breach === null ? today : Math.max(today + policy.lead, breach) + policy.review;
  let gap = 0;
  if (breach !== null) {
    for (const d of days) if (d.day < coverThrough || d.day === breach) gap = Math.max(gap, safety - d.balance);
  }
  return {sku, warehouse, today, onHand, history, stats, forecast, auto, safety, policy, weeks, firstShort,
    breach, deadline, gap, quantity: procurementQuantity(gap, policy.moq, policy.pack),
    dueThisWeek: deadline !== null && deadline < start + 7, overdue: inbound.overdue, undated: inbound.undated, next: inbound.next,
    affected: inbound.affected, shortages: shortages.filter(r => r.day < displayEnd)};
}

export function marginalStock({base, holding, loss, levels}) {
  let previous = base, net = 0, best = {units: base, net: 0};
  const rows = levels.map(({units, served}) => {
    if (!(units > previous) || served < 0 || !Number.isFinite(served)) throw Error('levels');
    const addedCost = (units - previous) * holding, avoided = served * loss;
    net += avoided - addedCost;
    previous = units;
    if (net > best.net) best = {units, net};
    return {units, served, addedCost, avoided, delta: avoided - addedCost, net};
  });
  return {rows, best};
}

/** Opening-of-day replay based only on posted events and PO lines known before the cut-off. */
export function replayPair({data, records, ledger, sku, warehouse, cutoff, policy, observedUntil = Date.now()}) {
  const now = parseDate(cutoff) * DAY - HK;
  const before = r => Date.parse(r.created_at) < now;
  const match = r => r.sku === sku && r.warehouse_id === warehouse;
  const events = ledger.filter(r => r.warehouse_id === warehouse && before(r));
  const shipped = new Map();
  for (const event of events) if (event.order_id) shipped.set(event.order_id, (shipped.get(event.order_id) || 0) - Number(event.delta));
  const latest = new Map();
  for (const revision of data.revisions.filter(before)) {
    if ((latest.get(revision.order_id)?.revision || 0) < revision.revision) latest.set(revision.order_id, revision);
  }
  const orders = data.orders.filter(r => match(r) && before(r)).map(r => ({
    ...r, qty: latest.get(r.id)?.qty ?? r.initial_qty, due_date: null, shipped_qty: shipped.get(r.id) || 0,
  }));
  const received = new Map();
  for (const link of records.receipt_links.filter(before)) received.set(link.purchase_id, (received.get(link.purchase_id) || 0) + Number(link.qty));
  const lines = records.purchase_lines.filter(r => match(r) && before(r)).map(r => ({
    ...r, expected_date: r.terms_history?.filter(before).at(-1)?.expected_date ?? r.expected_date,
    open_qty: Math.max(0, r.qty - (received.get(r.id) || 0)),
  }));
  const plan = projectPair({sku, warehouse, onHand: sum(events.map(e => Number(e.delta))), orders, lines, policy, now});
  const start = calendarDay(now), until = Math.max(start + policy.lead, plan.breach ?? start) + policy.review;
  const end = Math.min(calendarDay(observedUntil), until); // completed Hong Kong days only
  const orderIds = new Set(data.orders.filter(match).map(o => o.id));
  const changes = new Map();
  function add(row, kind) {
    const day = calendarDay(Date.parse(row.created_at));
    if (day < start || day >= end) return;
    if (!changes.has(day)) changes.set(day, []);
    changes.get(day).push({row, kind});
  }
  for (const row of ledger) if (row.warehouse_id === warehouse) add(row,'stock');
  for (const row of data.revisions) if (orderIds.has(row.order_id)) add(row,'order');
  const quantities = new Map(orders.map(o => [o.id,Number(o.qty)]));
  let stock = plan.onHand, backlog = sum(orders.map(o => Math.max(0, o.qty - o.shipped_qty)));
  let first = null, peak = 0;
  for (let day=start; day<end; day++) {
    const changed = changes.get(day) || [];
    changed.sort((a,b) => Date.parse(a.row.created_at)-Date.parse(b.row.created_at) || (a.row.revision||0)-(b.row.revision||0));
    for (const {row,kind} of changed) {
      const id = row.order_id, oldQty = quantities.get(id) || 0, oldShipped = shipped.get(id) || 0;
      if (kind === 'stock') {
        stock += Number(row.delta);
        if (!id) continue;
        shipped.set(id, oldShipped - Number(row.delta));
      } else quantities.set(id, Number(row.qty));
      backlog += Math.max(0, (quantities.get(id) || 0) - (shipped.get(id) || 0)) - Math.max(0, oldQty-oldShipped);
    }
    const gap = Math.max(0, backlog - stock);
    if (gap > 0 && first === null) first = day;
    peak = Math.max(peak, gap);
  }
  plan.observed = {days: Math.max(0,end-start), end: end-1, complete: end===until, peak, first,
    ordered: sum(records.purchase_lines.filter(r => match(r) && calendarDay(Date.parse(r.created_at))>=start && calendarDay(Date.parse(r.created_at))<end).map(r=>Number(r.qty)))};
  return plan;
}
