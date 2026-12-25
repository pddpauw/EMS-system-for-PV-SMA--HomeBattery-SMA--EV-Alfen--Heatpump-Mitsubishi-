// Node-RED function node "EV-data planner v1 (thuis ingeplugd)" (id evapi_plan_v1)
// =====================================================================
// EV-data planner v3 — two cars (Mercedes 'M' + Tesla 'T') — every 5 s. ONLY reads, steers nothing.
// v3 (EMS v4.13.1):
// - Tesla 'plugged in' counts only when the Tesla is at home (parser: atHome, position vs
//   HOME_LAT/HOME_LON). Tesla plugged in elsewhere -> Mercedes.
// - Check afterwards (AUTO only): once the Alfen delivered energy, the state of charge of the
//   recognised car must rise accordingly. It does not, but the other car's does -> switch (1x),
//   with a note on the card. Neither rises -> 'onzeker' (choose the car at 'Wagen').
// v2 (EMS v4.13, 23 dec 2026):
// - Reads a car ONLY while the Alfen (fresh Modbus state) says a car is plugged in AT HOME.
// - Which car? After plugging in the Tesla is read first (30 s): the Tesla reports its
//   own cable state ('Charge status' B/C = plugged in -> Tesla, A = not plugged in ->
//   Mercedes). Tesla asleep/offline 30 s after plugging in -> Mercedes (plugging in wakes a
//   Tesla). Other Tesla errors: the Mercedes' own state decides, else unknown.
//   Dashboard 'Wagen' (setting ev_car_select AUTO/T/M) overrides; back to AUTO after unplugging.
//   The answer is kept for the whole connection.
// - Then only the car that is plugged in is read: Mercedes every 15 min, Tesla every
//   60 min while charging and every 4 h otherwise (Tesla Fleet API is paid per request).
//   Failed: up to 3x after 2 min, then at the normal period.
// - Keep-alive (car not at home): Mercedes 1x per day (11-21 h) so the evcc token does not
//   expire; Tesla 1x per day when it was not read for 7 days (refresh token 3 months).
// - One evcc process at a time (flow ev_api_run). Exec gets msg.evccArgs = car name.
// - Publishes flow 'ev_soc_home_v1' (+ car, carSource, capacityKwh) and 'ev_api_v1'
//   (= the state of the identified car, for the SMART planner). Per car: ev_api_M_v1 / ev_api_T_v1.
// =====================================================================
const now = Date.now();
const MERC_NAME = 'eqb', TESLA_NAME = 'tesla';
const ALFEN_MAX_AGE_MS = 60000, RETRY_MS = 2 * 60000, MAX_FAST_RETRIES = 3, RUN_MAX_MS = 150000;
const FIRST_DELAY = { T: 30000, M: 15000 };
const PERIOD = { M: 15 * 60000, T_CHARGING: 60 * 60000, T_IDLE: 4 * 3600000 };
const USABLE_MAX_AGE = { M: 45 * 60000, T: 5 * 3600000 };
const KA = { M: { age: 20 * 3600000, retry: 2 * 3600000, max: 3 }, T: { age: 7 * 86400000, retry: 3 * 3600000, max: 2 } };
const NAME = { M: 'Mercedes', T: 'Tesla' };
const s = flow.get('ems_settings') || {};

const alfenTs = Number(flow.get('smart_ev_state_last_good_ts')) || 0;
const alfenFresh = alfenTs > 0 && now >= alfenTs && now - alfenTs <= ALFEN_MAX_AGE_MS;
const connected = alfenFresh && flow.get('EV_Connected') === true &&
    flow.get('smart_ev_state_connected') === true;
const c = context.get('c') || { prev: null, pluggedInTs: null };

