// Node-RED function node "Warmtepomp planner" (id wp_pl_fn)
// =====================================================================
// Heat-pump planner (Warmtepomp tab) — v4.4.0
// Domestic hot water (DHW) on the cheapest quarters, manual functions,
// holiday mode, savings bookkeeping and (optional) heating control:
// Node-RED sets the flow temperature (heatingMode 'flow') from a heating
// curve based on the measured heat loss, corrected slowly on the Ecodan's
// own room temperature, optionally shifted with the electricity price.
//
// Modes (dashboard):
//   EMS          server control ON; DHW blocked except planned/PV/manual runs
//   ZELFSTANDIG  server control OFF; the FTC follows its own timers
//   VAKANTIE     holiday ON + DHW blocked; back to EMS on the return date
//
// DHW jobs: ready by 05:00 (window 23:00-05:00) and by 17:00 (10:00-17:00).
// For each job the cheapest run of quarters inside the window is chosen,
// using an effective price (buy price, or injection price where the PV
// forecast says the energy would otherwise be exported).
// Extra: PV boost to 55 °C on real export; weekly legionella (v4.8.0, compressor only, no
// electric heater): 55 °C at the tank sensor, then >= 54 °C for 60 min, on the warmest
// afternoon 6-8 days after the last success, within the 8 kW quarter-hour cap.
//
// v4.12.8 (user 23/12): planned hot-water runs only go to the EMS (wp_forecast.dhw) in mode EMS.
// v4.12.7 (user 19/12): each run is planned with the tank temperature EXPECTED at its start, from
// a learned hot-water draw profile (mean drop per quarter of the day, weekday / weekend), so the
// afternoon run after the morning showers is known to be long already at night (battery reserve).
//
// Inputs: topic 'tick' (every 15 s), topic 'cmd' (dashboard, payload.action)
// Outputs: [0] desired state -> writer, [1] dashboard
// State: context store 'file' (survives restart and deploy).
// =====================================================================
const NOW = Date.now();
const STORE = 'file';
const Q = 15 * 60000, H = 3600000, DAY = 86400000;
const CFG_DEFAULT = {
    dhwTarget: 45,          // normal DHW setpoint (°C)
    skipMarginK: 3,         // no run needed if tank >= target - this
    morning: { from: 23, deadline: 5, baseStart: 3 },     // baseline = old FTC timer (log 25/11: 03:00 and 13:00)
    afternoon: { from: 10, deadline: 17, baseStart: 13 },
    finishMarginMin: 15,    // planned run must end this long before the deadline
    hpDhwW: 9000,           // electrical power during DHW (log 25/11: ~10 kW at ~85 Hz)
    pvBoost: true, pvBoostTarget: 55, pvBoostExportW: 5000, pvBoostMin: 10,
    legionella: true, legioTarget: 55, legioReached: 55, legioDays: 7,
    // v4.8.0 (user 30/11 21:53: no electric heater, compressor only, 55 °C): success = tank >= 55 °C
    // and then >= 54 °C for 60 min (REHVA: 55 °C >= 50 min). Due 6 days after the last success;
    // the warmest afternoon (forecast) up to day 8; warning on the dashboard after 10 days.
    legioHoldMin: 60, legioHoldMinTemp: 54, legioMinDays: 6, legioForceDays: 8, legioWarnDays: 10,
    legioPlateauMin: 25,    // tank no longer rising for 25 min below 55 °C: stop, try again another day
    legioWarmerK: 2,        // skip today when tomorrow's afternoon is this much warmer (before day 8)
    legioSunKwh: 3,         // v4.12.0: ... or when tomorrow 11-16 h has >= 3 kWh more PV (and >= 1.5x) than today
    legioSocMargin: 10,     // peak guard: postpone (before day 8) when SoC < reserve need - this
    i1MaxStart: 25,         // do not START a run above this L1 current (A)
    refill: { on: false, below: 35, hours: 48, until: null },   // v4.5: reheat at once when the tank drops below 'below' (guests)
    maxRunMin: 180, maxLegioRunMin: 240, startTimeoutMin: 20,
    // ---- heating (flow-temperature control) ----
    heatEms: false,         // off until the user switches it on
    heatPrice: false,       // shift with the price (cheapest/most expensive quarter of 24 h)
    ua: 400,                // heat loss W/K (log 25/11: ~7.8 kW at ~19.5 K)
    radC: 338, radExp: 1.3, // radiators: Q = radC * dT^radExp (log: ~20 kW at ~23 K)
    flowSpread: 2.5,        // half the flow-return difference (K)
    curveOffset: 0,         // user shift of the curve (K)
    kp: 3, ki: 1.5, iMax: 5,// room correction: K per K, K per K·h
    flowMin: 25, flowMax: 48,
    flowMinGapMin: 10,      // change the setpoint at most every 10 min (unless >= 2 K)
    overheatK: 1.5, overheatReleaseK: 0.5, priceShiftK: 1.5,
    // ---- day/night schedule per weekday (index = JS getDay: 0 = Sunday) ----
    sched: { on: false, days: [
        { d: 20, n: 19, df: '08:00', nf: '23:00' }, { d: 20, n: 19, df: '06:30', nf: '22:30' },
        { d: 20, n: 19, df: '06:30', nf: '22:30' }, { d: 20, n: 19, df: '06:30', nf: '22:30' },
        { d: 20, n: 19, df: '06:30', nf: '22:30' }, { d: 20, n: 19, df: '06:30', nf: '22:30' },
        { d: 20, n: 19, df: '08:00', nf: '23:00' }] },
    rampMinPerK: 150,       // start warming up 150 min per K of setback before 'day' (learned, 60-300)
    rampBoostK: 4,          // extra flow temperature while warming up (needs 'Aanvoer door EMS')
    // ---- fireplace: heating off while the outside fan runs (automatic control only) ----
    haardBlock: true,
    // ---- (until v4.3) no heating during the day's price peaks: replaced by the day plan ----
    peakBlock: false, peakHours: 2, peakMinDiffC: 3, peakMaxMin: 90, peakPreheatMin: 60, peakPreheatK: 1.5, peakFloorK: 0.8,
    // ---- day plan (v4.4): when to heat over the next 24 h, on price x COP x heat need ----
    dayPlan: true,          // with 'Aanvoer door EMS'; replaces night plan, price shift and price peaks
    dayDipK: 0.3,           // by day the room may dip this far below the target
    bandUpK: 0.7,           // ... and rise this far above it (storing heat in cheap/mild hours)
    startCost: 0.10,        // EUR per compressor start (start-up losses ~0.35 kWh, log 26/11) in the plan
    boostFactor: 1.35,      // 'more heat' action: this x the minimum output
    // v4.12.0 (user 12/12, COP 6-11/12: 'more' 2.53 vs 'minimum' 3.05 below 4 °C outside):
    // 'more' only when a half hour within moreLookH hours costs >= (1 + moreMinRise) x now,
    // and its flow setpoint is capped at moreFlowMax.
    moreMinRise: 0.2, moreLookH: 8, moreFlowMax: 34,
    lowFactor: 0.7,         // 'low' action: average output below the minimum -> the FTC switches on/off itself
    cycleFlowK: 2,          // ... the flow then swings between setpoint and setpoint + 4 K (average + 2 K)
    hzMax: 75,              // above this compressor frequency the setpoint is not raised further
    qMin: 8.5,              // minimum heat output of the compressor (kW; log 26/11 ~9 at 40 Hz), learned
    minHz: 40,              // lowest steady compressor frequency (learned)
    softStartK: 3,          // gap limit: setpoint at most 3 K above the actual flow, so the FTC
                            // stays near its minimum frequency (log 27/11: big gap -> 110 Hz, flow 46 °C, COP ~2)
    // ---- v4.7: soft warm-up (user 30/11): the FTC decides the compressor frequency itself and runs
    // 100-110 Hz after hot water / with cold radiator water (COP ~2.1 vs ~2.8 at 40-55 Hz).
    softWarm: true,         // dashboard switch 'Zachte opwarming'
    hzSoft: 65,             // above this frequency: setpoint below the flow, so the FTC slows down
    softBelowK: 2,          // ... this far below the flow
    softFloorK: 3,          // never more than this below the flow (FTC stops at flow >= setpoint + ~4 K)
    rampKMin: 0.4,          // setpoint rises at most 0.4 K per minute (sim 30/11: 0.2 -> +1 start/day)
    afterDhwMin: 10,        // after hot water: start from the return (radiator) water + 2 K
    hzPenalty: 0.25,        // plan: COP x (1 - 0.15 per minimum output above 1x) at higher frequency
    // ---- office (V0, sensor 'binnen_bureau'): weekdays 9-16 between 19 and 20 °C ----
    office: { on: true, days: [1, 2, 3, 4, 5], from: '09:00', to: '16:00', min: 19, aim: 19.5 },
    // ---- night plan: the night temperature is the goal at the END of the night ----
    nightPlan: true,        // with weekly schedule + 'Aanvoer door EMS'
    nightDipK: 1.0,         // the room may dip this far below the night temperature in between
    nightBoostK: 5,         // 'heat harder' option: flow this much above the curve
    houseC: 25,             // thermal mass kWh/K (log 25/11: 0.25-0.33 K/h cooling at ~1 °C), learned
    // ---- fewer compressor starts (v4.1): the compressor cannot modulate below ~9 kW ----
    antiCycle: true,
    cycleChaseK: 2.5,       // at MINIMUM frequency and flow >= setpoint + 2.5 K: raise the setpoint (FTC stops at ~ +4 K)
    cycleMarginK: 1.5,      // ... to the actual flow - 1.5 K
    cycleCapK: 2,           // never more than the planned flow + 2 K (v4.1: +6 -> runaway to 46 °C on 27/11)
    // (v4.1 long pause removed in v4.4: the day plan decides when to pause)
    // ---- hot water: Eco / Normal and COP-aware timing (v4.2) ----
    // log 25-26/11 (Normal): compressor up to 108 Hz, flow ~60 °C for a 45 °C tank, COP 1.25-1.53
    dhwModeSel: 'auto',     // 'auto' (Eco from dhwEcoMinOut), 'eco', 'normal'
    dhwEcoMinOut: -3,       // auto: Eco when the outside temperature at the start is >= this
    dhwCopPlan: true,       // choose the run on price / expected COP (instead of price only)
    dhwDrawPlan: true,      // v4.12.7: plan with the expected tank temperature (learned draws)
    dhwNormalLiftK: 14,     // flow above the tank target during a run (measured ~14 K in Normal)
    dhwEcoLiftK: 8,         // assumed for Eco (lower flow temperature); only used to rank quarters
    dhwBaseCop: 1.45,       // savings baseline: the old FTC runs (Normal) measured COP 1.25-1.53 on 25-26/11
    copEta: 0.32            // COP model: copEta * (flow+273)/(flow-outside) (log: 2.0 @46 °C, 3.6 @28 °C)
};

const ctx = context.get('wp', STORE) || {};
const st = Object.assign({
    mode: 'ZELFSTANDIG', holidayUntil: null, roomBase: null, roomOverride: null,
    learn: { rateKh: 45, n: 0, rateKhEco: 25, nEco: 0 }, lastLegioTs: NOW, jobs: {}, run: null, closing: [],
    ledger: {}, pvSince: null, pvDoneDate: null, lastDhwIn: null, forceOffUntil: null, log: [],
    lastEIn: null, lastEOut: null, lastDhwSeen: null, cop: { b: {}, s: [], lastTs: null }, v4: false,
    heat: { i: 0, lastTs: null, sent: null, sentTs: 0, toutAvg: null, block: false, origMode: null, wasActive: false, starts: [] }
}, ctx);
st.cfg = Object.assign({}, CFG_DEFAULT, st.cfg || {});
if (!st.cfg.sched || !Array.isArray(st.cfg.sched.days) || st.cfg.sched.days.length !== 7) st.cfg.sched = JSON.parse(JSON.stringify(CFG_DEFAULT.sched));
const cfg = st.cfg;
if (!st.v44) { cfg.peakBlock = false; cfg.heatPrice = false; cfg.cycleCapK = 2; st.v44 = true; }
if (cfg.boostFactor > 1.5) cfg.boostFactor = 1.35;
if (cfg.startCost < 0.1) cfg.startCost = 0.10;   // v4.4: replaced by the day plan
if (!cfg.office || !Array.isArray(cfg.office.days)) cfg.office = JSON.parse(JSON.stringify(CFG_DEFAULT.office));
// v4.6.2: office schedule per weekday (index = JS getDay): {on, aim, from, to}; migrated once
// from the old single setting (days list + one aim/from/to)
if (!Array.isArray(cfg.office.week) || cfg.office.week.length !== 7) {
    const o = cfg.office;
    cfg.office.week = [0, 1, 2, 3, 4, 5, 6].map(d => ({ on: o.days.includes(d), aim: Number(o.aim) || 19.5, from: o.from || '09:00', to: o.to || '16:00' }));
}
if (!cfg.refill || typeof cfg.refill !== 'object') cfg.refill = JSON.parse(JSON.stringify(CFG_DEFAULT.refill));
// v4.8.0: legionella with the compressor only (55 °C + 60 min hold) instead of 60/58 °C
if (!st.v48) { cfg.legioTarget = 55; cfg.legioReached = 55; st.v48 = true; }
st.legio = st.legio || { hold: null, last: null, tries: [] };

const eco = global.get('ecodan') || { v: {}, lastRx: 0 };
const ems = global.get('ecodan_ems') || {};
const wr = global.get('ecodan_writer') || {};
const v = eco.v || {};
const n = x => { const y = parseFloat(x); return isFinite(y) ? y : null; };
const pad = x => String(x).padStart(2, '0');
const dkey = ts => { const d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const hm = ts => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const at = (ts, h, dayOffset) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (dayOffset || 0), h, 0, 0, 0).getTime(); };
const log = t => { st.log.unshift(hm(NOW) + ' ' + t); if (st.log.length > 15) st.log.length = 15; };
// v4.10.0 extreme price day (user 2/12): global ems_extreme_v1 from the EMS tab ('Extreme
// stroomprijs'): quarters with an all-in price >= max(60 c, 1.5 x 7-day median), only on days
// with >= 2 h of them. Hot water never runs in such a quarter (no other moment in the window ->
// the run is skipped and shown in red), the night run goes to 50 °C, the house is heated up to
// +1 K above the normal band in the 8 h before a block and may cool to -1 K during it.
const XP_DIP_K = 1.0, XP_UP_K = 1.0, XP_PRE_H = 8, XP_NIGHT_DHW = 50;
const XP = (() => { const x = global.get('ems_extreme_v1'); return x && x.v === 1 && Array.isArray(x.q) && x.ts > NOW - 3 * H ? x : null; })();
const xpSet = new Set(XP ? XP.q : []);
const xpAt = ts => xpSet.has(Math.floor(ts / Q) * Q);
const xpDay = ts => !!(XP && XP.days && XP.days[dkey(ts)]);
const xpNextStart = ts => { let b = null; for (const k of (XP && XP.blocks) || []) if (k.from > ts && (b === null || k.from < b)) b = k.from; return b; };
const r1 = x => x === null || x === undefined ? null : Math.round(x * 10) / 10;

