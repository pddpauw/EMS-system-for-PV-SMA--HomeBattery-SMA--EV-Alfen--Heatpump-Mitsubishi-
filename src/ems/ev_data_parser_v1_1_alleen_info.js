// Node-RED function node "EV-data parser v1.1 (alleen info)" (id evapi_parse_v1)
// =====================================================================
// EV-data via evcc — parser v2 (Mercedes 'M' + Tesla 'T') — ONLY INFORMATION
// Reads the output of 'evcc vehicle <name>' (exec node) and stores it per car in flow
// 'ev_api_M_v1' / 'ev_api_T_v1' (msg.car from 'EV-data planner'). Writes NOTHING to Modbus,
// charger or battery. Which state of charge the EMS uses is decided by 'EV-data planner'.
// Inputs: exec output 1 (stdout+stderr via 2>&1) and exec output 3 (return code).
// v3 (EMS v4.13.1): atHome = car within HOME_RADIUS_KM of HOME_LAT/HOME_LON (env, from
//   ems_geheim.json). Only the yes/no is stored, never the position.
// v2 (EMS v4.13): per car; 'Charge status' A/B/C (cable state reported by the car itself,
//   used to recognise the car); GPS position and VIN are never stored or logged.
//   Tesla asleep/offline is not an error of the token (no alert); failure of the
//   login/token -> flow 'ev_api_alert_v1' (EMS status) + 1 warning.
// =====================================================================
const now = Date.now();
const car = msg.car === 'T' || msg.car === 'M' ? msg.car : null;
const NAME = { M: 'Mercedes', T: 'Tesla' };
const run = context.get('run') || {};
const isRc = msg.payload && typeof msg.payload === 'object' && 'code' in msg.payload;
const runInfo = flow.get('ev_api_run') || {};
if (isRc) flow.set('ev_api_run', null); // run finished (planner may start the next one)

if (!car) {   // manual test without a car name: only show (cleaned) in the debug side bar
    if (!isRc) node.warn('evcc (test, alle wagens): ' + clean(String(msg.payload || '')).slice(-1500));
    return null;
}
const HOME_RADIUS_KM = 1.0;
const KEY = 'ev_api_' + car + '_v1';
let st = flow.get(KEY) || { source: 'evcc-' + (car === 'T' ? 'tesla' : 'mercedes'), ok: false, consecutiveFailures: 0, log: [] };

if (isRc) {
    const code = msg.payload.code;
    if (run.id === msg._msgid && run.parsed) { context.set('run', {}); return null; }
    const text = run.id === msg._msgid ? run.text || '' : '';
    st.ok = false;
    st.lastAttemptTs = now;
    st.lastError = (text ? lastErrorLine(text) : '') || ((code === null || code === undefined ? 'evcc gaf geen antwoord (time-out)' : 'evcc stopte met code ' + code) +
        (msg.payload.message ? ' (' + String(msg.payload.message).slice(0, 120) + ')' : ''));
    st.asleep = /asleep|offline|unavailable|\b408\b|not online|timeout/i.test(st.lastError + ' ' + text);
    if (st.asleep) st.lastTokenOkTs = now;            // Tesla answered: the token works
    st.consecutiveFailures = (Number(st.consecutiveFailures) || 0) + 1;
    pushLog(false, (runInfo.reason === 'KEEPALIVE' ? '[keep-alive] ' : runInfo.reason === 'IDENTIFY' ? '[herkenning] ' : '') + st.lastError);
    flow.set(KEY, st);
    context.set('run', {});
    alert(false);
    status();
    return null;
}

const atHome = homeCheck(String(msg.payload || ''));
const text = clean(String(msg.payload || ''));
const m = text.match(/SoC:\s*([0-9]+(?:\.[0-9]+)?)\s*%/i);
context.set('run', { id: msg._msgid, parsed: !!m, text: text.slice(-2000) });
if (!m) return null; // wait for the return code to record the error

const num = (re) => { const x = text.match(re); return x ? Number(x[1]) : null; };
const soc = Number(m[1]);
if (!(soc >= 0 && soc <= 100)) return null;
const cs = text.match(/Charge status:\s*([A-F])\b/i);
st.ok = true;
st.asleep = false;
st.lastAttemptTs = now;
st.lastSuccessTs = now;
st.lastTokenOkTs = now;
st.consecutiveFailures = 0;
st.lastError = null;
st.socPct = soc;
st.chargeStatus = cs ? cs[1].toUpperCase() : null;
st.atHome = atHome;   // true / false / null (no position or no home set)
st.rangeKm = num(/Range:\s*([0-9.]+)\s*km/i);
st.capacityKwh = num(/Capacity:\s*([0-9.]+)\s*kWh/i);
st.odometerKm = num(/Odometer:\s*([0-9.]+)\s*km/i);
st.chargedKwh = num(/Charged:\s*([0-9.]+)\s*kWh/i);
st.limitSocPct = num(/(?:Limit|Target|Max\w*)\s*(?:SoC)?:\s*([0-9.]+)\s*%/i);
pushLog(true, (runInfo.reason === 'KEEPALIVE' ? '[keep-alive] ' : runInfo.reason === 'IDENTIFY' ? '[herkenning] ' : runInfo.reason === 'VERIFY' ? '[controle] ' : '') +
    'SoC ' + soc + '%' + (st.chargeStatus ? ' · stekker ' + st.chargeStatus : '') + (atHome === true ? ' · thuis' : atHome === false ? ' · niet thuis' : ''));