// Alfen state unknown for a long time: the next fresh 'plugged in' counts as a new plug-in.
if (!alfenFresh && (alfenTs === 0 || now - alfenTs > 5 * 60000)) { c.prev = null; c.pluggedInTs = null; }
if (alfenFresh) {
    if (connected && c.prev !== true) { c.pluggedInTs = now; c.car = null; c.carSource = null; c.v = null; }   // plug-in (or start-up while plugged in)
    if (!connected) { c.pluggedInTs = null; c.car = null; c.carSource = null; c.v = null; }
    c.prev = connected;
}
const plugTs = c.pluggedInTs;
// v2 migration: the Mercedes history of v1 lived in 'ev_api_v1'
if (!flow.get('ev_api_M_v1')) {
    const old = flow.get('ev_api_v1');
    if (old && old.source === 'evcc-mercedes') flow.set('ev_api_M_v1', old);
}
const stOf = k => flow.get('ev_api_' + k + '_v1') || {};
const st = { M: stOf('M'), T: stOf('T') };
const okSince = (k, ts) => Number(st[k].lastSuccessTs) >= ts;
const tryCount = k => Number(st[k].consecutiveFailures) || 0;

// ---- which car ---------------------------------------------------------------
const sel = ['T', 'M'].includes(s.ev_car_select) ? s.ev_car_select : 'AUTO';
let car = null, carSource = null;
if (connected && plugTs !== null) {
    if (sel !== 'AUTO') { car = sel; carSource = 'MANUAL'; }
    else if (c.car) { car = c.car; carSource = c.carSource; }
    else {
        const tS = okSince('T', plugTs) ? String(st.T.chargeStatus || '') : '';
        const mS = okSince('M', plugTs) ? String(st.M.chargeStatus || '') : '';
        if (/^[BC]$/.test(tS) && st.T.atHome === false) { car = 'M'; carSource = 'TESLA_ELSEWHERE'; }
        else if (/^[BC]$/.test(tS)) { car = 'T'; carSource = 'TESLA_PLUGGED'; }
        else if (tS === 'A') { car = 'M'; carSource = 'TESLA_NOT_PLUGGED'; }
        // plugging in wakes a Tesla: still asleep / offline 30 s later = not this car
        else if (Number(st.T.lastAttemptTs) >= plugTs + FIRST_DELAY.T - 5000 && st.T.ok === false && st.T.asleep === true) { car = 'M'; carSource = 'TESLA_ASLEEP'; }
        else if (/^[BC]$/.test(mS)) { car = 'M'; carSource = 'MERCEDES_PLUGGED'; }
        else if (mS === 'A') { car = 'T'; carSource = 'MERCEDES_NOT_PLUGGED'; }
        if (car) { c.car = car; c.carSource = carSource; }
    }
}
// ---- check afterwards: does the state of charge of this car rise? ------------------
const VERIFY_MIN_PCT = 6, OTHER = { T: 'M', M: 'T' };
let verifyRead = null;
if (connected && plugTs !== null && car && carSource !== 'MANUAL') {
    if (!c.v || c.v.car !== car) {
        const o = OTHER[car];
        c.v = { car, soc0: Number.isFinite(st[car].socPct) && okSince(car, plugTs) ? st[car].socPct : null, ts0: now, kwh: 0,
            lastTs: now, other0: Number.isFinite(st[o].socPct) ? st[o].socPct : null, other0Ts: Number(st[o].lastSuccessTs) || 0,
            state: 'TRACKING', switched: !!(c.v && c.v.switched), checkedReadTs: Number(st[car].lastSuccessTs) || 0 };
    }
    const v = c.v;
    const pEv = Number(flow.get('Actual_P_EV')), pTs = Number(flow.get('alfen_actual_power_last_good'));
    const dt = Math.min(30000, Math.max(0, now - v.lastTs));
    if (Number.isFinite(pEv) && pEv >= 0 && Number.isFinite(pTs) && now - pTs <= 20000) v.kwh += pEv / 1000 * dt / 3600000;
    v.lastTs = now;
    if (v.soc0 === null && okSince(car, plugTs)) v.soc0 = st[car].socPct;
    // baseline of the Mercedes (free to read) when the Tesla was recognised: read it once now
    const ob = OTHER[car];
    if (ob === 'M' && v.state === 'TRACKING') {
        if (Number(st.M.lastSuccessTs) > v.ts0 && v.kwh < 1.5 && Number(st.M.lastSuccessTs) > v.other0Ts) { v.other0 = st.M.socPct; v.other0Ts = Number(st.M.lastSuccessTs); }
        else if (v.other0Ts < v.ts0 - 2 * 3600000 && Number(st.M.lastAttemptTs) <= v.ts0 && v.kwh < 1.5 && !running0()) verifyRead = 'M';
    }
    const capOf = k => k === 'T' ? (Number(s.ev_capacity_tesla_kwh) >= 10 ? Number(s.ev_capacity_tesla_kwh) : 64) : (Number(s.ev_capacity_kwh) >= 10 ? Number(s.ev_capacity_kwh) : 67);
    const expPct = k => v.kwh * 0.9 / capOf(k) * 100;
    if (v.state === 'TRACKING' && v.soc0 !== null && Number(st[car].lastSuccessTs) > v.checkedReadTs) {
        v.checkedReadTs = Number(st[car].lastSuccessTs);
        const rise = st[car].socPct - v.soc0, exp = expPct(car);
        if (exp >= 3 && rise >= 0.4 * exp) v.state = 'OK';
        else if (exp >= VERIFY_MIN_PCT && rise < 0.25 * exp && st[car].socPct < 97) { v.state = 'CHECK_OTHER'; v.checkTs = now; }
    }
    if (v.state === 'CHECK_OTHER') {
        const o = OTHER[car], so = st[o];
        if (Number(so.lastSuccessTs) > v.checkTs) {
            const rise = v.other0 !== null ? so.socPct - v.other0 : null;
            const plugged = o === 'T' ? /^[BC]$/.test(String(so.chargeStatus || '')) && so.atHome !== false : false;
            if (!v.switched && ((rise !== null && rise >= 0.5 * expPct(o)) || plugged)) {
                node.warn('EV: ' + NAME[car] + ' laadt niet bij (' + Math.round(st[car].socPct - v.soc0) + ' % i.p.v. ±' + Math.round(expPct(car)) +
                    ' %), ' + NAME[o] + ' wel -> gewisseld naar ' + NAME[o]);
                car = o; carSource = 'SWITCHED'; c.car = o; c.carSource = 'SWITCHED';
                c.v = Object.assign({}, v, { car: o, state: 'OK', switched: true });
            } else { v.state = 'UNCERTAIN'; }
        } else if (Number(so.lastAttemptTs) <= v.checkTs && !running0()) verifyRead = o;
        else if (Number(so.lastAttemptTs) > v.checkTs && !so.ok && now - so.lastAttemptTs > 60000) v.state = 'UNCERTAIN';
    }
}
function running0() { const r = flow.get('ev_api_run'); return !!(r && Number.isFinite(r.ts) && now - r.ts < RUN_MAX_MS); }
context.set('c', c);

