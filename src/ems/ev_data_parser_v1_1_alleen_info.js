// Node-RED function node "EV-data parser v1.1 (alleen info)" (id evapi_parse_v1)
// =====================================================================
// EV-data via evcc (Mercedes EQB) — parser v1.1 — ALLEEN INFORMATIE
// Leest de uitvoer van 'evcc vehicle' (exec-node) en bewaart de laadstand
// in flow 'ev_api_v1'. Schrijft NIETS naar Modbus, laadpaal of batterij.
// Valt evcc weg, dan werkt de EMS gewoon verder: niemand gebruikt deze
// waarde (nog) voor sturing, en later alleen in "automatisch laden".
// Ingangen: exec-uitgang 1 (stdout+stderr via 2>&1) en exec-uitgang 3 (return code).
// v1.1: de laadstatus van de wagen wordt NIET gebruikt (de Alfen is de bron);
// of de waarde bruikbaar is, beslist 'EV-data planner' (alleen thuis ingeplugd).
// v4.12.0: 3 mislukte lezingen na elkaar, of een fout die op het token/aanmelden wijst
// -> flow 'ev_api_alert_v1' (getoond in de EMS-status) + 1 waarschuwing; weg bij de eerste geslaagde lezing.
// =====================================================================
const now = Date.now();
let st = flow.get('ev_api_v1') || { source: 'evcc-mercedes', ok: false, consecutiveFailures: 0, log: [] };
const run = context.get('run') || {};

// Return-code bericht van de exec-node (3e uitgang)
if (msg.payload && typeof msg.payload === 'object' && 'code' in msg.payload) {
    const code = msg.payload.code;
    const runInfo = flow.get('ev_api_run') || {};
    flow.set('ev_api_run', null); // run afgelopen (planner mag een volgende starten)
    if (run.id === msg._msgid && run.parsed) { context.set('run', {}); return null; }
    // Geen bruikbare laadstand ontvangen in deze run -> mislukt
    st.ok = false;
    st.lastAttemptTs = now;
    st.consecutiveFailures = (Number(st.consecutiveFailures) || 0) + 1;
    st.lastError = (run.text ? lastErrorLine(run.text) : '') || ((code === null || code === undefined ? 'evcc gaf geen antwoord (time-out)' : 'evcc stopte met code ' + code) +
        (msg.payload.message ? ' (' + String(msg.payload.message).slice(0, 120) + ')' : ''));
    pushLog(false, (runInfo.reason === 'KEEPALIVE' ? '[keep-alive] ' : '') + st.lastError);
    flow.set('ev_api_v1', st);
    context.set('run', {});
    alert(false);
    status();
    return null;
}

// Tekstuitvoer (1e uitgang)
const text = String(msg.payload || '');
const m = text.match(/SoC:\s*([0-9]+(?:\.[0-9]+)?)\s*%/i);
context.set('run', { id: msg._msgid, parsed: !!m, text: text.slice(-2000) });
if (!m) return null; // wacht op de return code om de fout te noteren

const num = (re) => { const x = text.match(re); return x ? Number(x[1]) : null; };
const soc = Number(m[1]);
if (!(soc >= 0 && soc <= 100)) return null;
st.ok = true;
st.lastAttemptTs = now;
st.lastSuccessTs = now;
st.consecutiveFailures = 0;
st.lastError = null;
st.socPct = soc;
st.rangeKm = num(/Range:\s*([0-9.]+)\s*km/i);
st.capacityKwh = num(/Capacity:\s*([0-9.]+)\s*kWh/i);
st.odometerKm = num(/Odometer:\s*([0-9.]+)\s*km/i);
st.chargedKwh = num(/Charged:\s*([0-9.]+)\s*kWh/i);
st.limitSocPct = num(/(?:Limit|Target|Max\w*)\s*(?:SoC)?:\s*([0-9.]+)\s*%/i);
pushLog(true, 'SoC ' + soc + '%');
alert(true);
flow.set('ev_api_v1', st);
flow.set('ev_api_soc_pct', soc);
flow.set('ev_api_soc_ts', now);
status();
return null;

function alert(ok) {
    const a = flow.get('ev_api_alert_v1') || { active: false };
    if (ok) { if (a.active) flow.set('ev_api_alert_v1', { active: false, ts: now, text: '' }); return; }
    const tokenLike = /token|auth|unauthor|login|expired|forbidden|\b40[13]\b/i.test(String(st.lastError || ''));
    if ((st.consecutiveFailures >= 3 || tokenLike) && !a.active) {
        const text = tokenLike ? 'evcc: aanmelden Mercedes mislukt (token?) - opnieuw aanmelden in evcc-eqb'
            : 'evcc: ' + st.consecutiveFailures + 'x geen EQB-data - token of verbinding nakijken';
        flow.set('ev_api_alert_v1', { active: true, ts: now, text });
        node.warn('EV-data: ' + text + ' (' + String(st.lastError || '').slice(0, 120) + ')');
    }
}
function lastErrorLine(t) {
    const lines = t.split('\n').map(s => s.trim()).filter(Boolean);
    const err = lines.filter(s => /error|fail|expired|invalid|denied|unauthor/i.test(s)).pop();
    return (err || lines.pop() || '').replace(/^\[[^\]]*\]\s*(ERROR|WARN|INFO|DEBUG)\s+\S+\s+\S+\s+/, '').slice(0, 200);
}
function pushLog(ok, text) {
    st.log = (Array.isArray(st.log) ? st.log : []).concat([{ t: new Date(now).toISOString(), ok, text }]).slice(-30);
}
function status() {
    node.status(st.ok
        ? { fill: 'green', shape: 'dot', text: 'EQB ' + st.socPct + '% · ' + new Date(st.lastSuccessTs).toLocaleTimeString('nl-BE') }
        : { fill: 'red', shape: 'ring', text: 'geen data (' + st.consecutiveFailures + 'x) · ' + String(st.lastError || '').slice(0, 40) });
}
