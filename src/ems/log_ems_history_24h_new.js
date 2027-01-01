// Node-RED function node "Log EMS history 24h NEW" (id 3614c44036d419c3)
function n(v, d = 0) {
    v = Number(v);
    return isFinite(v) ? v : d;
}

// Harde limiet: max 120 punten (bijv. laatste 2 uur op 1 minuut, of 24 uur op lagere resolutie)
const MAX_POINTS = 1440; 

let s = flow.get('ems_settings') || {};
let plan = flow.get('forecast_charge_plan') || {};

// Maak een puur, ontkoppeld datapunt aan zonder actieve systeemreferenties
let point = {
    ts: Date.now(),
    afname: n(flow.get('current_quarter_price'), null),
    injectie: n(flow.get('current_quarter_injectie_price'), null),
    home_kw: n(flow.get('P_Home_Consumption')) / 1000,
    ev_kw: n(flow.get('Actual_P_EV')) / 1000,
    pv_kw: -n(flow.get('P_PV')) / 1000,
    batt_kw: -n(flow.get('P_Batt')) / 1000,
    grid_kw: n(flow.get('P_Grid')) / 1000,
    soc: n(flow.get('Battery_Soc'), n(flow.get('Battery_Soc_last_good'), null)),
    solar_limit_kw: n(flow.get('ems_solar_target_kw'), 10),
    battery_setpoint_kw: n(flow.get('ems_battery_target_w')) / 1000,
    // v3.4.5: batterijmodus (SMART/SMA/MANUAL) en de handmatige keuze i.p.v. de oude seizoensmodus
    ems_mode: String(s.battery_operating_mode || 'SMA'),
    battery_mode_user: String(s.battery_operating_mode === 'MANUAL' ? (s.future_manual_action || 'AUTO') : 'AUTO'),
    battery_control_actual: String(flow.get('ems_battery_control') || 'AUTO'),
    solar_control: String(s.solar_mode || 'AUTO'),
    forecast_based: !!s.forecast_based,
    forecast_active: !!plan.active,
    forecast_selected: !!plan.currentSelected,
    solar_probe_active: flow.get('solar_probe_active') === true
};
// v4.12.2: EV decision of the Engine (target kW/A, phases, why, peak limit, room, Alfen state)
{
    const d = flow.get('ems_ev_decision_v1');
    if (d && d.v === 1 && Date.now() - Number(d.ts) < 60000) {
        point.ev = { kw: d.kw, a: d.a, ph: d.ph, why: d.why, peak: d.peak, room: d.room, st: d.st };
        if (d.full) point.ev.full = true;
        if (d.pm) point.ev.pm = d.pm;   // v4.12.4: phase-manager diagnostics
    }
    // v4.14.2 (user 30/12): state of charge of the car in the log, only while it is plugged in at home.
    // car = T/M, soc = planner estimate (last read + kWh of the Alfen since), socRead = last read
    // from the car, ps/need = state and kWh still needed of the active SMART plan. No position/VIN.
    const h = flow.get('ev_soc_home_v1');
    if (h && h.pluggedInAtHome === true && Date.now() - Number(h.updatedTs) < 300000) {
        point.ev = point.ev || {};
        point.ev.car = h.car || null;
        if (Number.isFinite(Number(h.socPct)) && h.socPct !== null) point.ev.socRead = Math.round(Number(h.socPct) * 10) / 10;
        const sp = flow.get('ev_smart_plan_v1');
        if (sp && Date.now() - Number(sp.updatedTs) < 300000) {
            if (Number.isFinite(sp.socEst)) point.ev.soc = sp.socEst;
            const pr = sp.price || {};
            const act = sp.active ? sp : pr.active ? pr : null;
            if (act) { point.ev.ps = String(act.state || ''); if (Number.isFinite(act.needKwh)) point.ev.need = act.needKwh; }
        }
        if (point.ev.soc === undefined && point.ev.socRead !== undefined) point.ev.soc = point.ev.socRead;
    }
    const pg = flow.get('peak_guard_v1');
    if (pg && pg.v === 1 && Date.now() - Number(pg.ts) < 60000) point.peak = String(pg.status || '');
}

let hist = flow.get('ems_history_24h') || [];
if (!Array.isArray(hist)) hist = [];

// DIEPE KLONE: Dit lost het geheugenlek in Node-RED 4.x op
hist.push(JSON.parse(JSON.stringify(point)));

while (hist.length > MAX_POINTS) {
    hist.shift();
}

flow.set('ems_history_24h', hist);

// v3.4.12: compact dashboard payload (columns, rounding, run-length states).
// Was ~586 kB every minute to every open dashboard (and on every page load);
// now ~60-80 kB. The full 1-minute history in flow context is unchanged.
function rnd(v, d) {
    if (v === null || v === undefined || typeof v !== 'number' || !isFinite(v)) return null;
    const f = Math.pow(10, d);
    return Math.round(v * f) / f;
}
function rle(arr) {
    const out = [];
    for (const v of arr) {
        const last = out[out.length - 1];
        if (last && last[0] === v) last[1]++;
        else out.push([v, 1]);
    }
    return out;
}
const NUM = { afname: 2, injectie: 2, home_kw: 2, ev_kw: 2, pv_kw: 2, batt_kw: 2,
    solar_limit_kw: 2, battery_setpoint_kw: 2, soc: 1 };
const cols = { v: 1, t0: hist.length ? Math.round(hist[0].ts / 1000) : 0, dt: [], num: {}, st: {} };
let prevT = cols.t0;
for (const p of hist) {
    const t = Math.round(p.ts / 1000);
    cols.dt.push(t - prevT);
    prevT = t;
}
for (const k of Object.keys(NUM)) cols.num[k] = hist.map(p => rnd(p[k], NUM[k]));
cols.st.ems_mode = rle(hist.map(p => p.ems_mode || 'SMA'));
cols.st.battery_mode_user = rle(hist.map(p => p.battery_mode_user || p.battery_mode || 'AUTO'));
cols.st.battery_control_actual = rle(hist.map(p => p.battery_control_actual || p.battery_control || 'AUTO'));
cols.st.solar_control = rle(hist.map(p => p.solar_control || 'AUTO'));

msg.payload = {
    updated: new Date().toLocaleTimeString('nl-BE'),
    samples: hist.length,
    cols: cols
};

return msg;