// ---- next read -------------------------------------------------------------
let out = null;
const run = flow.get('ev_api_run');
const running = run && Number.isFinite(run.ts) && now - run.ts < RUN_MAX_MS;
function due(k) {            // next read of car k during this connection
    const x = st[k];
    const attempted = Number(x.lastAttemptTs) >= plugTs;
    if (!attempted) return plugTs + FIRST_DELAY[k];
    if (!x.ok) return x.lastAttemptTs + (tryCount(k) <= MAX_FAST_RETRIES ? RETRY_MS : 15 * 60000);
    let per = PERIOD.M;
    if (k === 'T') {
        const pEv = Number(flow.get('Actual_P_EV')) || 0;
        per = pEv > 1000 || flow.get('EV_Charging') === true ? PERIOD.T_CHARGING : PERIOD.T_IDLE;
    }
    return x.lastAttemptTs + per;
}
function read(k, reason) {
    flow.set('ev_api_run', { ts: now, reason, car: k });
    return { payload: now, topic: 'ev_api_read', car: k, evccArgs: k === 'T' ? TESLA_NAME : MERC_NAME };
}
if (connected && plugTs !== null && !running && verifyRead) out = read(verifyRead, 'VERIFY');
else if (connected && plugTs !== null && !running) {
    if (car) {
        if (now >= due(car)) out = read(car, Number(st[car].lastAttemptTs) >= plugTs ? 'PERIODIC' : 'PLUG_IN');
    } else {
        // identify: Tesla first (reports its cable state); Mercedes as second opinion
        const tTried = Number(st.T.lastAttemptTs) >= plugTs, mTried = Number(st.M.lastAttemptTs) >= plugTs;
        if (!tTried && now >= plugTs + FIRST_DELAY.T) out = read('T', 'IDENTIFY');
        else if (tTried && !mTried) out = read('M', 'IDENTIFY');
        else if (tTried && mTried && now >= due('T')) out = read('T', 'IDENTIFY');
    }
}
// ---- keep-alive (car not plugged in at home, or the other car is) ------------------
const ka = context.get('ka') || {};
const hourNow = new Date(now).getHours(), dayNow = new Date(now).toDateString();
for (const k of ['M', 'T']) {
    if (out || running) break;
    const kk = ka[k] || { day: null, tries: 0, lastTs: 0 };
    if (kk.day !== dayNow) { kk.day = dayNow; kk.tries = 0; }
    ka[k] = kk;
    if (connected && car !== null && car === k) continue;   // read anyway during the connection
    if (connected && car === null) continue;                // still identifying
    if (k === 'T' && !Number(st.T.lastSuccessTs) && !Number(st.T.lastAttemptTs)) continue; // never read: not configured yet
    const lastOk = Number(st[k].lastSuccessTs) || Number(st[k].lastTokenOkTs) || 0;
    if (hourNow >= 11 && hourNow < 21 && now - lastOk >= KA[k].age && kk.tries < KA[k].max && now - kk.lastTs >= KA[k].retry) {
        kk.tries++; kk.lastTs = now;
        out = read(k, 'KEEPALIVE');
    }
}
context.set('ka', ka);