const linkOk = eco.lastRx && NOW - eco.lastRx < 3 * 60000 && v.link === 'ok';
const tank = n(v.dhwTemp);
const status = v.status || '';
const dhwActive = status === 'dhw' || status === 'legionella';

// ---------------------------------------------------------------- hot-water draw profile (v4.12.7)
// The tank sensor drops when the family showers (log 6-19/12: every morning from ~48 to 15-20 °C,
// weekdays ~06:00-09:30, weekend ~08:30-11:00; a smaller draw most evenings). The planner learns the
// mean drop per quarter of the day (weekday / weekend, EWMA 0.3 per day, standby loss included) and
// plans every run with the tank temperature EXPECTED at its start. 19/12: the afternoon run was
// planned short at night (tank 48 °C); only after the showers (09:30, 20 °C) did it become a 45 min
// run, and the EMS charged its battery reserve (peak cap) at 23.5-24.4 c instead of 20.7 c at 06:00.
// Not learned: quarters with hot water (run, 3-way valve), no link, holiday mode.
// Seed: ecodan log 25/11-18/12 (18 weekdays, 6 weekend days).
const DRAW_SEED_WK = [0.1, 0, 0, 0, 0, 0, 0, 0.1, 0, 0.1, 0, 0.2, 0, 0, 0.1, 0.2, 0.1, 0.2, 0.1, 0.3, 0.1, 0.3, 0.4, 0.2, 0.1, 0.4, 2.9, 0.3, 1.9, 1.8, 0.3, 1.2, 7.1, 2.8, 2.5, 1.2, 0, 2.9, 5.1, 0, 0, 0, 0.1, 0, 0.1, 0.1, 0, 0, 0, 0.2, 0, 0, 0.2, 0.2, 0.1, 0.2, 0.1, 0.3, 0.2, 0.1, 0.3, 0.2, 0.1, 0.3, 0.1, 0.1, 0.2, 0.3, 1, 0.2, 2.2, 0.7, 0.8, 0.7, 0.6, 0.7, 0.5, 0.5, 1.6, 3.3, 0.2, 0.1, 1.7, 0.8, 0.3, 0.1, 1.9, 2, 0.3, 1.8, 0.1, 0, 0, 0, 0, 0];
const DRAW_SEED_WE = [0.1, 0.2, 0.1, 0, 0.1, 0.1, 0.2, 0, 0.1, 0.1, 0.1, 0.1, 0.1, 0, 0.1, 0, 0, 0.5, 0, 0, 0, 0, 0.3, 0.1, 0.3, 0.4, 0.2, 0.1, 0.2, 0.3, 0.2, 0, 0.1, 0.1, 0, 3.6, 1.7, 5.4, 2, 5.1, 3, 0.2, 4.4, 5.7, 2.9, 0.2, 0, 0, 0.2, 0, 0.1, 0, 0, 0.5, 0.3, 0.1, 0.1, 0.1, 0.2, 0.1, 0.1, 0.3, 0.9, 1.2, 0.2, 0.4, 0.3, 0.1, 0.5, 2.7, 2.9, 1.7, 0.5, 1.6, 0.6, 0.2, 0.3, 4.9, 0.4, 0.6, 3.5, 1, 0.7, 0.1, 4, 0, 0.1, 0, 0.1, 0, 0, 0, 0.1, 0, 0.1, 0];
const DRAW_ALPHA = 0.3, DRAW_FLOOR = 15, DRAW_MIN_Q = 72, DRAW_LATE_K = 8;
const qIdx = ts => { const d = new Date(ts); return d.getHours() * 4 + Math.floor(d.getMinutes() / 15); };
const isWe = ts => { const d = new Date(ts).getDay(); return d === 0 || d === 6; };
const drawOk = x => x && x.v === 1 && Array.isArray(x.wk) && x.wk.length === 96 && Array.isArray(x.we) && x.we.length === 96;
const DR = st.draw = drawOk(st.draw) ? st.draw : { v: 1, wk: DRAW_SEED_WK.slice(), we: DRAW_SEED_WE.slice(), days: { wk: 0, we: 0 }, q: null, day: null };
DR.days = DR.days || { wk: 0, we: 0 };
function drawFold(day) {
    const k = Object.keys(day.d);
    if (k.length < DRAW_MIN_Q) return;
    const prof = day.we ? DR.we : DR.wk;
    for (const i of k) prof[i] = Math.round(((1 - DRAW_ALPHA) * prof[i] + DRAW_ALPHA * day.d[i]) * 100) / 100;
    DR.days[day.we ? 'we' : 'wk']++;
}
{
    const qs = Math.floor(NOW / Q) * Q;
    const busy = dhwActive || v.threeWay === 'on' || !!st.run || !linkOk || tank === null || st.mode === 'VAKANTIE';
    if (DR.q && DR.q.s !== qs) {
        // close the previous quarter: drop = tank at its start - tank at the start of this one
        if (DR.q.s === qs - Q && !DR.q.dirty && !busy && DR.q.T0 !== null && NOW - qs < 3 * 60000) {
            const dk = dkey(DR.q.s);
            if (!DR.day || DR.day.date !== dk) {
                if (DR.day) drawFold(DR.day);
                DR.day = { date: dk, we: isWe(DR.q.s), d: {} };
            }
            DR.day.d[qIdx(DR.q.s)] = Math.round(Math.max(0, DR.q.T0 - tank) * 10) / 10;
        }
        DR.q = null;
    }
    if (!DR.q) DR.q = { s: qs, T0: busy || NOW - qs >= 3 * 60000 ? null : tank, dirty: busy || NOW - qs >= 3 * 60000 };
    else if (busy) DR.q.dirty = true;
}
// expected drop of the tank temperature (K) between two moments
function drawK(fromTs, toTs) {
    if (!cfg.dhwDrawPlan || !(toTs > fromTs)) return 0;
    let sum = 0;
    for (let t = Math.floor(fromTs / Q) * Q; t < toTs; t += Q) {
        const a = Math.max(t, fromTs), b = Math.min(t + Q, toTs);
        sum += (Number((isWe(t) ? DR.we : DR.wk)[qIdx(t)]) || 0) * (b - a) / Q;
    }
    return sum;
}
// expected tank temperature at ts: never above now, never below DRAW_FLOOR (unless already lower)
function tankAt(ts) {
    if (tank === null) return null;
    const k = drawK(NOW, ts);
    return k > 0 ? Math.max(Math.min(tank, DRAW_FLOOR), Math.round((tank - k) * 10) / 10) : tank;
}

// ---------------------------------------------------------------- outside temperature + learning (v4.4)
// The gate sensor (tab outdoor_poort_out, global 'buiten_poort') is more reliable than the
// Ecodan's own sensor next to the outdoor unit; the Ecodan is the fallback.
const L = st.learn;
L.fcBias = Array.isArray(L.fcBias) && L.fcBias.length === 4 ? L.fcBias : [0, 0, 0, 0];
const bp = global.get('buiten_poort');
const toutPoort = bp && NOW - bp.ts < 20 * 60000 && n(bp.t) !== null ? n(bp.t) : null;
const toutSrc = toutPoort !== null ? 'poort' : 'Ecodan';
const toutNow = toutPoort !== null ? toutPoort : n(v.outsideTemp);
const dayPart = ts => Math.floor(new Date(ts).getHours() / 6);
function fcRaw(ts) {                       // hourly forecast, linear between hours
    const t = Array.isArray(ems.temp) ? ems.temp : [];
    for (let i = 0; i + 1 < t.length; i++) {
        if (ts >= t[i][0] && ts < t[i + 1][0]) return t[i][1] + (t[i + 1][1] - t[i][1]) * (ts - t[i][0]) / (t[i + 1][0] - t[i][0]);
    }
    return null;
}
// forecast corrected with the learned difference to the gate sensor (per 6 h of the day)
function fcAt(ts) { const f = fcRaw(ts); return f === null ? null : f + L.fcBias[dayPart(ts)]; }

// ---------------------------------------------------------------- prices
const slots = Array.isArray(ems.slots) ? ems.slots : [];
const slotAt = ts => { for (const s of slots) if (ts >= s[0] && ts < s[0] + Q) return s; return null; };
function pvW(ts) {
    const p = ems.pvExp;
    if (!p || p.date !== dkey(ts)) return 0;
    const d = new Date(ts);
    return p.w[d.getHours() * 4 + Math.floor(d.getMinutes() / 15)] || 0;
}
// effective price of running the heat pump in this quarter
function effC(s, hpW) {
    const share = Math.min(1, pvW(s[0]) / (hpW || cfg.hpDhwW));
    return s[1] - (s[1] - s[2]) * share;
}
function avgPrice(startTs, quarters, eff, hpW) {
    let sum = 0;
    for (let i = 0; i < quarters; i++) {
        const s = slotAt(startTs + i * Q);
        if (!s) return null;
        sum += eff ? effC(s, hpW) : s[1];
    }
    return sum / quarters;
}
// Live effective price of the heat pump's own consumption: the part covered by
// PV that would otherwise be exported is valued at the injection price.
// HP power is estimated (compressor ~hpDhwW, booster 9 kW) - same basis as the plan.
function liveEffC() {
    const buy = n(ems.priceC), inj = n(ems.injC), grid = n(ems.pGrid);
    if (buy === null) return null;
    if (inj === null || grid === null) return buy;
    const hpW = cfg.hpDhwW + (v.booster === 'on' ? 9000 : 0);   // estimate
    const share = Math.min(1, Math.max(0, (hpW - grid) / hpW));
    return buy - (buy - inj) * share;
}

// ---------------------------------------------------------------- hot water mode + COP (v4.2)
// outside temperature at ts: hourly forecast from the EMS, else the Ecodan's own reading
function dhwToutAt(ts) {
    const f = fcAt(ts);
    if (f !== null) return f;
    return toutNow === null ? 3 : toutNow;
}
// Eco or Normal for a run starting at ts. Manual ("now") and legionella: Normal (fast / 60 °C).
function dhwModeFor(ts, reason) {
    if (reason === 'legio') return 'normal';
    if (cfg.dhwModeSel === 'normal') return 'normal';
    if (cfg.dhwModeSel === 'eco') return 'eco';
    if (reason === 'manual' || reason === 'refill') return 'normal';
    return dhwToutAt(ts) >= cfg.dhwEcoMinOut ? 'eco' : 'normal';
}
// expected COP of a hot-water run (same Carnot-type model as the heating)
function dhwCop(ts, mode, target) {
    const sink = target + (mode === 'eco' ? cfg.dhwEcoLiftK : cfg.dhwNormalLiftK);
    return cfg.copEta * (sink + 273) / Math.max(15, sink - dhwToutAt(ts));
}
st.learn.rateKhEco = st.learn.rateKhEco || 25;
st.learn.nEco = st.learn.nEco || 0;

// ---------------------------------------------------------------- jobs
// v4.8.0: days since the last success at ts; due from legioMinDays, on the warmest afternoon,
// at the latest from legioForceDays
const legioDays = ts => (ts - st.lastLegioTs) / DAY;
function aftTemp(dl) {                       // mean forecast 12-16 h of the afternoon ending at dl
    let s = 0, k = 0;
    for (let h = 12; h <= 16; h++) { const f = fcAt(at(dl, h, 0)); if (f !== null) { s += f; k++; } }
    return k >= 3 ? s / k : null;
}
function aftPv(dl) {                         // v4.12.0: forecast PV (kWh) 11-16 h on the day of dl
    const p = ems.pvDay;
    if (!p || !p.days) return null;
    const v = p.days[dkey(dl)];
    return typeof v === 'number' && isFinite(v) ? v : null;
}
function legioDueFor(dl) {
    if (!cfg.legionella) return false;
    const d = legioDays(dl);
    if (d < cfg.legioMinDays - 0.5) return false;
    if (d >= cfg.legioForceDays - 0.5) return true;
    const a = aftTemp(dl), b = aftTemp(dl + DAY);
    if (a !== null && b !== null && b >= a + cfg.legioWarmerK) return false;   // tomorrow clearly warmer
    // v4.12.0: tomorrow clearly sunnier (PV 11-16 h from the forecast; bridge 'pvDay')
    const pa = aftPv(dl), pb = aftPv(dl + DAY);
    if (pa !== null && pb !== null && pb >= pa + cfg.legioSunKwh && pb >= 1.5 * pa) return false;
    return true;
}
function legioDue() { return legioDueFor(at(NOW, cfg.afternoon.deadline, 0)); }
function jobsAround() {
    const list = [];
    for (const off of [0, 1]) {
        for (const kind of ['morning', 'afternoon']) {
            const w = cfg[kind];
            const dl = at(NOW, w.deadline, off);
            const from = kind === 'morning' ? at(dl, w.from, -1) : at(dl, w.from, 0);
            if (dl <= NOW - H) continue;                // long gone
            list.push({ key: dkey(dl) + ' ' + pad(w.deadline) + ':00', kind: kind, from: from, dl: dl, base: at(dl, w.baseStart, 0) });
        }
    }
    return list.sort((a, b) => a.dl - b.dl);
}
function runQuarters(target, from, mode) {
    const rise = Math.max(0, target - (from === null ? 20 : from)) + 2;   // +2 K standby/draw margin
    // v4.8.0: above 50 °C the compressor heats the tank more slowly (smaller temperature lift)
    const rate = (mode === 'eco' ? st.learn.rateKhEco : st.learn.rateKh) * (target > 50 ? 0.7 : 1);
    // v4.6.2: with the peak guard the run may pause briefly at the end of a quarter
    // (capacity tariff): plan 15 % longer
    const pgx = global.get('peak_guard_v1');
    const peakF = pgx && pgx.enabled !== false && pgx.active ? 1.15 : 1;
    const hours = (rise / Math.max(10, rate)) * peakF + 10 / 60;
    return Math.min(16, Math.max(2, Math.ceil(hours * 4)));
}
function plan(job) {
    const legio = job.kind === 'afternoon' && legioDueFor(job.dl);
    const target = legio ? cfg.legioTarget
        : (job.kind === 'morning' && xpDay(job.dl) ? Math.max(cfg.dhwTarget, XP_NIGHT_DHW) : cfg.dhwTarget);
    // v4.8.0: a legionella run ends early enough for the 60 min hold before the evening showers
    const finishMin = legio ? Math.max(cfg.finishMarginMin, cfg.legioHoldMin) : cfg.finishMarginMin;
    const reason = legio ? 'legio' : 'plan';
    const first = Math.max(job.from, Math.floor(NOW / Q) * Q);
    let best = null, xpHit = false, lateHit = false;
    // v4.2: per start time its own mode (outside temperature) and duration; score =
    // price per kWh of HEAT (effective price / expected COP) when dhwCopPlan is on
    // v4.12.7: duration from the tank temperature expected at t; no start before the expected
    // showers of this window (>= DRAW_LATE_K still to come before the deadline: the water heated now
    // would be gone, and at the start the full tank would mark the run 'not needed'), unless
    // no other moment is left (second pass)
    for (let pass = 0; pass < 2 && !(pass === 1 && (best || !lateHit)); pass++)
    for (let t = Math.ceil(job.from / Q) * Q; t <= job.dl; t += Q) {
        if (t < first) continue;
        if (pass === 0 && cfg.dhwDrawPlan && drawK(t, job.dl) >= DRAW_LATE_K) { lateHit = true; continue; }
        const mode = dhwModeFor(t, reason);
        const Dt = runQuarters(target, tankAt(t), mode);
        if (t > job.dl - finishMin * 60000 - Dt * Q) continue;
        if (XP) { let hit = false; for (let i = 0; i < Dt; i++) if (xpAt(t + i * Q)) hit = true; if (hit) { xpHit = true; continue; } }
        const a = avgPrice(t, Dt, true);
        if (a === null) continue;
        let sc = a;
        if (cfg.dhwCopPlan) {
            let c = 0;
            for (let i = 0; i < Dt; i++) c += dhwCop(t + i * Q + Q / 2, mode, target) / Dt;
            sc = a / Math.max(0.5, c) * 2.5;      // scaled back to ~c/kWh electricity at COP 2.5
        }
        if (!best || sc < best.sc - 0.05 || (Math.abs(sc - best.sc) <= 0.05 && t > best.start)) best = { start: t, avg: a, sc: sc, mode: mode, D: Dt };
    }
    // v4.10.0: every possible moment falls in an extreme-price quarter -> skip this run
    if (!best && xpHit) return { start: first, end: first, quarters: 0, avg: null, baseAvg: null, target: target, legio: legio, fallback: false,
        pvShare: 0, mode: dhwModeFor(first, reason), cop: null, skipX: true };
    const D = best ? best.D : runQuarters(target, tankAt(first), dhwModeFor(first, reason));
    const baseAvg = avgPrice(job.base, D, job.kind === 'afternoon');
    // afternoon run mostly on PV that would be exported: store extra heat (55 °C)
    let pvShare = 0;
    if (best && job.kind === 'afternoon') {
        for (let i = 0; i < D; i++) pvShare += Math.min(1, pvW(best.start + i * Q) / cfg.hpDhwW) / D;
    }
    let tgt = target;
    if (!legio && cfg.pvBoost && pvShare >= 0.6) tgt = Math.max(target, cfg.pvBoostTarget);
    if (!best) {
        // no prices or too late: start as soon as the window is open
        best = { start: Math.max(first, job.from), avg: null, fallback: true, mode: dhwModeFor(Math.max(first, job.from), reason) };
    }
    const cop = Math.round(dhwCop(best.start, best.mode, tgt) * 10) / 10;
    return { start: best.start, end: best.start + D * Q, quarters: D, avg: best.avg, baseAvg: baseAvg, target: tgt, legio: legio, fallback: !!best.fallback, pvShare: pvShare,
        mode: best.mode, cop: cop, tankExp: tankAt(best.start) };
}

