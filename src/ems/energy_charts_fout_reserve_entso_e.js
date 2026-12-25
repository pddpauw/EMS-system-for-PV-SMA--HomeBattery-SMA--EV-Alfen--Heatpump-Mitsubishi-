// Node-RED function node "Energy-Charts fout? -> reserve ENTSO-E" (id ecfb_v1)
// Energy-Charts -> reserve ENTSO-E? (EMS v4.13.2, 24/12/2026)
// Between 'GET Energy-Charts price' and 'Parse/store afname & injectie arrays'.
// A good Energy-Charts answer passes unchanged (output 1). On a failure (error, HTTP >= 400,
// no JSON, no prices) the same request goes to the ENTSO-E reserve (output 2, exec
// ~/ems_entsoe_prijs.py <price_date>). Tomorrow before 13:00 is never published anywhere:
// then the parser handles the 404 as before.
const st = Number(msg.statusCode);
let bad = null;
if (msg.error) bad = 'verbinding: ' + String(msg.error.message || msg.error).slice(0, 80);
else if (!Number.isFinite(st) || st >= 400) bad = 'HTTP ' + (Number.isFinite(st) ? st : '?');
else {
    let b = msg.payload;
    if (typeof b === 'string') {
        const s = b.trim();
        if (!s || (s[0] !== '{' && s[0] !== '[')) bad = 'geen JSON';
        else { try { b = JSON.parse(s); } catch (e) { bad = 'kapotte JSON'; } }
    }
    if (!bad && !(b && Array.isArray(b.price) && b.price.length > 0)) bad = 'geen prijzen';
}
if (!bad) return [msg, null];
if (!/^\d{4}-\d{2}-\d{2}$/.test(String(msg.price_date || ''))) return [msg, null];
if (msg.dayKey === 'tomorrow' && new Date().getHours() < 13) return [msg, null];
if (st === 429) {   // keep the Energy-Charts rate limit as the parser would
    flow.set('energy_charts_cooldown_until_ms', Math.max(Number(flow.get('energy_charts_cooldown_until_ms')) || 0, Date.now() + 3 * 60000));
}
msg.ec_failure = { status: Number.isFinite(st) ? st : null, reason: bad,
    payload: typeof msg.payload === 'string' ? msg.payload.slice(0, 300) : '' };
node.status({ fill: 'yellow', shape: 'ring', text: msg.dayKey + ' ' + msg.price_date + ': Energy-Charts ' + bad + ' -> ENTSO-E' });
return [null, msg];
