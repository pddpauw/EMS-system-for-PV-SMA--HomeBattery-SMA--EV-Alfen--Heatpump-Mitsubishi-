// Node-RED function node "SMART EV planner v2" (id evsmart_plan_v1)
// =====================================================================
// EV planner v3 — SMART · doel + SMART · prijs (every 5 s) — writes ONLY flow 'ev_smart_plan_v1'.
// v3 (EMS v4.13, 23 dec 2026): two cars (Tesla 'T' / Mercedes 'M'): capacity of the
//   car that is plugged in (flow ev_soc_home_v1.car). Unknown car = no state of charge.
//   PRIJS became 'SMART · prijs' (plan.price): fill the car (up to its own charge
//   limit) in the CHEAPEST known quarters, but only quarters at or below the
//   threshold. Not enough cheap quarters: charge the ones that are there and wait.
//   No state of charge yet: like the old PRIJS (every quarter <= threshold).
// The Engine (v3.4.4) reads that plan when EV mode SMART and/or PRIJS is selected.
//
// v2 (14 nov 2026): PRIJS-laden in plan.price: charge (Engine: max power) only
// while the all-in purchase price of the CURRENT quarter (incl. costs + VAT,
// same price as the price graph) <= threshold, until the car stops by itself.
// Unknown price for this quarter -> no charging. PRIJS and SMART exclude each other.
// Also lists the next cheap windows (known prices only) for the dashboard.
//
// Goal: the car reaches the target state of charge (slider) by the chosen
// hour (max 36 h ahead), charging in the CHEAPEST quarters before that hour.
// - State of charge: the evcc reading taken AFTER plugging in at home
//   (Alfen), plus the energy the Alfen delivered since that reading
//   (x 0.90 charging efficiency). A reading from before plugging in is never used.
// - No reading 5 min after plugging in: charge now (safe default).
// - Never above the target from the grid. Negative purchase price: the
//   Engine charges anyway (being paid to consume).
// - Charging started in a quarter continues until the end of that quarter
//   (no start/stop within a quarter), unless the target is reached.
// - Power plan: 10.5 kW (Alfen max 11 kW); the Engine still applies the
//   L1 / overcurrent limits, so the plan keeps a 10 % + 0.5 kWh margin.
// v4.6.0 capacity tariff: per quarter only the power that fits under the peak
//   cap (flow 'peak_guard_v1': effective cap - 0.3 kW - expected house load
//   - planned heat pump [heating plan + planned hot-water runs]) and at least
//   4.2 kW. v4.6.2 (user 29/11): the cap wins over the EV target. If the target
//   cannot be reached under the cap, the plan charges every quarter that fits and
//   the dashboard shows the SoC that is reachable by the deadline.
// =====================================================================
const now = Date.now();
const QMS = 900000;
const PLAN_KW = 10.5, EV_KW = 11, CHARGE_EFF = 0.90;
const MARGIN_FACTOR = 1.10, MARGIN_KWH = 0.5;
const HOUSE_KW = 1.2, EV_MIN_PLAN_KW = 4.2;   // v4.6.0: expected house load besides the heat pump
const FIRST_SOC_WAIT_MS = 5 * 60000;
const s = flow.get('ems_settings') || {};
const home = flow.get('ev_soc_home_v1') || {};
const api = flow.get('ev_api_v1') || {};
const car = home.car === 'T' || home.car === 'M' ? home.car : null;
const capM = Number(s.ev_capacity_kwh) >= 10 ? Number(s.ev_capacity_kwh) : 67;
const capT = Number(s.ev_capacity_tesla_kwh) >= 10 ? Number(s.ev_capacity_tesla_kwh) : 64;
const cap = car === 'T' ? capT : capM;
const target = Math.max(20, Math.min(100, Number(s.ev_smart_target_soc) || 80));
const deadline = Number(s.ev_smart_ready_ts) || 0;
const plugged = home.pluggedInAtHome === true && Number.isFinite(home.pluggedInTs);
const active = s.ev_smart === true && s.ev_manual !== true && s.ev_enabled === true &&
    flow.get('EV_Connected') === true && plugged;

const c = context.get('c') || {};
const curStart = Math.floor(now / QMS) * QMS;

// ---- state of charge estimate -------------------------------------------
let socEst = null, socSource = null, readAgeMin = null;
const haveRead = plugged && car !== null && api.car === car &&
    Number(api.lastSuccessTs) >= home.pluggedInTs && Number.isFinite(api.socPct);