// ---------------------------------------------------------------- runs
function startRun(reason, target, jobKey, extra) {
    st.run = Object.assign({ reason: reason, target: target, jobKey: jobKey || null, phase: 'starting', startTs: NOW, phaseTs: NOW, reforce: 0,
        t0: tank, sawDhw: false, lastDhwTs: null, kwh: 0, cost: 0, forceTries: 0, mode: dhwModeFor(NOW, reason), kwhOut: 0 }, extra || {});
    log('start warm water (' + ({ plan: 'gepland', pv: 'PV-overschot', manual: 'manueel', legio: 'legionella', refill: 'terug opwarmen' }[reason] || reason) +
        ', ' + (st.run.mode === 'eco' ? 'Eco' : 'Normaal') + ') doel ' + target + ' °C, boiler ' + (tank === null ? '?' : tank) + ' °C');
}
function legioTry(why) {                 // v4.8.0: failed legionella attempt (for the dashboard)
    const r = st.run;
    st.legio.tries = (st.legio.tries || []).concat([{ ts: r.startTs, max: r.maxT === undefined ? tank : r.maxT, holdMin: 0, ok: false, why: why }]).slice(-8);
}
function endRun(why) {
    const r = st.run;
    if (!r) return;
    const mins = (NOW - r.startTs) / 60000;
    if (r.sawDhw && r.t0 !== null && tank !== null && mins >= 15 && tank > r.t0 + 3 && r.reason !== 'legio') {
        const rate = (tank - r.t0) / (mins / 60);
        if (rate >= 10 && rate <= 90) {
            if (r.mode === 'eco') {
                st.learn.rateKhEco = Math.round((st.learn.nEco ? 0.7 * st.learn.rateKhEco + 0.3 * rate : rate) * 10) / 10;
                st.learn.nEco++;
            } else {
                st.learn.rateKh = Math.round((st.learn.n ? 0.7 * st.learn.rateKh + 0.3 * rate : rate) * 10) / 10;
                st.learn.n++;
            }
        }
    }
    if (r.jobKey && st.jobs[r.jobKey]) st.jobs[r.jobKey].status = 'klaar';
    st.closing.push({ reason: r.reason, jobKey: r.jobKey, baseTs: r.baseTs || null, startTs: r.startTs, endTs: NOW,
        kwh: r.kwh, cost: r.cost, finalizeAt: NOW + 15 * 60000, mode: r.mode || 'normal', kwhOut: r.kwhOut || 0, tout: n(v.outsideTemp) });
    st.forceOffUntil = NOW + 10 * 60000;    // make sure a forced DHW does not linger
    log('einde warm water: ' + why + ' (' + Math.round(mins) + ' min, boiler ' + (tank === null ? '?' : tank) + ' °C)');
    st.run = null;
}

// ---------------------------------------------------------------- energy + savings
function ledgerDay(ts) {
    const k = dkey(ts);
    return st.ledger[k] = st.ledger[k] || { kwh: 0, cost: 0, planKwh: 0, planCost: 0, baseCost: 0, saving: 0, runs: 0, manKwh: 0, manCost: 0 };
}
// v4.0.0: the per-category counters (dhwIn, heatIn, ...) only report YESTERDAY's
// totals at midnight. The live counters energyInToday / energyOutToday (0.1 kWh
// steps, about once a minute) are used instead; the consumption is booked as
// DHW while the 3-way valve is on DHW (or was so in the last 2 minutes).
function counterDelta(cur, last, maxStep) {
    if (cur === null || last === null || last === undefined) return 0;
    let d = cur - last;
    if (d < 0) d = cur;                // counter restarted at midnight
    if (d > maxStep) d = 0;            // implausible jump (reboot): ignore
    return d;
}
// Half-hour buckets (48 h) for the COP chart: energy in/out, average flow and
// return temperature, and seconds per operating state; plus a per-sample list
// for a rolling 1-hour COP.
const SLOT = 30 * 60000;
const slotKey = ts => { const t = Math.floor(ts / SLOT) * SLOT, d = new Date(t); return dkey(t) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
function opState() {
    if (v.defrost === 'on') return 'df';
    if (dhwActive || v.threeWay === 'on') return 'dhw';
    if (v.compressor === 'on') return 'heat';
    return 'idle';
}
function trackCop(dIn, dOut) {
    if (!st.cop || typeof st.cop !== 'object' || !st.cop.b) st.cop = { b: {}, s: [], lastTs: null };
    const c = st.cop;
    const b = c.b[slotKey(NOW)] = c.b[slotKey(NOW)] || { i: 0, o: 0, f: 0, r: 0, n: 0, heat: 0, dhw: 0, df: 0, idle: 0, to: 0, nt: 0 };
    if (toutNow !== null) { b.to = (b.to || 0) + toutNow; b.nt = (b.nt || 0) + 1; }
    b.i += Math.max(0, dIn); b.o += Math.max(0, dOut);
    if (opState() !== 'dhw') { b.ih = (b.ih || 0) + Math.max(0, dIn); b.oh = (b.oh || 0) + Math.max(0, dOut); }   // v4.4: heating only
    const ft = n(v.flowTemp), rt = n(v.returnTemp);
    if (ft !== null && rt !== null) { b.f += ft; b.r += rt; b.n++; }
    // time per operating state (only while the ESP link is fresh)
    const dt = c.lastTs ? Math.min(60, (NOW - c.lastTs) / 1000) : 0;
    if (dt > 0 && eco.lastRx && NOW - eco.lastRx < 3 * 60000) b[opState()] += dt;
    c.lastTs = NOW;
    if (dIn > 0 || dOut > 0) c.s.push([NOW, dIn, dOut]);
}
function copHousekeeping() {
    if (!st.cop || !st.cop.b) return;
    st.cop.s = st.cop.s.filter(x => x[0] > NOW - H);
    for (const k of Object.keys(st.cop.b)) {
        const ts = new Date(k.replace(' ', 'T') + ':00').getTime();
        if (!(ts > NOW - 48 * H)) delete st.cop.b[k];
    }
}
function trackEnergy() {
    const eIn = n(v.energyInToday), eOut = n(v.energyOutToday);
    const dIn = counterDelta(eIn, st.lastEIn, 3);
    const dOut = counterDelta(eOut, st.lastEOut, 12);
    if (eIn !== null) st.lastEIn = eIn;
    if (eOut !== null) st.lastEOut = eOut;
    trackCop(dIn, dOut);
    if (dhwActive || v.threeWay === 'on') st.lastDhwSeen = NOW;
    const onDhw = st.lastDhwSeen && NOW - st.lastDhwSeen < 2 * 60000;
    if (onDhw && dOut > 0) {
        const tgt = st.run || st.closing[st.closing.length - 1];
        if (tgt && (st.run || NOW < tgt.finalizeAt)) tgt.kwhOut = (tgt.kwhOut || 0) + dOut;
    }
    const delta = onDhw ? dIn : 0;
    if (delta <= 0) return;
    const price = liveEffC();
    const cost = price === null ? 0 : delta * price / 100;
    const L = ledgerDay(NOW);
    L.kwh += delta; L.cost += cost;
    // attribute to the running run, or to a run that just ended (late counter)
    const target = st.run || st.closing[st.closing.length - 1];
    if (target && (st.run || NOW < target.finalizeAt)) { target.kwh += delta; target.cost += cost; }
}
function finalizeClosing() {
    st.closing = st.closing.filter(c => {
        if (NOW < c.finalizeAt) return true;
        // v4.2: COP of this run (Ecodan counters incl. the 15 min tail), per mode for the dashboard
        if (c.kwh >= 0.5 && c.kwhOut > 0) {
            st.dhwRuns = (st.dhwRuns || []).concat([{ ts: c.startTs, mode: c.mode || 'normal', min: Math.round((c.endTs - c.startTs) / 60000),
                kwh: Math.round(c.kwh * 10) / 10, cop: Math.round(c.kwhOut / c.kwh * 100) / 100, tout: c.tout }]).slice(-20);
        }
        const L = ledgerDay(c.startTs);
        L.runs++;
        if (c.reason === 'manual' || c.reason === 'refill') { L.manKwh += c.kwh; L.manCost += c.cost; return false; }
        // baseline: same energy at the old FTC time (04:00 / 13:00) of that day
        const quarters = Math.max(1, Math.round((c.endTs - c.startTs) / Q));
        const job = c.jobKey ? st.jobs[c.jobKey] : null;
        const baseTs = c.baseTs || (job ? job.base : at(c.startTs, cfg.afternoon.baseStart, 0));
        const kind = job ? job.kind : 'afternoon';
        // same average heat-pump power as the real run (booster runs draw far more than PV covers)
        const avgW = c.kwh * 1000 / Math.max(0.25, (c.endTs - c.startTs) / H);
        const bAvg = avgPrice(baseTs, quarters, kind === 'afternoon', avgW);
        L.planKwh += c.kwh; L.planCost += c.cost;
        if (bAvg !== null && c.kwh > 0) {
            // v4.2: baseline = the same HEAT made the old way (Normal, old FTC time):
            // heat / measured Normal COP; without a heat reading: the same kWh as now
            const baseKwh = c.kwhOut > 0 ? c.kwhOut / cfg.dhwBaseCop : c.kwh;
            const base = baseKwh * bAvg / 100;
            L.baseCost += base; L.saving += base - c.cost;
        }
        return false;
    });
}
function sumLedger(days) {
    const r = { kwh: 0, cost: 0, saving: 0, baseCost: 0, runs: 0 };
    const start = days === 'gisteren' ? at(NOW, 0, -1) : at(NOW, 0, -(days - 1));
    const end = days === 'gisteren' ? at(NOW, 0, 0) : NOW + 1;
    for (const k of Object.keys(st.ledger)) {
        const t = new Date(k + 'T12:00:00').getTime();
        if (t < start || t >= end) continue;
        const L = st.ledger[k];
        r.kwh += L.kwh; r.cost += L.cost; r.saving += L.saving; r.baseCost += L.baseCost; r.runs += L.runs;
    }
    return r;
}

// ---------------------------------------------------------------- schedule + price peaks
const toMin = s => { const a = String(s).split(':'); return (+a[0]) * 60 + (+a[1]); };
const atMin = (ts, mins, dayOffset) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (dayOffset || 0), 0, mins, 0, 0).getTime(); };
// room target of the weekly schedule at time ts: {t, phase, next}
function schedTarget(ts) {
    const days = cfg.sched.days, d = new Date(ts), wd = d.getDay();
    const mins = d.getHours() * 60 + d.getMinutes();
    const today = days[wd], yest = days[(wd + 6) % 7], tomo = days[(wd + 1) % 7];
    const df = toMin(today.df), nf = toMin(today.nf);
    if (mins >= df && mins < nf) return { t: today.d, phase: 'dag', next: atMin(ts, nf, 0) };
    if (mins >= nf) {
        const dfT = atMin(ts, toMin(tomo.df), 1), riseT = tomo.d - today.n;
        const LT = riseT > 0 ? Math.min(300, Math.max(30, riseT * (st.learn.rampMinPerK || cfg.rampMinPerK))) : 0;
        return { t: today.n, phase: 'nacht', next: dfT, rampFrom: dfT - LT * 60000 };
    }
    // early morning: still last night's setting, warm up gradually before 'day'
    const rise = today.d - yest.n;
    const L = Math.min(300, Math.max(30, rise * (st.learn.rampMinPerK || cfg.rampMinPerK)));
    if (rise > 0 && mins >= df - L) {
        // low-temperature heating is slow: aim for the day temperature from the start of the window
        return { t: today.d, phase: 'opwarmen', next: atMin(ts, df, 0), dayAt: atMin(ts, df, 0) };
    }
    return { t: yest.n, phase: 'nacht', next: atMin(ts, df, 0), rampFrom: atMin(ts, df, 0) - (rise > 0 ? L : 0) * 60000 };
}
// most expensive quarters per day as blocks [{from, to}]
// (v4.4: price peaks removed: the day plan weighs price, COP and heat need)