// ---- publish ------------------------------------------------------------------
const cs = car ? st[car] : {};
const successSincePlug = connected && car !== null && plugTs !== null && okSince(car, plugTs);
const attemptSincePlug = connected && car !== null && plugTs !== null && Number(cs.lastAttemptTs) >= plugTs;
const socAge = successSincePlug ? now - cs.lastSuccessTs : null;
const usable = !!(successSincePlug && socAge <= USABLE_MAX_AGE[car] && Number.isFinite(cs.socPct));
const capKwh = car === 'T' ? (Number(s.ev_capacity_tesla_kwh) >= 10 ? Number(s.ev_capacity_tesla_kwh) : 64)
    : car === 'M' ? (Number(s.ev_capacity_kwh) >= 10 ? Number(s.ev_capacity_kwh) : 67) : null;
const identifying = connected && plugTs !== null && car === null;
const idFailed = identifying && Number(st.T.lastAttemptTs) >= plugTs && Number(st.M.lastAttemptTs) >= plugTs;

flow.set('ev_api_v1', car ? Object.assign({}, cs, { car }) : { ok: false, car: null, socPct: null, lastSuccessTs: null });
flow.set('ev_soc_home_v1', {
    usable,
    socPct: usable ? cs.socPct : null,
    readTs: usable ? cs.lastSuccessTs : null,
    car, carName: car ? NAME[car] : null, carSource, carSelect: sel, capacityKwh: capKwh,
    identifying, identifyFailed: idFailed,
    carCheck: c.v && car && c.v.car === car ? c.v.state : (carSource === 'MANUAL' ? 'MANUAL' : null),
    carCheckKwh: c.v && car && c.v.car === car ? Math.round(c.v.kwh * 10) / 10 : null,
    pluggedInAtHome: connected,
    pluggedInTs: plugTs,
    alfenStateFresh: alfenFresh,
    waitingFirstRead: connected && !successSincePlug,
    lastError: usable ? null : (attemptSincePlug && !cs.ok ? cs.lastError || null :
        idFailed ? 'wagen niet herkend: kies hem bij "Wagen"' : null),
    updatedTs: now
});
node.status(!alfenFresh ? { fill: 'grey', shape: 'ring', text: 'Alfen-status onbekend: geen lezingen' } :
    !connected ? { fill: 'grey', shape: 'dot', text: 'niet ingeplugd' + (out ? ' · keep-alive ' + out.car : '') } :
        usable ? { fill: 'green', shape: 'dot', text: car + ' thuis · ' + cs.socPct + '% (' + Math.round(socAge / 60000) + ' min)' } :
            { fill: 'yellow', shape: 'ring', text: running ? 'lezing loopt (' + (run.car || '?') + ')…' : identifying ? 'welke wagen? …' : car + ': wacht op laadstand' });
return out;
