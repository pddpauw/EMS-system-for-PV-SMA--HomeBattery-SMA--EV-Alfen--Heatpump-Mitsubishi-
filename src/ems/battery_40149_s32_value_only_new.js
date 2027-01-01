// Node-RED function node "Battery 40149 S32 value only NEW" (id 2bb67e1128f64468)
// --- DIAGNOSE v1: preserve the FIRST cause of each WRITE fault episode.
// Diagnostic only. Safety latch and Modbus commands are unchanged.
function emsLatchWriterFaultWithOrigin(register, reason, pending, source, details) {
    const wasLatched = flow.get('ems_writer_fault_latched') === true;
    if (!wasLatched) {
        const ts = Date.now();
        const p = pending && typeof pending === 'object' ? pending : {};
        const origin = {
            version: 1, ts, iso: new Date(ts).toISOString(),
            source: String(source || 'UNKNOWN'),
            register: Number(register) || null,
            reason: String(reason || 'WRITE_FAULT').slice(0, 160),
            requestId: p.id ? String(p.id).slice(0, 80) : null,
            requestedValue: Number.isFinite(Number(p.value)) ? Number(p.value) : null,
            requestTs: Number.isFinite(Number(p.ts)) ? Number(p.ts) : null,
            pendingAgeMs: Number.isFinite(Number(p.ts)) && Number(p.ts) > 0
                ? Math.max(0, ts - Number(p.ts)) : null,
            transitionToken: p.transitionToken || null,
            selectedMode: (flow.get('ems_settings') || {}).battery_operating_mode || null,
            effectiveMode: flow.get('ems_active_battery_mode') || null,
            batteryControl: flow.get('ems_battery_control') || null,
            batteryTargetW: flow.get('ems_battery_target_w') ?? null,
            note: String(details || '').slice(0, 240)
        };
        flow.set('ems_writer_fault_origin_v1', origin);
        let history = flow.get('ems_writer_fault_history_v1');
        if (!Array.isArray(history)) history = [];
        history.push(origin);
        flow.set('ems_writer_fault_history_v1', history.slice(-30));
        node.warn('EMS BATTERY WRITE FAULT (first cause): ' +
            origin.register + ' ' + origin.reason + ' [' + origin.source + ']');
    }
    flow.set('ems_writer_fault_latched', true);
}
// --- END DIAGNOSE v1 ---

// v4.10.5: a request that was already in flight when the EMS Engine (re)started
// (deploy / Node-RED restart) can lose its callback without any transport fault.
// Such a request is cleared WITHOUT latching; the transition is re-armed so the
// next external control goes through a fresh, verified 803 -> 0 W -> 802 -> 0 W
// handshake (a real Modbus problem then still latches on that handshake).
function emsLostAtEngineStart(p, nowMs) {
    const st = Number(flow.get('ems_engine_start_ts')) || 0;
    const ts = Number(p && p.ts);
    return st > 0 && Number.isFinite(ts) && ts > 0 && ts <= st + 1000 &&
        nowMs - st >= 0 && nowMs - st < 120000;
}
function emsRearmAfterLostWrite(register, p, nowMs, src) {
    const bt = flow.get('ems_battery_transition_v3_1');
    if (bt && typeof bt === 'object') { bt.rearmOnNextExternal = true; flow.set('ems_battery_transition_v3_1', bt); }
    const log = flow.get('ems_writer_lost_at_start_v1');
    const arr = Array.isArray(log) ? log : [];
    arr.push({ ts: nowMs, iso: new Date(nowMs).toISOString(), register, requestTs: Number(p && p.ts) || null,
        value: p && Number.isFinite(Number(p.value)) ? Number(p.value) : null, source: src });
    flow.set('ems_writer_lost_at_start_v1', arr.slice(-20));
    node.warn('Batterij ' + register + ': opdracht van vóór de herstart van de Engine zonder antwoord -> geen fout-latch, nieuwe handshake (' + src + ')');
}

// Existing SMA 40149 signed W writer. Negative = charge, positive = discharge.
// Never send nonzero power in a new mode without a 802 callback AND a
// separate post-enable zero-setpoint callback for this mode/action selection.
const raw = Number(msg.payload);
if (!Number.isFinite(raw) || raw > 10000 || raw < -10000) return null;
const watts = Math.round(raw);
const ctrl = flow.get('ems_battery_control') || 'AUTO';
const token = msg.ems_transition_token || 'LEGACY';
const selected = flow.get('ems_active_battery_mode') || 'LEGACY';
const newMode = ['SMART', 'SMA', 'MANUAL'].includes(selected);
const isPrearm = msg.ems_prearm_zero === true && watts === 0;
const isPostZero = msg.ems_post_enable_zero === true && watts === 0;
const stage = isPrearm ? 'PREARM_ZERO' : isPostZero ? 'POST_ENABLE_ZERO' : 'NORMAL';

