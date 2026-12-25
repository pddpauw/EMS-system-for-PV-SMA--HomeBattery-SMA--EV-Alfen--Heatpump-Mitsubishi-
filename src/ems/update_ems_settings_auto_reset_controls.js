// Node-RED function node "Update EMS settings + auto-reset controls" (id 65c1e05150da070e)
let s = flow.get('ems_settings') || {
    ems_mode: 'SMA',
    battery_mode: 'AUTO',
    solar_mode: 'AUTO',
    solar_kw: 10,

    battery_ev_support_enabled: false,
    battery_ev_support_max_kw: 3,

    ev_enabled: false,
    ev_manual: false,
    ev_manual_kw: 4,
    ev_timer: false,
    ev_timer_kw: 4,
    ev_timer_minutes: 60,
    ev_timer_schedule_active: false,
    ev_solar: false,
    winter_threshold: 0,
    winter_ev_kw: 6,

    // WINTER home-battery strategy:
    // ABSOLUTE = use winter_battery_threshold
    // RELATIVE = compare against best 4-quarter night average
    winter_battery_price_mode: 'ABSOLUTE',
    winter_battery_threshold: 0,
    winter_battery_delta: 5,
    forecast_based: false,
    forecast_ev_enabled: false,
    forecast_ev_kwh: 10,
    ems_learning_holiday: false,

    ev_manual_pre_disconnect: false,
    ev_timer_pre_disconnect: false,
    ev_solar_pre_disconnect: true
};