// ---------------------------------------------------------------- commands
if (msg.topic === 'cmd' && msg.payload && typeof msg.payload === 'object') {
    const c = msg.payload;
    if (c.action === 'mode' && ['EMS', 'ZELFSTANDIG', 'VAKANTIE'].includes(c.mode)) {
        if (st.mode !== c.mode) log('modus: ' + st.mode + ' → ' + c.mode);
        st.mode = c.mode;
        if (c.mode === 'VAKANTIE') {
            const u = c.until ? new Date(c.until + 'T00:00:00').getTime() : null;
            st.holidayUntil = (u && u > NOW) ? u : null;
            if (st.run && st.run.reason !== 'manual') endRun('vakantie');
        } else st.holidayUntil = null;
    } else if (c.action === 'dhwNow') {
        const t = Math.min(60, Math.max(40, n(c.target) || cfg.dhwTarget));
        if (st.run) endRun('vervangen door manuele opdracht');
        startRun('manual', t, null);
    } else if (c.action === 'dhwStop') {
        if (st.run) { st.run.stopReq = true; endRun('gestopt via dashboard'); }
    } else if (c.action === 'room') {
        const t = n(c.temp);
        if (t !== null && t >= 10 && t <= 28) {
            const hrs = n(c.hours) || 0;
            if (hrs > 0) { st.roomOverride = { temp: Math.round(t * 2) / 2, until: NOW + hrs * H }; log('kamer tijdelijk ' + t + ' °C (' + hrs + ' u)'); }
            else if (cfg.sched.on) { const sn = schedTarget(NOW); st.roomOverride = { temp: Math.round(t * 2) / 2, until: sn.next }; log('kamer ' + t + ' °C tot ' + hm(sn.next) + ' (volgende schakeltijd)'); }
            else { st.roomBase = Math.round(t * 2) / 2; st.roomOverride = null; log('kamerdoel ' + st.roomBase + ' °C'); }
        }
    } else if (c.action === 'roomReset') {
        st.roomOverride = null; log('tijdelijke kamertemperatuur gestopt');
    } else if (c.action === 'cfg' && c.cfg && typeof c.cfg === 'object') {
        for (const k of ['pvBoost', 'legionella']) if (typeof c.cfg[k] === 'boolean') cfg[k] = c.cfg[k];
        if (n(c.cfg.dhwTarget) !== null) cfg.dhwTarget = Math.min(55, Math.max(40, n(c.cfg.dhwTarget)));
        if (typeof c.cfg.heatEms === 'boolean' && c.cfg.heatEms !== cfg.heatEms) {
            cfg.heatEms = c.cfg.heatEms; st.heat.i = 0; st.heat.sent = null;
            log('verwarming door EMS ' + (cfg.heatEms ? 'AAN' : 'UIT'));
        }
        if (typeof c.cfg.heatPrice === 'boolean') cfg.heatPrice = c.cfg.heatPrice;
        if (typeof c.cfg.haardBlock === 'boolean') cfg.haardBlock = c.cfg.haardBlock;
        if (typeof c.cfg.peakBlock === 'boolean') cfg.peakBlock = c.cfg.peakBlock;
        if (typeof c.cfg.nightPlan === 'boolean') cfg.nightPlan = c.cfg.nightPlan;
        if (['auto', 'eco', 'normal'].includes(c.cfg.dhwModeSel)) { cfg.dhwModeSel = c.cfg.dhwModeSel; log('warm water stand: ' + cfg.dhwModeSel); }
        if (c.cfg.refill && typeof c.cfg.refill === 'object') {
            const R = cfg.refill, o = c.cfg.refill;
            if (n(o.belowDelta) !== null) R.below = Math.max(25, Math.min(42, R.below + n(o.belowDelta)));
            if (typeof o.on === 'boolean' && o.on !== R.on) {
                R.on = o.on; R.until = o.on ? NOW + R.hours * H : null;
                log('meteen terug opwarmen onder ' + R.below + ' °C: ' + (o.on ? 'AAN tot ' + hm(R.until) + ' (' + R.hours + ' u)' : 'UIT'));
            }
        }
        if (n(c.cfg.dhwEcoMinOutDelta) !== null) cfg.dhwEcoMinOut = Math.max(-15, Math.min(10, cfg.dhwEcoMinOut + n(c.cfg.dhwEcoMinOutDelta)));
        if (typeof c.cfg.dhwCopPlan === 'boolean') cfg.dhwCopPlan = c.cfg.dhwCopPlan;
        if (typeof c.cfg.dhwDrawPlan === 'boolean') { cfg.dhwDrawPlan = c.cfg.dhwDrawPlan; log('verwacht tapwaterverbruik in de planning ' + (cfg.dhwDrawPlan ? 'AAN' : 'UIT')); }
        if (typeof c.cfg.dayPlan === 'boolean') { cfg.dayPlan = c.cfg.dayPlan; log('dagplanning ' + (cfg.dayPlan ? 'AAN' : 'UIT')); }
        if (c.cfg.office && typeof c.cfg.office === 'object') {
            const o = c.cfg.office;
            if (typeof o.on === 'boolean') cfg.office.on = o.on;
            if (Array.isArray(o.week) && o.week.length === 7) {
                const okH = x => /^\d{1,2}:\d{2}$/.test(String(x || ''));
                const mi = x => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(x || '')); return m ? +m[1] * 60 + +m[2] : null; };
                const okD = d => d && (d.on === false || (n(d.aim) !== null && n(d.aim) >= 15 && n(d.aim) <= 24 && okH(d.from) && okH(d.to) && mi(d.from) < mi(d.to)));
                if (o.week.every(okD)) {
                    cfg.office.week = o.week.map(d => ({ on: d.on !== false, aim: Math.round((n(d.aim) || 19.5) * 2) / 2,
                        from: okH(d.from) ? d.from : '09:00', to: okH(d.to) ? d.to : '16:00' }));
                    log('bureauschema bewaard');
                } else log('bureauschema NIET bewaard: ongeldige waarden');
            }
            if (n(o.minDelta) !== null) { cfg.office.min = Math.max(15, Math.min(23, cfg.office.min + n(o.minDelta))); cfg.office.aim = cfg.office.min + 0.5; }
            if (/^\d{1,2}:\d{2}$/.test(o.from || '')) cfg.office.from = o.from;
            if (/^\d{1,2}:\d{2}$/.test(o.to || '')) cfg.office.to = o.to;
            log('bureau: ' + (cfg.office.on ? 'werkdagen ' + cfg.office.from + '-' + cfg.office.to + ' min. ' + cfg.office.min + ' °C' : 'uit'));
        }
        if (n(c.cfg.dayDipDelta) !== null) cfg.dayDipK = Math.max(0, Math.min(1.5, Math.round((cfg.dayDipK + n(c.cfg.dayDipDelta)) * 10) / 10));
        if (n(c.cfg.bandUpDelta) !== null) cfg.bandUpK = Math.max(0.2, Math.min(2, Math.round((cfg.bandUpK + n(c.cfg.bandUpDelta)) * 10) / 10));
        if (typeof c.cfg.antiCycle === 'boolean') { cfg.antiCycle = c.cfg.antiCycle; log('minder compressorstarts ' + (cfg.antiCycle ? 'AAN' : 'UIT')); }
        if (typeof c.cfg.softWarm === 'boolean') { cfg.softWarm = c.cfg.softWarm; log('zachte opwarming ' + (cfg.softWarm ? 'AAN' : 'UIT')); }
        if (n(c.cfg.nightDipDelta) !== null) cfg.nightDipK = Math.max(0, Math.min(2, Math.round((cfg.nightDipK + n(c.cfg.nightDipDelta)) * 2) / 2));
        if (n(c.cfg.peakHours) !== null) cfg.peakHours = Math.min(4, Math.max(0.5, Math.round(n(c.cfg.peakHours) * 2) / 2));
        if (c.cfg.sched && typeof c.cfg.sched === 'object') {
            const okT = x => n(x) !== null && n(x) >= 10 && n(x) <= 25;
            const okH = x => typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
            if (typeof c.cfg.sched.on === 'boolean') cfg.sched.on = c.cfg.sched.on;
            if (Array.isArray(c.cfg.sched.days) && c.cfg.sched.days.length === 7 &&
                c.cfg.sched.days.every(d => d && okT(d.d) && okT(d.n) && okH(d.df) && okH(d.nf) && d.df < d.nf)) {
                cfg.sched.days = c.cfg.sched.days.map(d => ({ d: Math.round(n(d.d) * 2) / 2, n: Math.round(n(d.n) * 2) / 2, df: d.df, nf: d.nf }));
            } else if (c.cfg.sched.days) log('weekschema NIET bewaard: ongeldige waarden');
        }
        if (n(c.cfg.curveDelta) !== null) cfg.curveOffset = Math.max(-6, Math.min(6, Math.round((cfg.curveOffset + n(c.cfg.curveDelta)) * 2) / 2));
        log('instellingen aangepast');
    }
}

// ---------------------------------------------------------------- main logic
if (st.roomBase === null && n(v.z1Room) !== null) st.roomBase = n(v.z1Room);     // adopt current setpoint
if (st.roomOverride && NOW >= st.roomOverride.until) { st.roomOverride = null; log('tijdelijke kamertemperatuur voorbij'); }
if (st.mode === 'VAKANTIE' && st.holidayUntil && NOW >= st.holidayUntil) { st.mode = 'EMS'; st.holidayUntil = null; log('vakantie voorbij → EMS'); }
// v4.8.0 legionella: success = tank >= legioReached, then >= legioHoldMinTemp for legioHoldMin
// (whatever started it: legionella run, PV boost, manual run)
{
    const LG = st.legio;
    if (tank !== null) {
        if (LG.hold) {
            LG.hold.max = Math.max(LG.hold.max, tank);
            if (tank < cfg.legioHoldMinTemp) {
                log('legionella: boiler zakte naar ' + tank + ' °C na ' + Math.round((NOW - LG.hold.since) / 60000) + ' min (nodig ' + cfg.legioHoldMin + ' min ≥ ' + cfg.legioHoldMinTemp + ' °C)');
                LG.tries = (LG.tries || []).concat([{ ts: LG.hold.since, max: LG.hold.max, holdMin: Math.round((NOW - LG.hold.since) / 60000), ok: false, why: 'boiler zakte te snel' }]).slice(-8);
                LG.hold = null;
            } else if (NOW - LG.hold.since >= cfg.legioHoldMin * 60000) {
                st.lastLegioTs = NOW;
                LG.last = { ts: LG.hold.since, max: LG.hold.max, holdMin: cfg.legioHoldMin };
                LG.tries = (LG.tries || []).concat([{ ts: LG.hold.since, max: LG.hold.max, holdMin: cfg.legioHoldMin, ok: true }]).slice(-8);
                log('legionella geslaagd: ' + LG.hold.max + ' °C, ' + cfg.legioHoldMin + ' min ≥ ' + cfg.legioHoldMinTemp + ' °C');
                LG.hold = null;
            }
        } else if (tank >= cfg.legioReached && legioDays(NOW) >= 1) {
            LG.hold = { since: NOW, max: tank };
            log('legionella: boiler ' + tank + ' °C, nu ' + cfg.legioHoldMin + ' min ≥ ' + cfg.legioHoldMinTemp + ' °C aanhouden');
        }
    }
}

// v4.0.0 upgrade: the v3.9 ledger was based on dhwIn (yesterday's total at midnight): start clean
if (!st.v4) {
    st.ledger = {}; st.closing = []; st.v4 = true;
    if (st.run) { st.run.kwh = 0; st.run.cost = 0; }
    log('besparingen opnieuw gestart (nieuwe energiemeting v4.0.0)');
}
trackEnergy();
finalizeClosing();
copHousekeeping();

// running run: detect start/end
// v4.6.2: hot water pauses only for the rest of a quarter when even the battery cannot keep
// the quarter under the cap (user 29/11: 'kort pauzeren'); the run itself continues
const pgDhw = global.get('peak_guard_v1');
const dhwPeakPause = st.mode === 'EMS' && !!(pgDhw && pgDhw.dhwPause === true && NOW - pgDhw.ts < 60000);
if (st.run) {
    const r = st.run;
    if (dhwPeakPause && r.phase === 'running') { r.peakPaused = true; r.lastDhwTs = NOW; r.peakPauseMin = (r.peakPauseMin || 0) + 0.25; r.maxTs = NOW; }   // v4.8.0: a pause is no plateau
    else if (r.peakPaused) {
        // pause over (new quarter): force the FTC to continue the run
        r.peakPaused = false; r.phase = 'starting'; r.phaseTs = NOW;
        log('warm water hervat na piekpauze (boiler ' + (tank === null ? '?' : tank) + ' °C)');
    }
    if (dhwActive) { r.sawDhw = true; r.lastDhwTs = NOW; if (r.phase === 'starting') { r.phase = 'running'; if (tank !== null) r.t0 = tank; } }
    // v4.8.0: highest tank temperature of this run and when it last rose (legionella plateau)
    if (tank !== null && (r.maxT === undefined || tank > r.maxT)) { r.maxT = tank; r.maxTs = NOW; }
    const legioRun = r.reason === 'legio';
    const doneT = legioRun ? r.target : r.target - 2;
    const mins = (NOW - r.startTs) / 60000;
    const phMins = (NOW - (r.phaseTs || r.startTs)) / 60000;
    const maxMin = ((r.reason === 'legio' || r.target >= 55) ? cfg.maxLegioRunMin : cfg.maxRunMin) + (r.peakPauseMin || 0);
    if (r.peakPaused) { /* waiting for the next quarter */ }
    else if (r.phase === 'starting') {
        if (tank !== null && tank >= (legioRun ? r.target : r.target - 1) && phMins > 3) endRun('boiler al op temperatuur');
        else if (phMins > cfg.startTimeoutMin) endRun('niet gestart binnen ' + cfg.startTimeoutMin + ' min');
    } else if (r.phase === 'running') {
        const away = (!dhwActive && r.lastDhwTs) ? NOW - r.lastDhwTs : 0;
        if (mins > maxMin) { if (legioRun) legioTry('maximale duur'); endRun('maximale duur bereikt'); }
        else if (legioRun && r.maxTs && NOW - r.maxTs > cfg.legioPlateauMin * 60000 && tank !== null && tank < r.target && !r.peakPaused) {
            legioTry('boiler stijgt niet meer');
            endRun('legionella: boiler stijgt niet meer (max ' + r.maxT + ' °C), nieuwe poging op een andere middag');
        }
        else if (away > 2 * 60000 && tank !== null && tank >= doneT) endRun('klaar');
        else if (legioRun && away > 3 * 60000 && v.defrost !== 'on' && tank !== null && tank < r.target && r.reforce < 3) {
            // the FTC stopped below 55 °C (its own sensor/hysteresis or max. DHW time): force again
            r.reforce++; r.phase = 'starting'; r.phaseTs = NOW;
            log('legionella: FTC stopte bij ' + tank + ' °C, opnieuw geforceerd (' + r.reforce + '/3)');
        }
        else if (away > 10 * 60000 && v.defrost !== 'on') {
            // stopped well below target (defrost, FTC switched to heating, ...): force once more
            if (tank !== null && tank < r.target - 5 && r.reforce < 2) {
                r.reforce++; r.phase = 'starting'; r.phaseTs = NOW;
                log('warm water onderbroken bij ' + tank + ' °C: opnieuw gestart (' + r.reforce + '/2)');
            } else endRun('klaar (gestopt bij ' + (tank === null ? '?' : tank) + ' °C)');
        }
    }
}