// v3.3 FIX: Process expired 40149 transport requests BEFORE any AUTO/fault
// early return. Otherwise a stale pending request can remain in Flow Context
// forever once the EMS correctly falls back to SMA AUTO (803).
// This DOES NOT acknowledge the write or clear the fault latch.
const now = Date.now();
const state = flow.get('ems_writer_40149') || {};
let timedOutThisCycle = false;
if (state.pending) {
    const pendingTs = Number(state.pending.ts);
    const age = now - pendingTs;
    if (!Number.isFinite(pendingTs) || pendingTs <= 0 ||
        !Number.isFinite(age) || age < 0 || age > 20000) {
        // Keep full details for troubleshooting. Do NOT pretend the pending
        // request was confirmed; retain the last real transport callback.
        if (emsLostAtEngineStart(state.pending, now)) {
            state.lastTimedOut = { ...state.pending, detectedTs: now, reason: 'LOST_AT_ENGINE_START' };
            state.lastError = 'LOST_AT_ENGINE_START';
            state.lastErrorTs = now;
            const lost = state.pending;
            state.pending = null;
            flow.set('ems_writer_40149', state);
            emsRearmAfterLostWrite(40149, lost, now, 'BATTERY_40149_WRITER');
            return null;
        }
        state.lastTimedOut = {
            ...state.pending,
            detectedTs: now,
            reason: 'MODBUS_40149_TIMEOUT'
        };
        state.lastError = 'MODBUS_40149_TIMEOUT';
        state.lastErrorTs = now;
        state.pending = null;
        emsLatchWriterFaultWithOrigin(40149, 'MODBUS_40149_TIMEOUT', state.lastTimedOut,
            'BATTERY_40149_WRITER_TIMEOUT', 'Pending write expired; callback not received');
        flow.set('ems_writer_40149', state);
        timedOutThisCycle = true;
        node.warn('Battery 40149 pending write timed out; stale pending cleared, fault remains latched.');
    }
}
// On the timeout cycle, send no new write (including no 0W duplicate).
if (timedOutThisCycle) return null;

// v3.3.13 STEP B: ONE idempotent retry of a lost write.
// Seen on 8 Nov: a 40149 write got neither a callback nor an error, while the
// NEXT write on the same connection was acknowledged in ~0.5 s. Instead of
// latching a hard fault after 20 s, re-send the SAME request ONCE after 8 s:
// same request id, same value, same transition token, same stage. Writing the
// same setpoint twice is harmless. Only if the engine STILL asks exactly this
// command right now and no fault is latched. The 20 s limit (counted from the
// ORIGINAL request) and the fault latch stay exactly as before.
if (state.pending && !(Number(state.pending.retries) > 0)) {
    const p = state.pending;
    const pAge = now - Number(p.ts);
    const sameIntent = p.value === watts && p.transitionToken === token &&
        (p.stage || 'NORMAL') === stage &&
        flow.get('ems_writer_fault_latched') !== true &&
        (watts === 0 || (ctrl !== 'AUTO' && flow.get('ems_battery_target_w') === watts));
    if (Number.isFinite(pAge) && pAge >= 8000 && pAge <= 20000 && sameIntent) {
        p.retries = 1;
        p.retryTs = now;
        state.pending = p;
        state.retryCount = Math.min(1000000, (Number(state.retryCount) || 0) + 1);
        state.lastRetry = { id: p.id, value: p.value, stage: p.stage || 'NORMAL', originalTs: p.ts, retryTs: now, afterMs: pAge };
        flow.set('ems_writer_40149', state);
        flow.set('diag_battery_power_write_ts', now);
        node.warn('Battery 40149: geen bevestiging na ' + Math.round(pAge / 1000) + ' s -> 1 herhaling (zelfde waarde ' + p.value + ' W, zelfde token)');
        const rbuf = Buffer.alloc(4);
        rbuf.writeInt32BE(p.value, 0);
        msg._ems_batt_write = {
            register: 40149, id: p.id, value: p.value,
            transitionToken: p.transitionToken, stage: p.stage || 'NORMAL', requestTs: p.ts, retry: 1
        };
        msg.payload = {
            value: [rbuf.readUInt16BE(0), rbuf.readUInt16BE(2)], fc: 16,
            unitid: 3, address: 40149, quantity: 2
        };
        return msg;
    }
}

