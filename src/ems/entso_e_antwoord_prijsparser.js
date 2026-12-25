// Node-RED function node "ENTSO-E antwoord -> prijsparser" (id ecfb_conv_v1)
// ENTSO-E reserve answer -> price parser (EMS v4.13.2). Input: stdout of ~/ems_entsoe_prijs.py.
// Good: Energy-Charts format (unix_seconds + price, EUR/MWh) with statusCode 200, so the parser
// converts and stores it exactly like Energy-Charts prices. Not good: the original Energy-Charts
// failure goes on (ENTSO-E has nothing for tomorrow yet -> 404, retry as before).
const now = Date.now();
const f = msg.ec_failure || {};
const line = String(msg.payload || '').trim().split('\n').pop();
let j = null;
try { j = JSON.parse(line); } catch (e) { j = null; }
const log = flow.get('price_entsoe_fallback_v1') || {};
const key = String(msg.dayKey || '?');
delete msg.ec_failure;
if (j && Array.isArray(j.price) && j.price.length > 0 && Array.isArray(j.unix_seconds)) {
    msg.payload = JSON.stringify({ unix_seconds: j.unix_seconds, price: j.price });
    msg.statusCode = 200;
    delete msg.error;
    msg.price_source = 'ENTSO-E';
    const prev = log[key] || {};
    log[key] = { ts: now, date: msg.price_date, ok: true, n: j.price.length, energyCharts: f.reason || null };
    if (!(prev.ok && prev.date === msg.price_date)) node.warn('Prijzen ' + key + ' (' + msg.price_date + ') via ENTSO-E: Energy-Charts gaf ' + (f.reason || 'een fout'));
    node.status({ fill: 'green', shape: 'dot', text: key + ' ' + msg.price_date + ' via ENTSO-E (' + j.price.length + ') ' + new Date(now).toLocaleTimeString('nl-BE') });
} else {
    const err = j && j.error ? String(j.error) : 'geen antwoord van ems_entsoe_prijs.py';
    msg.statusCode = j && j.nodata && key === 'tomorrow' ? 404 : (f.status || 502);
    msg.payload = f.payload || '';
    log[key] = { ts: now, date: msg.price_date, ok: false, error: err.slice(0, 160), energyCharts: f.reason || null };
    node.status({ fill: 'red', shape: 'ring', text: key + ': ook ENTSO-E niet: ' + err.slice(0, 60) });
}
flow.set('price_entsoe_fallback_v1', log);
return msg;
