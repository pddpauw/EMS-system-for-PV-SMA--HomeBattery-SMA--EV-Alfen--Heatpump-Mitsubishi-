// Node-RED function node "Alfen fasen (test + automatisch)" (id aft_fn)
// Alfen 1/3-phase v2.1 (v4.12.5, 16 Dec 2026; v2 = v4.12.0): manual test tool + actuator for the Engine's phase manager.
// Live test 12/12: register write fc 6 confirmed in < 1 s; 3->1 ~70 s charging pause, 1->3 ~15 s, no reboot.
// Engine -> flow 'ev_phase_request_v1' {want 1|3, ts, reason}; this node writes register 1215 when the wish
// differs from the register (max 1 automatic write per 60 s) and publishes flow 'alfen_phases_v1'
// {reg, ts (last good read), phys, pending, auto, safetyTs} for the Engine (current setpoint per phase).
// Inputs:  topic 'tick' (5 s) | dashboard command {action: read|set1|set3|log|clear|auto_on|auto_off} (topic 'aft_cmd')
//          | Modbus read reply (msg.aft === 'read', payload [value]) | write reply (msg.aft === 'write')
// Outputs: 1 Modbus flex-getter (register 1215) | 2 Modbus flex-write (register 1215, fc 6)
//          | 3 dashboard card (topic 'aft') | 4 file append (one JSON line per entry)
// Safety (always active, whoever set 1 phase):
// Physical check: phases with EV current > 2 A while the EV draws > 500 W ("phys") - the register alone is not
// proof (known Alfen issue: register reads 3 but the car keeps charging on 1 phase until a reboot).
//   phases = 1 and (no fresh automatic 1-phase wish and EV mode not Manual while the car is connected |
//   car disconnected > 10 min | manual test > 120 min | grid L1 > 31 A for 10 s)
//   -> write 3 phases again (retry every 60 s, max 5). An L1 revert blocks automatic 1 phase for 30 min (Engine).
// Register 1215 "charge using 1 or 3 phases" (uint16, socket unit 1); needs "Allow single-/multiphase
// charging" in ACE (Load balancing > Active balancing), which is on (checked 6 Dec).

const REG = 1215, UNIT = 1;
const FAST_MS = 5000, SLOW_READ_MS = 30000, WINDOW_MS = 10 * 60000, SLOW_LOG_MS = 60000;
const WRITE_TIMEOUT_MS = 15000, L1_MAX_A = 31, L1_HOLD_MS = 10000, ONE_PHASE_MAX_MS = 120 * 60000;
const DISCONNECTED_MAX_MS = 10 * 60000, REVERT_RETRY_MS = 60000, REVERT_MAX_TRIES = 5, MEM_LOG = 1000;
const REQ_FRESH_MS = 20000, AUTO_WRITE_GAP_MS = 60000, AUTO_L1_MAX_A = 25, AUTO_LOG_MS = 5 * 60000;

const now = Date.now();
const st = context.get('st') || { phases: null, phasesTs: 0, readTs: 0, readReqTs: 0, windowUntil: 0,
    pending: null, onePhaseSince: 0, l1OverSince: 0, discSince: 0, revertTries: 0, lastRevertTs: 0,
    lastSampleTs: 0, lastCardTs: 0, lastCardKey: '', warn: '', phys: null, fc: 6,
    auto: true, lastAutoTs: 0, safetyTs: 0 };
if (st.auto === undefined) st.auto = true;   // upgrade from v1 state
// v4.12.5 (16/12): fields that v1 state lacked. lastAutoTs undefined -> 'now - undefined' = NaN ->
// the automatic write was never allowed (14-16/12: Engine asked 1 phase for up to 1.8 h, nothing written).
if (!Number.isFinite(st.lastAutoTs)) st.lastAutoTs = 0;
if (!Number.isFinite(st.safetyTs)) st.safetyTs = 0;
if (typeof st.warn !== 'string') st.warn = '';
if (!Number.isFinite(st.lastRefuseLogTs)) st.lastRefuseLogTs = 0;
const mem = context.get('mem') || [];
const out = [null, null, null, null];
const files = [];

