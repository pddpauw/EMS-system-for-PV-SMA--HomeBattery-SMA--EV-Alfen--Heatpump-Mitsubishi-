// Node-RED function node "Ecodan-brug: EMS-gegevens" (id wp_br_fn)
// =====================================================================
// Ecodan bridge (EMS tab) — v3.7.0, READ ONLY
// Copies what the heat-pump planner needs from the EMS flow context to
// global 'ecodan_ems' every 30 s, so the Warmtepomp tab stays separate.
//   slots: [[start_ms, buy_c_kwh, injection_c_kwh], ...] today + tomorrow
//   pvExp: {date, w[96]} exportable PV forecast per clock quarter (W, today)
//   temp:  [[ts, degC], ...] hourly temperature forecast
//   pvDay: {ts, days: {date: kWh 11-16 h}} PV forecast today + tomorrow (v4.12.0, legionella day)
// =====================================================================
const pad = n => String(n).padStart(2, '0');
const dkey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;
const now = new Date();
const today = dkey(now);
const tomorrow = dkey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));

const slots = [];
function addSlots(arr, date, want) {
    if (date !== want || !Array.isArray(arr)) return;
    for (const s of arr) {
        if (s && num(s.start_ms) !== null && num(s.afname_c_kwh) !== null) {
            slots.push([s.start_ms, s.afname_c_kwh, num(s.injectie_c_kwh) === null ? s.afname_c_kwh : s.injectie_c_kwh]);
        }
    }
}
addSlots(flow.get('day_price_slots'), flow.get('day_price_slots_date'), today);
addSlots(flow.get('day_ahead_price_slots'), flow.get('day_ahead_price_slots_date'), tomorrow);
slots.sort((a, b) => a[0] - b[0]);

const pvArr = flow.get('ems_exportable_pv_forecast_quarters_today');
const pvOk = flow.get('ems_pv_forecast_derived_valid') === true && flow.get('ems_pv_forecast_derived_date') === today &&
    Array.isArray(pvArr) && pvArr.length >= 96;

// v4.12.0: forecast PV energy 11:00-16:00 per day (Forecast.Solar arrays of the SMART optimiser)
const pvDays = {};
for (const [k, d] of [['today', today], ['tomorrow', tomorrow]]) {
    const arr = flow.get('smart_pv_' + k + '_w'), ts = num(flow.get('smart_pv_' + k + '_ts'));
    if (flow.get('smart_pv_' + k + '_valid') === true && flow.get('smart_pv_' + k + '_date') === d && ts !== null &&
        now.getTime() - ts < 6 * 3600000 && Array.isArray(arr) && arr.length >= 96) {
        let e = 0; for (let q = 44; q < 64; q++) e += Math.max(0, Number(arr[q]) || 0) * 0.25 / 1000;
        pvDays[d] = Math.round(e * 100) / 100;
    }
}
const tf = flow.get('ems_temperature_forecast_v1');
const temp = (tf && Array.isArray(tf.hourly)) ? tf.hourly.filter(p => p && num(p.ts) !== null && num(p.c) !== null).map(p => [p.ts, p.c]) : [];

global.set('ecodan_ems', {
    ts: now.getTime(),
    slots: slots,
    pvExp: pvOk ? { date: today, w: pvArr.slice(0, 96).map(x => Math.max(0, Number(x) || 0)) } : null,
    temp: temp,
    pvDay: { ts: now.getTime(), days: pvDays },
    pGrid: num(flow.get('P_Grid')), pPv: num(flow.get('P_PV')), pHome: num(flow.get('P_Home_Consumption')),
    pBatt: num(flow.get('P_Batt')), soc: num(flow.get('Battery_Soc')),
    i1: num(flow.get('I1_Grid')), i2: num(flow.get('I2_Grid')), i3: num(flow.get('I3_Grid')),
    evChg: flow.get('EV_Charging') === true,
    priceC: num(flow.get('current_quarter_price')), injC: num(flow.get('current_quarter_injectie_price'))
});
node.status({ fill: slots.length ? 'green' : 'yellow', shape: 'dot',
    text: slots.length + ' prijskwartieren · PV ' + (pvOk ? 'ok' : '–') + ' · ' + pad(now.getHours()) + ':' + pad(now.getMinutes()) });
return null;