// planning (EMS mode only)
const jobs = jobsAround();
const planView = [];
const pvExport = n(ems.pGrid) !== null && ems.pGrid < -cfg.pvBoostExportW;
st.pvSince = pvExport ? (st.pvSince || NOW) : null;
let waitNote = null;
for (const job of jobs) {
    const J = st.jobs[job.key] = st.jobs[job.key] || { kind: job.kind, status: 'gepland', base: job.base };
    const p = plan(job);
    J.plan = { start: p.start, end: p.end, avg: r1(p.avg), baseAvg: r1(p.baseAvg), target: p.target, legio: p.legio, fallback: p.fallback, mode: p.mode, tankExp: r1(p.tankExp) };
    planView.push({ key: job.key, kind: job.kind, status: J.status, start: hm(p.start), end: hm(p.end),
        avg: r1(p.avg), baseAvg: r1(p.baseAvg), target: p.target, legio: p.legio, fallback: p.fallback, dl: hm(job.dl), mode: p.mode, cop: p.cop, tankExp: r1(p.tankExp) });
    if (st.mode !== 'EMS' || J.status !== 'gepland') continue;
    if (p.skipX) {
        J.status = 'overgeslagen'; J.xp = true;
        log('warm water ' + job.key.slice(5) + ' OVERGESLAGEN: hele venster extreme stroomprijs (>= ' + XP.thr + ' c/kWh)');
        continue;
    }
    if (NOW >= job.dl) { J.status = 'gemist'; log('opwarmbeurt ' + job.key + ' gemist'); continue; }
    if (NOW < job.from || st.run || NOW < p.start) continue;
    // the planned moment has come
    if (p.legio ? (tank !== null && tank >= p.target)
        : (tank !== null && tank >= cfg.dhwTarget - cfg.skipMarginK && !(p.target > cfg.dhwTarget && tank < p.target - 5))) { J.status = 'niet nodig'; log('opwarmbeurt ' + job.key + ' niet nodig (boiler ' + tank + ' °C)'); continue; }
    if (!linkOk) { waitNote = 'wacht op verbinding met ESP'; continue; }
    if (n(ems.i1) !== null && ems.i1 > cfg.i1MaxStart) { waitNote = 'wacht: L1 ' + r1(ems.i1) + ' A'; continue; }
    // v4.8.0: under the 8 kW cap the battery takes the part above the cap; too empty -> postpone
    // the legionella run (normal run instead), unless it is already day 8
    let legioNow = p.legio, tgtNow = p.target;
    if (legioNow) {
        const pgL = global.get('peak_guard_v1');
        const need = pgL && pgL.active && pgL.reserveNeed && Number(pgL.reserveNeed.soc);
        const soc = n(ems.soc);
        if (need && soc !== null && soc < need - cfg.legioSocMargin && legioDays(NOW) < cfg.legioForceDays - 0.5) {
            legioNow = false; tgtNow = cfg.dhwTarget;
            log('legionella uitgesteld: batterij ' + Math.round(soc) + ' % (nodig ±' + Math.round(need) + ' %), nu gewone beurt');
            if (tank !== null && tank >= cfg.dhwTarget - cfg.skipMarginK) { J.status = 'niet nodig'; continue; }
        }
    }
    startRun(legioNow ? 'legio' : 'plan', tgtNow, job.key, { baseTs: job.base });
}

// PV boost (EMS mode, afternoon window, real export for a while)
const hNow = new Date(NOW).getHours();
const aftKey = dkey(NOW) + ' ' + pad(cfg.afternoon.deadline) + ':00';
const aftDone = st.jobs[aftKey] && st.jobs[aftKey].status !== 'gepland';
if (st.mode === 'EMS' && cfg.pvBoost && !st.run && linkOk && aftDone && st.pvSince && NOW - st.pvSince >= cfg.pvBoostMin * 60000 &&
    hNow >= cfg.afternoon.from && hNow < cfg.afternoon.deadline && st.pvDoneDate !== dkey(NOW)) {
    const legio = legioDue();
    const t = legio ? cfg.legioTarget : cfg.pvBoostTarget;
    if (tank !== null && tank < t - 5 && !(n(ems.i1) !== null && ems.i1 > cfg.i1MaxStart)) {
        st.pvDoneDate = dkey(NOW);
        startRun(legio ? 'legio' : 'pv', t, null, { baseTs: at(NOW, cfg.afternoon.baseStart, 0) });
    }
}

// v4.5: reheat at once when the tank drops below the threshold (e.g. guests), EMS mode only.
// Normal mode (fast), switches itself off after cfg.refill.hours; L1 check as for planned runs.
{
    const R = cfg.refill;
    if (R.on && R.until && NOW >= R.until) { R.on = false; R.until = null; log('meteen terug opwarmen: automatisch UIT'); }
    if (R.on && st.mode === 'EMS' && !st.run && linkOk && tank !== null && tank < R.below && NOW >= (st.forceOffUntil || 0)) {
        if (n(ems.i1) !== null && ems.i1 > cfg.i1MaxStart) waitNote = 'terug opwarmen wacht: L1 ' + r1(ems.i1) + ' A';
        else { log('boiler ' + tank + ' °C < ' + R.below + ' °C: meteen terug opwarmen'); startRun('refill', cfg.dhwTarget, null); }
    }
}

// stop runs that do not belong to the mode any more
if (st.run && st.mode === 'VAKANTIE' && st.run.reason !== 'manual') endRun('vakantie');

// ---------------------------------------------------------------- heating (flow temperature)
const H_ = st.heat;
H_.starts = H_.starts || [];
if (v.heatingMode && v.heatingMode !== 'flow' && !H_.wasActive) H_.origMode = v.heatingMode;   // remember FTC's own mode
const heatActive = st.mode === 'EMS' && cfg.heatEms && linkOk;
const troomNow = () => n(v.z1RoomTemp);
const sched = cfg.sched.on ? schedTarget(NOW) : null;
const tset = (st.roomOverride ? st.roomOverride.temp : (sched ? sched.t : st.roomBase)) || 20;
const manualRoom = !!st.roomOverride;
// learn the warm-up time: at the day switch, was the room on target?
st.learn.rampMinPerK = st.learn.rampMinPerK || cfg.rampMinPerK;
if (sched && sched.phase === 'opwarmen') { st.learn.rampSeen = sched.dayAt; if (troomNow() !== null && troomNow() >= sched.t - 0.2 && !st.learn.rampReachedTs) st.learn.rampReachedTs = NOW; }
if (sched && sched.phase === 'dag' && st.learn.rampSeen && NOW >= st.learn.rampSeen && NOW - st.learn.rampSeen < 30 * 60000 && !manualRoom) {
    const tr = troomNow();
    let f = 1;
    if (tr !== null && tr < sched.t - 0.3) f = 1.15;                                                   // too late
    else if (st.learn.rampReachedTs && st.learn.rampSeen - st.learn.rampReachedTs > 45 * 60000) f = 0.9;  // far too early
    if (f !== 1) {
        st.learn.rampMinPerK = Math.round(Math.min(300, Math.max(60, st.learn.rampMinPerK * f)));
        log('opwarmtijd bijgesteld: ' + st.learn.rampMinPerK + ' min per °C');
    }
    st.learn.rampSeen = null; st.learn.rampReachedTs = null;
}
// fireplace (outside fan of the 'haard' flow): heating off in automatic control
const hf = global.get('haard_fan_buiten');
const haardOn = !!(hf && NOW - hf.ts < 10 * 60000 && n(hf.v) !== null && n(hf.v) > 0);
// v4.6.0: also with a manual room temperature (the 'Haard' switch decides; user 28/11)
const haardBlock = st.mode === 'EMS' && cfg.haardBlock && haardOn;
// v4.6.0 capacity tariff: the EMS peak guard may pause SPACE HEATING for a while
// (max 45 min, then 30 min free). Hot water is never paused (no-miss).
const pgv = global.get('peak_guard_v1');
const peakPause = st.mode === 'EMS' && !!(pgv && pgv.hpPause === true && NOW - pgv.ts < 60000);

// (v4.4: price peaks and price shift are replaced by the day plan below)
const peaks = [], peakNow = null;
const troom = n(v.z1RoomTemp);
const tout = toutNow;
const dtH = H_.lastTs ? Math.min(0.05, (NOW - H_.lastTs) / H) : 0;   // max 3 min per step
H_.lastTs = NOW;
if (tout !== null) H_.toutAvg = H_.toutAvg === null ? tout : H_.toutAvg + (tout - H_.toutAvg) * Math.min(1, dtH * 2);   // ~30 min smoothing

// ---------------------------------------------------------------- learning (v4.4)
L.ua = n(L.ua) || cfg.ua;
L.radC = n(L.radC) || cfg.radC;
L.eta = n(L.eta) || 0.27;                 // heating COP / Carnot (log 25-27/11: 0.22-0.31)
L.qMin = n(L.qMin) || cfg.qMin;
L.minHz = n(L.minHz) || cfg.minHz;
L.houseC = L.houseC || cfg.houseC;
// forecast bias: gate sensor vs forecast, per 6 h of the day (time constant ~12 h)
if (toutPoort !== null && dtH > 0) {
    const f = fcRaw(NOW);
    if (f !== null) { const p = dayPart(NOW); L.fcBias[p] += (toutPoort - f - L.fcBias[p]) * Math.min(1, dtH / 12); }
}
function toutAt(ts) {
    const f = fcAt(ts);
    if (f !== null) return f;
    return H_.toutAvg !== null ? H_.toutAvg : (tout === null ? 3 : tout);
}
// compressor on/off bookkeeping (also for the soft start and the chase)
const AC = H_.ac = H_.ac || { floor: null, starts: [], lastComp: null, offTs: null, onTs: null, flowAtOn: null, dhwTs: 0, dfTs: 0 };
const compOn = v.compressor === 'on';
const flowNow = n(v.flowTemp), retNow = n(v.returnTemp), hzNow = n(v.compressorHz), pOut = n(v.powerOut);
if (dhwActive || v.threeWay === 'on') AC.dhwTs = NOW;
if (v.defrost === 'on') AC.dfTs = NOW;
const acQuiet = NOW - AC.dhwTs > 15 * 60000 && NOW - AC.dfTs > 10 * 60000;   // DHW/defrost disturb the flow temperature
if (v.compressor === 'on' || v.compressor === 'off') {
    if (compOn && AC.lastComp === false) { AC.onTs = NOW; AC.flowAtOn = flowNow; if (acQuiet) AC.starts.push(NOW); }
    if (compOn && !AC.onTs) AC.onTs = NOW;
    AC.lastComp = compOn;
    AC.offTs = compOn ? null : (AC.offTs || NOW);
}
AC.starts = AC.starts.filter(t => t > NOW - 3 * H);
const sinceOnMin = compOn && AC.onTs ? (NOW - AC.onTs) / 60000 : 0;
const steady = compOn && sinceOnMin >= 20 && acQuiet && status === 'heating' && v.defrost !== 'on';
if (steady && hzNow !== null && hzNow >= 15 && hzNow < L.minHz) L.minHz = hzNow;                 // lowest steady frequency
const atMinHz = steady && hzNow !== null && hzNow <= L.minHz + 6;
if (atMinHz && pOut !== null && pOut > 2 && pOut < 20) L.qMin += (pOut - L.qMin) * 0.01;          // minimum heat output (kW)
if (steady && pOut !== null && pOut > 3 && flowNow !== null && retNow !== null && troom !== null) {   // radiator constant
    const dT = (flowNow + retNow) / 2 - troom;
    if (dT > 4) { const est = pOut * 1000 / Math.pow(dT, cfg.radExp); if (est > 150 && est < 1500) L.radC += (est - L.radC) * 0.005; }
}
L.qMin = Math.max(4, Math.min(14, L.qMin)); L.radC = Math.max(200, Math.min(1000, L.radC));
// COP factor from completed heating-only half hours
{
    const prevKey = slotKey(NOW - SLOT), b = st.cop && st.cop.b ? st.cop.b[prevKey] : null;
    if (b && L.etaKey !== prevKey && b.heat >= 1500 && !b.dhw && b.df < 120 && b.i >= 0.6 && b.n && b.nt) {
        const F = b.f / b.n, to = b.to / b.nt, cop = b.o / b.i;
        const est = cop * Math.max(5, F - to) / (F + 273);
        if (est > 0.12 && est < 0.5) L.eta = Math.max(0.15, Math.min(0.45, L.eta + (est - L.eta) * 0.15));
        L.etaKey = prevKey;
    }
}
// office sensor (V0) and its usual difference to the Ecodan room sensor (V1)
const ks = global.get('klimaat_sensoren') || {};
const v0s = ks.binnen_bureau;
const v0 = v0s && NOW - Number(v0s.ts) < 15 * 60000 && n(v0s.temp) !== null ? n(v0s.temp) : null;