// SMA AUTO: only allow the special neutral 0W prearm command.
if (ctrl === 'AUTO' && !isPrearm) return null;
// SMART automatic authorisation: only the most recent validated engine route
// may write through the existing writer. Always fail closed on stale context.
if (selected === 'SMART') {
    const route = flow.get('ems_unified_battery_route_v3') || {};
    const settings = flow.get('ems_settings') || {};
    const age = now - Number(route.updatedTs);
    const ok = settings.battery_operating_mode === 'SMART' &&
        route.mode === 'SMART' &&
        Number.isFinite(age) && age >= 0 && age <= 12000 &&
        route.transitionToken === token &&
        route.smartLiveArmed === true &&
        route.smartHardwareHardLocked === false &&
        route.modbusFaultLatched === false &&
        route.actualPowerW === watts &&
        flow.get('ems_battery_target_w') === watts &&
        flow.get('ems_writer_fault_latched') !== true;
    if (!ok || watts > 5000 || watts < -5000) return null;
    if (isPrearm && ctrl !== 'AUTO') return null;
    if (isPostZero && ctrl !== 'HOLD') return null;
    if (!isPrearm && !isPostZero && !['HOLD', 'CHARGE', 'DISCHARGE'].includes(ctrl)) return null;
    if (watts < 0 && ctrl !== 'CHARGE') return null;
    if (watts > 0 && ctrl !== 'DISCHARGE') return null;
    // A fresh safety snapshot must be available for every nonzero command.
    if (watts !== 0) {
        const safe = flow.get('smart_execution_shadow_v1') || {};
        if (!safe.shadowExecutionValid || safe.safetyGate?.status !== 'PASS_SIMULATION_ONLY' ||
            !Number.isFinite(safe.updatedTs) || now - safe.updatedTs > 12000 ||
            now < safe.updatedTs || safe.freshness?.grid !== true ||
            safe.freshness?.batteryPower !== true || safe.freshness?.batterySoc !== true ||
            safe.freshness?.evKnown !== true || safe.evStateDiagnostic?.verified !== true) return null;
        if (watts < 0) {
            const available = Number(safe.observed?.phase1BatteryChargeHeadroomW);
            const taper = Number(safe.observed?.chargeSocLimitW);
            if (!Number.isFinite(available) || !Number.isFinite(taper) ||
                -watts > Math.min(available, taper, 5000) + 100) return null;
        }
    }
}
// A positive setpoint is a physical DISCHARGE command. Fail closed unless
// MANUAL test lease, 1kW cap, exact engine command and correct session.
if (watts > 0 && newMode && selected === 'MANUAL') {
    const l = flow.get('ems_manual_discharge_test_v1') || {};
    const cfg = flow.get('ems_settings') || {};
    const t = Date.now();
    // Physical discharge lower limit belongs to the SMA/BMS.
    // Still reject missing/out-of-range or stale SoC telemetry.
    const socRaw = flow.get('Battery_Soc');
    const soc = Number(socRaw);
    const socTs = Number(flow.get('diag_battery_soc_read_ts'));
    const socValid = socRaw !== null && socRaw !== undefined &&
        Number.isFinite(soc) && soc >= 0 && soc <= 100 &&
        Number.isFinite(socTs) && socTs > 0 &&
        t >= socTs && t - socTs <= 180000;
    if (selected !== 'MANUAL' || ctrl !== 'DISCHARGE' ||
        cfg.battery_operating_mode !== 'MANUAL' || cfg.future_manual_action !== 'DISCHARGE' ||
        l.armed !== true || !Number.isFinite(l.createdTs) || !Number.isFinite(l.expiresTs) ||
        t < l.createdTs || t >= l.expiresTs || l.expiresTs - l.createdTs > 300000 ||
        l.transitionToken !== token || watts > 1000 || watts < 0 ||
        flow.get('ems_battery_target_w') !== watts ||
        !socValid || flow.get('EV_Charging') === true ||
        flow.get('EV_Connected') === true) return null;
}
// SMART DISCHARGE, three-phase-net-meter-aware execution guard.
// Belgium: physical export on L1 may be acceptable while the meter still
// imports across L1+L2+L3. The old 40149 writer had a SECOND L1-only guard,
// which could silently reject valid DISCHARGE commands from the new EMS engine.
// Keep independent fail-closed checks for total-grid import, phase current,
// battery SoC, verified EV idle, telemetry freshness and the actual route.
if (watts > 0 && selected === 'SMART') {
    const cfg = flow.get('ems_settings') || {};
    const route = flow.get('ems_unified_battery_route_v3') || {};
    const shadow = flow.get('smart_execution_shadow_v1') || {};
    const rawSoc = flow.get('Battery_Soc');
    const socTs = Number(flow.get('diag_battery_soc_read_ts'));
    const gridTs = Number(flow.get('diag_grid_read_ts'));
    const battTs = Number(flow.get('diag_battery_power_read_ts'));
    const evTs = Number(flow.get('smart_ev_state_last_good_ts'));
    const rawBattery = flow.get('P_Batt');
    const rawGrid = flow.get('P_Grid');
    const rawGridL1 = flow.get('P1_Grid');
    const powerDataOk = [rawBattery, rawGrid, rawGridL1]
        .every(v => typeof v === 'number' && Number.isFinite(v));
    const battW = Number(rawBattery);
    const gridW = Number(rawGrid);
    const gridL1W = Number(rawGridL1);
    const l1MaxCurrentA = Number(shadow.observed?.l1ImportCapA);
    const l1CurrentMarginA = Number(shadow.observed?.l1SafetyMarginA);
    const l1VoltageV = Number(shadow.observed?.phase1VoltageV);
    const phaseLimitValid =
        Number.isFinite(l1MaxCurrentA) &&
        Number.isFinite(l1CurrentMarginA) &&
        l1MaxCurrentA > l1CurrentMarginA &&
        l1CurrentMarginA >= 0 &&
        Number.isFinite(l1VoltageV) &&
        l1VoltageV >= 200 && l1VoltageV <= 255;
    const evIdle = shadow.observed?.evActive === false &&
        shadow.evStateDiagnostic?.verified === true &&
        shadow.freshness?.evKnown === true &&
        flow.get('EV_Charging') !== true &&
        Number(flow.get('ems_ev_kw_target') || 0) <= 0 &&
        Number(flow.get('ems_ev_a_target') || 0) <= 0;
    // Remove the already-measured battery discharge before projecting a NEW
    // setpoint. Positive P_Batt = discharge; positive P_Grid = import.
    // Use the SAME two physical bounds as the 3-phase EMS decision engine:
    //  (1) meter stays at least 250 W net importing (unless an export is approved);
    //  (2) L1 physical export remains within the configured phase limit.
    const totalImportNoBatteryW = gridW + battW;
    const l1ImportNoBatteryW = gridL1W + battW;
    const maxL1ExportW = (l1MaxCurrentA - l1CurrentMarginA) * l1VoltageV;
    // v3.4.0 EXPORT: net export only for the amount the Engine approved this
    // cycle, and only while the live injection price is positive and the
    // dashboard switch is on. Otherwise: keep >= 250 W net import (unchanged).
    const liveInjC = Number(flow.get('current_injectie_price'));
    const approvedExportW = flow.get('smart_export_enabled') !== false &&
        Number.isFinite(liveInjC) && liveInjC > 0
        ? Math.max(0, Math.min(5000, Number(route.smartDischargeCaps?.approvedExportW) || 0)) : 0;
    // v3.4.0 L1 AT ALL TIMES (same rule as the Engine): assume all L1 load may
    // switch off and PV may jump to its maximum (1/3 on L1) before the next cycle.
    const pvNowW = Math.max(0, Number(flow.get('P_PV')) || 0);
    // v4.14.1 (user 27/12): October-March no 10 kW PV jump -> same seasonal worst case as the Engine
    // (1.5x the PV maximum of the last 14 days, 6-10 kW; April-September 10 kW).
    const pvSeasonW = (() => {
        const m = new Date().getMonth();
        if (!(m >= 9 || m <= 2)) return 10000;
        const days = (flow.get('pv_max_14d_v1') || {}).days || {};
        const cut = Date.now() - 14 * 86400000;
        let mx = 0;
        for (const [k, v] of Object.entries(days)) if (Date.parse(k + 'T12:00:00') >= cut && Number(v) > mx) mx = Number(v);
        return Math.round(Math.max(6000, Math.min(10000, 1.5 * mx)));
    })();
    const pvWorstW = pvNowW > 100 ? pvSeasonW : pvNowW + 500;
    const l1WorstCaseCapW = Math.max(0, maxL1ExportW - pvWorstW / 3);
    const maxPhysical = Math.max(0, Math.min(
        5000,
        approvedExportW > 0 ? totalImportNoBatteryW + approvedExportW : totalImportNoBatteryW - 250,
        l1ImportNoBatteryW + maxL1ExportW,
        l1WorstCaseCapW
    ));
    if (cfg.battery_operating_mode !== 'SMART' ||
        route.actualControl !== 'DISCHARGE' || ctrl !== 'DISCHARGE' ||
        rawSoc === null || rawSoc === undefined ||
        !Number.isFinite(Number(rawSoc)) || Number(rawSoc) <= 0 || Number(rawSoc) > 100 ||
        !Number.isFinite(socTs) || now < socTs || now - socTs > 180000 ||
        !Number.isFinite(gridTs) || now < gridTs || now - gridTs > 15000 ||
        !Number.isFinite(battTs) || now < battTs || now - battTs > 45000 ||
        !Number.isFinite(evTs) || now < evTs || now - evTs > 20000 ||
        !evIdle || !powerDataOk || !phaseLimitValid ||
        !Number.isFinite(maxPhysical) || watts > maxPhysical + 100) return null;
}
if (newMode && flow.get('ems_writer_fault_latched') === true) return null;
const enable = flow.get('ems_writer_40151') || {};
if (newMode) {
    if (isPrearm) {
        if (enable.lastRequested === 802 && enable.pending) return null;
    } else {
        // No nonzero 40149 command while the 40151 client has an outstanding
        // write (including an 802 refresh). Avoid racing two Modbus writes.
        // A neutral HOLD/POST_ENABLE 0W must remain available when needed.
        if (watts !== 0 && enable.pending) return null;
        const enableOK = enable.confirmed?.value === 802 &&
            enable.confirmed.transitionToken === token &&
            enable.lastRequested === 802 &&
            (!enable.pending || enable.pending.value !== 803);
        if (!enableOK) return null;
        if (!isPostZero && watts !== 0) {
            const zero = state.postEnableZeroConfirmed;
            const firstEnable = enable.externalSessionConfirmed;
            if (!zero || zero.token !== token || !firstEnable ||
                firstEnable.token !== token || zero.ts < firstEnable.ts) return null;
        }
    }
}
// An in-flight write must finish; never race another Modbus request.
// Expired requests are already handled at the TOP of this function.
if (state.pending) return null;
// Same-value dedup is stage AND transition aware.
const same = state.confirmed?.value === watts &&
    (state.confirmed.stage || 'NORMAL') === stage &&
    (!newMode || state.confirmed.transitionToken === token);