if (haveRead) {
    if (c.baseTs !== api.lastSuccessTs) { c.baseTs = api.lastSuccessTs; c.kwhSince = 0; c.lastSampleTs = now; }
    const pEv = Number(flow.get('Actual_P_EV'));
    const pTs = Number(flow.get('alfen_actual_power_last_good'));
    const pFresh = Number.isFinite(pEv) && pEv >= 0 && Number.isFinite(pTs) && now - pTs <= 20000;
    const dt = Math.min(30000, Math.max(0, now - (c.lastSampleTs || now)));
    if (pFresh) c.kwhSince = (c.kwhSince || 0) + pEv / 1000 * dt / 3600000;
    c.lastSampleTs = now;
    socEst = Math.min(100, api.socPct + (c.kwhSince || 0) * CHARGE_EFF / cap * 100);
    socSource = (c.kwhSince || 0) > 0.05 ? 'READ+ALFEN' : 'READ';
    readAgeMin = Math.round((now - api.lastSuccessTs) / 60000);
} else {
    c.baseTs = null; c.kwhSince = 0; c.lastSampleTs = now;
}

// ---- prices ---------------------------------------------------------------
function dateKey(ms) { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
const priceMap = new Map();
for (const [key, dkey] of [['day_price_slots', 'day_price_slots_date'], ['day_ahead_price_slots', 'day_ahead_price_slots_date']]) {
    const rows = flow.get(key), date = flow.get(dkey);
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
        if (r && Number.isFinite(r.start_ms) && Number.isFinite(r.afname_c_kwh) && dateKey(r.start_ms) === date)
            priceMap.set(r.start_ms, r.afname_c_kwh);
    }
}
// Unknown future quarters (prices for tomorrow not yet published): the same
// clock quarter of the most recent known day, marked as an estimate.
const hist = flow.get('smart_price_history_v32');
const lastDay = hist && Array.isArray(hist.days) ? hist.days[hist.days.length - 1] : null;
function estimate(ms) {
    const d = new Date(ms), q = d.getHours() * 4 + Math.floor(d.getMinutes() / 15);
    if (lastDay && Array.isArray(lastDay.slots)) {
        const sl = lastDay.slots.find(x => x && x.q === q);
        if (sl && Number.isFinite(sl.buyC)) return sl.buyC;
    }
    for (let k = 1; k <= 2; k++) { const v = priceMap.get(ms - k * 86400000); if (Number.isFinite(v)) return v; }
    return null;
}

// ---- v4.6.0 peak budget per quarter (v3: shared by SMART · doel and SMART · prijs) ----
const pgd = flow.get('peak_guard_v1') || {};
const peakOn = pgd.enabled !== false && Number(pgd.capW) > 0;
const wpf = global.get('wp_forecast') || {};
const monthOf = ms => { const d = new Date(ms); return d.getFullYear() * 12 + d.getMonth(); };
const thisMonth = monthOf(now);
function hpKwAt(t) {
    let kw = 0;
    if (Array.isArray(wpf.plan)) for (const x of wpf.plan) if (Array.isArray(x) && t >= x[0] && t < x[0] + 1800000) kw = Math.max(kw, (Number(x[1]) || 0) * 2);
    if (Array.isArray(wpf.dhw)) for (const x of wpf.dhw) if (Array.isArray(x) && t + QMS > x[0] && t < x[1]) kw = Math.max(kw, (Number(x[2]) || 9000) / 1000);
    return kw;
}
function fitFor(sl, extraKw) {
    if (!peakOn) return PLAN_KW;
    const capKw = (monthOf(sl.t) === thisMonth ? Number(pgd.effCapW) || Number(pgd.capW) : Number(pgd.capW)) / 1000;
    const fitKw = Math.min(PLAN_KW, capKw + extraKw - 0.3 - HOUSE_KW - hpKwAt(sl.t));
    // up to 0.5 kW short of the EV minimum is fine: the guard pauses heating / the battery helps
    return fitKw >= EV_MIN_PLAN_KW - 0.5 ? Math.max(EV_MIN_PLAN_KW, Math.floor(fitKw * 10) / 10) : 0;
}