let curveFlow = null, pPart = 0, pricePart = 0, heatTarget = null;
const flowFor = (tr, to) => { const q = L.ua * (tr - to); return (q <= 0 ? tr : tr + Math.pow(q / L.radC, 1 / cfg.radExp) + cfg.flowSpread) + cfg.curveOffset; };
const flowForQ = (Qw, T) => T + cfg.flowSpread + Math.pow(Math.max(0, Qw) / L.radC, 1 / cfg.radExp) + cfg.curveOffset;
const radQ = (F, T) => L.radC * Math.pow(Math.max(0, F - cfg.flowSpread - T), cfg.radExp);      // W
const copAt = (F, to) => Math.max(1.2, L.eta * (F + 273) / Math.max(8, F - to));
if (H_.toutAvg !== null) curveFlow = flowFor(tset, H_.toutAvg);
// Room temperature estimate: the Ecodan room sensor reports in 0.5 °C steps.
// Between readings the house model predicts; the estimate stays within the reading +-0.25 °C.
if (troom !== null) {
    if (H_.trEst === undefined || H_.trEst === null || Math.abs(H_.trEst - troom) > 1) H_.trEst = troom;
    else {
        const heating = compOn && status === 'heating' && flowNow !== null;
        const qNow = heating ? radQ(flowNow, H_.trEst) : 0;
        const toNow = H_.toutAvg !== null ? H_.toutAvg : (tout === null ? 3 : tout);
        H_.trEst += (qNow - L.ua * (H_.trEst - toNow)) * dtH / (L.houseC * 1000);
        H_.trEst = Math.min(troom + 0.25, Math.max(troom - 0.25, H_.trEst));
    }
}
const trEst = troom === null ? null : Math.round(H_.trEst * 100) / 100;
if (v0 !== null && trEst !== null && dtH > 0) {
    const wd = new Date(NOW).getDay(), hh = new Date(NOW).getHours();
    if (wd >= 1 && wd <= 5 && hh >= 7 && hh < 18) {
        L.v0Off = L.v0Off === undefined || L.v0Off === null ? v0 - trEst : L.v0Off + (v0 - trEst - L.v0Off) * Math.min(1, dtH / 6);
    }
}
const v0Off = n(L.v0Off) === null ? 0 : n(L.v0Off);

// ---------------------------------------------------------------- comfort band
const toMin2 = s => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? Math.min(1439, +m[1] * 60 + +m[2]) : null; };
// v4.6.2: office schedule per weekday; returns the V0 aim (°C) during office hours, else false
function officeAt(ts) {
    const o = cfg.office;
    if (!o || !o.on || !Array.isArray(o.week)) return false;
    const d = new Date(ts), mins = d.getHours() * 60 + d.getMinutes(), w = o.week[d.getDay()];
    return w && w.on && mins >= toMin2(w.from) && mins < toMin2(w.to) ? w.aim : false;
}
// target at ts without the warm-up phase: day temperature between the day and night times
function plainTarget(ts) {
    if (st.roomOverride && ts < st.roomOverride.until) return { t: st.roomOverride.temp, night: false };
    if (!cfg.sched.on) return { t: st.roomBase || 20, night: false };
    const days = cfg.sched.days, d = new Date(ts), wd = d.getDay(), mins = d.getHours() * 60 + d.getMinutes();
    const today = days[wd], yest = days[(wd + 6) % 7];
    if (mins >= toMin2(today.df) && mins < toMin2(today.nf)) return { t: today.d, night: false };
    return { t: mins >= toMin2(today.nf) ? today.n : yest.n, night: true };
}
function bandAt(ts) {
    const p = plainTarget(ts), p3 = plainTarget(ts + 3 * H);
    let lo = p.t - (p.night ? cfg.nightDipK : cfg.dayDipK);
    let hi = Math.max(p.t, p3.t) + cfg.bandUpK;
    if (XP) {                                      // v4.10.0 extreme price: store heat before, cool during
        if (xpAt(ts)) lo = Math.min(lo, p.t - XP_DIP_K);
        const ns = xpNextStart(ts);
        if (ns !== null && ns - ts <= XP_PRE_H * H) hi = Math.max(hi, Math.max(p.t, plainTarget(ns).t) + XP_UP_K);
    }
    const off = officeAt(ts);
    if (off) {                                     // V0 >= aim - 0.3, translated to the Ecodan sensor
        lo = Math.max(lo, off - 0.3 - v0Off);
        hi = Math.max(hi, lo + 0.6);
    }
    return { t: p.t, lo: lo, hi: hi, office: off };
}

// ---------------------------------------------------------------- day plan (v4.4)
// Every quarter: dynamic programming over the next 24 h in half hours, house model
// (UA, C, radiators learned), COP = eta x Carnot (eta learned), forecast outside
// temperature corrected with the gate sensor, price = effective price (incl. own PV).
// Actions: off / minimum output / more heat. Constraints: the comfort band (night may
// dip, office hours keep the office warm enough); a start costs startCost EUR.
const SL = 30 * 60000, DTH = 0.5;
const QS = () => [0, L.qMin * 1000 * cfg.lowFactor, L.qMin * 1000, L.qMin * 1000 * cfg.boostFactor];
const DP = st.day = st.day && st.day.v === 2 ? st.day : { v: 2, q: null, act: null, plan: null, lrn: null };
function dayPlan(T0, wasOn) {
    const C = L.houseC * 1000;                         // Wh/K
    const t0 = Math.floor(NOW / SL) * SL, N = 48;
    const steps = [];
    let loMin = 99, hiMax = -99;
    for (let k = 0; k < N; k++) {
        const ts = t0 + k * SL, b = bandAt(ts + SL / 2), to = toutAt(ts + SL / 2);
        const s1 = slotAt(ts), s2 = slotAt(ts + Q);
        const pr = s1 && s2 ? (effC(s1) + effC(s2)) / 2 : s1 ? effC(s1) : (n(ems.priceC) === null ? 30 : ems.priceC);
        steps.push({ ts: ts, to: to, price: pr, lo: b.lo, hi: b.hi, t: b.t, office: b.office });
        loMin = Math.min(loMin, b.lo); hiMax = Math.max(hiMax, b.hi);
    }
    // v4.12.0: 'more heat' (a = 3) only to pre-heat for a clearly more expensive half hour later
    const lookN = Math.max(1, Math.round(cfg.moreLookH * 2));
    for (let k = 0; k < N; k++) {
        let mx = -Infinity;
        for (let j = k + 1; j <= Math.min(N - 1, k + lookN); j++) mx = Math.max(mx, steps[j].price);
        steps[k].moreOk = steps[k].price > 0 ? mx >= steps[k].price * (1 + cfg.moreMinRise) : mx > steps[k].price;
    }
    const step = 0.05, lo = Math.min(loMin, T0) - 0.6, hi = Math.max(hiMax, T0) + 0.6;
    const G = Math.round((hi - lo) / step) + 1;
    const idx = T => Math.max(0, Math.min(G - 1, Math.round((T - lo) / step)));
    const val = (arr, T) => {                         // linear interpolation (small changes per half hour)
        const x = Math.max(0, Math.min(G - 1, (T - lo) / step)), i = Math.min(G - 2, Math.floor(x)), f = x - i;
        return arr[i] * (1 - f) + arr[i + 1] * f;
    };
    const Qs = QS(), A = Qs.length;           // 0 off, 1 low (FTC cycles), 2 minimum output, 3 more heat
    const next = (T, Qw, to) => T + (Qw - L.ua * (T - to)) * DTH / C;
    const elec = (Qw, T, to) => {
        if (!Qw) return 0;
        const F = flowForQ(Qw, T), hzF = 1 - cfg.hzPenalty * Math.max(0, Qw / Qs[2] - 1);   // higher frequency: lower COP
        return Qw * DTH / 1000 / (copAt(F, to) * hzF);
    };
    // terminal value: heat missing at the end, bought at the average price and COP
    const avgP = steps.reduce((a, x) => a + x.price, 0) / N;
    const last = steps[N - 1];
    let V = [new Float64Array(G), new Float64Array(G)];
    for (let g = 0; g < G; g++) {
        const T = lo + g * step, miss = Math.max(0, last.t - T);
        const val = miss * L.houseC / copAt(flowForQ(Qs[2], last.t), last.to) * avgP / 100;
        V[0][g] = val; V[1][g] = val;
    }
    const pol = [];
    for (let k = N - 1; k >= 0; k--) {
        const s = steps[k], Vn = [new Float64Array(G), new Float64Array(G)], P = [new Int8Array(G), new Int8Array(G)];
        for (let prev = 0; prev < 2; prev++) {
            for (let g = 0; g < G; g++) {
                const T = lo + g * step;
                let best = Infinity, ba = 0;
                for (let a = 0; a < A; a++) {
                    if (a === 3 && !s.moreOk) continue;              // v4.12.0
                    const T2 = next(T, Qs[a], s.to);
                    let c = elec(Qs[a], T, s.to) * s.price / 100;
                    if (a && !prev) c += cfg.startCost;
                    if (a === 1) c += cfg.startCost * 0.5;           // about one restart per hour while cycling
                    if (T2 < s.lo) c += 0.5 + 10 * (s.lo - T2);
                    if (T2 > s.hi) c += 0.2 + 4 * (T2 - s.hi);
                    c += val(V[a ? 1 : 0], T2);
                    if (c < best - 1e-9) { best = c; ba = a; }
                }
                Vn[prev][g] = best; P[prev][g] = ba;
            }
        }
        pol[k] = P; V = Vn;
    }
    // simulate the plan
    let T = T0, prev = wasOn ? 1 : 0, cost = 0, kwh = 0, heat = 0, starts = 0;
    const out = [];
    for (let k = 0; k < N; k++) {
        const s = steps[k], a = pol[k][prev][idx(T)], e = elec(Qs[a], T, s.to);
        cost += e * s.price / 100 + (a === 1 ? cfg.startCost * 0.5 : 0); kwh += e; heat += Qs[a] * DTH / 1000;
        out.push({ ts: s.ts, a: a, T: Math.round(T * 10) / 10, kwh: Math.round(e * 100) / 100, lo: s.lo, office: s.office });
        if (a && !prev) starts++;
        T = next(T, Qs[a], s.to); prev = a ? 1 : 0;
    }
    // reference: a heating curve without price planning: every half hour the heat the house
    // needs to stay at the target (or the band, e.g. office hours), recovering within 2 h.
    // Both include the start/cycling losses; the difference in end temperature is valued at the average price.
    let Tb = T0, costB = 0, startsB = 0, pb = wasOn ? 1 : 0;
    for (const s of steps) {
        const tg = Math.max(s.t, s.lo + 0.1);
        const Qw = Math.max(0, Math.min(Qs[3], L.ua * (tg - s.to) + (tg - Tb) * C / 2));
        costB += elec(Qw, Tb, s.to) * s.price / 100 + (Qw > 0 && Qw < Qs[2] ? cfg.startCost * 0.5 : 0);
        if (Qw > 0 && !pb) startsB++; pb = Qw > 0 ? 1 : 0; Tb = next(Tb, Qw, s.to);
    }
    const endVal = (T - Tb) * L.houseC / copAt(flowForQ(Qs[2], last.t), last.to) * avgP / 100;
    cost += starts * cfg.startCost - endVal; costB += startsB * cfg.startCost;
    const blocks = [];
    for (const x of out) {
        const lb = blocks[blocks.length - 1];
        if (x.a && lb && lb.to === x.ts) { lb.to = x.ts + SL; lb.boost = lb.boost || x.a === 3; lb.low = lb.low && x.a === 1; }
        else if (x.a) blocks.push({ from: x.ts, to: x.ts + SL, boost: x.a === 3, low: x.a === 1 });
    }
    return { first: out[0], steps: out, cost: cost, costB: costB, starts: starts, startsB: startsB, kwh: kwh, heat: heat, endT: Math.round(T * 10) / 10,
        blocks: blocks.map(b => hm(b.from) + '–' + hm(b.to) + (b.boost ? '+' : b.low ? '~' : '')) };
}
const planOn = heatActive && cfg.dayPlan && !manualRoom && !haardBlock && trEst !== null;
const bandNow = trEst !== null ? bandAt(NOW) : null;
let dayBlock = false, dayAct = null, softActive = false;
if (planOn) {
    const qStart = Math.floor(NOW / Q) * Q;
    if (DP.q !== qStart || DP.act === null || msg.topic === 'cmd') {
        const pl = dayPlan(trEst, compOn && status === 'heating');
        if (pl) {
            DP.q = qStart; DP.act = pl.first.a;
            DP.plan = { blocks: pl.blocks.slice(0, 8), cost: Math.round(pl.cost * 100) / 100, costB: Math.round(pl.costB * 100) / 100,
                kwh: Math.round(pl.kwh * 10) / 10, heat: Math.round(pl.heat), endT: pl.endT, ts: NOW, starts: pl.starts, startsB: pl.startsB,
                strip: pl.steps.map(x => [hm(x.ts), x.a, x.T, x.kwh, x.office ? 1 : 0]) };
            DP.steps = pl.steps.map(x => [x.ts, x.kwh]);
        }
    }
    dayAct = DP.act;
    // safety net between two plans
    if (trEst < bandNow.lo - 0.3 && dayAct < 2) dayAct = 3;
    if (bandNow.office && v0 !== null && v0 < bandNow.office - 0.5 - 0.1 && dayAct < 2) dayAct = 2;
    if (troom !== null && troom >= bandNow.hi + 0.5) dayAct = 0;
    if (dayAct === 0) dayBlock = true;
    else heatTarget = Math.min(cfg.flowMax, Math.max(cfg.flowMin, Math.round((flowForQ(QS()[dayAct], trEst) - (dayAct === 1 ? cfg.cycleFlowK : 0)) * 2) / 2));
    // v4.12.0: 'more heat' never above moreFlowMax (COP drops fast with the flow temperature)
    if (dayAct === 3 && heatTarget !== null) heatTarget = Math.min(heatTarget, Math.max(cfg.flowMin, cfg.moreFlowMax));
    // learn the thermal mass from long 'off' stretches
    if (dayAct === 0 && H_.toutAvg !== null) {
        DP.lrn = DP.lrn || { ts: NOW, T: troom, sum: 0, n: 0 };
        DP.lrn.sum += trEst - H_.toutAvg; DP.lrn.n++;
    } else if (DP.lrn) {
        const hrs = (NOW - DP.lrn.ts) / H, drop = DP.lrn.T - (troom === null ? DP.lrn.T : troom);
        if (hrs >= 2 && drop >= 0.5 && DP.lrn.n) {
            const est = L.ua * (DP.lrn.sum / DP.lrn.n) * hrs / drop / 1000;
            if (est >= 5 && est <= 80) { L.houseC = Math.round((0.7 * L.houseC + 0.3 * est) * 10) / 10; log('warmtebuffer huis bijgesteld: ' + L.houseC + ' kWh/°C'); }
        }
        DP.lrn = null;
    }
} else {
    DP.q = null; DP.act = null; DP.lrn = null;
}
// without the day plan (manual room temperature, plan switched off): heating curve + room PI
if (!planOn && curveFlow !== null && troom !== null) {
    const err = tset - troom;                       // > 0: too cold
    pPart = cfg.kp * err;
    let raw = curveFlow + pPart + H_.i;
    const blockedNow = H_.block || haardBlock || peakPause;
    if (heatActive && !dhwActive && v.defrost !== 'on' && dtH > 0 && !blockedNow) {
        const di = cfg.ki * err * dtH;
        if (!(raw >= cfg.flowMax && di > 0) && !(raw <= cfg.flowMin && di < 0)) H_.i = Math.max(-cfg.iMax, Math.min(cfg.iMax, H_.i + di));
    }
    raw = curveFlow + pPart + H_.i;
    heatTarget = Math.min(cfg.flowMax, Math.max(cfg.flowMin, Math.round(raw * 2) / 2));
    if (troom >= tset + cfg.overheatK) H_.block = true;
    else if (troom <= tset + cfg.overheatReleaseK) H_.block = false;
} else H_.block = false;
// soft start: from the actual flow upwards, so the FTC does not jump to 110 Hz
// (27/11: water cooled to 20 °C during a pause, setpoint 32-41 °C -> 110 Hz, 46 °C, COP ~2)
// During and just after hot water the flow sensor does not show the heating water: use the
// last heating flow, so the heating restarts softly after the run.
const nearDhw = dhwActive || v.threeWay === 'on' || NOW - AC.dhwTs < 3 * 60000;
if (!nearDhw && flowNow !== null && v.defrost !== 'on') H_.lastHeatFlow = flowNow;
if (compOn && !nearDhw && hzNow !== null && hzNow >= cfg.hzMax) H_.hzHighTs = NOW;
const flowBase = nearDhw ? (n(H_.lastHeatFlow) === null ? null : Math.min(H_.lastHeatFlow, flowNow === null ? 99 : flowNow)) : flowNow;
if (heatActive && heatTarget !== null && flowBase !== null && !dayBlock && !H_.block && !haardBlock && !peakPause) {
    // the setpoint follows the actual flow (+3 K) up to the target: the FTC raises its
    // frequency with the gap between setpoint and flow
    // too fast (in the last 5 min): setpoint just below the flow, so the FTC slows down
    if (cfg.softWarm) {
        // v4.7 soft warm-up: the FTC raises its frequency as long as the water is cold, even with
        // the setpoint at the flow (log 30/11 04:42: setpoint 30.5 / flow 31.5 / return 25 -> 102-110 Hz).
        // - fast (>= hzSoft): setpoint softBelowK below the flow, so the FTC slows down
        // - otherwise: from the flow (after hot water: from the radiator return) + softStartK,
        //   rising at most rampKMin K per minute
        // - never more than softFloorK below the flow while running (the FTC would stop)
        const sinceDhwMin = AC.dhwTs ? (NOW - AC.dhwTs) / 60000 : 999;
        let base = flowBase;
        if (sinceDhwMin < cfg.afterDhwMin && retNow !== null) base = Math.min(base, retNow + 2);
        const fast = compOn && hzNow !== null && hzNow >= cfg.hzSoft && !nearDhw && flowNow !== null;
        let want = fast ? flowNow - cfg.softBelowK : base + cfg.softStartK;
        const dtMinR = H_.rampTs ? Math.max(0, Math.min(5, (NOW - H_.rampTs) / 60000)) : 0;
        if (!compOn || H_.rampVal === undefined || H_.rampVal === null) H_.rampVal = want;    // a new start: from here
        else if (want > H_.rampVal) want = Math.min(want, H_.rampVal + cfg.rampKMin * dtMinR);
        H_.rampVal = want; H_.rampTs = NOW;
        if (compOn && flowNow !== null && !nearDhw) want = Math.max(want, flowNow - cfg.softFloorK);
        const soft = Math.max(want, (troom === null ? 20 : troom) + 4);
        if (soft < heatTarget) { heatTarget = Math.floor(soft * 2) / 2; softActive = true; H_.softWarmOn = fast ? 'rem' : 'ramp'; }
        else H_.softWarmOn = null;
    } else {
        const gapK = compOn && !nearDhw && H_.hzHighTs && NOW - H_.hzHighTs < 5 * 60000 ? -1 : cfg.softStartK;
        const soft = Math.max(flowBase + gapK, (troom === null ? 20 : troom) + 4);
        if (soft < heatTarget) { heatTarget = Math.floor(soft * 2) / 2; softActive = true; }
        H_.softWarmOn = null;
    }
} else { H_.rampVal = null; H_.softWarmOn = null; }
// fewer starts: at MINIMUM frequency the compressor cannot deliver less; with the flow
// above setpoint + ~4 K the FTC stops. Then the setpoint follows just below the flow
// (never more than the planned flow + cycleCapK).
let acRaise = false;
if (heatActive && cfg.antiCycle && !planOn && heatTarget !== null && !dayBlock && !haardBlock && !H_.block && !peakPause) {
    if (atMinHz && flowNow !== null && sinceOnMin >= 15 && flowNow >= Math.max(heatTarget, AC.floor || 0) + cfg.cycleChaseK) {
        const f = Math.min(heatTarget + cfg.cycleCapK, Math.round((flowNow - cfg.cycleMarginK) * 2) / 2);
        if (f > heatTarget && (AC.floor === null || f > AC.floor)) { AC.floor = f; acRaise = true; }
    }
    if (AC.floor !== null && (!compOn || !atMinHz)) AC.floor = null;
    if (AC.floor !== null) heatTarget = Math.max(heatTarget, AC.floor);
} else AC.floor = null;
// compatibility with the dashboard of v4.3 and older
const nightActive = false, NP = { plan: null }, nightBlock = dayBlock;
if (heatActive && heatTarget !== null) {
    const diff = H_.sent === null ? 99 : Math.abs(heatTarget - H_.sent);
    if (diff >= 2 || ((acRaise || softActive) && heatTarget > H_.sent && diff >= 0.5) || (softActive && heatTarget < H_.sent) ||
        (diff >= 0.5 && NOW - H_.sentTs >= cfg.flowMinGapMin * 60000)) {
        H_.sent = heatTarget; H_.sentTs = NOW;
    }
    H_.wasActive = true;
} else if (!heatActive) {
    H_.sent = null; H_.block = false;
    if (H_.wasActive && v.heatingMode && v.heatingMode !== 'flow') H_.wasActive = false;   // FTC back on its own mode
}
// compressor starts per 24 h (short-cycle check)
const cs = n(v.compStarts);
if (cs !== null && (!H_.starts.length || NOW - H_.starts[H_.starts.length - 1][0] >= H)) {
    H_.starts.push([NOW, cs]);
    while (H_.starts.length > 26) H_.starts.shift();
}
const starts24 = (() => {
    if (cs === null || !H_.starts.length) return null;
    const old = H_.starts.find(x => x[0] >= NOW - DAY - 10 * 60000) || H_.starts[0];
    return NOW - old[0] >= 2 * H ? Math.round((cs - old[1]) * DAY / (NOW - old[0])) : null;
})();