if (same && now - Number(state.confirmed.ts || 0) < 55000) return null;
// Rate-limit normal/nonzero writes to 15s, but never delay an explicit
// CHARGE -> HOLD neutral setpoint solely because a -W command was recent.
// Pending writes still take precedence: do NOT race two Modbus writes.
const urgentHoldZero = newMode && ctrl === 'HOLD' && watts === 0 &&
    !isPrearm && !isPostZero &&
    (state.lastRequested !== 0 || state.confirmed?.value !== 0);
const urgentDischargeReduction = newMode && ['MANUAL', 'SMART'].includes(selected) &&
    state.lastRequested > 0 && watts >= 0 && watts < state.lastRequested;
if (!urgentHoldZero && !urgentDischargeReduction &&
    now - Number(state.lastRequestedTs || 0) < 15000) return null;
const seq = String(now) + '-P-' + Math.random().toString(36).slice(2, 9);
state.pending = { id: seq, value: watts, ts: now, transitionToken: token, stage };
state.lastRequested = watts;
if (watts !== 0) state.lastNonzeroSign = Math.sign(watts);
state.lastRequestedTs = now;
flow.set('ems_writer_40149', state);
flow.set('diag_battery_power_write_ts', now);
flow.set('diag_battery_power_write_value', watts);
flow.set('diag_battery_write_ts', now);
const buf = Buffer.alloc(4);
buf.writeInt32BE(watts, 0);
msg._ems_batt_write = {
    register: 40149, id: seq, value: watts,
    transitionToken: token, stage, requestTs: now
};
msg.payload = {
    value: [buf.readUInt16BE(0), buf.readUInt16BE(2)], fc: 16,
    unitid: 3, address: 40149, quantity: 2
};
return msg;