// Battery mode migrates ONLY after explicit selection; existing hardware unchanged on deploy.
// SMART is intentionally hard-locked until inverter feedback has been field-validated.
if (!['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)) s.battery_operating_mode = 'LEGACY';
if (s.smart_live_armed !== true) s.smart_live_armed = false; // not exposed as UI option
if (!['SMART', 'SMA', 'MANUAL'].includes(s.future_battery_mode)) s.future_battery_mode = 'SMART';
if (!['AUTO', 'HOLD', 'CHARGE', 'DISCHARGE'].includes(s.future_manual_action)) s.future_manual_action = 'AUTO';
if (!Number.isFinite(Number(s.future_manual_kw))) s.future_manual_kw = 3;
s.future_manual_kw = Math.max(0.5, Math.min(5, Number(s.future_manual_kw)));
if (s.forecast_based === undefined) s.forecast_based = false;
if (s.forecast_ev_enabled === undefined) s.forecast_ev_enabled = false;
if (s.forecast_ev_kwh === undefined) s.forecast_ev_kwh = 10;
if (s.ems_learning_holiday === undefined) s.ems_learning_holiday = false;

if (s.ev_manual_pre_disconnect === undefined) s.ev_manual_pre_disconnect = !!s.ev_manual;
if (s.ev_timer_pre_disconnect === undefined) s.ev_timer_pre_disconnect = !!s.ev_timer;
if (s.ev_solar_pre_disconnect === undefined) s.ev_solar_pre_disconnect = !!s.ev_solar;
// v3: handlers for 'EV price threshold', 'EV charge pwr' and 'Legacy timer minutes' removed (sliders deleted).
// v2 SMART EV: target state of charge by a chosen hour (max 36 h ahead).
if (s.ev_smart === undefined) s.ev_smart = false;
if (s.ev_smart_pre_disconnect === undefined) s.ev_smart_pre_disconnect = !!s.ev_smart;
if (!Number.isFinite(Number(s.ev_smart_target_soc))) s.ev_smart_target_soc = 80;
s.ev_smart_target_soc = Math.max(20, Math.min(100, Math.round(Number(s.ev_smart_target_soc))));
if (!Number.isFinite(Number(s.ev_smart_ready_hour))) s.ev_smart_ready_hour = 7;
if (!Number.isFinite(Number(s.ev_smart_ready_ts))) s.ev_smart_ready_ts = 0;
if (!Number.isFinite(Number(s.ev_capacity_kwh)) || Number(s.ev_capacity_kwh) < 10) s.ev_capacity_kwh = 67;
// v5 (EMS v3.4.5): EV mode buttons (see below). v4 (EMS v3.4.4): Timer EV removed; PRIJS-laden (charge at max power only at/below a price threshold).
s.ev_timer = false; s.ev_timer_pre_disconnect = false; s.ev_timer_schedule_active = false;
if (s.ev_price === undefined) s.ev_price = false;
if (s.ev_price_pre_disconnect === undefined) s.ev_price_pre_disconnect = !!s.ev_price;
if (!Number.isFinite(Number(s.ev_price_threshold_c))) s.ev_price_threshold_c = 15;
s.ev_price_threshold_c = Math.max(-10, Math.min(50, Math.round(Number(s.ev_price_threshold_c) * 2) / 2));

// v5 (EMS v3.4.5): ONE EV mode at a time, chosen with buttons:
// MANUAL (Handmatig) / SOLAR (PV-overschot) / SMART / PRICE (Prijs).
// The choice is kept in *_pre_disconnect, so it can be made before plugging in.
const EV_MODE_KEYS = [['MANUAL', 'ev_manual'], ['SMART', 'ev_smart'], ['PRICE', 'ev_price'], ['SOLAR', 'ev_solar']];
function evModeOf(x) {
    for (const [m, k] of EV_MODE_KEYS) if (x[k + '_pre_disconnect'] === true || x[k] === true) return m;
    return 'NONE';
}
function applyEvMode(x, mode) {
    const live = flow.get('EV_Connected') === true && x.ev_enabled === true &&
        flow.get('EV_user_disabled_this_connection') !== true;
    for (const [m, k] of EV_MODE_KEYS) {
        x[k + '_pre_disconnect'] = mode === m;
        x[k] = live && mode === m;
    }
    if (mode === 'SOLAR') x.solar_mode = 'AUTO';
}
// Keep the stored choice exclusive (priority Manual > Smart > Price > PV).
{
    const m = evModeOf(s);
    for (const [mm, k] of EV_MODE_KEYS) {
        s[k + '_pre_disconnect'] = m === mm;
        s[k] = s[k] === true && m === mm;
    }
}

// v6 (EMS v4.13, 23/12/2026): two cars (Tesla + Mercedes). 'SMART · prijs' (key ev_price) is the
// default mode: the Engine sets it again for every new connection (after unplugging).
// ev_car_select: AUTO (recognised from the cars' own cable state) / T / M; back to AUTO after unplugging.
if (!Number.isFinite(Number(s.ev_capacity_tesla_kwh)) || Number(s.ev_capacity_tesla_kwh) < 10) s.ev_capacity_tesla_kwh = 64;
if (!['AUTO', 'T', 'M'].includes(s.ev_car_select)) s.ev_car_select = 'AUTO';
if (s.ev_v413_default !== true) {
    s.ev_v413_default = true;
    const m0 = evModeOf(s);
    if (m0 === 'NONE' || m0 === 'PRICE') applyEvMode(s, 'PRICE');
}

if (s.battery_ev_support_enabled === undefined) {
    s.battery_ev_support_enabled = false;
}

if (
    s.battery_ev_support_max_kw === undefined ||
    !isFinite(Number(s.battery_ev_support_max_kw))
) {
    s.battery_ev_support_max_kw = 3;
}
if (
    s.winter_battery_threshold === undefined ||
    !isFinite(Number(s.winter_battery_threshold))
) {
    s.winter_battery_threshold = 0;
}

if (
    s.winter_battery_price_mode !== 'ABSOLUTE' &&
    s.winter_battery_price_mode !== 'RELATIVE'
) {
    s.winter_battery_price_mode = 'ABSOLUTE';
}

if (
    s.winter_battery_delta === undefined ||
    !isFinite(Number(s.winter_battery_delta))
) {
    s.winter_battery_delta = 5;
}

s.winter_battery_delta =
    Math.max(
        0,
        Math.min(
            20,
            Number(s.winter_battery_delta)
        )
    );

let p = msg.payload;
let evConnected = flow.get('EV_Connected') === true;

if (p === 'refresh_ev_ui' || msg.topic === 'ev_state_refresh') {
    // UI refresh only, no setting changes
}

// SMART live charge/HOLD trial: explicit operator Inject only, NEVER a mode click.
// Does not change persistent ems_settings; engine On Start resets arm to OFF.
if (msg.topic === 'ems_smart_pilot' && p === 'EMS_SMART_PILOT_DISARM') {
    // Existing STOP Inject is now an EMERGENCY SMART OFF request.
    // It selects SMA AUTO and persists the change; engine/writer sends 803.
    s.battery_operating_mode = 'SMA';
    // Emergency stop is an explicit operator opt-out: never auto-restart SMART.
    flow.set('ems_operator_battery_intent_v1', {
        mode: 'SMA', source: 'EMERGENCY_STOP', ts: Date.now()
    });
    s.battery_mode = 'AUTO';
    s.future_manual_action = 'AUTO';
    flow.set('ems_smart_pilot_v1', { armed: false, reason: 'SMART_STOP_SMA', ts: Date.now() });
    flow.set('ems_manual_discharge_test_v1', { armed: false, reason: 'SMART_STOP_SMA', ts: Date.now() });
    flow.set('ems_new_mode_selected_ts', Date.now());
    flow.set('ems_settings', s);
    node.warn('SMART STOP: SMA AUTO requested. Verify physical return via SMA; 803 transport ACK is not inverter readback.');
    return [{ payload: JSON.stringify(s) }, { payload: s }];
}
if (msg.topic === 'ems_smart_pilot' && p === 'EMS_SMART_PILOT_ARM_CHARGE_HOLD') {
    node.warn('SMART AUTOMATIC v4: no ARM required. Select SMART on the dashboard.');
    return null;
}
else if (msg.topic === 'ev_mode') {
    // v5: EV mode buttons. Clicking the active mode again switches it off
    // (then only the automatic negative-price charging remains).
    const req = String(p || '').replace(/^EV_MODE:/, '').toUpperCase();
    if (['MANUAL', 'SOLAR', 'SMART', 'PRICE'].includes(req)) {
        applyEvMode(s, evModeOf(s) === req ? 'NONE' : req);
        flow.set('force_dashboard_refresh_ts', Date.now());
    }
}
else if (msg.topic === 'ev_car_select') {           // v6: dashboard 'Wagen' (string payload: before the generic string handler)
    const v = String(p || '').toUpperCase();
    if (['AUTO', 'T', 'M'].includes(v)) { s.ev_car_select = v; flow.set('force_dashboard_refresh_ts', Date.now()); }
}

// v3.3: one-time operator-requested recovery of a historical write timeout.
// Standard action: require battery near zero.
// ACTIVE BATTERY: require explicit operator confirmation from SMA UI.
// A Modbus ACK alone NEVER counts as independent physical confirmation.
// This is NOT a command to SMA and does NOT prove inverter register state.
// Only trigger after checking the SMA interface, not from ordinary mode clicks.
else if ((p === 'EMS_SMA_FAULT_RESET' ||
    p === 'EMS_SMA_FAULT_RESET_AUTO_VERIFIED') &&
    msg.topic === 'ems_fault_recovery') {
    const now = Date.now();
    const route = flow.get('ems_unified_battery_route_v3') || {};
    const c = flow.get('ems_writer_40151') || {};
    const w = flow.get('ems_writer_40149') || {};
    const ack = c.confirmed || {};
    const battW = flow.get('P_Batt');
    const pvW = flow.get('P_PV');
    const batteryReadTs = flow.get('diag_battery_power_read_ts');
    const pvReadTs = flow.get('diag_pv_read_ts');
    const gridReadTs = flow.get('diag_grid_read_ts');
    const operatorVerifiedAuto = (p === 'EMS_SMA_FAULT_RESET_AUTO_VERIFIED');
    const failures = [];
    if (flow.get('ems_writer_fault_latched') !== true)
        failures.push('NO_FAULT_CURRENTLY_LATCHED');
    if (s.battery_operating_mode !== 'SMA' || route.mode !== 'SMA' ||
        flow.get('ems_active_battery_mode') !== 'SMA')
        failures.push('NOT_IN_SMA_MODE');
    if (!Number.isFinite(route.updatedTs) ||
        now - route.updatedTs > 15000 || now < route.updatedTs)
        failures.push('ROUTER_NOT_FRESH');
    if (route.actualControl !== 'AUTO' || Number(route.actualPowerW) !== 0)
        failures.push('ROUTER_NOT_REQUESTING_AUTO_ZERO');
    if (c.pending || w.pending)
        failures.push('WRITE_STILL_PENDING');
    if (c.lastRequested !== 803 || ack.value !== 803 ||
        !route.transitionToken || ack.transitionToken !== route.transitionToken ||
        !Number.isFinite(ack.ts) || ack.ts < route.transitionStartedTs ||
        now < ack.ts || now - ack.ts > 120000)
        failures.push('NEW_803_TRANSPORT_CALLBACK_MISSING_OR_STALE');
    // Battery power is not necessarily near zero in SMA AUTO:
    // SMA can autonomously charge or discharge while following house demand.
    // However, a 803 Modbus transport callback does NOT prove that control
    // really reverted from EXTERNAL to AUTO. Therefore the usual reset keeps
    // requiring <=100 W; active-battery recovery is a SEPARATE operator action
    // after independently checking AUTO on the SMA user interface.
    const battReadMs = Number(batteryReadTs);
    const batteryFresh = typeof battW === 'number' && Number.isFinite(battW) &&
        Number.isFinite(battReadMs) && battReadMs > 0 &&
        battReadMs <= now && now - battReadMs <= 30000;
    if (!batteryFresh) failures.push('BATTERY_POWER_NOT_FRESH');
    const batteryActive = batteryFresh && Math.abs(battW) > 100;
    if (batteryActive && !operatorVerifiedAuto)
        failures.push('ACTIVE_BATTERY_REQUIRES_INDEPENDENT_SMA_AUTO_CONFIRMATION');
    if (batteryActive && operatorVerifiedAuto) {
        // Obtain a NEW power reading after confirmed 803, and allow time for
        // actual release; this is a consistency check, NOT physical readback.
        const ackTs = Number(ack.ts);
        if (!Number.isFinite(ackTs) || battReadMs <= ackTs ||
            now < ackTs || now - ackTs < 15000)
            failures.push('POST_803_OBSERVATION_WINDOW_NOT_MET');
    }
    // PV production can be high while the inverter is correctly in SMA AUTO.
    // PV watts are NOT evidence of whether Modbus 803 has been applied.
    // Keep the PV data-freshness/validity gate, but do not impose a 100 W cap.
    if (typeof pvW !== 'number' || !Number.isFinite(pvW) ||
        !Number.isFinite(Number(pvReadTs)) ||
        Number(pvReadTs) <= 0 || now < Number(pvReadTs) ||
        now - Number(pvReadTs) > 15000)
        failures.push('PV_DATA_NOT_FRESH_OR_INVALID');
    if (!Number.isFinite(Number(gridReadTs)) || Number(gridReadTs) <= 0 ||
        now < Number(gridReadTs) || now - Number(gridReadTs) > 15000)
        failures.push('GRID_NOT_FRESH');
    const record = {
        version: '3.3', ts: now, accepted: failures.length === 0,
        failures, mode: route.mode, requestedControl: route.actualControl,
        operatorConfirmedPhysicalAuto: operatorVerifiedAuto,
        recoveryWithActiveBattery: batteryActive,
        confirmedControlRegister: ack.value ?? null,
        confirmedTransitionToken: ack.transitionToken ?? null,
        transitionToken: route.transitionToken ?? null,
        measuredBatteryW: typeof battW === 'number' ? battW : null,
        measuredPvW: typeof pvW === 'number' ? pvW : null,
        physicalReadbackVerified: false, smartStillHardwareLocked: true,
        note: 'Operator action after independent SMA check; 803 callback is transport evidence only.'
    };
    flow.set('ems_sma_fault_recovery_v3_2', record);
    if (failures.length) {
        node.warn('SMA fault recovery DENIED: ' + failures.join(', '));
        return null;
    }
    // Clear *only* the historical software fault latch. Remain in SMA AUTO.
    // Do not auto-arm SMART or MANUAL or assert physical verification.
    flow.set('ems_writer_fault_latched', false);
    // Historical first-fault evidence is deliberately kept after a valid
    // OPERATOR recovery, so a later episode can be distinguished from it.
    flow.set('ems_writer_fault_last_clear_v1', {
        ts: now, iso: new Date(now).toISOString(),
        source: 'OPERATOR_RECOVERY', operatorVerifiedAuto,
        priorOriginTs: (flow.get('ems_writer_fault_origin_v1') || {}).ts || null
    });

    node.warn(operatorVerifiedAuto
        ? 'SMA fault recovery accepted after OPERATOR physical SMA AUTO confirmation; no physical register readback exists.'
        : 'SMA fault recovery accepted: battery near zero and transport recovered; physical AUTO unverified.'
    );

    // Immediately refresh dashboard
    return [null, { payload: s }];
}



else if (typeof p === 'string') {
    if (p.startsWith('EMS_MODE:') && s.battery_operating_mode === 'LEGACY') {
        let oldMode = s.ems_mode;
        s.ems_mode = p.split(':')[1];

        s.battery_mode = 'AUTO';

        // Only force Solar AUTO when entering SUMMER.
        // After that, user can still switch Solar AUTO/MANUAL manually.
        if (oldMode !== 'SUMMER' && s.ems_mode === 'SUMMER') {
            s.solar_mode = 'AUTO';
        }

        if (s.ems_mode !== 'SUMMER') {
            s.forecast_based = false;
            s.forecast_ev_enabled = false;
            s.forecast_ev_kwh = 10;
        }
    }
    else if (p.startsWith('BATTERY_OPERATING_MODE:')) {
        const f = p.split(':')[1];
        if (['SMART', 'SMA', 'MANUAL'].includes(f)) {
            s.battery_operating_mode = f;
            // Persist user preference separately from the *effective* safe route.
            // No monitoring function may override an explicit SMA/MANUAL choice.
            // Historical write faults are NEVER cleared by this preference.
            flow.set('ems_operator_battery_intent_v1', {
                mode: f, source: 'DASHBOARD', ts: Date.now()
            });
            // Any mode selection cancels manual DISCHARGE and SMART leases.
            flow.set('ems_manual_discharge_test_v1', { armed: false, reason: 'MODE_SELECTED', ts: Date.now() });
            // Entering MANUAL is an explicit request for HOLD, not SMA AUTO.
            // The 802 + 0 W handshake is performed safely by the Engine.
            // A new physical battery sample must follow this selection
            // before MANUAL DISCHARGE can ever be armed.
            flow.set('ems_manual_hold_selected_ts_v1', f === 'MANUAL' ? Date.now() : 0);
            // A mode-button click NEVER arms the pilot and always cancels any lease.
            flow.set('ems_smart_pilot_v1', {
                armed: false, reason: 'MODE_SELECTED', ts: Date.now()
            });

            // Preserve existing EV and PV operating logic.
            // Only the battery operating mode changes.
            s.battery_mode = 'AUTO';
            // A new MANUAL session starts with HOLD. SMA and SMART start AUTO.
            // A Modbus fault remains authoritative: actual route will be SMA AUTO.
            s.future_manual_action = f === 'MANUAL' ? 'HOLD' : 'AUTO';
            flow.set('ems_new_mode_selected_ts', Date.now());
            //flow.set('ems_writer_fault_latched',false); // user-requested rearm; not automatic
        }
    }
    else if (p.startsWith('MANUAL_BATTERY_ACTION:')) {
        const f = p.split(':')[1];
        if (f === 'DISCHARGE') {
            // One-time physical commissioning test, NOT economic SMART control.
            // Never arm from a mode change, persisted settings, or a stale UI.
            const now = Date.now();
            const r = flow.get('ems_unified_battery_route_v3') || {};
            const c = flow.get('ems_writer_40151') || {};
            const w = flow.get('ems_writer_40149') || {};
            const batteryW = Number(flow.get('P_Batt'));
            const battReadTs = Number(flow.get('diag_battery_power_read_ts'));
            const soc = Number(flow.get('Battery_Soc'));
            const socReadTs = Number(flow.get('diag_battery_soc_read_ts'));
            const gridReadTs = Number(flow.get('diag_grid_read_ts'));
            const evReadTs = Number(flow.get('smart_ev_state_last_good_ts'));
            const failures = [];
            if (s.battery_operating_mode !== 'MANUAL' || r.mode !== 'MANUAL') failures.push('SELECT_MANUAL_FIRST');
            if (s.future_manual_action !== 'HOLD' || r.status !== 'MANUAL_HOLD' || r.actualControl !== 'HOLD')
                failures.push('MANUAL_HOLD_FIRST');
            if (!Number.isFinite(r.updatedTs) || now - r.updatedTs > 15000 || now < r.updatedTs) failures.push('ROUTER_STALE');
            if (flow.get('ems_writer_fault_latched') === true) failures.push('MODBUS_FAULT_LATCHED');
            if (c.pending || w.pending) failures.push('MODBUS_WRITE_PENDING');
            if (c.confirmed?.value !== 802 || c.confirmed?.transitionToken !== r.transitionToken ||
                c.lastRequested !== 802) failures.push('EXTERNAL_802_NOT_CONFIRMED');
            if (w.confirmed?.value !== 0 || w.confirmed?.transitionToken !== r.transitionToken ||
                w.lastRequested !== 0) failures.push('HOLD_ZERO_NOT_CONFIRMED');
            // A zero-watt Modbus HOLD heartbeat must NOT invalidate a fresh
            // physical zero measurement that followed the operator's HOLD click.
            // When transitioning CHARGE -> HOLD, the click establishes a NEW
            // timestamp, requiring a NEW physical near-zero reading.
            const holdSelectedTs = Number(flow.get('ems_manual_hold_selected_ts_v1') || 0);
            if (!Number.isFinite(battReadTs) || battReadTs <= 0 || now - battReadTs > 30000 || now < battReadTs ||
                !Number.isFinite(batteryW) || Math.abs(batteryW) > 100 ||
                !Number.isFinite(holdSelectedTs) || holdSelectedTs <= 0 ||
                battReadTs < holdSelectedTs)
                failures.push('BATTERY_NOT_MEASURED_ZERO_AFTER_HOLD');
            // Keep valid, fresh SoC telemetry, but use no artificial 25% start reserve.
            // The inverter/BMS remains responsible for its native discharge limit.
            if (!Number.isFinite(soc) || soc < 0 || soc > 100 || !Number.isFinite(socReadTs) ||
                socReadTs <= 0 || now - socReadTs > 180000 || now < socReadTs)
                failures.push('SOC_INVALID_OR_STALE');
            if (!Number.isFinite(gridReadTs) || now - gridReadTs > 15000 || now < gridReadTs)
                failures.push('GRID_TELEMETRY_STALE');
            if (!Number.isFinite(evReadTs) || now - evReadTs > 20000 || now < evReadTs ||
                flow.get('smart_ev_state_connected') !== false ||
                flow.get('smart_ev_state_charging') !== false ||
                flow.get('EV_Connected') !== false || flow.get('EV_Charging') !== false ||
                Number(flow.get('ems_ev_kw_target') || 0) > 0 ||
                Number(flow.get('ems_ev_a_target') || 0) > 0)
                failures.push('EV_NOT_VERIFIED_DISCONNECTED_AND_IDLE');
            const result = {
                ts: now, accepted: failures.length === 0, failures,
                durationSec: 300, maxPowerW: 1000, minStartSoc: null, stopSoc: null,
                note: 'MANUAL DISCHARGE TEST ONLY; not enabled in SMART. No grid-demand cap: forced discharge may export to grid.'
            };
            flow.set('ems_manual_discharge_arm_result_v1', result);
            if (failures.length) {
                // A denied discharge request must NOT resume any old CHARGE.
                s.future_manual_action = 'HOLD';
                flow.set('ems_manual_discharge_test_v1', { armed: false, reason: 'ARM_DENIED', failures, ts: now });
                node.warn('MANUAL DISCHARGE DENIED: ' + failures.join(', '));
            } else {
                s.future_manual_action = 'DISCHARGE';
                flow.set('ems_manual_discharge_test_v1', {
                    armed: true, createdTs: now, expiresTs: now + 300000,
                    transitionToken: r.transitionToken, maxPowerW: 1000
                });
                node.warn('MANUAL DISCHARGE armed for max 5 min, <=1kW. Grid export is possible; monitor P_Grid and P1_Grid.');
            }
        } else if (['AUTO', 'HOLD', 'CHARGE'].includes(f)) {
            if (f === 'CHARGE') {
                // Explicit operator re-arm: a latched physical-execution
                // mismatch must never be cleared automatically by a 5s tick.
                flow.set('ems_manual_charge_operator_retry_ts_v337', Date.now());
            }
            s.future_manual_action = f;
            // Keep a stable reference for the physical zero measurement after HOLD.
            // Unlike w.confirmed.ts, this timestamp does not change on 0W heartbeats.
            flow.set('ems_manual_hold_selected_ts_v1', f === 'HOLD' ? Date.now() : 0);
            flow.set('ems_manual_discharge_test_v1', { armed: false, reason: 'OTHER_MANUAL_ACTION', ts: Date.now() });
        }
    }
    else if (p.startsWith('BATTERY_MODE:')) {
        s.battery_mode = p.split(':')[1];
    }
    else if (p.startsWith('SOLAR_MODE:')) {
        s.solar_mode = p.split(':')[1];
    }
    else if (p.startsWith('WINTER_BATTERY_PRICE_MODE:')) {
        let mode = p.split(':')[1];

        if (
            mode === 'ABSOLUTE' ||
            mode === 'RELATIVE'
        ) {
            s.winter_battery_price_mode = mode;
        }
    }
}
else if (msg.topic === 'future_manual_kw') {
    const val = Number(p);
    if (Number.isFinite(val)) s.future_manual_kw = Math.max(0.5, Math.min(5, val));
}
else if (msg.topic === 'solar_kw') {
    s.solar_kw = Number(p);
}
else if (msg.topic === 'ev_enable') {
    s.ev_enabled = evConnected && !!p;

    if (s.ev_enabled) {
        flow.set('EV_user_disabled_this_connection', false);
        applyEvMode(s, evModeOf(s)); // v5: re-activate the chosen mode
    } else {
        flow.set('EV_user_disabled_this_connection', true);
        flow.set('ems_ev_kw_target', 0);
        flow.set('ems_ev_a_target', 0);
    }
}
else if (msg.topic === 'ev_manual') {
    let requestedManual = p === true;

    s.ev_manual_pre_disconnect = requestedManual;

    s.ev_manual =
        evConnected &&
        s.ev_enabled === true &&
        flow.get('EV_user_disabled_this_connection') !== true &&
        requestedManual;
    // v2: Manual EV and SMART EV exclude each other.
    if (requestedManual) { s.ev_smart = false; s.ev_smart_pre_disconnect = false; }
    // v4: Manual EV and PRIJS-laden exclude each other (Manual wins).
    if (requestedManual) { s.ev_price = false; s.ev_price_pre_disconnect = false; }

    /*
     * When Manual EV is switched off, immediately remove any
     * Manual-only charging state. Other modes such as Solar, Timer,
     * Winter pricing or negative afname may still request charging.
     */
    if (!s.ev_manual) {
        flow.set('force_dashboard_refresh_ts', Date.now());
    }
}
else if (msg.topic === 'ev_manual_over_peak') {
    // v4.9.0: manual EV may go above the capacity-tariff peak (off again at unplug / other mode)
    s.ev_manual_over_peak = p === true || p === 'true';
}
else if (msg.topic === 'ev_manual_kw') {
    s.ev_manual_kw = Number(p);
}
else if (msg.topic === 'ev_timer' || msg.topic === 'ev_timer_kw' || msg.topic === 'ev_timer_schedule_active') {
    // v4: Timer EV removed. Ignore anything a leftover timer node still sends.
    flow.set('EV_timer_scheduler_active', false);
}
else if (msg.topic === 'ev_solar') {
    s.ev_solar_pre_disconnect = !!p;
    s.ev_solar = evConnected && s.ev_enabled && !!p;
    // v2: Solar EV and SMART EV exclude each other.
    if (p) { s.ev_smart = false; s.ev_smart_pre_disconnect = false; }

    if (s.ev_solar) {
        s.solar_mode = 'AUTO';
    }
}
else if (msg.topic === 'ev_smart') {
    // v2 SMART EV. Selecting SMART switches Manual and Solar EV off (v4: and PRIJS-laden).
    const on = p === true;
    s.ev_smart_pre_disconnect = on;
    s.ev_smart = evConnected && s.ev_enabled === true &&
        flow.get('EV_user_disabled_this_connection') !== true && on;
    if (on) {
        s.ev_manual = false; s.ev_manual_pre_disconnect = false;
        s.ev_timer = false; s.ev_timer_pre_disconnect = false;
        s.ev_timer_schedule_active = false; flow.set('EV_timer_scheduler_active', false);
        s.ev_solar = false; s.ev_solar_pre_disconnect = false;
        s.ev_price = false; s.ev_price_pre_disconnect = false;
    }
    flow.set('force_dashboard_refresh_ts', Date.now());
}
else if (msg.topic === 'ev_smart_target_soc') {
    const v = Number(p);
    if (Number.isFinite(v)) s.ev_smart_target_soc = Math.max(20, Math.min(100, Math.round(v)));
}
else if (msg.topic === 'ev_smart_hours_ahead') {
    // 'Ready in N hours', rounded to whole hours, 1..36. Stored as an absolute
    // time, so the deadline does not move while time passes.
    const h = Math.round(Number(p));
    if (Number.isFinite(h) && h >= 1 && h <= 36) {
        const hourStart = Math.floor(Date.now() / 3600000) * 3600000;
        s.ev_smart_ready_ts = hourStart + h * 3600000;
        s.ev_smart_ready_hour = new Date(s.ev_smart_ready_ts).getHours();
    }
}
else if (msg.topic === 'ev_smart_ready_ts') {
    // v4: 'Klaar tegen' dropdown: an absolute full hour, 1..36 h ahead.
    const t = Math.round(Number(p) / 3600000) * 3600000;
    const nowTs = Date.now();
    if (Number.isFinite(t) && t > nowTs + 5 * 60000 && t <= nowTs + 37 * 3600000) {
        s.ev_smart_ready_ts = t;
        s.ev_smart_ready_hour = new Date(t).getHours();
    }
}
else if (msg.topic === 'ev_price') {
    // v4 PRIJS-laden. Excludes Manual EV and SMART EV; Solar EV may stay on (adds PV surplus).
    const on = p === true;
    s.ev_price_pre_disconnect = on;
    s.ev_price = evConnected && s.ev_enabled === true &&
        flow.get('EV_user_disabled_this_connection') !== true && on;
    if (on) {
        s.ev_manual = false; s.ev_manual_pre_disconnect = false;
        s.ev_smart = false; s.ev_smart_pre_disconnect = false;
    }
    flow.set('force_dashboard_refresh_ts', Date.now());
}
else if (msg.topic === 'ev_price_threshold_c') {
    const v = Number(p);
    if (Number.isFinite(v)) s.ev_price_threshold_c = Math.max(-10, Math.min(50, Math.round(v * 2) / 2));
}
else if (msg.topic === 'ev_capacity_kwh') {
    const v = Number(p);
    if (Number.isFinite(v) && v >= 10 && v <= 200) s.ev_capacity_kwh = v;
}
else if (msg.topic === 'ev_capacity_tesla_kwh') {   // v6
    const v = Number(p);
    if (Number.isFinite(v) && v >= 10 && v <= 200) s.ev_capacity_tesla_kwh = v;
}
else if (msg.topic === 'winter_battery_threshold') {
    let value = Number(p);

    if (!isFinite(value)) {
        value = 0;
    }

    s.winter_battery_threshold =
        Math.max(-20, Math.min(20, value));
}
else if (msg.topic === 'winter_battery_delta') {
    let value = Number(p);

    if (!isFinite(value)) {
        value = 5;
    }

    s.winter_battery_delta =
        Math.max(0, Math.min(20, value));
}
else if (msg.topic === 'forecast_based') {
    s.forecast_based = (s.ems_mode === 'SUMMER') && !!p;
    s.forecast_ev_enabled = false;
    s.forecast_ev_kwh = 10;
}
else if (msg.topic === 'forecast_ev_enabled') {
    s.forecast_ev_enabled = (s.ems_mode === 'SUMMER') && !!s.forecast_based && !!p;
    if (s.forecast_ev_enabled && (!isFinite(Number(s.forecast_ev_kwh)) || Number(s.forecast_ev_kwh) < 10)) {
        s.forecast_ev_kwh = 10;
    }
}
else if (msg.topic === 'forecast_ev_kwh') {
    let v = Number(p);
    if (!isFinite(v)) v = 10;
    s.forecast_ev_kwh = Math.max(10, Math.min(80, Math.round(v)));
}
else if (msg.topic === 'ems_learning_holiday') {
    s.ems_learning_holiday = !!p;
}

else if (msg.topic === 'battery_ev_support_enabled') {
    s.battery_ev_support_enabled = !!p;
}
else if (msg.topic === 'battery_ev_support_max_kw') {
    let value = Number(p);

    if (!isFinite(value)) value = 3;

    s.battery_ev_support_max_kw =
        Math.max(0.5, Math.min(5, value));
}

if (s.ems_mode !== 'SUMMER') {
    s.forecast_based = false;
    s.forecast_ev_enabled = false;
    s.forecast_ev_kwh = 10;
}

flow.set('ems_settings', s);

return [
    { payload: JSON.stringify(s) },
    { payload: s }
];