// ---------------------------------------------------------------- desired state
const room = st.roomOverride ? st.roomOverride.temp : (sched ? Math.round(sched.t * 2) / 2 : st.roomBase);
const heatBlockWhy = st.mode !== 'EMS' ? null
    : haardBlock ? 'haard aan'
    : peakPause ? 'piekbewaking (capaciteitstarief)'
    : dayBlock ? 'dagplanning' + (DP.plan && DP.plan.blocks.length ? ' (volgende beurt ' + DP.plan.blocks[0] + ')' : ' (geen verwarming nodig)')
    : (heatActive && H_.block) ? 'kamer te warm' : null;
if (heatBlockWhy !== H_.lastWhy) { if (heatBlockWhy) log('verwarming uit: ' + heatBlockWhy); else if (H_.lastWhy) log('verwarming weer vrij'); H_.lastWhy = heatBlockWhy; }
const des = { holiday: null, serverControl: null, heatingMode: null, blockDHW: null, blockHeat: null, dhwSetpoint: null, z1Room: room, z1Flow: null, dhwMode: null, dhwForce: null };
const r = st.run;
if (st.mode === 'ZELFSTANDIG') {
    des.holiday = 'off';
    des.serverControl = r ? 'on' : 'off';            // a manual run needs server control briefly
    if (r) des.blockDHW = 'off';
} else {
    des.holiday = st.mode === 'VAKANTIE' ? 'on' : 'off';
    des.serverControl = 'on';
    des.blockDHW = r && !r.peakPaused ? 'off' : 'on';
}
des.dhwSetpoint = r ? r.target : cfg.dhwTarget;
// v4.2 hot-water mode: during a run the mode chosen at its start; in ZELFSTANDIG without
// a run back to the FTC's own mode (as found before the EMS changed it)
if (!r && !st.dhwModeOwnSet && (v.dhwMode === 'eco' || v.dhwMode === 'normal')) { st.dhwModeOwn = v.dhwMode; st.dhwModeOwnSet = true; }
des.dhwMode = r ? (r.mode || 'normal') : (st.mode === 'ZELFSTANDIG' && st.dhwModeOwn && v.dhwMode && v.dhwMode !== st.dhwModeOwn ? st.dhwModeOwn : null);
// heating
if (heatActive) {
    des.heatingMode = 'flow';
    des.z1Flow = H_.sent;
} else {
    des.heatingMode = (H_.wasActive && v.heatingMode === 'flow') ? (H_.origMode || 'room') : null;
}
// blocks need server control: EMS/VAKANTIE always, ZELFSTANDIG only during a manual run
des.blockHeat = (st.mode !== 'ZELFSTANDIG' || r) ? (heatBlockWhy ? 'on' : 'off') : null;
if (r && r.phase === 'starting' && !r.stopReq) des.dhwForce = 'on';
// v4.10.6 (5/12 04:11:44): blockDHW alone does not stop a FORCED hot-water run - the FTC kept
// running at 92 Hz until 04:19 and the quarter ended at 8.35 kW. During a peak pause the force
// goes off too (the FTC stops within ~20 s); the next quarter forces the run again ('starting').
if (r && r.peakPaused && v.dhwForce === 'on') des.dhwForce = 'off';
if (!r && v.dhwForce === 'on' && st.forceOffUntil && NOW < st.forceOffUntil) des.dhwForce = 'off';

// ---------------------------------------------------------------- daily history + heat demand (v4.4)
// Per day: heat delivered to the house (Ecodan counters, hot water excluded), mean room
// and outside temperature -> learned heat loss UA; history for "days with similar weather".
st.hist = st.hist || {};
const today = dkey(NOW);
const DA = st.dayAcc = st.dayAcc && st.dayAcc.date === today ? st.dayAcc : (function () {
    const old = st.dayAcc;
    if (old && old.date && old.secs > 0.8 * 86400 && old.tin !== null) {
        let heat = 0, elec = 0, dIn = 0, dOut = 0;
        for (const k of Object.keys(st.cop && st.cop.b || {})) {
            if (k.slice(0, 10) !== old.date) continue;
            const b = st.cop.b[k];
            heat += b.oh || 0; elec += b.ih || 0; dIn += (b.i || 0) - (b.ih || 0); dOut += (b.o || 0) - (b.oh || 0);
        }
        const tin = old.sTin / old.secs, to = old.sTout / old.secs;
        const dTroom = trEst !== null && old.T0 !== null ? trEst - old.T0 : 0;
        let ua = null;
        const haardH = (old.haardSec || 0) / 3600;
        // fireplace evenings: part of the heat came from the fireplace (not counted) -> no UA learning
        if (tin - to >= 6 && heat > 5 && haardH < 0.5) {
            ua = (heat * 1000 - L.houseC * 1000 * dTroom) / (24 * (tin - to));
            if (ua > 150 && ua < 900) L.ua = Math.round((0.7 * L.ua + 0.3 * ua) * 10) / 10; else ua = null;
        }
        st.hist[old.date] = { heat: r1(heat), elec: r1(elec), dhwIn: r1(dIn), dhwOut: r1(dOut), tin: r1(tin), tout: r1(to),
            ua: ua === null ? null : Math.round(ua), haard: haardH >= 0.5 ? r1(haardH) : null, pred: st.fcHeat && st.fcHeat[old.date] !== undefined ? st.fcHeat[old.date] : null };
        log('dag ' + old.date.slice(8, 10) + '/' + old.date.slice(5, 7) + ': warmte ' + r1(heat) + ' kWh, stroom ' + r1(elec) + ' kWh, buiten ' + r1(to) + ' °C' + (haardH >= 0.5 ? ', haard ' + r1(haardH) + ' u (niet geleerd)' : '') +
            (ua !== null ? ', warmteverlies ' + Math.round(ua) + ' W/°C (geleerd ' + Math.round(L.ua) + ')' : ''));
        const ks2 = Object.keys(st.hist).sort();
        while (ks2.length > 120) delete st.hist[ks2.shift()];
    }
    return { date: today, secs: 0, sTin: 0, sTout: 0, tin: null, T0: trEst, haardSec: 0 };
})();
if (dtH > 0 && trEst !== null && tout !== null) { const sec = dtH * 3600; DA.secs += sec; DA.sTin += trEst * sec; DA.sTout += tout * sec; DA.tin = trEst; if (haardOn) DA.haardSec = (DA.haardSec || 0) + sec; }
// heat need of a whole day from the forecast (learned UA, comfort target)
function heatNeed(dayOffset) {
    const t0 = at(NOW, 0, dayOffset);
    let heat = 0, sTo = 0, k = 0;
    for (let t = t0; t < t0 + DAY; t += SL) {
        const to = toutAt(t + SL / 2), tg = plainTarget(t + SL / 2).t;
        heat += Math.max(0, L.ua * (tg - to)) * DTH / 1000; sTo += to; k++;
    }
    const toAvg = sTo / k, tg = plainTarget(t0 + 14 * H).t;
    const cop = copAt(flowForQ(Math.max(L.qMin * 1000, heat * 1000 / 24), tg), toAvg);
    return { heat: Math.round(heat), elec: Math.round(heat / cop), tout: r1(toAvg) };
}
const needToday = heatNeed(0), needTomorrow = heatNeed(1);
st.fcHeat = st.fcHeat || {};
if (new Date(NOW).getHours() === 23) st.fcHeat[dkey(at(NOW, 12, 1))] = needTomorrow.heat;   // remembered to compare tomorrow
for (const k of Object.keys(st.fcHeat)) if (k < dkey(NOW - 10 * DAY)) delete st.fcHeat[k];
// days with similar weather (mean outside temperature within 2 °C of tomorrow's forecast)
const histDays = Object.keys(st.hist).sort().map(k => Object.assign({ date: k }, st.hist[k]));
const similar = histDays.filter(x => !x.haard && x.tout !== null && Math.abs(x.tout - needTomorrow.tout) <= 2)
    .sort((a, b) => Math.abs(a.tout - needTomorrow.tout) - Math.abs(b.tout - needTomorrow.tout)).slice(0, 3)
    .map(x => ({ d: x.date.slice(8, 10) + '/' + x.date.slice(5, 7), tout: x.tout, heat: x.heat, elec: x.elec }));