function n(v) { const x = Number(v); return Number.isFinite(x) ? Math.round(x * 100) / 100 : null; }
function hm(ts) { return ts ? new Date(ts).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-'; }
function snapshot() {
    const s = flow.get('ems_settings') || {};
    const last = flow.get('last_alfen_current_write') || {};
    return {
        ph: st.phases, state: flow.get('smart_ev_state_code') || null,
        conn: flow.get('EV_Connected') === true, chg: flow.get('EV_Charging') === true,
        pEv: n(flow.get('Actual_P_EV')), iEv: [n(flow.get('Actual_I1_EV')), n(flow.get('Actual_I2_EV')), n(flow.get('Actual_I3_EV'))],
        iGrid: [n(flow.get('I1_Grid')), n(flow.get('I2_Grid')), n(flow.get('I3_Grid'))],
        pBatt: n(flow.get('P_Batt')), setA: n(last.currentA), appliedA: n(flow.get('alfen_actual_applied_current')),
        manual: s.ev_manual === true, manualKw: n(s.ev_manual_kw)
    };
}
function log(ev, extra) {
    const e = Object.assign({ t: new Date(now).toISOString(), ev }, extra || {}, { s: snapshot() });
    mem.push(e); while (mem.length > MEM_LOG) mem.shift();
    const d = new Date(now);
    const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    files.push({ filename: '/home/pi/ems_logs/alfen/alfen_fasetest_' + day + '.jsonl', payload: JSON.stringify(e) });
}
function requestRead(why, force) {
    if (!force && st.readReqTs && now - st.readReqTs < 3000) return;
    st.readReqTs = now;
    out[0] = { aft: 'read', why, payload: { fc: 3, unitid: UNIT, address: REG, quantity: 1 } };
}
function requestWrite(value, why) {
    st.pending = { value, ts: now, why };
    st.windowUntil = Math.max(st.windowUntil, now + WINDOW_MS);
    const fc = st.fc === 16 ? 16 : 6;   // fc 6 like evcc/Home Assistant; fc 16 only if the charger refuses fc 6
    out[1] = { aft: 'write', value, why, payload: { value: fc === 16 ? [value] : value, fc, unitid: UNIT, address: REG, quantity: 1 } };
    log('write', { value, why, fc });
}

// ---------------------------------------------------------------- inputs
if (msg.error && (msg.aft === 'read' || msg.aft === 'write')) {
    // catch node: Modbus exception (e.g. "Illegal data value" when ACE does not allow phase switching)
    const txt = String(msg.error.message || msg.error).slice(0, 200);
    log(msg.aft === 'read' ? 'readError' : 'writeError', { value: msg.value, err: txt });
    if (msg.aft === 'write') {
        st.pending = null; st.warn = 'Schrijven ' + msg.value + ' fase(n) mislukt: ' + txt;
        if (st.fc !== 16 && /illegal ?function|exception[^0-9]*1\b/i.test(txt)) {
            st.fc = 16; log('fcSwitch', { to: 16 }); requestWrite(msg.value, 'opnieuw met fc 16');
        }
    }
} else if (msg.aft === 'read') {
    const regs = Array.isArray(msg.payload) ? msg.payload : (msg.payload && Array.isArray(msg.payload.data) ? msg.payload.data : []);
    const v = Number(regs[0]);
    st.readTs = now;
    if (v === 1 || v === 3) {
        if (v !== st.phases) { log('phaseRead', { from: st.phases, to: v }); }
        if (v === 1 && st.phases !== 1) st.onePhaseSince = now;
        if (v === 3) { st.onePhaseSince = 0; st.revertTries = 0; }
        st.phases = v; st.phasesTs = now;
        if (st.pending && st.pending.value === v) { log('confirmed', { value: v, afterS: Math.round((now - st.pending.ts) / 100) / 10 }); st.pending = null; st.warn = ''; }
    } else {
        log('readOdd', { raw: msg.payload });
    }
} else if (msg.aft === 'write' && !msg.error) {
    log('writeAck', { value: msg.value });
    requestRead('na schrijven', true);
} else if (msg.topic === 'aft_cmd') {
    const a = msg.payload && msg.payload.action;
    const snap = snapshot();
    if (a === 'read') { log('cmd', { action: a }); requestRead('knop'); st.windowUntil = Math.max(st.windowUntil, now + 60000); }
    else if (a === 'log') { st.windowUntil = now + WINDOW_MS; log('cmd', { action: a }); }
    else if (a === 'clear') { mem.length = 0; st.warn = ''; log('cmd', { action: a }); }
    else if (a === 'set1') {
        if (snap.conn && !snap.manual) { st.warn = '1 fase enkel in EV-modus Handmatig (of zonder wagen).'; log('refused', { action: a, reason: 'niet handmatig' }); }
        else if (snap.iGrid[0] !== null && snap.iGrid[0] > 25) { st.warn = 'Net L1 nu ' + snap.iGrid[0] + ' A: eerst onder 25 A.'; log('refused', { action: a, reason: 'L1 te hoog' }); }
        else { st.warn = ''; requestWrite(1, 'knop'); }
    } else if (a === 'set3') { st.warn = ''; requestWrite(3, 'knop'); }
    else if (a === 'auto_on' || a === 'auto_off') { st.auto = a === 'auto_on'; log('cmd', { action: a }); }
}

// ---------------------------------------------------------------- tick: reads, timeouts, safety, samples
const snap = snapshot();
// v2: automatic phase wish of the Engine
const req = flow.get('ev_phase_request_v1');
const reqFresh = !!(req && Number(req.ts) > 0 && now - Number(req.ts) <= REQ_FRESH_MS && (req.want === 1 || req.want === 3));
const autoWants1 = st.auto !== false && reqFresh && req.want === 1;
// EV mode Manual = the user is in control (test buttons): no automatic writes
if (st.auto !== false && reqFresh && !snap.manual && (st.phases === 1 || st.phases === 3) && req.want !== st.phases &&
    !st.pending && now - st.lastAutoTs >= AUTO_WRITE_GAP_MS) {
    if (req.want === 1 && snap.iGrid[0] !== null && snap.iGrid[0] > AUTO_L1_MAX_A) {
        // v4.12.5: log a refusal at most every 10 min (was only once until the warning was cleared)
        if (now - st.lastRefuseLogTs >= 10 * 60000) { st.lastRefuseLogTs = now; log('refused', { action: 'auto1', reason: 'L1 ' + snap.iGrid[0] + ' A' }); }
        st.warn = 'automatisch 1 fase uitgesteld: net L1 ' + snap.iGrid[0] + ' A';
    } else {
        st.lastAutoTs = now; st.warn = '';
        requestWrite(req.want, 'automatisch: ' + String(req.reason || '').slice(0, 80));
    }
}
const inWindow = now < st.windowUntil;
if (!out[0] && (now - st.readReqTs >= (inWindow ? FAST_MS : SLOW_READ_MS))) requestRead(inWindow ? 'test' : 'periodiek');
if (st.pending && now - st.pending.ts > WRITE_TIMEOUT_MS) {
    log('notConfirmed', { value: st.pending.value, waitS: Math.round((now - st.pending.ts) / 1000), readNow: st.phases });
    st.warn = 'Laadpaal bevestigde ' + st.pending.value + ' fase(n) niet binnen 15 s (leest ' + (st.phases || '?') + ').';
    st.pending = null;
}
if (st.phases === 1) {
    if (snap.conn) st.discSince = 0; else if (!st.discSince) st.discSince = now;
    if (snap.iGrid[0] !== null && snap.iGrid[0] > L1_MAX_A) { if (!st.l1OverSince) st.l1OverSince = now; } else st.l1OverSince = 0;
    let reason = null;
    if (snap.conn && !snap.manual && !autoWants1) reason = 'EV-modus niet Handmatig en geen automatische 1-fase-wens';
    else if (st.discSince && now - st.discSince > DISCONNECTED_MAX_MS) reason = 'wagen > 10 min niet verbonden';
    else if (!autoWants1 && st.onePhaseSince && now - st.onePhaseSince > ONE_PHASE_MAX_MS) reason = 'langer dan 120 min op 1 fase (test)';
    else if (st.l1OverSince && now - st.l1OverSince >= L1_HOLD_MS) { reason = 'net L1 > ' + L1_MAX_A + ' A'; st.safetyTs = now; }
    if (reason && !st.pending && now - st.lastRevertTs > REVERT_RETRY_MS) {
        if (st.revertTries < REVERT_MAX_TRIES) {
            st.revertTries++; st.lastRevertTs = now;
            log('autoRevert', { reason, attempt: st.revertTries });
            requestWrite(3, 'veiligheid: ' + reason);
            st.warn = 'Terug naar 3 fasen: ' + reason + ' (poging ' + st.revertTries + ').';
        } else if (st.revertTries === REVERT_MAX_TRIES) {
            st.revertTries++;
            st.warn = 'Laadpaal blijft op 1 fase na 5 pogingen: laadpaal herstarten (ACE of stroom af/aan).';
            log('revertFailed', { reason });
            node.warn('Alfen fasetest: laadpaal blijft op 1 fase (' + reason + ')');
        }
    }
} else { st.discSince = 0; st.l1OverSince = 0; }
// physical phase count (only meaningful while the EV really draws power)
const phys = snap.pEv !== null && snap.pEv > 500 && snap.iEv.every(x => x !== null) ? snap.iEv.filter(x => x > 2).length : null;
if (phys !== st.phys) {
    if (phys !== null || st.phys !== null) log('physPhases', { from: st.phys, to: phys });
    st.phys = phys;
}
if (now - st.lastSampleTs >= (inWindow ? FAST_MS : (autoWants1 ? AUTO_LOG_MS : SLOW_LOG_MS)) && (inWindow || st.phases === 1)) { st.lastSampleTs = now; log('sample'); }
// v2: phase state for the Engine (ts = last good register read)
flow.set('alfen_phases_v1', { version: 2, reg: st.phases, ts: st.phasesTs, phys: st.phys,
    pending: st.pending ? st.pending.value : null, auto: st.auto !== false, safetyTs: st.safetyTs || 0 });

// ---------------------------------------------------------------- dashboard card
const card = {
    phases: st.phases, phasesAgeS: st.phasesTs ? Math.round((now - st.phasesTs) / 1000) : null,
    pending: st.pending ? st.pending.value : null, windowLeftS: inWindow ? Math.round((st.windowUntil - now) / 1000) : 0,
    warn: st.warn, snap, onePhaseMin: st.onePhaseSince ? Math.round((now - st.onePhaseSince) / 60000) : null,
    canSet1: !(snap.conn && !snap.manual), phys: st.phys, auto: st.auto !== false,
    req: reqFresh ? { want: req.want, reason: req.reason, surplusKw: req.surplusKw, eligible: req.eligible, switches: req.switches } : null,
    physOk: st.phys === null || st.phases === null ? null : st.phys === st.phases,
    log: mem.slice(-40).reverse().map(e => ({ t: hm(Date.parse(e.t)), ev: e.ev, txt: (e.value !== undefined ? 'waarde ' + e.value + ' ' : '') + (e.reason || e.why || e.action || '') + (e.ev === 'fcSwitch' ? 'schrijven met functiecode 16' : '') + (e.ev === 'phaseRead' ? 'register ' + (e.from || '?') + ' -> ' + e.to : '') + (e.afterS !== undefined ? ' na ' + e.afterS + ' s' : '') + (e.err ? e.err : '') + (e.ev === 'physPhases' ? 'auto laadt op ' + (e.to === null ? '-' : e.to) + ' fase(n)' : ''),
        ph: e.s.ph, pEv: e.s.pEv, iEv: e.s.iEv, iGrid: e.s.iGrid, state: e.s.state }))
};
const key = JSON.stringify([card.phases, card.pending, card.warn, card.log.length && card.log[0].t, snap.pEv, snap.iGrid, snap.iEv, card.windowLeftS > 0, st.phys, card.auto, card.req && card.req.want, card.req && card.req.reason]);
if (key !== st.lastCardKey || now - st.lastCardTs > 30000) { st.lastCardKey = key; st.lastCardTs = now; out[2] = { topic: 'aft', payload: card }; }

context.set('st', st); context.set('mem', mem);
node.status({ fill: st.phases === 1 ? 'yellow' : 'grey', shape: 'dot', text: (st.phases || '?') + ' fase(n)' + (st.pending ? ', wacht op ' + st.pending.value : '') + (st.auto !== false ? ', automatisch' : ', handmatig') + (inWindow ? ', test-log' : '') });
out[3] = files.length ? files : null;
return out;