// ---- plan -------------------------------------------------------------------
let plan = { version: 1, updatedTs: now, active, state: 'NOT_ACTIVE', chargeNow: false, chargeKw: EV_KW,
    targetSoc: target, capacityKwh: cap, deadlineTs: deadline || null, socEst: socEst === null ? null : Math.round(socEst * 10) / 10,
    socSource, readAgeMin, car, needKwh: null, quarterStartMs: curStart, windows: [], plannedKwh: 0,
    estCostEur: null, estimatedPrices: false, note: '' };

if (!active) {
    c.committed = null;
} else if (!haveRead) {
    const waited = now - home.pluggedInTs;
    if (waited < FIRST_SOC_WAIT_MS) { plan.state = 'WAIT_FIRST_SOC'; plan.note = 'Wacht op de eerste laadstand na het insteken'; }
    else { plan.state = 'FALLBACK_NO_SOC'; plan.chargeNow = true; plan.note = 'Geen laadstand van de wagen: veilig laden'; }
} else {
    const needBatt = Math.max(0, (target - socEst) / 100 * cap);
    const needGrid = needBatt / CHARGE_EFF;
    plan.needKwh = Math.round(needGrid * 100) / 100;
    if (needGrid < 0.2) {
        plan.state = 'TARGET_REACHED'; c.committed = null;
    } else if (!(deadline > now + 60000)) {
        plan.state = 'DEADLINE_PASSED'; plan.chargeNow = true; plan.note = 'Tijdstip voorbij en doel niet gehaald: laden';
    } else {
        const slots = [];
        let estimated = false;
        for (let t = curStart; t < deadline; t += QMS) {
            let price = priceMap.get(t), est = false;
            if (!Number.isFinite(price)) { price = estimate(t); est = true; }
            if (!Number.isFinite(price)) price = 1000; // unknown: last resort
            const frac = t === curStart ? Math.max(0, Math.min(1, (t + QMS - now) / QMS)) : 1;
            const endFrac = Math.max(0, Math.min(1, (deadline - t) / QMS));
            const kwh = PLAN_KW * 0.25 * Math.min(frac, endFrac);
            if (kwh <= 0.01) continue;
            if (est) estimated = true;
            slots.push({ t, price, est, kwh });
        }
        const want = needGrid * MARGIN_FACTOR + MARGIN_KWH;
        for (const sl of slots) { sl.fullKwh = sl.kwh; sl.fit0 = fitFor(sl, 0); }
        const order = slots.slice().sort((a, b) => a.price - b.price || a.t - b.t);
        // pass 1 under the cap (extra 0); otherwise the SMALLEST overshoot (0.5 kW steps)
        // that still reaches the target: the peak is raised as little as possible
        let picked = new Set(), sum = 0, overKw = 0;
        for (let extra = 0; extra <= 0; extra += 0.5) {
            picked = new Set(); sum = 0;
            for (const sl of slots) { sl.kw = fitFor(sl, extra); sl.kwh = sl.fullKwh * sl.kw / PLAN_KW; }
            for (const sl of order) { if (sum >= want) break; if (sl.kwh <= 0.01) continue; picked.add(sl.t); sum += sl.kwh; }
            overKw = extra;
            if (sum >= want || !peakOn) break;
        }
        const over = new Set(slots.filter(x => picked.has(x.t) && x.kw > x.fit0 + 0.01).map(x => x.t));
        plan.peakOverKw = over.size ? overKw : 0;
        const feasible = sum >= want || peakOn;
        const feasibleRaw = sum >= want;
        const curSlot = slots.find(x => x.t === curStart);
        plan.capOverride = false;
        plan.reachSoc = peakOn && !feasibleRaw ? Math.min(target, Math.floor(socEst + sum * CHARGE_EFF / cap * 100)) : null;
        plan.overQuarters = over.size;
        plan.chargeKw = feasible && curSlot && curSlot.kw > 0 ? curSlot.kw : EV_KW;
        let chargeNow = picked.has(curStart) || !feasible;
        if (!chargeNow && c.committed === curStart) chargeNow = true; // finish the started quarter
        if (chargeNow) c.committed = curStart;
        plan.chargeNow = chargeNow;
        plan.state = chargeNow ? 'CHARGING' : 'PLANNED';
        if (!feasible) plan.note = 'Te weinig tijd tot het tijdstip: meteen laden';
        else if (plan.reachSoc !== null) plan.note = 'Onder de piekgrens haalbaar: ±' + plan.reachSoc + ' % tegen het gekozen uur (doel ' + target + ' %)';
        else if (over.size) plan.note = 'Doel enkel haalbaar boven de piekgrens: ' + over.size + ' kwartier(en) tot ' + String(overKw).replace('.', ',') + ' kW erboven';
        plan.estimatedPrices = estimated;
        // windows for the dashboard
        let cost = 0, kwhLeft = needGrid;
        const sel = slots.filter(x => picked.has(x.t));
        for (const x of sel.slice().sort((a, b) => a.price - b.price)) { const e = Math.min(x.kwh, kwhLeft); cost += e * x.price / 100; kwhLeft -= e; }
        plan.estCostEur = Math.round(cost * 100) / 100;
        plan.plannedKwh = Math.round(sel.reduce((a, x) => a + x.kwh, 0) * 10) / 10;
        for (const x of sel) {
            const w = plan.windows[plan.windows.length - 1];
            if (w && w.endMs === x.t) { w.endMs = x.t + QMS; w.quarters++; w.maxPrice = Math.max(w.maxPrice, x.price); w.est = w.est || x.est; }
            else plan.windows.push({ startMs: x.t, endMs: x.t + QMS, quarters: 1, maxPrice: x.price, est: x.est });
            const w2 = plan.windows[plan.windows.length - 1];
            w2.kw = Math.max(w2.kw || 0, x.kw || PLAN_KW); if (over.has(x.t)) w2.over = true;
        }
        plan.windows = plan.windows.slice(0, 8).map(w => Object.assign(w, { maxPrice: Math.round(w.maxPrice * 100) / 100 }));
    }
}
// ---- SMART · prijs (v3) ----------------------------------------------------
// Settings key stays ev_price (button 'SMART PRIJS'). The Engine charges at pr.chargeKw while
// pr.chargeNow; the L1 / overcurrent / peak limits in the Engine still apply.
const priceOn = s.ev_price === true && s.ev_manual !== true && s.ev_smart !== true &&
    s.ev_enabled === true && flow.get('EV_Connected') === true;
