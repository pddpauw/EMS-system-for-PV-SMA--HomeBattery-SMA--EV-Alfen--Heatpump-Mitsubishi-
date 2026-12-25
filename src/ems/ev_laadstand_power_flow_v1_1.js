// Node-RED function node "EV-laadstand → power flow v1.1" (id evapi_ui_v1)
// EV-data -> power flow v2 (display only, every 5 s). Source: flow 'ev_soc_home_v1'.
// v2 (EMS v4.13): car letter (T = Tesla, M = Mercedes) and, while the SMART planner has
// one, its estimate (last reading + energy delivered by the Alfen since then).
const now = Date.now();
const h = flow.get('ev_soc_home_v1') || {};
const p = flow.get('ev_smart_plan_v1') || {};
const planFresh = Number.isFinite(p.updatedTs) && now - p.updatedTs < 30000 && p.car && p.car === h.car &&
    Number.isFinite(p.socEst) && h.usable === true;
msg.topic = 'ev_api_ui';
msg.payload = {
    connected: h.pluggedInAtHome === true,
    usable: h.usable === true,
    car: h.car || null,
    carName: h.carName || null,
    socPct: h.usable ? (planFresh ? Math.round(p.socEst) : h.socPct) : null,
    estimated: planFresh && p.socSource === 'READ+ALFEN',
    ageMin: h.usable && Number.isFinite(h.readTs) ? Math.round((now - h.readTs) / 60000) : null,
    waiting: (h.waitingFirstRead === true || h.identifying === true) && !h.lastError,
    lastError: h.lastError || null
};
return msg;
