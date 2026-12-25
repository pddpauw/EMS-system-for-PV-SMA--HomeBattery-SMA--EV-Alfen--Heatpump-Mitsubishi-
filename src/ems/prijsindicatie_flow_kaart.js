// Node-RED function node "Prijsindicatie -> flow + kaart" (id pfi_fn_v1)
// Prijsindicatie -> flow + kaart (EMS v4.14.0, 25/12/2026). Display only: steers nothing.
// Input: stdout of ~/ems_prijsprognose.py (one JSON line), or topic 'resend' (re-send the last card).
// Converts the spot indication (EUR/MWh) to the all-in afname price with the SAME contract parameters
// as 'Parse/store afname & injectie arrays' (keep both in step when the contract changes).
const VAT = 0.06, distributietarief = 0.0504399, capaciteitstarief = 0;
const heffingen = 0.0019261 + 0.0474780 + 0.0039296187;
const A_afname = 0.0131630 * 100, B_afname = 0.0010190 * 100;
const allIn = spot => (A_afname + spot * B_afname + (distributietarief + capaciteitstarief + heffingen) * 100) * (1 + VAT);
const r1 = v => Math.round(v * 10) / 10;
const DAYS = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
const now = Date.now();
if (msg.topic === 'resend') {
    const last = flow.get('price_forecast_card_v1');
    return last ? { payload: last, topic: 'prijsindicatie' } : null;
}
let j = null;
try { j = JSON.parse(String(msg.payload || '').trim().split('\n').pop()); } catch (e) { j = null; }
if (!j || !j.ok || !Array.isArray(j.days)) {
    const err = j && j.error ? j.error : 'geen antwoord van ems_prijsprognose.py';
    node.status({ fill: 'red', shape: 'ring', text: String(err).slice(0, 60) });
    const prev = flow.get('price_forecast_card_v1');
    if (prev) { prev.warn = 'Laatste update mislukt (' + String(err).slice(0, 60) + '), indicatie van ' + prev.madeTxt; flow.set('price_forecast_card_v1', prev); }
    return prev ? { payload: prev, topic: 'prijsindicatie' } : null;
}
const ref = allIn(Number(j.lvl7) || 0);   // all-in average of the last 7 known days
const rows = j.days.map(d => {
    const c = d.spot.map(allIn);
    const mean = c.reduce((a, b) => a + b, 0) / c.length;
    // cheapest 3 consecutive hours
    let best = null;
    for (let h = 0; h + 3 <= 24; h++) { const m = (c[h] + c[h + 1] + c[h + 2]) / 3; if (!best || m < best.c) best = { from: h, to: h + 3, c: m }; }
    const dt = new Date(d.date + 'T12:00:00');
    const cls = mean < ref * 0.92 ? 'goedkoop' : mean > ref * 1.08 ? 'duur' : 'gemiddeld';
    return { date: d.date, label: DAYS[dt.getDay()] + ' ' + dt.getDate() + '/' + (dt.getMonth() + 1), k: d.k,
        meanC: r1(mean), minC: r1(Math.min(...c)), maxC: r1(Math.max(...c)), bandC: r1(d.mae * B_afname * (1 + VAT)),
        cheap: { from: best.from, to: best.to, c: r1(best.c) }, cls, hours: c.map(r1) };
});
const made = new Date(j.made);
const card = { v: 1, made: j.made, madeTxt: made.toLocaleString('nl-BE', { weekday: 'short', hour: '2-digit', minute: '2-digit' }),
    last: j.last, refC: r1(ref), rows, warn: '' };
flow.set('price_forecast_card_v1', card);
flow.set('price_forecast_v1', { v: 1, ts: now, made: j.made, last: j.last, model: j.model, days: j.days });
node.status({ fill: 'green', shape: 'dot', text: rows.map(r => r.label + ' ' + r.meanC + 'c').join(' · ') });
return { payload: card, topic: 'prijsindicatie' };