const thr = Number.isFinite(Number(s.ev_price_threshold_c)) ? Number(s.ev_price_threshold_c) : 15;
const priceNow = priceMap.get(curStart);
const EST_PENALTY_C = 2;   // an estimated (not yet published) price must be clearly cheaper to wait for it
const limit = Number(api.limitSocPct);
const fillTo = haveRead && Number.isFinite(limit) && limit >= 50 && limit <= 100 ? limit : 100;
const pr = { active: priceOn, variant: 'SMART_PRICE', thresholdC: thr,
    priceNowC: Number.isFinite(priceNow) ? Math.round(priceNow * 100) / 100 : null,
    chargeNow: false, chargeKw: EV_KW, state: 'NOT_ACTIVE', windows: [], note: '', fillToSoc: fillTo,
    needKwh: null, plannedKwh: 0, estCostEur: null, reachSoc: null, estimatedPrices: false };
let lastKnown = curStart - QMS;
for (const k of priceMap.keys()) if (k > lastKnown) lastKnown = k;
const prSlots = [];
for (let t = curStart; t < curStart + 36 * 3600000; t += QMS) {
    let price = priceMap.get(t), est = false;
    if (!Number.isFinite(price)) { if (t <= lastKnown) continue; price = estimate(t); est = true; }
    if (!Number.isFinite(price)) continue;
    const rank = price + (est ? EST_PENALTY_C : 0);
    if (rank > thr) continue;
    const frac = t === curStart ? Math.max(0, Math.min(1, (t + QMS - now) / QMS)) : 1;
    const sl = { t, price, est, rank };
    sl.kw = fitFor(sl, 0);
    sl.kwh = sl.kw * 0.25 * frac;
    if (sl.kwh > 0.01) prSlots.push(sl);
}
if (!priceOn) {
    c.pcommitted = null;
} else if (!Number.isFinite(priceNow)) {
    pr.state = 'PRICE_UNKNOWN'; pr.note = 'Geen prijs voor dit kwartier: niet laden';
} else if (!haveRead) {
    const waited = plugged ? now - home.pluggedInTs : 0;
    if (plugged && waited < FIRST_SOC_WAIT_MS) {
        pr.state = 'WAIT_FIRST_SOC'; pr.note = 'Wacht op de eerste laadstand na het insteken';
    } else {
        pr.state = priceNow <= thr ? 'CHARGING' : 'WAITING';
        pr.chargeNow = priceNow <= thr;
        pr.note = car === null ? 'Wagen niet herkend: laden in elk kwartier onder de grens (kies de wagen bij "Wagen")'
            : 'Geen laadstand van de wagen: laden in elk kwartier onder de grens';
        pr.noSoc = true;
    }
} else {
    const needGrid = Math.max(0, (fillTo - socEst) / 100 * cap) / CHARGE_EFF;
    pr.needKwh = Math.round(needGrid * 100) / 100;
    if (needGrid < 0.2 || flow.get('EV_full_this_connection') === true) {
        pr.state = 'FULL'; c.pcommitted = null;
    } else {
        const want = needGrid * MARGIN_FACTOR + MARGIN_KWH;
        const order = prSlots.slice().sort((a, b) => a.rank - b.rank || a.t - b.t);
        const picked = new Set(); let sum = 0;
        for (const sl of order) { if (sum >= want) break; picked.add(sl.t); sum += sl.kwh; }
        const cur = prSlots.find(x => x.t === curStart);
        let chargeNow = picked.has(curStart);
        if (!chargeNow && c.pcommitted === curStart && priceNow <= thr) chargeNow = true;  // finish the started quarter
        if (chargeNow) c.pcommitted = curStart;
        pr.chargeNow = chargeNow;
        pr.chargeKw = cur && cur.kw > 0 ? cur.kw : EV_KW;
        pr.state = chargeNow ? 'CHARGING' : picked.size ? 'PLANNED' : 'WAITING';
        if (sum < want) {
            pr.reachSoc = Math.min(fillTo, Math.floor(socEst + sum * CHARGE_EFF / cap * 100));
            pr.note = picked.size ? 'Te weinig kwartieren onder ' + String(thr).replace('.', ',') + ' c: ±' + pr.reachSoc + ' % (vol = ' + fillTo + ' %)'
                : 'Geen kwartieren onder ' + String(thr).replace('.', ',') + ' c in de gekende prijzen';
        }
        const sel = prSlots.filter(x => picked.has(x.t));
        let cost = 0, left = needGrid;
        for (const x of sel.slice().sort((a, b) => a.price - b.price)) { const e = Math.min(x.kwh, left); cost += e * x.price / 100; left -= e; }
        pr.estCostEur = Math.round(cost * 100) / 100;
        pr.plannedKwh = Math.round(sel.reduce((a, x) => a + x.kwh, 0) * 10) / 10;
        pr.estimatedPrices = sel.some(x => x.est);
        for (const x of sel) {
            const w = pr.windows[pr.windows.length - 1];
            if (w && w.endMs === x.t) { w.endMs = x.t + QMS; w.maxPrice = Math.max(w.maxPrice, x.price); w.est = w.est || x.est; }
            else pr.windows.push({ startMs: x.t, endMs: x.t + QMS, maxPrice: x.price, est: x.est });
        }
        pr.windows = pr.windows.slice(0, 8);
    }
}
pr.windows.forEach(w => { w.maxPrice = Math.round(w.maxPrice * 100) / 100; });
if (priceOn && pr.noSoc) {   // no state of charge: show the cheap known quarters
    for (const x of prSlots.filter(x => !x.est)) {
        const w = pr.windows[pr.windows.length - 1];
        if (w && w.endMs === x.t) { w.endMs = x.t + QMS; w.maxPrice = Math.max(w.maxPrice, Math.round(x.price * 100) / 100); }
        else if (pr.windows.length < 6) pr.windows.push({ startMs: x.t, endMs: x.t + QMS, maxPrice: Math.round(x.price * 100) / 100 });
        else break;
    }
}
plan.price = pr;
plan.v = 3;

context.set('c', c);
flow.set('ev_smart_plan_v1', plan);
const stTxt = [];
if (active) stTxt.push('SMART ' + plan.state + (plan.socEst !== null ? ' ' + plan.socEst + '%→' + target + '%' : '') +
    (plan.needKwh !== null ? ' ' + plan.needKwh + ' kWh' : ''));
if (priceOn) stTxt.push('SMART·PRIJS ' + (car || '?') + ' ' + pr.state + (pr.priceNowC !== null ? ' ' + pr.priceNowC + '/' + thr + ' c' : '') +
    (pr.needKwh !== null ? ' ' + pr.needKwh + ' kWh' : ''));
node.status(!stTxt.length ? { fill: 'grey', shape: 'dot', text: 'SMART doel / prijs niet actief' } :
    { fill: plan.chargeNow || pr.chargeNow ? 'green' : 'blue', shape: 'dot', text: stTxt.join(' · ') });
return null;