alert(true);
flow.set(KEY, st);
if (car === 'M') { flow.set('ev_api_soc_pct', soc); flow.set('ev_api_soc_ts', now); }
status();
return null;

function homeCheck(t) {
    const m = t.match(/^\s*Position:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/mi);
    const hl = Number(env.get('HOME_LAT')), ho = Number(env.get('HOME_LON'));
    if (!m || !Number.isFinite(hl) || !Number.isFinite(ho) || (hl === 0 && ho === 0)) return null;
    const la = Number(m[1]), lo = Number(m[2]);
    if (la === 0 && lo === 0) return null;
    const R = 6371, rad = Math.PI / 180;
    const d = 2 * R * Math.asin(Math.sqrt(Math.sin((la - hl) * rad / 2) ** 2 +
        Math.cos(la * rad) * Math.cos(hl * rad) * Math.sin((lo - ho) * rad / 2) ** 2));
    return d <= HOME_RADIUS_KM;
}
function clean(t) {   // never keep a position or a VIN
    return t.replace(/^(\s*Position:).*$/gmi, '$1 <afgeschermd>')
        .replace(/\b([A-HJ-NPR-Z0-9]{3})[A-HJ-NPR-Z0-9]{10}([A-HJ-NPR-Z0-9]{4})\b/g, '$1…$2')
        .replace(/-?\d{1,3}\.\d{4,},\s*-?\d{1,3}\.\d{4,}/g, '<positie>');
}
function alert(ok) {
    const a = flow.get('ev_api_alert_v1') || { active: false };
    if (ok) { if (a.active && (a.car === car || !a.car)) flow.set('ev_api_alert_v1', { active: false, ts: now, text: '' }); return; }
    if (st.asleep) return;
    const tokenLike = /token|auth|unauthor|login|expired|forbidden|\b40[13]\b|402|payment/i.test(String(st.lastError || ''));
    if ((st.consecutiveFailures >= 3 || tokenLike) && !a.active) {
        const pay = /402|payment/i.test(String(st.lastError || ''));
        const text = car === 'T'
            ? (pay ? 'evcc: Tesla API vraagt betaling (402) - kredietlimiet op developer.tesla.com nakijken'
                : tokenLike ? 'evcc: aanmelden Tesla mislukt (token?) - nieuwe sleutels via myteslamate + ems_tesla_v2.py'
                    : 'evcc: ' + st.consecutiveFailures + 'x geen Tesla-data - verbinding nakijken')
            : (tokenLike ? 'evcc: aanmelden Mercedes mislukt (token?) - opnieuw aanmelden in evcc-eqb'
                : 'evcc: ' + st.consecutiveFailures + 'x geen EQB-data - token of verbinding nakijken');
        flow.set('ev_api_alert_v1', { active: true, ts: now, text, car });
        node.warn('EV-data ' + NAME[car] + ': ' + text + ' (' + String(st.lastError || '').slice(0, 120) + ')');
    }
}
function lastErrorLine(t) {
    const lines = t.split('\n').map(s => s.trim()).filter(Boolean);
    const err = lines.filter(s => /error|fail|expired|invalid|denied|unauthor|asleep|offline/i.test(s)).pop();
    return (err || lines.pop() || '').replace(/^\[[^\]]*\]\s*(ERROR|WARN|INFO|DEBUG|FATAL)\s+\S+\s+\S+\s+/, '').slice(0, 200);
}
function pushLog(ok, text) {
    st.log = (Array.isArray(st.log) ? st.log : []).concat([{ t: new Date(now).toISOString(), ok, text }]).slice(-30);
}
function status() {
    const o = ['M', 'T'].map(k => { const x = k === car ? st : (flow.get('ev_api_' + k + '_v1') || {});
        return k + ' ' + (x.ok ? x.socPct + '%' : x.lastSuccessTs ? '(' + x.socPct + '%)' : '–'); }).join(' · ');
    node.status({ fill: st.ok ? 'green' : st.asleep ? 'yellow' : 'red', shape: st.ok ? 'dot' : 'ring',
        text: o + ' · ' + NAME[car] + ' ' + (st.ok ? 'ok' : st.asleep ? 'slaapt' : 'fout') + ' ' + new Date(now).toLocaleTimeString('nl-BE') });
}
