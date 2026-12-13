// Node-RED function node "EV-data planner v1 (thuis ingeplugd)" (id evapi_plan_v1)
// =====================================================================
// EV-data planner v1 — ALLEEN INFORMATIE (elke 5 s)
// - Leest de wagen ALLEEN uit als de Alfen (verse Modbus-status) zegt dat
//   de wagen THUIS ingeplugd is. Eerste lezing 15 s na het insteken,
//   daarna elke 15 min zolang hij ingeplugd blijft. Mislukt: tot 3x na 2 min.
// - Niet ingeplugd of Alfen-status onbekend: geen lezingen.
// - Publiceert flow 'ev_soc_home_v1': de ENIGE waarde die de EMS later mag
//   gebruiken. usable=true alleen als de laadstand gelezen werd NA het insteken
//   (dus nooit een waarde van laden elders) en jonger is dan 45 min.
// - Stuurt niets aan.
// - v4.12.0 keep-alive: ook zonder wagen 1x per dag (11-21 u) een lezing, zodat het
//   Mercedes-token van evcc niet verloopt. Mislukt: opnieuw na 2 u (max 3x per dag).
//   Zo'n lezing telt NOOIT als laadstand thuis (usable blijft gekoppeld aan het insteken).
// =====================================================================
const now = Date.now();
const ALFEN_MAX_AGE_MS = 60000, FIRST_DELAY_MS = 15000, PERIOD_MS = 15 * 60000;
const RETRY_MS = 2 * 60000, MAX_FAST_RETRIES = 3, USABLE_MAX_AGE_MS = 45 * 60000, RUN_MAX_MS = 150000;
const KEEPALIVE_AGE_MS = 20 * 3600000, KEEPALIVE_RETRY_MS = 2 * 3600000, KEEPALIVE_MAX_PER_DAY = 3;

const alfenTs = Number(flow.get('smart_ev_state_last_good_ts')) || 0;
const alfenFresh = alfenTs > 0 && now >= alfenTs && now - alfenTs <= ALFEN_MAX_AGE_MS;
const connected = alfenFresh && flow.get('EV_Connected') === true &&
    flow.get('smart_ev_state_connected') === true;
const c = context.get('c') || { prev: null, pluggedInTs: null };

// Alfen-status lang onbekend (bv. Modbus-storing): we weten niet of de wagen
// intussen weg is geweest. Volgende verse 'ingeplugd' telt dan als nieuw insteken.
if (!alfenFresh && (alfenTs === 0 || now - alfenTs > 5 * 60000)) { c.prev = null; c.pluggedInTs = null; }
if (alfenFresh) {
    if (connected && c.prev !== true) c.pluggedInTs = now;      // insteken (of opstart terwijl ingeplugd)
    if (!connected) c.pluggedInTs = null;
    c.prev = connected;
}
context.set('c', c);

const st = flow.get('ev_api_v1') || {};
const plugTs = c.pluggedInTs;
const successSincePlug = connected && plugTs !== null && Number(st.lastSuccessTs) >= plugTs;
const attemptSincePlug = connected && plugTs !== null && Number(st.lastAttemptTs) >= plugTs;
const socAge = successSincePlug ? now - st.lastSuccessTs : null;
const usable = !!(successSincePlug && socAge <= USABLE_MAX_AGE_MS && Number.isFinite(st.socPct));

let out = null;
const run = flow.get('ev_api_run');
const running = run && Number.isFinite(run.ts) && now - run.ts < RUN_MAX_MS;
// v4.12.0 keep-alive (not plugged in at home): one read per day keeps the evcc token alive
const ka = context.get('ka') || { day: null, tries: 0, lastTs: 0 };
const hourNow = new Date(now).getHours(), dayNow = new Date(now).toDateString();
if (ka.day !== dayNow) { ka.day = dayNow; ka.tries = 0; }
const lastOk = Number(st.lastSuccessTs) || 0;
if (!connected && !running && hourNow >= 11 && hourNow < 21 && now - lastOk >= KEEPALIVE_AGE_MS &&
    ka.tries < KEEPALIVE_MAX_PER_DAY && now - ka.lastTs >= KEEPALIVE_RETRY_MS) {
    ka.tries++; ka.lastTs = now;
    flow.set('ev_api_run', { ts: now, reason: 'KEEPALIVE' });
    context.set('ka', ka);
    return { payload: now, topic: 'ev_api_read' };
}
context.set('ka', ka);
if (connected && !running) {
    let due;
    if (!attemptSincePlug) due = plugTs + FIRST_DELAY_MS;
    else if (st.ok) due = st.lastAttemptTs + PERIOD_MS;
    else due = st.lastAttemptTs + ((Number(st.consecutiveFailures) || 0) <= MAX_FAST_RETRIES ? RETRY_MS : PERIOD_MS);
    if (now >= due) {
        flow.set('ev_api_run', { ts: now, reason: attemptSincePlug ? 'PERIODIC' : 'PLUG_IN' });
        out = { payload: now, topic: 'ev_api_read' };
    }
}

flow.set('ev_soc_home_v1', {
    usable,
    socPct: usable ? st.socPct : null,
    readTs: usable ? st.lastSuccessTs : null,
    pluggedInAtHome: connected,
    pluggedInTs: plugTs,
    alfenStateFresh: alfenFresh,
    waitingFirstRead: connected && !successSincePlug,
    lastError: usable ? null : (attemptSincePlug && !st.ok ? st.lastError || null : null),
    updatedTs: now
});
node.status(!alfenFresh ? { fill: 'grey', shape: 'ring', text: 'Alfen-status onbekend: geen lezingen' } :
    !connected ? { fill: 'grey', shape: 'dot', text: 'niet ingeplugd: geen lezingen' } :
        usable ? { fill: 'green', shape: 'dot', text: 'thuis · ' + st.socPct + '% (' + Math.round(socAge / 60000) + ' min)' } :
            { fill: 'yellow', shape: 'ring', text: running ? 'lezing loopt…' : 'ingeplugd, wacht op laadstand' });
return out;
