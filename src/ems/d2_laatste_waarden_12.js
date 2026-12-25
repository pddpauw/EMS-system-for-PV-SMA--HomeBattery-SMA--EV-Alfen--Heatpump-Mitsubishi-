// Node-RED function node "D2 laatste waarden (13)" (id d2s_vc_8dad7f9be4206a88)
// =====================================================================
// Dashboard 2.0: last value of every control on this flow tab (v7; EMS v4.13: EV sliders -> dropdowns, + "Wagen")
// in : tagged messages (msg._d2k = control) from the flows, the old dashboard and the new one;
//      msg._d2cache = page view -> show every remembered value again.
// out: one output per control (new dashboard only). Own changes of the new dashboard
//      (msg._client) are only remembered, not sent back.
// =====================================================================
const K = {"13b94e918ed07fdf": [0, "switch", true, false], "49249dda18baaddf": [1, "dropdown", null, null], "af33c8e01b400011": [2, "slider", null, null], "c76cd17684654a1e": [3, "slider", null, null], "cc4a24d1bbff000b": [4, "slider", null, null], "ems344_ready": [5, "dropdown", null, null], "ems344_soc": [6, "dropdown", null, null], "ems344_thr": [7, "dropdown", null, null], "ems_holiday_switch_001": [8, "switch", true, false], "evop_switch": [9, "switch", true, false], "evreimb_slider_v1": [10, "slider", null, null], "smexp_switch_v1": [11, "switch", true, false], "evcar_v1": [12, "dropdown", null, null]};          // control -> [output, kind, on, off]
const IDS = Object.keys(K);
const v = context.get('v') || {};
function seed(k) {
    switch (k) {
        case "af33c8e01b400011": return flow.get('smart_min_net_saving_c');
        case "evop_switch": return (flow.get('ems_settings') || {}).ev_manual_over_peak === true;
        case "evreimb_slider_v1": return (v => Number.isFinite(v) ? v : 30)(Number(flow.get('ev_reimbursement_c_kwh')));
        case "smexp_switch_v1": return flow.get('smart_export_enabled') !== false;
    }
    return undefined;
}
function valid(k, x) {
    const [, kind, on, off] = K[k];
    if (x === undefined || x === null) return false;
    if (kind === 'switch') return x === on || x === off;
    if (kind === 'slider') return x !== '' && typeof x !== 'boolean' && isFinite(Number(x));
    if (kind === 'text') return typeof x === 'string' || typeof x === 'number';
    return true;
}
function opts(o) {   // old dropdown options [{label: value}] -> [{label, value}]
    if (!Array.isArray(o)) return undefined;
    return o.map(x => (x !== null && typeof x === 'object')
        ? ('value' in x ? x : { label: Object.keys(x)[0], value: x[Object.keys(x)[0]] })
        : { label: String(x), value: x });
}
function show(k, e) {
    const m = { payload: e.p };
    if (e.en !== undefined) m.enabled = e.en;
    if (e.o !== undefined) { m.options = e.o; m.ui_update = { options: e.o }; }
    return m;
}
const out = IDS.map(() => null);
if (msg._d2cache) {
    IDS.forEach((k, i) => {
        if (!v[k]) { const s = seed(k); if (valid(k, s)) v[k] = { p: K[k][1] === 'slider' ? Number(s) : s }; }
        if (v[k]) out[i] = show(k, v[k]);
    });
    context.set('v', v);
    return out;
}
const k = msg._d2k;
if (!K[k]) return null;
const e = Object.assign({}, v[k]);
let p = msg.payload;
if (K[k][1] === 'slider' && valid(k, p)) p = Number(p);
const ok = valid(k, p);
if (ok) e.p = p;
if (msg.enabled !== undefined) e.en = msg.enabled;
const o = opts(msg.options);
if (o) e.o = o;
v[k] = e; context.set('v', v);
if (msg._client) return null;                 // change made in the new dashboard itself
if (!ok && o === undefined && msg.enabled === undefined) return null;
const m = RED.util.cloneMessage(msg);
delete m._d2k;
if (!ok) delete m.payload; else m.payload = p;
if (o) { m.options = o; m.ui_update = Object.assign({}, m.ui_update, { options: o }); }
out[K[k][0]] = m;
return out;