// regression heat = a * (degree-hours) over the history (>= 5 days), as a second opinion
let regr = null;
{
    const pts = histDays.filter(x => !x.haard && x.heat !== null && x.tin !== null && x.tout !== null && x.tin - x.tout > 3);
    if (pts.length >= 5) {
        let sxy = 0, sxx = 0;
        for (const x of pts) { const dh = 24 * (x.tin - x.tout); sxy += dh * x.heat; sxx += dh * dh; }
        const a = sxy / sxx, tgt = plainTarget(at(NOW, 14, 1)).t;
        regr = { n: pts.length, uaW: Math.round(a * 1000), tomorrow: Math.round(a * 24 * Math.max(0, tgt - needTomorrow.tout)) };
    }
}
// expected electricity of the heat pump (heating) per half hour, for the EMS and the dashboard
// v4.6.0: planned hot-water runs [start, end, W] for the SMART EV planner (peak budget)
// v4.6.2: W = heat-pump power during hot water as measured by the peak guard (29/11: 12.6 kW)
const dhwFcW = pgv && Number(pgv.dhwW) > 3000 ? Number(pgv.dhwW) : 12500;
// v4.12.8: planned jobs only in mode EMS. In VAKANTIE (and ZELFSTANDIG) the jobs stay 'gepland' but
// never run; 22/12 the EMS charged a battery reserve for them (58 -> 93 % at 31-33 c, holiday, tank 26 °C).
// A run that really goes on (st.run, e.g. a manual run) is still published.
const dhwFc = [];
if (st.mode === 'EMS') for (const k of Object.keys(st.jobs)) {
    const J = st.jobs[k];
    if (J && J.status === 'gepland' && J.plan && J.plan.end > NOW) dhwFc.push([J.plan.start, J.plan.end, dhwFcW]);
}
if (st.run) dhwFc.push([st.run.startTs, Math.max(NOW + 15 * 60000, st.run.startTs + 45 * 60000), dhwFcW]);
global.set('wp_forecast', { ts: NOW, plan: planOn && DP.steps ? DP.steps : null, dhw: dhwFc,
    today: needToday, tomorrow: needTomorrow, regr: regr, ua: Math.round(L.ua), eta: Math.round(L.eta * 100) / 100 });

// ---------------------------------------------------------------- one-line status for the EMS power-flow card (v4.5)
{
    const hzV = n(v.compressorHz) || 0, comp = v.compressor === 'on' && hzV > 0, kw = n(v.powerOut);
    const nl = x => x === null || x === undefined ? '?' : String(r1(x)).replace('.', ',');
    let state = 'idle', label = 'WARMTEPOMP UIT', text;
    if (!linkOk) { state = 'off'; label = 'WARMTEPOMP'; text = 'geen verbinding met de Ecodan'; }
    else if (v.defrost === 'on') { state = 'df'; label = 'ONTDOOIEN'; text = 'buitenunit ontdooit (kort)'; }
    else if (dhwActive || v.threeWay === 'on') {
        state = 'dhw'; label = 'WARM WATER';
        text = 'boiler ' + nl(tank) + ' → ' + (st.run ? st.run.target : cfg.dhwTarget) + ' °C' + (comp ? ' · ' + Math.round(hzV) + ' Hz' : '');
    } else if (comp) {
        state = 'heat'; label = 'VERWARMING';
        text = (kw !== null && kw > 0 ? nl(kw) + ' kW warmte · ' : '') + Math.round(hzV) + ' Hz' + (n(v.flowTemp) !== null ? ' · aanvoer ' + nl(n(v.flowTemp)) + ' °C' : '');
    } else if (st.run && st.run.phase === 'starting') { label = 'WARM WATER'; state = 'dhw'; text = 'beurt start zo (boiler ' + nl(tank) + ' °C)'; }
    else text = st.mode === 'VAKANTIE' ? 'vakantie' : st.mode === 'ZELFSTANDIG' ? 'Ecodan regelt zelf' : (heatBlockWhy || 'geen warmte nodig');
    // v4.5.1: extra fields for the Ecodan measurement log (learning curve)
    global.set('wp_status', { ts: NOW, state: state, label: label, text: text,
        act: planOn ? dayAct : null, lo: bandNow ? r1(bandNow.lo) : null, hi: bandNow ? r1(bandNow.hi) : null,
        tr: r1(trEst), tset: tset, sent: H_.sent, tout: r1(tout), toutSrc: toutSrc, haard: haardOn, run: st.run ? st.run.reason : null,
        soft: H_.softWarmOn || null });
}

// ---------------------------------------------------------------- housekeeping
for (const k of Object.keys(st.jobs)) {
    const ts = new Date(k.replace(' ', 'T') + ':00').getTime();
    if (!(ts > NOW - 3 * DAY)) delete st.jobs[k];
}
for (const k of Object.keys(st.ledger)) if (new Date(k + 'T12:00:00').getTime() < NOW - 400 * DAY) delete st.ledger[k];
context.set('wp', st, STORE);
// savings per day for the Financieel dashboard (today and the 2 previous days)
{
    const days = {};
    for (let o = 0; o >= -2; o--) {
        const k = dkey(at(NOW, 12, o));
        if (st.ledger[k]) days[k] = Math.round(st.ledger[k].saving * 10000) / 10000;
    }
    global.set('wp_savings', { days: days, ts: NOW });
}

// ---------------------------------------------------------------- COP
const copOf = (i, o) => i >= 0.3 ? Math.round(o / i * 100) / 100 : null;
const copToday = copOf(n(v.energyInToday) || 0, n(v.energyOutToday) || 0);
let s1i = 0, s1o = 0;
for (const x of (st.cop ? st.cop.s : [])) { s1i += x[1]; s1o += x[2]; }
const copHour = copOf(s1i, s1o);
// last 24 h in half hours (oldest first); minutes per state, average temperatures.
// Rebuilt at most every 2 min (keeps the dashboard traffic low).
let copHist = context.get('copHist');
if (!copHist || NOW - (context.get('copHistTs') || 0) >= 120000 || msg.topic === 'cmd') {
copHist = [];
for (let o = 47; o >= 0; o--) {
    const t = NOW - o * SLOT, k = slotKey(t);
    const b = st.cop && st.cop.b ? st.cop.b[k] : null;
    const m = x => b ? Math.round(x / 60) : 0;
    copHist.push({ t: k.slice(11), in: b ? r1(b.i) : 0, out: b ? r1(b.o) : 0, cop: b ? copOf(b.i, b.o) : null,
        f: b && b.n ? r1(b.f / b.n) : null, r: b && b.n ? r1(b.r / b.n) : null,
        heat: m(b ? b.heat : 0), dhw: m(b ? b.dhw : 0), df: m(b ? b.df : 0), idle: m(b ? b.idle : 0) });
}
context.set('copHist', copHist); context.set('copHistTs', NOW);
}

// ---------------------------------------------------------------- dashboard
const periods = [['Vandaag', 1], ['Gisteren', 'gisteren'], ['7 dagen', 7], ['30 dagen', 30], ['365 dagen', 365]].map(([label, d]) => {
    const s = sumLedger(d);
    return { label: label, kwh: r1(s.kwh), cost: Math.round(s.cost * 100) / 100, saving: Math.round(s.saving * 100) / 100, runs: s.runs };
});
// v4.8.0: legionella status for the dashboard
function xpView() {
    if (!XP) return null;
    const blocks = (XP.blocks || []).filter(b => b.to > NOW);
    const skip = [];
    for (const k in st.jobs) { const J = st.jobs[k]; if (J && J.xp && J.status === 'overgeslagen' && J.plan && J.plan.end >= NOW - 6 * H) skip.push(k.slice(8, 10) + '/' + k.slice(5, 7) + ' ' + k.slice(11)); }
    if (!blocks.length && !skip.length) return null;
    return { text: blocks.length ? XP.text || '' : '', thr: XP.thr, skip: skip, now: xpAt(NOW) };
}
function legioView() {
    const LG = st.legio, dm = ts => dkey(ts).slice(8, 10) + '/' + dkey(ts).slice(5, 7);
    const last = LG.last, tries = LG.tries || [], lt = tries.length ? tries[tries.length - 1] : null;
    const ago = Math.floor(legioDays(NOW));
    let next = null;
    const pl = planView.find(p => p.legio);
    if (pl) next = pl.key.slice(8, 10) + '/' + pl.key.slice(5, 7) + ' ' + pl.start;
    else if (cfg.legionella) {
        const from = st.lastLegioTs + (cfg.legioMinDays - 0.5) * DAY;
        next = from <= NOW ? 'volgende warme middag' : 'vanaf ' + dm(from) + ' (warmste middag)';
    }
    return { on: cfg.legionella, target: cfg.legioReached, holdMin: cfg.legioHoldMin, holdT: cfg.legioHoldMinTemp,
        last: last ? { d: dm(last.ts), max: last.max } : null, ago: ago, warn: cfg.legionella && ago >= cfg.legioWarnDays,
        hold: LG.hold ? { since: hm(LG.hold.since), left: Math.max(0, Math.ceil(cfg.legioHoldMin - (NOW - LG.hold.since) / 60000)), max: LG.hold.max } : null,
        fail: lt && !lt.ok ? { d: dm(lt.ts), max: lt.max, why: lt.why } : null, next: next };
}
const dash = {
    mode: st.mode, holidayUntil: st.holidayUntil ? dkey(st.holidayUntil) : null,
    link: !!linkOk, fw: eco.fw || null,
    st: status, comp: v.compressor, hz: n(v.compressorHz), booster: v.booster, defrost: v.defrost,
    tank: tank, tank2: n(v.dhwTemp2), flow: n(v.flowTemp), ret: n(v.returnTemp), out: r1(toutNow), outSrc: toutSrc,
    room: n(v.z1RoomTemp), roomSet: n(v.z1Room), roomBase: st.roomBase,
    roomOverride: st.roomOverride ? { temp: st.roomOverride.temp, until: hm(st.roomOverride.until) } : null,
    sc: v.serverControl, block: v.blockDHW, ftcBlock: v.ftcBlockDHW, dhwSet: n(v.dhwSetpoint),
    run: r ? { reason: r.reason, target: r.target, phase: r.phase, since: hm(r.startTs), kwh: r1(r.kwh), mode: r.mode || 'normal',
        cop: r.kwh >= 0.3 && r.kwhOut ? Math.round(r.kwhOut / r.kwh * 100) / 100 : null } : null,
    dhwMode: v.dhwMode || null, dhwRuns: (st.dhwRuns || []).slice(-6).reverse().map(x => ({ t: dkey(x.ts).slice(8, 10) + '/' + dkey(x.ts).slice(5, 7) + ' ' + hm(x.ts), mode: x.mode, min: x.min, kwh: x.kwh, cop: x.cop, tout: x.tout })),
    plans: planView.slice(0, 3), wait: waitNote,
    rate: st.learn.rateKh, rateEco: st.learn.rateKhEco, legioAgo: Math.floor((NOW - st.lastLegioTs) / DAY),
    legio: legioView(), xp: xpView(),
    cfg: { dhwTarget: cfg.dhwTarget, pvBoost: cfg.pvBoost, legionella: cfg.legionella, heatEms: cfg.heatEms, heatPrice: cfg.heatPrice, curveOffset: cfg.curveOffset,
        haardBlock: cfg.haardBlock, antiCycle: cfg.antiCycle, softWarm: cfg.softWarm, dayPlan: cfg.dayPlan, dayDipK: r1(cfg.dayDipK), bandUpK: r1(cfg.bandUpK),
        dhwModeSel: cfg.dhwModeSel, dhwEcoMinOut: cfg.dhwEcoMinOut, dhwCopPlan: cfg.dhwCopPlan, dhwDrawPlan: cfg.dhwDrawPlan, drawDays: DR.days, schedOn: cfg.sched.on, nightPlan: cfg.nightPlan,
        refill: { on: cfg.refill.on, below: cfg.refill.below, hours: cfg.refill.hours, until: cfg.refill.until ? (dkey(cfg.refill.until) === dkey(NOW) ? '' : ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'][new Date(cfg.refill.until).getDay()] + ' ') + hm(cfg.refill.until) : null } },
    heat: { active: heatActive, mode: v.heatingMode || null, z1Flow: n(v.z1Flow), target: heatTarget, sent: H_.sent, tset: tset,
        curve: r1(curveFlow), p: r1(pPart), i: r1(H_.i), price: pricePart, block: H_.block, blockAct: v.blockHeat, toutAvg: r1(H_.toutAvg),
        flow0: r1(tset + Math.pow(cfg.ua * tset / cfg.radC, 1 / cfg.radExp) + cfg.flowSpread + cfg.curveOffset), starts24: starts24,
        why: heatBlockWhy, haardOn: haardOn, haardV: hf ? n(hf.v) : null, soft: H_.softWarmOn || null, hz: hzNow,

        sched: sched ? { t: sched.t, phase: sched.phase, next: hm(sched.next) } : null, rampMinPerK: st.learn.rampMinPerK,
        ac: { on: cfg.antiCycle, floor: AC.floor, soft: softActive, starts3h: AC.starts.length },
        houseC: L.houseC, nightDipK: cfg.nightDipK, trEst: trEst, tout: r1(tout), toutSrc: toutSrc, toutEco: n(v.outsideTemp),
        plan: planOn && DP.plan ? DP.plan : null, act: dayAct, band: bandNow ? { lo: r1(bandNow.lo), hi: r1(bandNow.hi), office: bandNow.office } : null,
        v0: v0, office: cfg.office,
        learn: { ua: Math.round(L.ua), houseC: L.houseC, radC: Math.round(L.radC), eta: Math.round(L.eta * 100) / 100, qMin: r1(L.qMin), minHz: L.minHz,
            v0Off: L.v0Off === undefined || L.v0Off === null ? null : r1(L.v0Off), fcBias: L.fcBias.map(r1) },
        need: { today: needToday, tomorrow: needTomorrow, similar: similar, regr: regr,
            hist: histDays.slice(-5).reverse().map(x => ({ d: x.date.slice(8, 10) + '/' + x.date.slice(5, 7), tout: x.tout, tin: x.tin, heat: x.heat, elec: x.elec, pred: x.pred, ua: x.ua, haard: x.haard || null })) } },
    sched: cfg.sched,
    periods: periods, log: st.log.slice(0, 8),
    cop: { now: copHour, today: copToday, inToday: r1(n(v.energyInToday)), outToday: r1(n(v.energyOutToday)), hist: copHist }, writer: { pending: wr.pending || null, fail: wr.fail || [], log: (wr.log || []).slice(0, 5) },
    price: n(ems.priceC)
};
// dashboard v1 broadcasts every message: only send on change or every 60 s
const key = JSON.stringify(dash);
let dashMsg = null;
if (key !== context.get('dashKey') || NOW - (context.get('dashTs') || 0) > 60000 || msg.topic === 'cmd') {
    dashMsg = { topic: 'wp', payload: dash };
    context.set('dashKey', key);
    context.set('dashTs', NOW);
}
node.status({ fill: linkOk ? 'green' : 'red', shape: 'dot',
    text: st.mode + ' · ' + (r ? 'warm water (' + r.reason + ')' : (planView[0] ? 'volgende ' + planView[0].start : '')) + ' · boiler ' + (tank === null ? '?' : tank) + ' °C' });
return [{ topic: 'desired', payload: des }, dashMsg];
