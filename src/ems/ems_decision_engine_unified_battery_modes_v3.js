// Node-RED function node "EMS DECISION ENGINE — unified battery modes v3 " (id bfcaf5b6bdd08c12)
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

// =====================================================================
// SMA battery Modbus write callback — transport acceptance, NOT hardware state
// No new nodes. The existing write nodes' output 1 returns here.
// =====================================================================
if (msg && msg._ems_batt_write) {
    const tag = msg._ems_batt_write;
    const reg = Number(tag.register);
    if (reg === 40149 || reg === 40151) {
        const key = 'ems_writer_' + reg;
        const state = flow.get(key) || {};
        // Ignore delayed/out-of-order callbacks from superseded commands.
        if (state.pending && state.pending.id === tag.id) {
            const t = Date.now();
            const p = msg.payload;
            const hasError = !!(msg.error || (p && (p.error || p.exceptionCode)));
            const hasResponse = p !== undefined && p !== null;
            if (!hasError && hasResponse) {
                state.confirmed = {
                    id: tag.id, value: tag.value, ts: t,
                    transitionToken: tag.transitionToken || null,
                    stage: tag.stage || 'NORMAL', transportOnly: true
                };
                // Bounded transport RTT diagnostic (not a physical register readback).
                const requestTs = Number(tag.requestTs || state.pending.ts);
                state.lastAckMs = Number.isFinite(requestTs) && requestTs > 0 && t >= requestTs
                    ? t - requestTs : null;
                state.lastAckTs = t;
                state.ackCount = Math.min(1000000, (Number(state.ackCount) || 0) + 1);
                // The FIRST 802 callback starts an external session. An 802
                // heartbeat must not invalidate the initial 0W safety handshake.
                if (reg === 40151 && tag.value === 802 && tag.transitionToken) {
                    if (state.externalSessionConfirmed?.token !== tag.transitionToken) {
                        state.externalSessionConfirmed = {
                            token: tag.transitionToken, ts: t, id: tag.id
                        };
                    }
                }
                if (reg === 40151 && tag.value === 803) {
                    state.externalSessionConfirmed = null;
                }
                if (reg === 40149 && tag.stage === 'PREARM_ZERO' && tag.value === 0) {
                    state.prearmConfirmed = { ts: t, token: tag.transitionToken, id: tag.id };
                }
                if (reg === 40149 && tag.stage === 'POST_ENABLE_ZERO' && tag.value === 0) {
                    state.postEnableZeroConfirmed = { ts: t, token: tag.transitionToken, id: tag.id };
                }
                state.lastError = null;
            } else {
                state.lastError = 'MODBUS_CALLBACK_ERROR_OR_EMPTY';
                state.lastErrorTs = t;
                emsLatchWriterFaultWithOrigin(reg, state.lastError, state.pending,
                    'EMS_ENGINE_WRITE_CALLBACK', String(msg.error?.message || msg.error || 'Modbus callback empty/error'));
            }
            state.pending = null;
            flow.set(key, state);
        }
    }
    return [null, null, null, null, null, null, null, null];
}

/*
## EMS DECISION TREE — v4.12.6 (17 Dec 2026)

Why this block: so we keep knowing WHY the EMS does something. Every rule
below names the reason (user rule, measurement, incident) behind it. When a
rule changes, change it here too. Prices are c/kWh all-in (energy + grid fees
+ levies + VAT) unless stated otherwise; ENGIE Dynamic contract, quarter-hour
prices. Power sign: P_Grid > 0 = import, P_Batt > 0 = discharge.

The Engine runs every 5 s and decides, in this order:

### 0. Hard rules (user, never traded for money)
- L1 current < 33-34 A at all times (main fuse / battery on L1).
- Never inject at a negative injection price (PV is curtailed instead).
- The home battery never charges the EV (v4.9.1: also not for the peak; the
  40149 writer refuses any discharge while the EV is not idle, so the guard
  throttles / pauses the EV instead). It keeps some charge (reserve).
- Battery mode after a restart: SMART (an explicitly chosen SMA stays SMA).
- Hot water in the morning and the evening is no-miss (heat-pump planner).
- The quarter-hour peak never exceeds the cap (8 kW; user 29/11 'absoluut').
  It wins over a SMART EV target: if x % by hh:mm is impossible under the cap,
  the EV charges every quarter that fits and the dashboard shows the
  reachable %. Hot water stays no-miss (it may pause for the rest of a
  quarter; runs are planned 15 % longer).

### 1. Measurements and fail-safes
- Grid data older than 15 s: EV stopped, battery to SMA AUTO (803), PV
  open, peak guard inactive (it cannot measure the quarter).
- Phase current > 38 A: EV stopped + 5 min cooldown. > 35 A: EV -1 kW/cycle.
- Moving averages (grid 2, battery 2, home 3 samples) against oscillation.

### 2. EV (Alfen, 4.2-11 kW 3-phase, 1.4-3.6 kW 1-phase on L1)
- v4.12.0 phases (live test 12/12: 3->1 ~70 s pause, 1->3 ~15 s, no reboot): register 1215 via
  'Alfen fasen' (aft_fn). 1 phase for Solar EV and SMART EV PV surplus, surplus 1.6-4.2 kW for
  2 min, grid L1 <= 25 A; back to 3 when surplus >= 4.8 kW for 3 min or immediately when the mode
  needs power (Manual, negative price). >= 10 min between switches, max 6 per connection; L1 safety
  revert (> 31 A) blocks 1 phase for 30 min. Current setpoint and all L1 calculations use the
  actual phase count (EV_DIV).
- v4.12.2 (13/12 06:00-07:30: heating 4-7 kW left 1-4 kW, EV paused 1.5 h): also 1 phase for grid
  charging (PRIJS, SMART planned quarter) when the peak room (cap - 0.3 kW - house, previous cycle)
  is 1.7-4.5 kW for 2 min; back to 3 when the room is >= 5.0 kW for 1 min. Same L1/dwell/max rules.
- v4.12.3: the 10-min rest between switches runs from the last real register change (it ran from the
  request itself, so the 1-phase wish lasted one cycle and was never written: 14/12 05:01); a wish is
  held until it is done or no longer fits.
- v4.12.6: no new switch to 1 phase while a hot-water run is on or planned to start within 15 min
  (17/12 00:51: switched as the heat pump ramped up; the run then took all room).
- v4.12.0 SMART EV: between planned quarters it also charges from PV surplus (ev_smart_pv).
- Alfen Modbus: ~1x/day the Alfen drops the TCP session; the watchdog forces a
  reconnect with an emptied queue after 25 s without a valid state (v4.6.2,
  was 60 s), at most once per 60 s.
- New connection: charging enabled, mode preferences restored. Disconnect
  (15 s debounce): targets cleared, preferences kept. The master "Enable
  charging" switch always wins for the rest of the connection.
- Modes (highest wins): Manual (fixed minimum), SMART (EV planner: cheapest
  quarters before the deadline, flow 'ev_smart_plan_v1'; no fresh plan =
  charge, the car must be ready), PRIJS (charge while price <= threshold),
  Solar (PV surplus, start 4.6 kW / keep 3.8 kW, gradual ramps), WINTER
  cheap-price minimum. Negative all-in price: maximum power (paid to consume).
- EV full (v4.12.1): only while the Alfen offers current (state B2, fresh, no phase switch), after
  5 min wake-up grace, then 10 min < 300 W (was 2 min in any state: a car paused 1.5 h needs
  minutes to wake). Re-tested every hour; an EV mode/kW change or unplugging clears it.

### 3. Peak guard — capacity tariff (v4.6.0)
Why: Fluvius bills the highest quarter-hour average import of each month
(average of 12 months, min 2.5 kW; Antwerpen 2026 EUR 52.37/kW/year incl.
VAT = EUR 4.36/kW/month). Logs 25-28/11: EV 10.6 kW + heat pump -> 21 kW;
hot water at 110 Hz -> 12 kW. User 28/11: limit to 8 kW.
- Quarter budget: allowed power now = cap - 0.3 kW + (energy ahead of the
  target pace) / max(5 min, time left). The 5-min floor keeps the loop
  stable at the end of the quarter (devices react in 10-30 s). v4.12.0:
  battery grid charging uses the real time left when the quarter is behind.
- Effective cap = the cap (8 kW), always (v4.9.1, user 2/12). Before, the
  month peak raised the cap: one unguarded EV quarter on 1/12 ratcheted
  December to 12 kW and the guard let later peaks up to 12 kW through.
- base = import without EV and battery (house + heat pump - PV).
- Over budget, in this order:
  a. house is never limited;
  b. battery shaves non-shiftable excess until SoC 5 % (v4.10.4), only while the EV
     is not charging; a shave the battery does not follow for 150 s ->
     battery not counted for 15 min (v4.9.1); during a hot-water run it starts
     early: grid aimed at target - 2.5 kW, never into export (v4.10.6, the SMA
     needs ~50 s + ~1 kW/min to follow a setpoint);
  c. space heating pauses (house/heat-pump excess or critical EV) after
     1 min over budget: min 10, max 45 min, then 30 min free; via global
     'peak_guard_v1'.hpPause -> heat-pump planner blocks heating, never DHW;
  d. EV throttled (>= EV minimum) or paused; resumes when the lasting room (min(allowed, cap -
     0.3 kW) - house, not the late-quarter catch-up) is >= 4.6 kW (1 phase: 1.9 kW) for 1 min.
     v4.12.1: a paused EV is not re-paused every cycle (before, PRIJS/SMART asking 11 kW never
     resumed after a hot-water pause: 13/12 03:50 - mode change);
  e. hot water (heat pump ~12.6 kW at 98 Hz, log 29/11; not limitable via
     CN105): runs as long as the quarter allows (energy so far + running
     until the FTC stops [learned, start 120 s; battery = what it delivers now
     + the SMA ramp, v4.10.6] + house for the rest <=
     target), then pauses until the next quarter (dhwPause -> planner
     blockDHW, re-forces the run in the next quarter);
  f. battery grid charging never exceeds the room left in the budget.
- Battery reserve, only while the month peak is still under the cap:
  needed SoC = max(minimum reserve [default 5 %, v4.10.4], 5 % + energy for the
  next planned hot-water run: min(5 kW, DHW + house - (target - 2.5 kW)) x duration
  / 0.93 x 1.3 [v4.10.6: early shaving + 30 % margin]). Charged in the cheapest
  quarters ending at the latest 30 min before that run (v4.10.6; the whole time up
  to the run only when that is not enough; power within the budget, max 3 kW; at
  once only if the remaining quarters cannot cover it).
  Below the needed SoC no economic discharge and no SMA AUTO discharge at
  night — EXCEPT (v4.10.4, user 3/12: 'richting 0 % en bij het dieptepunt
  terugladen') when the run is > 1 h away and quarters before it that are
  cheaper than now (price x 1/0.93^2 + minimum net margin) can refill the
  reserve from the minimum reserve with 50 % slack: then economic discharge
  down to the minimum reserve (peak_guard_v1.holdSoc). Extreme-price reserve
  (99 % before a block, v4.10.0) and a running hot-water run: no exception. House load and DHW power are learned (idle / hot-water samples).
- SMART EV planner: per quarter only the power that fits under the cap
  (cap - 0.3 - 1.2 kW house - planned heat pump [heating plan + DHW runs at
  the learned power]); 0.5 kW short of 4.2 kW is still planned at 4.2 (the
  guard pauses heating / the battery helps). Never above the cap.
- Negative price or stale grid data: guard inactive.
- Settings: ems_settings.peak_enabled / peak_cap_kw / peak_reserve_soc
  (minimum reserve; Financieel card). History: flow 'peak_hist_v1' (store 'file').

### 4. Home battery (SMA, 16 kWh, 5 kW, on L1)
Operating mode (dashboard): SMART / SMA / MANUAL. The legacy decisions
(WINTER planner, forecast charging, battery->EV support) are still computed
for diagnostics but only act in LEGACY (no mode chosen).
- SMART: the optimiser (60 s, dynamic programming over all known prices,
  home/PV forecast, 93 % one-way efficiency) gives CHARGE / DISCHARGE /
  HOLD / AUTO per quarter. Paid grid charging must be matched by a later
  verified discharge that earns the user's margin. Discharge only with the
  EV verified idle, >= 250 W import kept, L1 limits incl. a PV worst case.
  Export only when approved by the evaluator at a positive injection price.
  Then peak guard (§3): shave / charge cap / reserve.
- SMA: SMA self-consumption (803). EV charging -> external 802 + 0 W HOLD
  (battery does not feed the EV), held 30 s after the EV stops; during that
  HOLD the peak guard may shave a temporary peak.
- MANUAL: user actions (AUTO / HOLD / CHARGE with L1 headroom control /
  time-limited discharge test). Not limited by the peak guard (explicit).
- Transport safety: 803 -> 0 W -> 802 -> 0 W handshake per transition, no
  direction change without a confirmed neutral, writes pending > 20 s latch
  a write fault (SMA AUTO until the user clears it).
- Charge power by SoC: <=95 % 5 kW, 96 % 4, 97 % 3, 98 % 2, <100 % 1 kW.

### 5. PV inverter (10 kW)
- Negative injection + negative afname: PV off, import.
- Negative injection only: PV limited to house + EV + battery room + 0.8 kW.
- Otherwise PV open (probe / Solar EV / forecast / battery < 95 %).

### 6. Heat pump (Warmtepomp tab, own planner every 15 s)
- Hot water: morning job (ready 05:00) and afternoon job (ready 17:00) in
  the cheapest quarters by price x COP; Eco/Normal by outside temperature;
  PV boost; weekly legionella (v4.12.0: day 6-8 picked on tomorrow's sun and warmth).
  May pause for the rest of a quarter when the peak guard needs it (v4.6.2).
- Heating (flow temperature by Node-RED): day plan on price x COP x heat
  need within a room band; soft start (setpoint <= flow + 3 K) and a 75 Hz
  guard against 110 Hz runs; fewer starts at minimum frequency.
- Blocks: fireplace burning (outside fan, also with a manual room
  temperature since v4.6.0), peak guard pause, room too warm.
- Office (V0, sensor 'binnen_bureau'): schedule per weekday (v4.6.2) with an
  aim; during office hours the band keeps V0 >= aim - 0.3 (safety net
  aim - 0.6).
- Publishes global 'wp_forecast' (heating plan + planned DHW runs) and
  'wp_status' for the EMS.

### 7. Outputs
EV current (A), battery 40151 (802/803) + 40149 (W), PV limit (kW),
status, phase currents, power-flow data; dashboards are display only.
*/

function n(v, d = 0) { v = Number(v); return isFinite(v) ? v : d; }

// v4.6.0 peak guard: largest SAFE battery discharge right now (W) — the same
// limits as an economic SMART discharge: keep >= 250 W net import on the
// three-phase meter (no export for the peak), L1 current 34 A - 1 A, and the
// L1 worst case (all L1 load off, PV jumping up) before the next cycle.
// v4.14.1 (user 27/12: "tussen oktober en maart is er geen 10 kW extra"): worst-case PV for the L1 rule.
// October-March: 1.5x the highest PV of the last 14 days, at least 6 kW, at most 10 kW (Nov-Dec 2026:
// max 2.9 kW, largest 2-min rise 1.2 kW). April-September: 10 kW as before. Daily maxima in flow 'pv_max_14d_v1'.
function pvSeasonMaxW() {
    const m = new Date().getMonth();
    if (!(m >= 9 || m <= 2)) return 10000;
    const pm = flow.get('pv_max_14d_v1') || {};
    const days = pm.days && typeof pm.days === 'object' ? pm.days : {};
    const cut = Date.now() - 14 * 86400000;
    let mx = 0;
    for (const [k, v] of Object.entries(days)) if (Date.parse(k + 'T12:00:00') >= cut && Number(v) > mx) mx = Number(v);
    return Math.round(Math.max(6000, Math.min(10000, 1.5 * mx)));
}
function peakSafeDischargeW() {
    const totalGrid = Number(flow.get('P_Grid')), l1Grid = Number(flow.get('P1_Grid'));
    const measuredBatt = Number(flow.get('P_Batt'));
    const maxA = Number(smartInEngine?.observed?.l1ImportCapA);
    const marginA = Number(smartInEngine?.observed?.l1SafetyMarginA);
    const vL1 = Number(smartInEngine?.observed?.phase1VoltageV);
    if (![totalGrid, l1Grid, measuredBatt, maxA, marginA, vL1].every(Number.isFinite) ||
        !(maxA > marginA) || marginA < 0 || vL1 < 200 || vL1 > 255) return 0;
    const netCap = Math.max(0, totalGrid + measuredBatt - 250);
    const maxL1ExportW = (maxA - marginA) * vL1;
    const phaseCap = Math.max(0, l1Grid + measuredBatt + maxL1ExportW);
    const pvNowW = Math.max(0, Number(flow.get('P_PV')) || 0);
    const pvWorstW = pvNowW > 100 ? pvSeasonMaxW() : pvNowW + 500;
    const worstCap = Math.max(0, maxL1ExportW - pvWorstW / 3);
    return Math.floor(Math.max(0, Math.min(5000, netCap, phaseCap, worstCap)) / 100) * 100;
}
// v4.14.1: the same L1 / worst-case-PV limits without the 'no export now' part (netCap): what the
// battery may deliver for peak shaving once the load is there. Stored each cycle for the peak guard,
// which runs before smartInEngine exists in a cycle.
function peakBattPhaseCapW() {
    const l1Grid = Number(flow.get('P1_Grid'));
    const measuredBatt = Number(flow.get('P_Batt'));
    const maxA = Number(smartInEngine?.observed?.l1ImportCapA);
    const marginA = Number(smartInEngine?.observed?.l1SafetyMarginA);
    const vL1 = Number(smartInEngine?.observed?.phase1VoltageV);
    if (![l1Grid, measuredBatt, maxA, marginA, vL1].every(Number.isFinite) ||
        !(maxA > marginA) || marginA < 0 || vL1 < 200 || vL1 > 255) return null;
    const maxL1ExportW = (maxA - marginA) * vL1;
    const phaseCap = Math.max(0, l1Grid + measuredBatt + maxL1ExportW);
    const pvNowW = Math.max(0, Number(flow.get('P_PV')) || 0);
    const pvWorstW = pvNowW > 100 ? pvSeasonMaxW() : pvNowW + 500;
    const worstCap = Math.max(0, maxL1ExportW - pvWorstW / 3);
    return Math.floor(Math.max(0, Math.min(5000, phaseCap, worstCap)) / 100) * 100;
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
// ============================================================
// DST-SAFE PRICE ARRAY VALIDATION
// Step 2D-2C.3B
// ============================================================
//
// dayOffset:
//   0 = today
//   1 = tomorrow
//
// Expected length is calculated from actual local
// calendar-day duration.
//
// Normal day: 96 quarters
// March DST:  92 quarters
// October DST: 100 quarters
// ============================================================

function validArray(a, dayOffset = 0) {

    const ref = new Date();

    // Local midnight of requested day
    const start = new Date(
        ref.getFullYear(),
        ref.getMonth(),
        ref.getDate() + dayOffset
    );

    // Local midnight of following day
    const end = new Date(
        ref.getFullYear(),
        ref.getMonth(),
        ref.getDate() + dayOffset + 1
    );

    const expectedLength =
        (end.getTime() - start.getTime()) /
        (15 * 60 * 1000);

    return (
        [92, 96, 100].includes(expectedLength) &&

        Array.isArray(a) &&

        a.length === expectedLength &&

        a.every(v =>
            typeof v === "number" &&
            Number.isFinite(v)
        ) &&

        !a.every(v => v === 0)
    );
}

// ---- TUNING SETTINGS ----
const HOME_AVG_N = 3;
const GRID_AVG_N = 2;
const BATT_AVG_N = 2;

// v4.12.0 Alfen 1/3-phase: register 1215 is read by 'Alfen fasen' (aft_fn) -> flow 'alfen_phases_v1'.
// 1 phase (on L1, the battery phase): 6-16 A x 230 V = 1.4-3.6 kW; 3 phases: 4.2-11 kW.
// Unknown / stale register -> assume 3 phases (a 3-phase current on a 1-phase charger is LESS power: safe).
const EV_PH_STATE = flow.get('alfen_phases_v1') || {};
const EV_PH_FRESH = Number(EV_PH_STATE.ts) > 0 && Date.now() - Number(EV_PH_STATE.ts) < 90000;
const EV_PH = EV_PH_FRESH && EV_PH_STATE.reg === 1 ? 1 : 3;
const EV_DIV = EV_PH === 1 ? 230 : Math.sqrt(3) * 400;   // W per A (total EV power per ampere setpoint)
const EV_MIN_KW = EV_PH === 1 ? 1.4 : 4.2;
const EV_MAX_KW = EV_PH === 1 ? 3.6 : 11;

/*
 * Solar EV may intentionally maintain a small grid-import margin
 * to stabilize surplus regulation.
 */
const GRID_TARGET_W = 800;
const GRID_DEADBAND_W = 250;

/*
 * Manual EV with Battery → EV support should aim for zero grid import.
 */
const BATTERY_EV_GRID_TARGET_W = 0;
const BATTERY_EV_GRID_DEADBAND_W = 100;
const SOLAR_STEP_KW = 1.0;

const SOLAR_PROBE_INTERVAL_MS = 30 * 60 * 1000;
const SOLAR_PROBE_DURATION_MS = 5 * 60 * 1000;
const EV_SUCCESS_W = 4000;
const EV_SUCCESS_DURATION_MS = 2 * 60 * 1000;
const EV_FULL_NO_POWER_MS = 10 * 60 * 1000;     // v4.12.1: was 2 min
const EV_FULL_WAKE_GRACE_MS = 5 * 60 * 1000;    // v4.12.1: car may need minutes to wake after a pause
const EV_FULL_RETRY_MS = 60 * 60 * 1000;        // v4.12.1: 'full' is re-tested every hour
const EV_FULL_STATE_MAX_AGE_MS = 60 * 1000;
const EV_FULL_POWER_THRESHOLD_W = 300;

const BATTERY_CAPACITY_KWH = 16;
const BATTERY_MAX_CHARGE_W = 5000;


/*
 * WINTER battery planner:
 * - look ahead at most 24 hours (96 quarters);
 * - ignore tiny calculated energy deficits to avoid command chatter.
 */

// No artificial minimum SoC in WINTER.
// SMA manages the physical discharge limit.
const WINTER_RESERVE_SOC = 0;

const WINTER_MIN_ENERGY_DEFICIT_KWH = 0.05;
const WINTER_PRICE_COMPARE_EPS = 0.001;

/*
 * ABSOLUTE mode still preserves battery energy for future higher-price
 * demand. Ignore tiny quarter-to-quarter noise below 0.5 c/kWh.
 */
const WINTER_ABSOLUTE_HOLD_SPREAD_C = 0.5;

const FORECAST_MIN_CHARGE_W = 1000;
const SOLAR_IMPORT_SMALL_W = 500;
const SOLAR_IMPORT_LARGE_W = 2000;
const SOLAR_IMPORT_SMALL_TIME_MS = 120000;
const SOLAR_IMPORT_LARGE_TIME_MS = 60000;
// -------------------------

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
    winter_battery_price_mode: 'ABSOLUTE',
    winter_battery_threshold: 0,
    winter_battery_delta: 5,
    forecast_based: false,
    forecast_ev_enabled: false,
    forecast_ev_kwh: 10
};

if (s.forecast_based === undefined) s.forecast_based = false;
if (s.forecast_ev_enabled === undefined) s.forecast_ev_enabled = false;
if (s.forecast_ev_kwh === undefined) s.forecast_ev_kwh = 10;
if (s.battery_ev_support_enabled === undefined) {
    s.battery_ev_support_enabled = false;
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
    clamp(
        Number(s.winter_battery_delta),
        0,
        20
    );

if (
    s.battery_ev_support_max_kw === undefined ||
    !isFinite(Number(s.battery_ev_support_max_kw))
) {
    s.battery_ev_support_max_kw = 3;
}

if (s.ems_mode !== 'SUMMER') {
    s.forecast_based = false;
    s.forecast_ev_enabled = false;
    s.forecast_ev_kwh = 10;
}

let now = Date.now();
let nowDate = new Date();
// Use Belgian local calendar date, not UTC.
// Ensures daily EMS flags reset at local midnight,
// including daylight-saving transitions.

let todayKey = localDateKey(nowDate);

if (flow.get('EV_solar_charge_success_day') !== todayKey) {
    flow.set('EV_solar_charge_success_today', false);
    flow.set('EV_solar_charge_success_day', todayKey);
    flow.set('EV_success_timer_start', 0);
}

let connected = flow.get('EV_Connected') === true;

const EV_DISCONNECT_DEBOUNCE_MS = 15000;
const BATTERY_EV_SUPPORT_MIN_SOC = 20;
const BATTERY_EV_SUPPORT_MIN_W = 300;

let evLatched = flow.get('EV_connection_latched') === true;
let disconnectedSince = Number(flow.get('EV_disconnected_since')) || 0;
let userDisabledThisConnection = flow.get('EV_user_disabled_this_connection') === true;
let evSolarPreviouslyForProbe = flow.get('EV_solar_previous_for_probe') === true;
let forceSolarProbeNow = false;


if (s.ev_manual_pre_disconnect === undefined) s.ev_manual_pre_disconnect = !!s.ev_manual;
if (s.ev_timer_pre_disconnect === undefined) s.ev_timer_pre_disconnect = !!s.ev_timer;
if (s.ev_solar_pre_disconnect === undefined) s.ev_solar_pre_disconnect = !!s.ev_solar;
if (s.ev_smart_pre_disconnect === undefined) s.ev_smart_pre_disconnect = !!s.ev_smart;
// v3.4.4: Timer EV removed; PRIJS-laden preference kept across disconnects.
s.ev_timer = false; s.ev_timer_pre_disconnect = false; s.ev_timer_schedule_active = false;
if (s.ev_price === undefined) s.ev_price = false;
if (s.ev_price_pre_disconnect === undefined) s.ev_price_pre_disconnect = !!s.ev_price;

// ----------------------------------------------------
// EV NOT CONNECTED
// ----------------------------------------------------
if (!connected) {
    if (!disconnectedSince) {
        disconnectedSince = now;
        flow.set('EV_disconnected_since', disconnectedSince);
    }

    // Only treat as real disconnect after debounce.
    if (now - disconnectedSince >= EV_DISCONNECT_DEBOUNCE_MS) {
        // v4.13: once per real disconnect -> default mode for the next connection:
        // SMART · prijs (key ev_price), in SUMMER mode PV-overschot. Car choice back to AUTO.
        if (evLatched) {
            const summerDef = s.ems_mode === 'SUMMER';
            s.ev_manual_pre_disconnect = false;
            s.ev_smart_pre_disconnect = false;
            s.ev_price_pre_disconnect = !summerDef;
            s.ev_solar_pre_disconnect = summerDef;
            if (!summerDef) s.ev_solar = false;
            s.ev_car_select = 'AUTO';
        }
        evLatched = false;
        flow.set('EV_connection_latched', false);

        s.ev_enabled = false;
        s.ev_manual = false;
        s.ev_timer = false;
        s.ev_smart = false; // v3.4.1: preference kept in ev_smart_pre_disconnect
        s.ev_price = false; // v3.4.4: preference kept in ev_price_pre_disconnect

        // Keep Solar EV as a user preference.
        // EV disconnection stops actual charging, but does not switch Solar EV off.
        // s.ev_solar remains unchanged.

        s.ev_timer_schedule_active = false;

        flow.set('EV_timer_scheduler_active', false);
        flow.set('EV_user_disabled_this_connection', false);
        flow.set('ems_ev_kw_target', 0);
        flow.set('ems_ev_a_target', 0);
        flow.set('EV_full_this_connection', false);
        flow.set('EV_full_no_power_start_ms', 0);
        flow.set('solar_probe_active', false);
    }
}

// ----------------------------------------------------
// EV CONNECTED
// ----------------------------------------------------
else {
    flow.set('EV_disconnected_since', 0);

    // This runs ONLY once per real connection.
    if (!evLatched) {
        s.ev_enabled = true;

        flow.set('force_dashboard_refresh_ts', Date.now());

        s.ev_manual = !!s.ev_manual_pre_disconnect;
        s.ev_timer = !!s.ev_timer_pre_disconnect;
        // v3.4.1 SMART EV: restore the preference; Manual EV wins if both set.
        s.ev_smart = !!s.ev_smart_pre_disconnect && !s.ev_manual;
        s.ev_price = !!s.ev_price_pre_disconnect && !s.ev_manual && !s.ev_smart; // v3.4.4
        // Deadline already passed (or < 1 h away) at plug-in: use the same
        // hour of day as last time, at least 1 h from now.
        {
            const rh = Number.isFinite(Number(s.ev_smart_ready_hour)) ? Number(s.ev_smart_ready_hour) : 7;
            if (!(Number(s.ev_smart_ready_ts) >= now + 3600000)) {
                const d = new Date(now);
                let t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), rh, 0, 0, 0).getTime();
                while (t < now + 3600000) t += 24 * 3600000;
                s.ev_smart_ready_ts = t;
            }
        }

        // In SUMMER mode, a newly connected EV should always start with Solar EV enabled.
        if (s.ev_smart) {
            s.ev_solar = false; // v3.4.1: SMART EV excludes Solar EV
        } else if (s.ems_mode === 'SUMMER') {
            s.ev_solar = true;
            s.ev_solar_pre_disconnect = true;
        } else {
            s.ev_solar = !!s.ev_solar_pre_disconnect;
        }

        if (s.ev_solar) {
            forceSolarProbeNow = true;
        }

        flow.set('EV_connection_latched', true);
        flow.set('EV_user_disabled_this_connection', false);

        flow.set('EV_solar_charge_success_today', false);
        flow.set('EV_success_timer_start', 0);
    }

    // User OFF always wins during the current connection.
    // EMS may NOT switch this back on automatically.
    if (flow.get('EV_user_disabled_this_connection') === true) {
        s.ev_enabled = false;
        s.ev_manual = false;
        s.ev_timer = false;
        s.ev_solar = false;
        s.ev_smart = false;
        s.ev_price = false;

        flow.set('ems_ev_kw_target', 0);
        flow.set('ems_ev_a_target', 0);
    }
}

if (connected && s.ev_enabled && s.ev_solar && !evSolarPreviouslyForProbe) {
    forceSolarProbeNow = true;
}

flow.set('EV_Connected_previous', connected);
flow.set('ems_settings', s);

let P_Grid = n(flow.get('P_Grid'));
let P_PV = n(flow.get('P_PV'));
let P_Batt = n(flow.get('P_Batt'));
let SOC = n(flow.get('Battery_Soc'));

// ----------------------------------------------------
// Grid/Home Manager freshness
// ----------------------------------------------------

let gridReadTs =
    n(
        flow.get('diag_grid_read_ts'),
        0
    );

let gridDataFresh =
    gridReadTs > 0 &&
    (now - gridReadTs) < 15000;

flow.set(
    'ems_grid_data_fresh',
    gridDataFresh
);

let batteryPowerFreshForHome =
    flow.get("P_Batt_power_fresh_for_home") !== false;

let homeBatteryDataStale =
    flow.get("home_consumption_battery_data_stale") === true;

let P_Total_Load = P_PV + P_Grid + P_Batt;

let alfenPowerAge = now - n(flow.get('alfen_actual_power_last_good'), 0);
let alfenCurrentAge = now - n(flow.get('alfen_actual_current_last_good'), 0);
let alfenPowerFresh = alfenPowerAge < 20000;
let alfenCurrentFresh = alfenCurrentAge < 20000;

// A power-register dropout does not erase simultaneously measured EV currents.
// Always use measured real power when fresh; otherwise use the physical
// three-phase current sample (NOT the requested charging current).
let evCurrentPowerEstimate = connected && alfenCurrentFresh
    ? Math.max(0,
        n(flow.get('Actual_I1_EV')) * n(flow.get('U1'), 230) +
        n(flow.get('Actual_I2_EV')) * n(flow.get('U2'), 230) +
        n(flow.get('Actual_I3_EV')) * n(flow.get('U3'), 230))
    : null;
let Actual_P_EV = connected
    ? (alfenPowerFresh ? Math.max(0, n(flow.get('Actual_P_EV')),
        evCurrentPowerEstimate !== null && evCurrentPowerEstimate <= 30000
            ? evCurrentPowerEstimate : 0)
        : (evCurrentPowerEstimate === null || evCurrentPowerEstimate > 30000
            ? 0 : evCurrentPowerEstimate))
    : 0;

let Actual_I1_EV =
    connected && alfenCurrentFresh
        ? n(flow.get('Actual_I1_EV'))
        : 0;

let Actual_I2_EV =
    connected && alfenCurrentFresh
        ? n(flow.get('Actual_I2_EV'))
        : 0;

let Actual_I3_EV =
    connected && alfenCurrentFresh
        ? n(flow.get('Actual_I3_EV'))
        : 0;


// v3.3.6: NEVER overwrite the last physical Alfen reading with a synthetic
// zero during a polling gap. Alfen parser alone owns Actual_P_EV.
// The local EMS variable is intentionally transient and may use fresh phase
// current measurements as a conservative power estimate.
flow.set('ems_ev_power_used_w', Actual_P_EV);
flow.set('ems_ev_power_used_source', alfenPowerFresh ? 'ALFEN_REAL_POWER' :
    (connected && alfenCurrentFresh ? 'ALFEN_MEASURED_CURRENTS' : 'UNAVAILABLE_OR_DISCONNECTED'));
flow.set('ems_ev_power_used_ts', now);

let evFullThisConnection = flow.get('EV_full_this_connection') === true;
let evFullNoPowerStart = n(flow.get('EV_full_no_power_start_ms'), 0);
let previousEvTargetKw = n(flow.get('ems_ev_kw_target'), 0);

let evChargingRequested =
    connected &&
    s.ev_enabled &&
    previousEvTargetKw >= EV_MIN_KW;

// v4.12.1 EV-full detection (13/12: a Mercedes that was paused 1.5 h by the
// peak guard / battery charging did not wake within 2 min -> marked 'full'
// until reconnect, and Manual could not override it).
//  * counts only while the Alfen really offers current: Mode-3 state B2
//    (EVSE ready, car not taking), fresh state, no phase switch pending;
//  * the request must have been on for >= 5 min first (wake-up grace);
//  * 10 min without power -> full;
//  * full is re-tested every hour, and any EV mode change (Manual/PRIJS/
//    SMART/Zon/kW) clears it at once. Unplugging still clears it too.
const evFullModeSig = [s.ev_enabled, s.ev_manual, s.ev_manual_kw, s.ev_price, s.ev_smart, s.ev_solar, s.ev_timer]
    .map(v => String(v)).join('|');
const evFullPrevSig = flow.get('EV_full_mode_sig');
flow.set('EV_full_mode_sig', evFullModeSig);
let evReqSince = n(flow.get('EV_full_req_since_ms'), 0);
if (!evChargingRequested) evReqSince = 0;
else if (!evReqSince) evReqSince = now;
flow.set('EV_full_req_since_ms', evReqSince);
const evFullSetTs = n(flow.get('EV_full_set_ts'), 0);
const evStateCode = String(flow.get('smart_ev_state_code') || '');
const evStateFresh = (now - n(flow.get('smart_ev_state_last_good_ts'), 0)) <= EV_FULL_STATE_MAX_AGE_MS;
const evPhaseInfo = flow.get('alfen_phases_v1');
const evPhaseBusy = !!(evPhaseInfo && evPhaseInfo.pending);
let evFullClearReason = null;

if (!connected) {
    evFullThisConnection = false;
    evFullNoPowerStart = 0;

    flow.set('EV_full_this_connection', false);
    flow.set('EV_full_no_power_start_ms', 0);
    flow.set('EV_full_set_ts', 0);
}
else if (evFullThisConnection && evFullPrevSig !== undefined && evFullPrevSig !== evFullModeSig) {
    evFullClearReason = 'MODE_CHANGE';
}
else if (evFullThisConnection && (!evFullSetTs || now - evFullSetTs >= EV_FULL_RETRY_MS)) {
    evFullClearReason = 'HOURLY_RETRY';
}
else if (!evFullThisConnection && !alfenPowerFresh) {
    // Never declare the EV full based on missing/stale power data.
    evFullNoPowerStart = 0;
    flow.set('EV_full_no_power_start_ms', 0);
}
else if (
    !evFullThisConnection &&
    evChargingRequested &&
    Actual_P_EV < EV_FULL_POWER_THRESHOLD_W &&
    evStateFresh && evStateCode === 'B2' && !evPhaseBusy &&
    now - evReqSince >= EV_FULL_WAKE_GRACE_MS
) {
    if (!evFullNoPowerStart) {
        evFullNoPowerStart = now;
        flow.set('EV_full_no_power_start_ms', evFullNoPowerStart);
    }
    else if (now - evFullNoPowerStart >= EV_FULL_NO_POWER_MS) {
        evFullThisConnection = true;
        flow.set('EV_full_this_connection', true);
        flow.set('EV_full_set_ts', now);
        flow.set('solar_probe_active', false);
        flow.set('EV_success_timer_start', 0);
        node.warn('EV appears full: no power for ' + Math.round(EV_FULL_NO_POWER_MS / 60000) +
            ' min while the Alfen offered current (B2); re-test in 60 min');
    }
}
else if (!evFullThisConnection) {
    // charging, not requested, EVSE not offering (B1/C1), stale state or a
    // phase switch: restart the no-power timer
    evFullNoPowerStart = 0;
    flow.set('EV_full_no_power_start_ms', 0);
}
if (evFullClearReason) {
    evFullThisConnection = false;
    evFullNoPowerStart = 0;
    flow.set('EV_full_this_connection', false);
    flow.set('EV_full_no_power_start_ms', 0);
    flow.set('EV_full_set_ts', 0);
    flow.set('EV_full_req_since_ms', 0);
    flow.set('EV_full_last_clear_v1', { ts: now, reason: evFullClearReason });
}

let evAvailableForCharging =
    connected &&
    s.ev_enabled &&
    !evFullThisConnection;

let evState = 'NOT_CONNECTED';

if (!connected) {
    evState = 'NOT_CONNECTED';
}
else if (!s.ev_enabled) {
    evState = 'DISABLED';
}
else if (evFullThisConnection) {
    evState = 'BATTERY_FULL';
}
else if (s.ev_smart === true && !s.ev_manual) {
    evState = 'SMART_READY';
}
else if (s.ev_price === true && !s.ev_manual && s.ev_smart !== true) {
    evState = 'PRICE_READY';
}
else if (s.ev_solar) {
    evState = 'SOLAR_READY';
}
else if (s.ev_manual || s.ev_timer) {
    evState = 'MANUAL_OR_TIMER_READY';
}
else {
    evState = 'CONNECTED_ENABLED';
}

// ----------------------------------------------------
// Authoritative Home consumption
//
// HomeConsumption Calculator is the ONLY owner of
// P_Home_Consumption.
//
// EMS reads that value and keeps its own short
// control smoothing separately.
// ----------------------------------------------------

let homeCalculationTs =
    n(
        flow.get('home_calculation_last_ts'),
        0
    );

let homeDataFresh =
    homeCalculationTs > 0 &&
    (now - homeCalculationTs) < 15000;

let P_Home_authoritative =
    homeDataFresh
        ? Math.max(
            0,
            n(
                flow.get(
                    'P_Home_Consumption'
                ),
                0
            )
        )
        : 0;

flow.set(
    'ems_home_data_fresh',
    homeDataFresh
);

function batteryChargeLimitBySoc(soc) {
    soc = Number(soc);
    if (!isFinite(soc)) return 0;

    if (soc <= 95) return 5000;
    if (soc <= 96) return 4000;
    if (soc <= 97) return 3000;
    if (soc <= 98) return 2000;
    if (soc < 100) return 1000;

    return 0;
}

function movingAvg(key, value, maxLen) {
    value = n(value, null);
    if (value === null || !isFinite(value)) return n(flow.get(key + '_avg'), 0);
    let arr = flow.get(key + '_hist') || [];
    if (!Array.isArray(arr)) arr = [];
    arr.push(value);
    while (arr.length > maxLen) arr.shift();
    flow.set(key + '_hist', arr);
    let avg = arr.reduce((a, b) => a + b, 0) / arr.length;
    flow.set(key + '_avg', avg);
    return avg;
}

let P_Home =
    Math.round(
        movingAvg(
            'P_Home_ctrl',
            P_Home_authoritative,
            HOME_AVG_N
        )
    );
let P_Grid_ctrl = Math.round(movingAvg('P_Grid_ctrl', P_Grid, GRID_AVG_N));
let P_Batt_ctrl = Math.round(movingAvg('P_Batt_ctrl', P_Batt, BATT_AVG_N));

let I1 = n(flow.get('I1_PV')) + n(flow.get('I1_Grid')) + n(flow.get('I1_Batt'));
let I2 = n(flow.get('I2_PV')) + n(flow.get('I2_Grid')) + n(flow.get('I2_Batt'));
let I3 = n(flow.get('I3_PV')) + n(flow.get('I3_Grid')) + n(flow.get('I3_Batt'));

let todayBuy =
    flow.get('day_price_array');

let todaySell =
    flow.get('day_price_array_injectie');


// ----------------------------------------------------
// Price-data validity
//
// "Current price + price validation" is the
// authoritative owner of price_data_valid.
//
// The EMS additionally checks date/timestamp itself so
// that even a delayed validator cycle around midnight
// cannot allow yesterday's prices.
// ----------------------------------------------------

let storedPriceDate =
    flow.get('day_price_date');

let priceLastSuccessTs =
    Number(
        flow.get('day_price_last_success_ts')
    );

let priceDateValid =
    storedPriceDate ===
    localDateKey(nowDate);

let priceTimestampFresh =
    Number.isFinite(priceLastSuccessTs) &&
    priceLastSuccessTs > 0 &&
    (now - priceLastSuccessTs) <
    26 * 60 * 60 * 1000;

let priceValid =
    flow.get('price_data_valid') === true &&
    validArray(todayBuy, 0) &&
    validArray(todaySell, 0) &&
    priceDateValid &&
    priceTimestampFresh;


// ==================================================
// DST-SAFE CURRENT ELECTRICITY PRICE
// Step 2D-1
// ==================================================

// Keep the original local-clock quarter.
// Other EMS functions still depend on this
// 96-quarter representation.

let q =
    nowDate.getHours() * 4 +
    Math.floor(nowDate.getMinutes() / 15);


// --------------------------------------------------
// Calculate actual price index from elapsed time
// since LOCAL midnight.
// --------------------------------------------------

const EMS_PRICE_QUARTER_MS = 15 * 60 * 1000;

const emsLocalMidnightMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate()
).getTime();

const emsPriceIndex = Math.floor(
    (now - emsLocalMidnightMs) /
    EMS_PRICE_QUARTER_MS
);


// --------------------------------------------------
// Read timestamped prices from Step 2B
// --------------------------------------------------

const emsPriceSlots =
    flow.get("day_price_slots");

const emsPriceSlotsDate =
    flow.get("day_price_slots_date");

const emsCurrentSlot =
    Array.isArray(emsPriceSlots)
        ? emsPriceSlots[emsPriceIndex]
        : null;


// --------------------------------------------------
// Validate current timestamp
// --------------------------------------------------

const emsCurrentSlotValid =

    emsPriceSlotsDate === localDateKey(nowDate) &&

    emsCurrentSlot != null &&

    Number.isFinite(emsCurrentSlot.start_ms) &&

    emsCurrentSlot.start_ms ===
    emsLocalMidnightMs +
    emsPriceIndex * EMS_PRICE_QUARTER_MS &&

    Number.isFinite(emsCurrentSlot.spot_eur_mwh) &&

    Number.isFinite(emsCurrentSlot.afname_c_kwh) &&

    Number.isFinite(emsCurrentSlot.injectie_c_kwh);

// --------------------------------------------------
// Preserve existing price-safety logic
// --------------------------------------------------

// Step 2C remains responsible for determining
// whether price-dependent EMS operation is allowed.
//
// On DST transition days, it currently disables
// price optimisation until the remaining
// 96-quarter dependencies have been migrated.

priceValid =
    priceValid && emsCurrentSlotValid;


// --------------------------------------------------
// Get current electricity prices
// --------------------------------------------------

// ==================================================
// CURRENT ELECTRICITY TARIFFS — TIMESTAMP BASED
// Step 2D-2C.3A
// ==================================================

// Full purchase price including costs and VAT
let buy = (
    priceValid &&
    emsCurrentSlotValid
)
    ? emsCurrentSlot.afname_c_kwh
    : null;


// Injection price
let sell = (
    priceValid &&
    emsCurrentSlotValid
)
    ? emsCurrentSlot.injectie_c_kwh
    : null;

// --------------------------------------------------
// Final validation
// --------------------------------------------------

// Explicitly reject null and invalid prices.
// Never allow Number(null) to become zero.

if (
    !Number.isFinite(buy) ||
    !Number.isFinite(sell)
) {

    priceValid = false;

    buy = null;
    sell = null;
}

let fullAfnamePrice = buy;
let injectiePrice = sell;
let fullAfnameNegative = priceValid && fullAfnamePrice < 0;
let injectieNegative = priceValid && injectiePrice < 0;

/*
 * WINTER EV price charging.
 *
 * This is independent from Solar EV.
 * When the full afname price is below the configured WINTER EV
 * threshold, WINTER charging may provide a guaranteed EV minimum
 * even if Solar EV is also enabled.
 */
// v3.4.2: WINTER cheap-price EV charging (dashboard 'EV price threshold' /
// 'EV charge pwr') REMOVED at the user's request; SMART EV plans by price
// instead. Negative afname price still charges the EV at maximum.
let winterEvPriceActive = false;

let winterEvTargetKw =
    winterEvPriceActive
        ? clamp(
            Math.max(
                EV_MIN_KW,
                n(s.winter_ev_kw, EV_MIN_KW)
            ),
            EV_MIN_KW,
            EV_MAX_KW
        )
        : 0;

flow.set("current_full_afname_price", fullAfnamePrice);
flow.set("current_injectie_price", injectiePrice);
flow.set("current_full_afname_negative", fullAfnameNegative);

// ----------------------------------------------------
// WINTER BATTERY ROLLING PRICE PLANNER
// ----------------------------------------------------

function quarterTimeText(index) {
    let hour = Math.floor(index / 4);
    let minute = (index % 4) * 15;

    return (
        String(hour).padStart(2, '0') +
        ':' +
        String(minute).padStart(2, '0')
    );
}

function localDateKey(d) {
    return (
        d.getFullYear() +
        '-' +
        String(d.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(d.getDate()).padStart(2, '0')
    );
}

function dateAtDayOffset(dayOffset) {
    return new Date(
        nowDate.getFullYear(),
        nowDate.getMonth(),
        nowDate.getDate() + dayOffset,
        12,
        0,
        0,
        0
    );
}

function quarterStartDate(dayOffset, quarter) {
    return new Date(
        nowDate.getFullYear(),
        nowDate.getMonth(),
        nowDate.getDate() + dayOffset,
        Math.floor(quarter / 4),
        (quarter % 4) * 15,
        0,
        0
    );
}

function futureTimeText(item) {
    if (!item) {
        return '--';
    }

    let prefix =
        item.dayOffset === 0
            ? ''
            : item.dayOffset === 1
                ? 'tomorrow '
                : item.dayOffset === -1
                    ? 'yesterday '
                    : (
                        item.dayOffset > 1
                            ? `+${item.dayOffset}d `
                            : `${item.dayOffset}d `
                    );

    return prefix + quarterTimeText(item.quarter);
}

function medianNumber(values) {
    let a =
        Array.isArray(values)
            ? values
                .map(Number)
                .filter(Number.isFinite)
                .sort((x, y) => x - y)
            : [];

    if (!a.length) {
        return null;
    }

    let mid = Math.floor(a.length / 2);

    return a.length % 2
        ? a[mid]
        : (a[mid - 1] + a[mid]) / 2;
}

/*
 * Temporary fallback until enough genuine Home history exists:
 *
 * 22:00-06:00 : 1.0 kWh/hour = 0.25 kWh/quarter
 * 06:00-22:00 : 2.0 kWh/hour = 0.50 kWh/quarter
 */
function fallbackHomeKwhForQuarter(quarter) {
    let hour = Math.floor(quarter / 4);
    let night = hour >= 22 || hour < 6;

    return night ? 0.25 : 0.50;
}

/*
 * Build underlying Home-consumption demand for a date.
 *
 * Genuine learned history wins. Legacy learned values are retained while
 * the genuine sample set is still building. Only the generic fallback is
 * replaced by the day/night profile above.
 */
function buildHomeForecastKwhForDate(targetDate) {
    let targetKey = localDateKey(targetDate);
    let currentKey = localDateKey(nowDate);

    if (targetKey === currentKey) {
        let todayForecast =
            flow.get('ems_home_forecast_kwh_quarters_today');

        let todaySource =
            flow.get('ems_home_forecast_source_quarters_today');

        if (
            Array.isArray(todayForecast) &&
            todayForecast.length >= 96
        ) {
            return Array.from(
                { length: 96 },
                (_, i) => {
                    let value = Number(todayForecast[i]);
                    let source =
                        Array.isArray(todaySource)
                            ? String(todaySource[i] || '')
                            : '';

                    let trusted =
                        source === 'median_history';

                    if (
                        trusted &&
                        Number.isFinite(value) &&
                        value >= 0
                    ) {
                        return value;
                    }

                    return fallbackHomeKwhForQuarter(i);
                }
            );
        }
    }

    let rawProfile = flow.get('ems_learning_profile');
    let profile = null;

    if (
        rawProfile &&
        typeof rawProfile === 'object'
    ) {
        if (
            rawProfile.normal ||
            rawProfile.holiday
        ) {
            let bucket =
                s.ems_learning_holiday === true
                    ? 'holiday'
                    : 'normal';

            profile = rawProfile[bucket] || null;
        }
        else {
            profile = rawProfile;
        }
    }

    let isWeekend =
        targetDate.getDay() === 0 ||
        targetDate.getDay() === 6;

    let sampleKey =
        isWeekend
            ? 'home_weekend_samples'
            : 'home_weekday_samples';

    let result = [];

    for (let i = 0; i < 96; i++) {
        let kwh = fallbackHomeKwhForQuarter(i);

        if (
            profile &&
            typeof profile === 'object'
        ) {
            let samples =
                Array.isArray(profile[sampleKey]) &&
                    Array.isArray(profile[sampleKey][i])
                    ? profile[sampleKey][i]
                    : [];

            let learnedMedian = medianNumber(samples);

            if (
                samples.length >= 4 &&
                learnedMedian !== null &&
                Number.isFinite(
                    Number(learnedMedian)
                ) &&
                Number(learnedMedian) >= 0
            ) {
                /*
                 * Only sufficiently supported genuine historical
                 * measurements may replace the fallback.
                 */
                kwh =
                    Number(
                        learnedMedian
                    );
            }

            /*
             * With fewer than 4 samples, kwh deliberately remains
             * fallbackHomeKwhForQuarter(i).
             */
        }

        result[i] =
            Number.isFinite(Number(kwh)) &&
                Number(kwh) >= 0
                ? Number(kwh)
                : fallbackHomeKwhForQuarter(i);
    }

    return result;
}

let winterBatteryPriceMode =
    s.winter_battery_price_mode === 'RELATIVE'
        ? 'RELATIVE'
        : 'ABSOLUTE';

let winterBatteryThreshold =
    n(s.winter_battery_threshold, 0);

let winterBatteryDelta =
    clamp(
        n(s.winter_battery_delta, 5),
        0,
        20
    );

// ============================================================
// WINTER BATTERY ECONOMICS — OPTION B
// ============================================================
//
// Minimum required saving AFTER battery losses.
//
// Assumed charging efficiency:    93%
// Assumed discharging efficiency: 93%
//
// These assumptions can later be replaced with
// measured SMA battery efficiency.
// ============================================================

const WINTER_ROUND_TRIP_EFFICIENCY = 0.93 * 0.93;

function winterNetSavingC(chargePriceC, laterPriceC) {

    const effectiveChargeCostC =
        Number(chargePriceC) /
        WINTER_ROUND_TRIP_EFFICIENCY;

    return Number(laterPriceC) -
        effectiveChargeCostC;
}

let tomorrowBuy =
    flow.get('day_ahead_price_array');

let tomorrowPriceDate =
    String(
        flow.get(
            'day_ahead_price_date'
        ) || ''
    );

let expectedTomorrowDate =
    localDateKey(
        dateAtDayOffset(1)
    );

let tomorrowPriceValid =
    flow.get(
        'day_ahead_price_available'
    ) === true &&
    validArray(tomorrowBuy, 1) &&
    tomorrowPriceDate ===
    expectedTomorrowDate;

let todayHomeForecastKwh =
    buildHomeForecastKwhForDate(
        dateAtDayOffset(0)
    );

let tomorrowHomeForecastKwh =
    buildHomeForecastKwhForDate(
        dateAtDayOffset(1)
    );

let minutesIntoQuarter =
    (nowDate.getMinutes() % 15) +
    nowDate.getSeconds() / 60;

let currentQuarterFraction =
    clamp(
        (15 - minutesIntoQuarter) / 15,
        0,
        1
    );

/*
 * Rolling horizon = every currently known future price point.
 *
 * Before tomorrow prices are available, this ends at today's 23:45.
 * Once tomorrow prices are available, it automatically extends through
 * tomorrow's 23:45. There is no fixed 24-hour cut-off anymore.
 */
// ============================================================
// WINTER ROLLING HORIZON - DST SAFE
// Step 2D-2B
// ============================================================
//
// Uses timestamped electricity prices.
//
// Supports:
// - Normal days: 96 quarters
// - Summer DST: 92 quarters
// - Winter DST: 100 quarters
//
// Keeps existing HOME consumption forecast logic.
// ============================================================

const WINTER_SLOT_MS = 15 * 60 * 1000;


// ------------------------------------------------------------
// Validate timestamped price slots for one calendar day
// ------------------------------------------------------------

function validatedWinterSlots(dayOffset) {

    const slotKey = dayOffset === 0
        ? "day_price_slots"
        : "day_ahead_price_slots";

    const slots = flow.get(slotKey);

    const storedDate =
        flow.get(slotKey + "_date");

    const expectedDate =
        localDateKey(dateAtDayOffset(dayOffset));

    const midnight = new Date(
        nowDate.getFullYear(),
        nowDate.getMonth(),
        nowDate.getDate() + dayOffset
    );

    const nextMidnight = new Date(midnight);

    nextMidnight.setDate(
        nextMidnight.getDate() + 1
    );

    const expectedCount =
        (nextMidnight.getTime() - midnight.getTime()) /
        WINTER_SLOT_MS;


    // Reject incorrect date, length or missing data.

    if (
        storedDate !== expectedDate ||
        !Array.isArray(slots) ||
        ![92, 96, 100].includes(expectedCount) ||
        slots.length !== expectedCount
    ) {
        return null;
    }


    // Verify every quarter is consecutive
    // and contains a valid full afname tariff.

    for (let i = 0; i < slots.length; i++) {

        const slot = slots[i];

        if (
            !slot ||
            slot.start_ms !==
            midnight.getTime() + i * WINTER_SLOT_MS ||
            typeof slot.afname_c_kwh !== "number" ||
            !Number.isFinite(slot.afname_c_kwh)
        ) {
            return null;
        }
    }

    return slots;
}


// ------------------------------------------------------------
// Retrieve validated prices
// ------------------------------------------------------------

const winterTodaySlots =
    validatedWinterSlots(0);

const winterTomorrowSlots =
    validatedWinterSlots(1);


// ------------------------------------------------------------
// Build rolling future price horizon
// ------------------------------------------------------------

let futureQuarters = [];


// ------------------------------------------------------------
// TODAY
// ------------------------------------------------------------

if (priceValid && winterTodaySlots) {

    // Find the actual quarter using its UTC timestamp.

    const startIndex =
        winterTodaySlots.findIndex(slot =>

            now >= slot.start_ms &&

            now < slot.start_ms + WINTER_SLOT_MS
        );


    if (startIndex >= 0) {

        for (
            let i = startIndex;
            i < winterTodaySlots.length;
            i++
        ) {

            const slot = winterTodaySlots[i];

            // Convert timestamp to local Belgian time.
            // This correctly handles repeated DST hours.

            const local =
                new Date(slot.start_ms);

            const localQuarter =
                local.getHours() * 4 +
                Math.floor(local.getMinutes() / 15);


            // Use existing learned HOME demand.

            let homeKwh = n(

                todayHomeForecastKwh[localQuarter],

                fallbackHomeKwhForQuarter(localQuarter)
            );


            // Only count the remaining part
            // of the current quarter.

            if (i === startIndex) {

                homeKwh *= clamp(

                    (
                        slot.start_ms +
                        WINTER_SLOT_MS -
                        now
                    ) / WINTER_SLOT_MS,

                    0,
                    1
                );
            }


            futureQuarters.push({

                dayOffset: 0,

                quarter: localQuarter,

                start_ms: slot.start_ms,

                price: slot.afname_c_kwh,

                homeKwh: Math.max(0, homeKwh)

            });
        }
    }
}


// ------------------------------------------------------------
// TOMORROW
// ------------------------------------------------------------
//
// Only extend the horizon when:
// - Today's price horizon is valid.
// - Tomorrow's prices are available.
// - Tomorrow's timestamped data is complete.
//
// Never substitute stale or unvalidated prices.
// ------------------------------------------------------------

if (

    futureQuarters.length > 0 &&

    flow.get("day_ahead_price_available") === true &&

    winterTomorrowSlots

) {

    for (const slot of winterTomorrowSlots) {

        const local =
            new Date(slot.start_ms);

        const localQuarter =
            local.getHours() * 4 +
            Math.floor(local.getMinutes() / 15);


        // Use existing learned HOME demand.

        const homeKwh = n(

            tomorrowHomeForecastKwh[localQuarter],

            fallbackHomeKwhForQuarter(localQuarter)
        );


        futureQuarters.push({

            dayOffset: 1,

            quarter: localQuarter,

            start_ms: slot.start_ms,

            price: slot.afname_c_kwh,

            homeKwh: Math.max(0, homeKwh)

        });
    }
}
let currentFuture =
    futureQuarters.length
        ? futureQuarters[0]
        : null;

let horizonEnd =
    futureQuarters.length
        ? futureQuarters[futureQuarters.length - 1]
        : null;

let highestFuture = null;

for (let i = 1; i < futureQuarters.length; i++) {
    let item = futureQuarters[i];

    if (
        !highestFuture ||
        Number(item.price) >
        Number(highestFuture.price)
    ) {
        highestFuture = item;
    }
}

function findNextLowerPrice(currentPrice, startIndex = 1) {
    for (
        let i = startIndex;
        i < futureQuarters.length;
        i++
    ) {
        let item = futureQuarters[i];

        if (
            Number(item.price) <
            Number(currentPrice) -
            WINTER_PRICE_COMPARE_EPS
        ) {
            return {
                index: i,
                item
            };
        }
    }

    return null;
}

function sumDemand(fromIndex, toExclusive, predicate = null) {
    let total = 0;

    for (
        let i = fromIndex;
        i < toExclusive &&
        i < futureQuarters.length;
        i++
    ) {
        let item = futureQuarters[i];

        if (
            predicate &&
            !predicate(item, i)
        ) {
            continue;
        }

        total +=
            Math.max(
                0,
                n(
                    item.homeKwh,
                    fallbackHomeKwhForQuarter(
                        item.quarter
                    )
                )
            );
    }

    return total;
}

let currentStoredKwh =
    BATTERY_CAPACITY_KWH *
    clamp(SOC, 0, 100) /
    100;

let reserveKwh =
    BATTERY_CAPACITY_KWH *
    WINTER_RESERVE_SOC /
    100;

let usableCapacityKwh =
    Math.max(
        0,
        BATTERY_CAPACITY_KWH -
        reserveKwh
    );

let currentUsableStoredKwh =
    Math.max(
        0,
        currentStoredKwh -
        reserveKwh
    );

let nextLower =
    currentFuture
        ? findNextLowerPrice(
            currentFuture.price,
            1
        )
        : null;

let segmentEndIndex =
    nextLower
        ? nextLower.index
        : futureQuarters.length;

/*
 * Demand whose value is clearly higher than NOW.
 *
 * RELATIVE mode uses the user-defined delta.
 * ABSOLUTE mode uses only a tiny epsilon because the user's absolute
 * threshold already decides whether buying now is acceptable.
 */
function isProtectedFutureDemand(item) {
    if (!currentFuture) {
        return false;
    }

    let minimumSpread =
        winterBatteryPriceMode === 'RELATIVE'
            ? winterBatteryDelta
            : WINTER_ABSOLUTE_HOLD_SPREAD_C;

    return (
        Number(item.price) >=
        Number(currentFuture.price) +
        minimumSpread
    );
}

let protectedDemandKwh =
    currentFuture
        ? sumDemand(
            1,
            segmentEndIndex,
            item => isProtectedFutureDemand(item)
        )
        : 0;

protectedDemandKwh =
    Math.min(
        usableCapacityKwh,
        protectedDemandKwh
    );

let currentChargeEligible = false;
let chargeTargetUsableKwh = 0;

if (currentFuture) {
    if (
        winterBatteryPriceMode === 'ABSOLUTE'
    ) {
        currentChargeEligible =
            Number(currentFuture.price) <=
            winterBatteryThreshold;

        if (currentChargeEligible) {
            /*
             * In ABSOLUTE mode, when NOW is cheap enough, buy enough energy
             * to carry Home demand until the next genuinely cheaper price.
             * If NOW is the lowest known price, the target naturally extends
             * to the end of the known horizon and is capped by battery capacity.
             */
            chargeTargetUsableKwh =
                Math.min(
                    usableCapacityKwh,
                    sumDemand(
                        1,
                        segmentEndIndex
                    )
                );
        }
    }
    else {
        /*
         * RELATIVE mode no longer compares against a fixed night reference.
         * NOW is worth charging when it is cheaper by at least the configured
         * delta than future Home demand before the next cheaper opportunity.
         */
        // ============================================================
        // RELATIVE WINTER CHARGING — NET SAVINGS
        // ============================================================
        //
        // Charge only for future demand where expected
        // savings AFTER battery losses exceed the
        // configured Delta vs Future.
        //
        // This applies to grid charging in RELATIVE mode.
        // ============================================================

        chargeTargetUsableKwh =
            Math.min(
                usableCapacityKwh,
                sumDemand(
                    1,
                    segmentEndIndex,
                    item =>
                        winterNetSavingC(
                            currentFuture.price,
                            item.price
                        ) >= winterBatteryDelta
                )
            );

        currentChargeEligible =
            chargeTargetUsableKwh >
            WINTER_MIN_ENERGY_DEFICIT_KWH;
    }
}

let targetStoredKwh =
    Math.min(
        BATTERY_CAPACITY_KWH,
        reserveKwh +
        chargeTargetUsableKwh
    );

let chargeDeficitKwh =
    Math.max(
        0,
        targetStoredKwh -
        currentStoredKwh
    );

let chargeNow =
    currentChargeEligible &&
    chargeDeficitKwh >
    WINTER_MIN_ENERGY_DEFICIT_KWH;

let chargePowerW = 0;

if (chargeNow) {
    let remainingHours =
        Math.max(
            1 / 60,
            currentQuarterFraction *
            0.25
        );

    let desiredPowerW =
        Math.ceil(
            (
                chargeDeficitKwh /
                remainingHours *
                1000
            ) /
            100
        ) *
        100;

    chargePowerW =
        clamp(
            desiredPowerW,
            500,
            Math.min(
                BATTERY_MAX_CHARGE_W,
                batteryChargeLimitBySoc(SOC)
            )
        );

    if (chargePowerW < 500) {
        chargeNow = false;
        chargePowerW = 0;
    }
}

/*
 * HOLD logic.
 *
 * The battery is held only when using it for the current Home load would
 * eat into energy that should be reserved for more expensive quarters
 * before the next cheaper charging opportunity.
 *
 * If there is energy above that protected amount, AUTO is allowed so the
 * surplus battery energy may still be used now.
 */
let currentDemandKwh =
    currentFuture
        ? Math.max(
            0,
            n(currentFuture.homeKwh, 0)
        )
        : 0;

let holdNow =
    !chargeNow &&
    protectedDemandKwh >
    WINTER_MIN_ENERGY_DEFICIT_KWH &&
    currentUsableStoredKwh <=
    protectedDemandKwh +
    currentDemandKwh +
    WINTER_MIN_ENERGY_DEFICIT_KWH;

let winterBatteryPlan = {
    active: s.ems_mode === 'WINTER',

    mode: winterBatteryPriceMode,
    threshold: winterBatteryThreshold,
    delta: winterBatteryDelta,

    horizonQuarters: futureQuarters.length,
    horizonEndText: futureTimeText(horizonEnd),

    highestFuturePrice:
        highestFuture
            ? Number(highestFuture.price)
            : null,

    highestFutureTime:
        futureTimeText(highestFuture),

    nextLowerPrice:
        nextLower
            ? Number(nextLower.item.price)
            : null,

    nextLowerTime:
        futureTimeText(
            nextLower
                ? nextLower.item
                : null
        ),

    reserveSoc: WINTER_RESERVE_SOC,
    reserveKwh:
        Math.round(reserveKwh * 1000) / 1000,

    currentStoredKwh:
        Math.round(currentStoredKwh * 1000) / 1000,

    currentUsableStoredKwh:
        Math.round(currentUsableStoredKwh * 1000) / 1000,

    currentEligible: currentChargeEligible,
    currentSelected: currentChargeEligible,

    protectedDemandKwh:
        Math.round(protectedDemandKwh * 1000) / 1000,

    chargeTargetUsableKwh:
        Math.round(chargeTargetUsableKwh * 1000) / 1000,

    targetStoredKwh:
        Math.round(targetStoredKwh * 1000) / 1000,

    requiredKwh:
        Math.round(chargeDeficitKwh * 1000) / 1000,

    deficitKwh:
        Math.round(chargeDeficitKwh * 1000) / 1000,

    chargeNow,
    chargePowerW,
    holdNow,

    postponed:
        !chargeNow &&
        (
            holdNow ||
            !!nextLower
        ),

    status: 'WINTER battery logic inactive'
};

if (s.ems_mode === 'WINTER') {
    if (!priceValid) {
        winterBatteryPlan.status =
            'Not charging — price data invalid';
    }
    else if (!currentFuture) {
        winterBatteryPlan.status =
            'Not charging — no future price horizon available';
    }
    else if (fullAfnameNegative) {
        /*
         * Final status is overwritten later by the higher-priority negative
         * price battery-control branch.
         */
        winterBatteryPlan.status =
            'Negative price — higher-priority charging rule active';
    }
    else if (chargeNow) {
        if (nextLower) {
            winterBatteryPlan.status =
                `Charging now — ${chargeDeficitKwh.toFixed(2)} kWh needed before cheaper ${futureTimeText(nextLower.item)}`;
        }
        else if (
            winterBatteryPriceMode === 'RELATIVE'
        ) {
            winterBatteryPlan.status =
                `Charging now — current price is at least ${winterBatteryDelta.toFixed(1)} c/kWh below protected future demand`;
        }
        else {
            winterBatteryPlan.status =
                `Charging now — current price is within absolute threshold and no cheaper known price remains`;
        }
    }
    else if (holdNow) {
        let untilText =
            nextLower
                ? futureTimeText(nextLower.item)
                : winterBatteryPlan.horizonEndText;

        winterBatteryPlan.status =
            `Holding battery — preserve ${protectedDemandKwh.toFixed(2)} kWh for higher-price demand before ${untilText}`;
    }
    else if (
        currentChargeEligible &&
        chargeDeficitKwh <=
        WINTER_MIN_ENERGY_DEFICIT_KWH
    ) {
        winterBatteryPlan.status =
            'No grid charge — stored battery energy already covers the valuable future demand';
    }
    else if (
        winterBatteryPriceMode === 'ABSOLUTE'
    ) {
        winterBatteryPlan.status =
            Number(currentFuture.price) >
                winterBatteryThreshold
                ? `Not charging — ${Number(currentFuture.price).toFixed(2)} c/kWh above absolute threshold`
                : 'Not charging — no additional battery energy required';
    }
    else {
        // ============================================================
        // NET ECONOMIC ADVANTAGE DIAGNOSTIC
        // ============================================================

        let peakNetSavingC =
            highestFuture
                ? winterNetSavingC(
                    currentFuture.price,
                    highestFuture.price
                )
                : 0;

        winterBatteryPlan.status =
            peakNetSavingC >= winterBatteryDelta
                ? 'Not charging — no additional eligible demand before the next cheaper charging opportunity'
                : `Not charging — net future advantage ${Math.max(0, peakNetSavingC).toFixed(2)} c/kWh below required ${winterBatteryDelta.toFixed(2)} c/kWh after battery losses`;
    }
}

flow.set(
    'winter_battery_plan',
    winterBatteryPlan
);

// ----------------------------------------------------
// PV forecast used by the EMS
//
// Forecast-based battery planning uses ONLY the
// derived/exportable PV forecast:
//
// corrected PV forecast
// - forecast Home consumption
//
// Do not fall back to the raw Forecast.Solar array,
// because raw PV is not the same as battery-available
// PV surplus.
// ----------------------------------------------------

let pvForecast =
    flow.get(
        'ems_exportable_pv_forecast_quarters_today'
    ) || [];


// ----------------------------------------------------
// Validate RAW Forecast.Solar source
// ----------------------------------------------------

let pvForecastDate =
    String(
        flow.get('forecast_pv_date') || ''
    );

let pvForecastLastSuccessTs =
    Number(
        flow.get(
            'forecast_pv_last_success_ts'
        )
    );

let pvForecastSourceValid =
    flow.get('forecast_pv_valid') === true;

let pvForecastDateValid =
    pvForecastDate ===
    localDateKey(nowDate);

let pvForecastFresh =
    Number.isFinite(
        pvForecastLastSuccessTs
    ) &&
    pvForecastLastSuccessTs > 0 &&
    (
        now -
        pvForecastLastSuccessTs
    ) < 3 * 60 * 60 * 1000;


// ----------------------------------------------------
// Validate DERIVED/exportable forecast
// ----------------------------------------------------

let derivedPvForecastValid =
    flow.get(
        'ems_pv_forecast_derived_valid'
    ) === true;

let derivedPvForecastDate =
    String(
        flow.get(
            'ems_pv_forecast_derived_date'
        ) || ''
    );

let derivedPvForecastTs =
    Number(
        flow.get(
            'ems_pv_forecast_derived_ts'
        )
    );

let derivedPvForecastDateValid =
    derivedPvForecastDate ===
    localDateKey(nowDate);

// Derived forecast is rebuilt from the quarter
// learning pipeline. It should normally refresh every
// completed 15-minute quarter.
//
// Allow 45 minutes so one missed quarter does not
// immediately disable forecast planning.
let derivedPvForecastFresh =
    Number.isFinite(
        derivedPvForecastTs
    ) &&
    derivedPvForecastTs > 0 &&
    (
        now -
        derivedPvForecastTs
    ) < 45 * 60 * 1000;

let pvForecastArrayValid =
    Array.isArray(pvForecast) &&
    pvForecast.length >= 96;


// ----------------------------------------------------
// FINAL forecast validity
// ----------------------------------------------------

let pvForecastValid =
    pvForecastSourceValid &&
    pvForecastDateValid &&
    pvForecastFresh &&
    derivedPvForecastValid &&
    derivedPvForecastDateValid &&
    derivedPvForecastFresh &&
    pvForecastArrayValid;

// Diagnostics
flow.set(
    'forecast_pv_ems_valid',
    pvForecastValid
);

flow.set(
    'forecast_pv_ems_invalid_reason',
    !pvForecastSourceValid
        ? 'PV forecast source invalid'
        : !pvForecastDateValid
            ? (
                'PV forecast belongs to ' +
                String(pvForecastDate || 'unknown') +
                ', today is ' +
                localDateKey(nowDate)
            )
            : !pvForecastFresh
                ? 'PV forecast older than 3 hours'
                : !pvForecastArrayValid
                    ? 'PV forecast array invalid'
                    : ''
);

let safety = false;
let reason = [];
let evKwReq = 0;

let prevSolarKw = n(flow.get('ems_solar_target_kw'), n(s.solar_kw, 10));

let exportW = Math.max(0, -P_Grid_ctrl);
let batteryChargingW = Math.max(0, -P_Batt_ctrl);
let batteryDischargingW = Math.max(0, P_Batt_ctrl);

/*
 * Solar EV availability
 *
 * Calculate Solar-only EV power directly from physical production:
 *
 *     PV - home consumption + permitted grid margin
 *
 * Do not derive this from actual EV power, current battery power or
 * current grid response. Those measurements react at different speeds
 * and otherwise create an unstable feedback loop.
 *
 * Home consumption already excludes EV consumption.
 */
let rawSolarForEvW = 0;

if (!homeBatteryDataStale) {
    rawSolarForEvW = Math.max(
        0,
        P_PV - P_Home + GRID_TARGET_W
    );
}

/*
 * Smooth the physical surplus separately.
 *
 * Five samples at a five-second EMS interval gives approximately
 * 25 seconds of smoothing.
 */
let availableSolarForEV = Math.round(
    movingAvg(
        'EV_physical_solar_available',
        rawSolarForEvW,
        5
    )
);

/*
 * Actual import is retained only as a safety correction.
 *
 * Battery charging is excluded here because the battery command can
 * be reduced or stopped to release that power for the EV.
 */
let solarEvEffectiveGridImportW = Math.max(
    0,
    P_Grid_ctrl - batteryChargingW
);

function allowTemporaryGridImport(
    key,
    importOverrideW = null
) {
    /*
     * For normal logic, use measured grid import.
     *
     * Solar-only EV logic may supply an adjusted import value that
     * removes battery-charging power which is about to be released.
     */
    let importW =
        importOverrideW === null
            ? Math.max(0, P_Grid_ctrl)
            : Math.max(0, Number(importOverrideW) || 0);

    let start = n(flow.get(key), 0);

    if (importW <= 0) {
        flow.set(key, 0);
        return true;
    }

    if (!start) {
        start = now;
        flow.set(key, start);
    }

    let age = now - start;

    if (importW <= SOLAR_IMPORT_SMALL_W) {
        return age <= SOLAR_IMPORT_SMALL_TIME_MS;
    }

    if (importW <= SOLAR_IMPORT_LARGE_W) {
        return age <= SOLAR_IMPORT_LARGE_TIME_MS;
    }

    return false;
}

if (connected && !s.ev_enabled) {
    evKwReq = 0;
    flow.set('ems_ev_kw_target', 0);
    flow.set('ems_ev_a_target', 0);
}

if (!connected || !s.ev_enabled) {
    evKwReq = 0;
}

// -------------------------
// Forecast-based planning
// -------------------------
let forecastActive =
    s.ems_mode === 'SUMMER' &&
    s.forecast_based === true &&
    priceValid &&
    pvForecastValid;

let forecastPlan = {
    active: forecastActive,
    valid: pvForecastValid,

    // Existing local-clock quarter
    q,

    // Actual chronological quarter
    physicalQuarter: emsPriceIndex,

    chargeNow: false,
    holdNow: false,
    chargePowerW: 0,
    requiredKwh: 0,
    selectedQuarters: [],
    currentSelected: false,
    note: ''
};

if (forecastActive) {
    let socKwh = BATTERY_CAPACITY_KWH * clamp(SOC, 0, 100) / 100;

    let battNeedKwh = Math.max(0, BATTERY_CAPACITY_KWH - socKwh);
    let evNeedKwh = s.forecast_ev_enabled ? clamp(n(s.forecast_ev_kwh, 10), 10, 80) : 0;
    let totalNeedKwh = battNeedKwh + evNeedKwh;

    forecastPlan.requiredKwh = totalNeedKwh;

    // ============================================================
    // SUMMER FORECAST — DST-SAFE CANDIDATE SELECTION
    // Step 2D-2C.3C
    // ============================================================
    //
    // Electricity prices:
    //   92 / 96 / 100 physical quarter-hours.
    //
    // PV forecasts:
    //   96 local-clock quarter-hours.
    //
    // Each physical price slot is matched to the corresponding
    // local-clock PV forecast quarter.
    //
    // This handles:
    //   - Normal days
    //   - Missing hour in March
    //   - Repeated hour in October
    // ============================================================

    let candidates = [];

    for (
        let i = emsPriceIndex;
        i < emsPriceSlots.length;
        i++
    ) {

        // --------------------------------------------
        // 1. Read the physical electricity-price slot
        // --------------------------------------------

        const priceSlot = emsPriceSlots[i];

        if (
            !priceSlot ||

            priceSlot.start_ms !==
            emsLocalMidnightMs +
            i * EMS_PRICE_QUARTER_MS ||

            !Number.isFinite(
                priceSlot.injectie_c_kwh
            )
        ) {
            continue;
        }


        // --------------------------------------------
        // 2. Convert timestamp to local-clock quarter
        // --------------------------------------------

        const localSlotTime =
            new Date(priceSlot.start_ms);

        const pvQuarter =
            localSlotTime.getHours() * 4 +
            Math.floor(
                localSlotTime.getMinutes() / 15
            );


        // --------------------------------------------
        // 3. Validate corresponding PV forecast
        // --------------------------------------------

        if (
            pvQuarter < 0 ||
            pvQuarter >= pvForecast.length
        ) {
            continue;
        }

        const pvValue =
            pvForecast[pvQuarter];

        if (
            typeof pvValue !== "number" ||
            !Number.isFinite(pvValue)
        ) {
            continue;
        }


        // --------------------------------------------
        // 4. Calculate available PV energy
        // --------------------------------------------

        const pvW =
            Math.max(0, pvValue);

        // Average W during 15 minutes -> kWh
        const pvKwh =
            pvW / 4000;


        // --------------------------------------------
        // 5. Apply existing eligibility thresholds
        // --------------------------------------------

        if (pvKwh <= 0.05) {
            continue;
        }

        if (pvW < FORECAST_MIN_CHARGE_W) {
            continue;
        }


        // --------------------------------------------
        // 6. Read injection tariff from timestamped slot
        // --------------------------------------------

        const sellPrice =
            priceSlot.injectie_c_kwh;


        // --------------------------------------------
        // 7. Add candidate
        // --------------------------------------------

        candidates.push({

            // Physical chronological quarter
            i,

            // Corresponding local-clock forecast quarter
            pvQuarter,

            // Actual timestamp
            start_ms:
                priceSlot.start_ms,

            pvW,

            pvKwh,

            sellPrice,

            score:
                sellPrice

        });

    }


    // --------------------------------------------
    // 8. Rank by lowest injection price
    // --------------------------------------------

    candidates.sort(
        (a, b) => a.score - b.score
    );

    let picked = [];
    let energyPicked = 0;

    for (let c of candidates) {
        if (energyPicked >= totalNeedKwh) break;
        picked.push(c.i);
        energyPicked += Math.min(c.pvKwh, BATTERY_MAX_CHARGE_W / 1000 / 4);
    }

    forecastPlan.selectedQuarters = picked;
    forecastPlan.currentSelected = picked.includes(emsPriceIndex);

    let currentForecastCandidate =
        candidates.find(
            c => c.i === emsPriceIndex
        ) || null;

    if (totalNeedKwh <= 0.1) {
        forecastPlan.holdNow = true;
        forecastPlan.note = 'Forecast: battery already full enough';
    }

    else if (forecastPlan.currentSelected) {

        let forecastAvailableW =
            currentForecastCandidate
                ? Math.max(
                    0,
                    n(
                        currentForecastCandidate.pvW,
                        0
                    )
                )
                : 0;

        let allowedChargeW =
            Math.min(
                forecastAvailableW,
                batteryChargeLimitBySoc(SOC),
                BATTERY_MAX_CHARGE_W
            );

        // Keep commands in clean 100 W steps.
        allowedChargeW =
            Math.floor(
                allowedChargeW / 100
            ) * 100;

        if (
            allowedChargeW >=
            FORECAST_MIN_CHARGE_W
        ) {
            forecastPlan.chargeNow = true;
            forecastPlan.chargePowerW =
                allowedChargeW;

            forecastPlan.note =
                `Forecast: selected PV quarter, ` +
                `${allowedChargeW}W available for battery`;
        }
        else {
            forecastPlan.holdNow = true;
            forecastPlan.chargePowerW = 0;

            forecastPlan.note =
                'Forecast: selected quarter but insufficient PV available';
        }
    }
    else {
        forecastPlan.holdNow = true;
        forecastPlan.note = 'Forecast: preserving capacity for better charge window';
    }

    flow.set('forecast_charge_plan', forecastPlan);
    flow.set('forecast_charge_selected_quarters', picked);
    flow.set('forecast_charge_required_kwh', totalNeedKwh);
} else {
    flow.set('forecast_charge_plan', forecastPlan);
}

let successStart = n(flow.get('EV_success_timer_start'), 0);
if (connected && s.ev_enabled && Actual_P_EV > EV_SUCCESS_W) {
    if (!successStart) flow.set('EV_success_timer_start', now);
    else if (now - successStart > EV_SUCCESS_DURATION_MS) {
        flow.set('EV_solar_charge_success_today', true);
        flow.set('EV_solar_charge_success_day', todayKey);
    }
} else {
    flow.set('EV_success_timer_start', 0);
}

let evSuccessToday = flow.get('EV_solar_charge_success_today') === true;

let probeActive = flow.get('solar_probe_active') === true;
let probeStart = n(flow.get('solar_probe_start_ms'), 0);
let probeLast = n(flow.get('solar_probe_last_ms'), 0);
let probeAge = probeActive ? now - probeStart : 0;

let probeAllowed =
    priceValid &&
    !fullAfnameNegative &&
    s.solar_mode === 'AUTO' &&
    evAvailableForCharging &&
    s.ev_solar &&
    !evSuccessToday;

if (!probeAllowed) {
    probeActive = false;
    flow.set('solar_probe_active', false);
}

if (!probeActive && probeAllowed && (forceSolarProbeNow || (now - probeLast > SOLAR_PROBE_INTERVAL_MS))) {
    probeActive = true;
    probeStart = now;
    probeAge = 0;
    flow.set('solar_probe_active', true);
    flow.set('solar_probe_start_ms', probeStart);
    flow.set('solar_probe_last_ms', now);
}

let probeInWarmup = probeActive && probeAge < SOLAR_PROBE_DURATION_MS;
let probeReady = probeActive && probeAge >= SOLAR_PROBE_DURATION_MS;

if (probeReady) {
    flow.set('solar_probe_active', false);
    probeActive = false;
}

let manualActive =
    evAvailableForCharging &&
    s.ev_manual === true;

let manualKw =
    manualActive
        ? n(s.ev_manual_kw, EV_MIN_KW)
        : 0;

if (manualKw > 0 && manualKw < EV_MIN_KW) {
    manualKw = EV_MIN_KW;
}

manualKw = clamp(
    manualKw,
    0,
    EV_MAX_KW
);

let schedulerActive = false; // v3.4.4: Timer EV removed

// Store one single source of truth for diagnostics/dashboard.
s.ev_timer_schedule_active = schedulerActive;
flow.set('EV_timer_scheduler_active', schedulerActive);

// v3.4.4: Timer EV removed.
let timerKw = 0;

// v3.4.4 PRIJS-laden: the EV planner v2 decides per quarter (price of the
// current quarter <= threshold). Charge at maximum power until the car stops;
// the L1 / overcurrent limits below still apply. Manual EV and SMART EV win.
const priceEvActive = evAvailableForCharging && s.ev_price === true && !manualActive && s.ev_smart !== true;
let priceKw = 0;
let priceEvInfo = null;
if (priceEvActive) {
    const pp = flow.get('ev_smart_plan_v1');
    const ppFresh = !!(pp && pp.version === 1 && Number.isFinite(pp.updatedTs) &&
        now >= pp.updatedTs && now - pp.updatedTs <= 60000);
    const pr = ppFresh && pp.price && typeof pp.price === 'object' ? pp.price : null;
    // v4.13 SMART · prijs: power per planned quarter from the planner (peak budget), default max
    if (pr && pr.active === true && pr.chargeNow === true) priceKw = clamp(Number(pr.chargeKw) || EV_MAX_KW, EV_MIN_KW, EV_MAX_KW);
    priceEvInfo = {
        planFresh: ppFresh, state: pr ? String(pr.state || '') : 'NO_PLAN',
        priceNowC: pr ? pr.priceNowC ?? null : null, thresholdC: pr ? pr.thresholdC ?? null : null,
        kw: priceKw
    };
    reason.push(priceKw > 0
        ? 'PRICE EV: ' + priceEvInfo.priceNowC + ' <= ' + priceEvInfo.thresholdC + ' c/kWh -> charging'
        : 'PRICE EV: not charging (' + priceEvInfo.state + ')');
}
flow.set('ev_price_engine_v1', { ts: now, active: priceEvActive, info: priceEvInfo });

let hasManualOrTimer = manualKw > 0 || timerKw > 0 || priceKw > 0;

/*
 * Solar EV target ramp limits
 *
 * Prevent delayed grid, Alfen and battery responses from causing large
 * target changes every five seconds.
 */
const SOLAR_EV_RAMP_UP_KW_PER_CYCLE = 0.5;
const SOLAR_EV_RAMP_DOWN_KW_PER_CYCLE = 1.0;

function limitSolarEvTargetChange(requestedKw, previousKw) {
    requestedKw = clamp(
        Number(requestedKw) || 0,
        0,
        EV_MAX_KW
    );

    previousKw = clamp(
        Number(previousKw) || 0,
        0,
        EV_MAX_KW
    );

    if (previousKw <= 0) {
        return requestedKw;
    }

    if (requestedKw > previousKw) {
        return Math.min(
            requestedKw,
            previousKw + SOLAR_EV_RAMP_UP_KW_PER_CYCLE
        );
    }

    return Math.max(
        requestedKw,
        previousKw - SOLAR_EV_RAMP_DOWN_KW_PER_CYCLE
    );
}


/*
 * Battery assistance is deliberately restricted to Manual EV.
 *
 * Solar-only EV charging must never receive battery support.
 *
 * If Manual and Solar are both enabled:
 * - the battery may support the Manual minimum;
 * - anything above Manual must come from solar.
 */
let batteryEvSupportActive =
    s.battery_ev_support_enabled === true &&
    manualActive &&
    manualKw > 0 &&
    SOC > BATTERY_EV_SUPPORT_MIN_SOC &&
    !fullAfnameNegative;

// v3.4.1 SMART EV: charge in the quarters chosen by 'SMART EV planner'
// (target SoC by the chosen hour). Manual EV always wins. Missing/stale plan:
// charge (the car must be ready); the existing L1 / overcurrent limits below
// still apply. Solar, Timer and WINTER cheap-price charging are not used.
const smartEvActive = evAvailableForCharging && s.ev_smart === true && !manualActive;
let smartEvInfo = null;
// v4.12.0: SMART EV also charges from PV surplus between (and on top of) the planned quarters
// (setting ev_smart_pv, default on). Same start/keep thresholds and grid-import correction as Solar EV.
let smartPvActive = false, smartPlanFresh = false, smartPlanCharge = false;
if (smartEvActive) {
    const sp = flow.get('ev_smart_plan_v1');
    const spFresh = !!(sp && sp.version === 1 && Number.isFinite(sp.updatedTs) &&
        now >= sp.updatedTs && now - sp.updatedTs <= 60000);
    let kw = 0;
    if (!spFresh) {
        kw = EV_MAX_KW;
        reason.push('SMART EV: no fresh plan -> charging (safe default)');
    } else if (sp.chargeNow === true) {
        kw = clamp(Number(sp.chargeKw) || EV_MAX_KW, EV_MIN_KW, EV_MAX_KW);
        reason.push('SMART EV: planned quarter (' + String(sp.state || '') + ')');
    } else {
        reason.push('SMART EV: waiting (' + String(sp.state || '') + ')');
    }
    smartPlanFresh = spFresh; smartPlanCharge = spFresh && sp.chargeNow === true;
    if (spFresh && s.ev_smart_pv !== false && !homeBatteryDataStale && !fullAfnameNegative) {
        const sPvKw = availableSolarForEV / 1000;
        const prevKw = n(flow.get('ems_ev_kw_target'), 0);
        const pvRunning = prevKw >= EV_MIN_KW || Actual_P_EV > 1000;
        const pvStart = EV_PH === 1 ? 1.6 : 4.6, pvKeep = EV_PH === 1 ? 1.2 : 3.8;
        if ((!pvRunning && sPvKw >= pvStart) || (pvRunning && sPvKw >= pvKeep)) {
            const pvKw = clamp(sPvKw, EV_MIN_KW, EV_MAX_KW);
            if (pvKw > kw) {
                kw = pvKw; smartPvActive = !smartPlanCharge;
                reason.push('SMART EV: PV surplus ' + sPvKw.toFixed(1) + ' kW (' + EV_PH + ' phase)');
            }
        }
    }
    if (fullAfnameNegative) kw = EV_MAX_KW; // paid to consume
    evKwReq = kw;
    smartEvInfo = { planFresh: spFresh, state: spFresh ? sp.state : 'NO_PLAN', kw };
}
flow.set('ev_smart_engine_v1', { ts: now, active: smartEvActive, info: smartEvInfo });

if (evAvailableForCharging && !smartEvActive) {
    evKwReq = Math.max(evKwReq, manualKw, timerKw, priceKw);

    if (s.ev_solar) {
        /*
         * Manual/Timer remains the guaranteed minimum.
         * Solar power may raise the target above that minimum.
         */
        let fixedMinimumKw = Math.max(
            manualKw,
            timerKw,
            priceKw
        );

        let physicalSolarKw =
            availableSolarForEV / 1000;

        let previousSolarTargetKw =
            n(flow.get('ems_ev_kw_target'), 0);

        /*
         * Solar-only start hysteresis:
         *
         * Require slightly more than the technical minimum before starting.
         * Once running, allow operation down to a slightly lower level.
         */
        // v4.12.0: on 1 phase the EV runs from 1.4 kW (start 1.6, keep 1.2)
        const SOLAR_EV_START_KW = EV_PH === 1 ? 1.6 : 4.6;
        const SOLAR_EV_KEEP_RUNNING_KW = EV_PH === 1 ? 1.2 : 3.8;

        let solarCandidateKw = 0;

        if (hasManualOrTimer) {
            /*
             * Manual/Timer guarantees the minimum.
             * Solar may add power above it.
             */
            if (physicalSolarKw >= EV_MIN_KW) {
                solarCandidateKw = Math.max(
                    fixedMinimumKw,
                    physicalSolarKw
                );
            }
            else {
                solarCandidateKw = fixedMinimumKw;
            }
        }
        else {
            /*
             * Solar-only mode.
             */
            let currentlyRunning =
                previousSolarTargetKw >= EV_MIN_KW ||
                Actual_P_EV > 1000;

            if (
                !currentlyRunning &&
                physicalSolarKw >= SOLAR_EV_START_KW
            ) {
                solarCandidateKw = Math.max(
                    EV_MIN_KW,
                    physicalSolarKw
                );

                reason.push(
                    `Solar EV started: physical surplus ` +
                    `${physicalSolarKw.toFixed(1)}kW`
                );
            }
            else if (
                currentlyRunning &&
                physicalSolarKw >= SOLAR_EV_KEEP_RUNNING_KW
            ) {
                /*
                 * An EV cannot practically receive less than EV_MIN_KW.
                 */
                solarCandidateKw = Math.max(
                    EV_MIN_KW,
                    physicalSolarKw
                );
            }
            else {
                solarCandidateKw = 0;

                reason.push(
                    `Solar EV waiting: physical surplus ` +
                    `${physicalSolarKw.toFixed(1)}kW`
                );
            }
        }

        solarCandidateKw = clamp(
            solarCandidateKw,
            0,
            EV_MAX_KW
        );

        /*
         * A probe opens the PV inverter, but EV charging still follows
         * measured physical surplus. A probe must never force EV power.
         */
        if (
            probeInWarmup &&
            !hasManualOrTimer &&
            solarCandidateKw <= 0
        ) {
            evKwReq = 0;
            reason.push(
                'Solar probe: PV open, waiting for usable surplus'
            );
        }
        else {
            let rampedSolarTargetKw =
                limitSolarEvTargetChange(
                    solarCandidateKw,
                    previousSolarTargetKw
                );

            evKwReq = Math.max(
                evKwReq,
                fixedMinimumKw,
                rampedSolarTargetKw
            );

            if (
                !hasManualOrTimer &&
                rampedSolarTargetKw > 0
            ) {
                reason.push(
                    `Solar EV target ${rampedSolarTargetKw.toFixed(1)}kW ` +
                    `from physical surplus ${physicalSolarKw.toFixed(1)}kW`
                );
            }
            else if (
                hasManualOrTimer &&
                rampedSolarTargetKw > fixedMinimumKw
            ) {
                reason.push(
                    `Manual/Timer minimum ${fixedMinimumKw.toFixed(1)}kW ` +
                    `increased to ${rampedSolarTargetKw.toFixed(1)}kW using solar`
                );
            }
        }
    }

    // Negative afname price always wins: charge EV at max if connected/enabled.
    if (fullAfnameNegative) {
        evKwReq = Math.max(
            evKwReq,
            EV_MAX_KW
        );
    }

    /*
     * WINTER cheap-price EV charging is independent from Solar EV.
     *
     * Solar EV may still contribute additional available solar power,
     * but it may no longer prevent the configured WINTER minimum from
     * being requested.
     */
    else if (winterEvPriceActive) {

        evKwReq = Math.max(
            evKwReq,
            winterEvTargetKw
        );

        reason.push(
            `WINTER EV cheap-price charging: ` +
            `${winterEvTargetKw.toFixed(1)}kW minimum at ` +
            `${fullAfnamePrice.toFixed(2)} c/kWh`
        );
    }
} else if (!smartEvActive) {
    evKwReq = 0;
}

/*
 * Solar-only grid-import correction
 *
 * This is a correction layer, not the primary EV-power calculation.
 * The primary calculation uses PV minus home load.
 */
let solarOnlyActive =
    (evAvailableForCharging &&
    !smartEvActive &&
    s.ev_solar &&
    !hasManualOrTimer &&
    !fullAfnameNegative &&
    !winterEvPriceActive) || smartPvActive;   // v4.12.0: SMART + PV surplus gets the same correction

if (solarOnlyActive) {
    /*
     * Import above the permitted target reduces the next target.
     *
     * Example:
     *   2,500 W import with an 800 W target
     *   => reduce EV by approximately 1.7 kW.
     */
    let excessImportW = Math.max(
        0,
        solarEvEffectiveGridImportW - GRID_TARGET_W
    );

    if (
        excessImportW > GRID_DEADBAND_W &&
        evKwReq > 0
    ) {
        let correctedKw =
            evKwReq - excessImportW / 1000;

        correctedKw = Math.max(0, correctedKw);

        /*
         * Never command a non-operational value between 0 and EV_MIN_KW.
         */
        if (
            correctedKw > 0 &&
            correctedKw < EV_MIN_KW
        ) {
            correctedKw = 0;
        }

        evKwReq = Math.min(
            evKwReq,
            correctedKw
        );

        reason.push(
            `Solar EV corrected for grid import: ` +
            `${Math.round(solarEvEffectiveGridImportW)}W, ` +
            `new target ${evKwReq.toFixed(1)}kW`
        );
    }

    /*
     * Emergency stop for clearly excessive import.
     */
    if (
        solarEvEffectiveGridImportW >
        SOLAR_IMPORT_LARGE_W
    ) {
        evKwReq = 0;

        reason.push(
            `Solar EV stopped: effective grid import ` +
            `${Math.round(solarEvEffectiveGridImportW)}W exceeds ` +
            `${SOLAR_IMPORT_LARGE_W}W`
        );
    }
}

evKwReq = clamp(evKwReq, 0, EV_MAX_KW);
if (evKwReq > 0 && evKwReq < EV_MIN_KW) evKwReq = EV_MIN_KW;

let maxI = Math.max(I1, I2, I3);
const EV_OVERCURRENT_COOLDOWN_MS = 5 * 60 * 1000;

let evOverCurrentUntil = n(flow.get("EV_overcurrent_cooldown_until"), 0);

if (maxI > 38) {
    evKwReq = 0;
    safety = true;
    evOverCurrentUntil = now + EV_OVERCURRENT_COOLDOWN_MS;
    flow.set("EV_overcurrent_cooldown_until", evOverCurrentUntil);
    reason.push("EV stopped >38A, cooldown 5 min");
}
else if (now < evOverCurrentUntil) {
    evKwReq = 0;
    safety = true;
    reason.push("EV cooldown active");
}
else if (maxI > 35) {
    evKwReq = Math.max(0, evKwReq - 1);
    safety = true;
    reason.push("EV reduced >35A");
}
else {
    flow.set("EV_overcurrent_cooldown_until", 0);
}
if (evKwReq > 0 && evKwReq < EV_MIN_KW) evKwReq = 0;

// =====================================================================
// v4.12.0 EV PHASE MANAGER (Alfen 1/3-phase) — decision tree §2
// Decides the wanted phase count; 'Alfen fasen' (aft_fn) writes register 1215 and reads it back.
// 1 phase only where it lets the EV charge on PV surplus that is too small for 3 phases:
// Solar EV (PV-OVERSCHOT) and SMART EV between planned quarters. Every mode that needs
// power (Manual, Price, SMART planned quarter, negative price, WINTER) wants 3 immediately.
// =====================================================================
const PHM_TO1_MS = 2 * 60000, PHM_TO3_MS = 3 * 60000, PHM_DWELL_MS = 10 * 60000;
const PHM_MAX_SWITCHES = 6, PHM_L1_MAX_A = 25, PHM_SAFETY_BLOCK_MS = 30 * 60000;
const PHM_TO1_MIN_KW = 1.6, PHM_TO1_MAX_KW = 4.2, PHM_TO3_KW = 4.8;
const phm = flow.get('ev_phase_mgr_v1') || { since1: 0, since3: 0, lastReqTs: 0, lastWant: 3, switches: 0, l1Since: 0, blockUntil: 0 };
// v4.12.3 (14/12 05:01): the 10-min dwell was measured from the REQUEST, which the request itself
// had just set -> the wish for 1 phase lasted one Engine cycle and then fell back to 3 for 10 min;
// aft_fn (own 5 s timer) never saw it. Dwell now runs from the last real register change, and a
// wish, once made, is held while it still fits.
if (phm.lastPh !== EV_PH) { if (phm.lastPh === 1 || phm.lastPh === 3) phm.lastPhTs = now; phm.lastPh = EV_PH; }
const phDwellOk = now - (Number(phm.lastPhTs) || 0) >= PHM_DWELL_MS;
const phAuto = EV_PH_FRESH && EV_PH_STATE.auto !== false;
const phSurplusKw = homeBatteryDataStale ? 0 : availableSolarForEV / 1000;
const phSolarMode = evAvailableForCharging && !smartEvActive && s.ev_solar === true && !hasManualOrTimer &&
    !fullAfnameNegative && !winterEvPriceActive;
const phSmartPvMode = smartEvActive && smartPlanFresh && !smartPlanCharge && s.ev_smart_pv !== false &&
    !fullAfnameNegative;
// v4.12.2 (user 13/12): also 1 phase when the grid must charge now (PRIJS, SMART planned quarter)
// but the peak room (cap minus house, from the previous cycle) is too small for 3 phases and big
// enough for 1 phase (13/12 06:00-07:30: heating 4-7 kW left 1-4 kW -> EV paused for 1.5 h).
const PHM_ROOM_TO1_MIN_KW = 1.7, PHM_ROOM_TO1_MAX_KW = 4.5, PHM_ROOM_TO3_KW = 5.0;
const phPg = flow.get('peak_guard_v1');
const phPgFresh = !!(phPg && phPg.v === 1 && phPg.active === true && Number.isFinite(Number(phPg.ts)) &&
    now - Number(phPg.ts) <= 20000 && Number.isFinite(Number(phPg.allowedW)) && Number.isFinite(Number(phPg.baseW)));
const phRoomKw = phPgFresh
    ? (Math.min(Number(phPg.allowedW), Number(phPg.effCapW || phPg.capW || 8000) - 300) - Number(phPg.baseW)) / 1000 : null;
const phGridMode = !fullAfnameNegative &&
    ((priceEvActive && priceKw > 0) || (smartEvActive && smartPlanFresh && smartPlanCharge));
const phGridRoomMode = phGridMode && phPgFresh;
// v4.12.6 (user 17/12): no NEW switch to 1 phase while a hot-water run is on or starts within 15 min
// (17/12 00:51: the room dipped to 3 kW while the heat pump ramped up for a planned run, then went
// to -3 kW; the car sat paused on 1 phase for 17 min and charged 5 s -> 2 useless switches).
const PHM_DHW_LOOKAHEAD_MS = 15 * 60000;
const phWpS = global.get('wp_status') || {};
const phWpFresh = Number(phWpS.ts) > 0 && now - Number(phWpS.ts) < 120000;
const phWpF = global.get('wp_forecast') || {};
const phDhwSoon = (phWpFresh && (phWpS.state === 'dhw' || phWpS.state === 'legionella')) ||
    (Array.isArray(phWpF.dhw) && phWpF.dhw.some(x => Array.isArray(x) && Number(x[0]) < now + PHM_DHW_LOOKAHEAD_MS && Number(x[1]) > now));
const phEligible = phAuto && connected && (phSolarMode || phSmartPvMode || phGridRoomMode);
const phL1A = n(flow.get('I1_Grid'), 99);
// grid L1 > 31 A for 10 s on 1 phase -> back to 3 and no 1 phase for 30 min (also after a revert by aft_fn)
phm.l1Since = EV_PH === 1 && phL1A > 31 ? (phm.l1Since || now) : 0;
const phL1Trip = !!phm.l1Since && now - phm.l1Since >= 10000;
if (phL1Trip) phm.blockUntil = now + PHM_SAFETY_BLOCK_MS;
const phSafetyBlocked = now < (Number(phm.blockUntil) || 0) ||
    (Number(EV_PH_STATE.safetyTs) > 0 && now - Number(EV_PH_STATE.safetyTs) < PHM_SAFETY_BLOCK_MS);
if (!connected) { phm.switches = 0; phm.since1 = 0; phm.since3 = 0; }
let phWant = EV_PH, phWhy = '';
if (!phAuto) { phWant = null; phWhy = 'automatic phase switching off or register unknown'; }
else if (!phEligible) {
    phWant = 3; phm.since1 = 0; phm.since3 = 0;
    phWhy = connected ? 'mode needs 3 phases' : 'no car';
} else if (EV_PH === 3) {
    const fits1 = (phGridRoomMode
        ? phRoomKw >= PHM_ROOM_TO1_MIN_KW && phRoomKw < PHM_ROOM_TO1_MAX_KW
        : phSurplusKw >= PHM_TO1_MIN_KW && phSurplusKw < PHM_TO1_MAX_KW) && phL1A <= PHM_L1_MAX_A && !phSafetyBlocked &&
        !phDhwSoon;
    phm.since1 = fits1 ? (phm.since1 || now) : 0; phm.since3 = 0;
    const held = fits1 && phm.lastWant === 1;   // already asked for 1 phase: keep asking until done
    const ready = held || (fits1 && now - phm.since1 >= PHM_TO1_MS && phDwellOk && phm.switches < PHM_MAX_SWITCHES);
    phWant = ready ? 1 : 3;
    phWhy = ready ? (phGridRoomMode ? 'peak room ' + phRoomKw.toFixed(1) + ' kW < 4.5 kW' : 'PV surplus ' + phSurplusKw.toFixed(1) + ' kW < 4.2 kW') :
        fits1 ? 'waiting before 1 phase' : phDhwSoon ? 'stays 3 phases (hot water)' : 'stays 3 phases';
} else if (phGridRoomMode) {
    // grid charging on 1 phase: back to 3 as soon as 3 phases fit again (like a mode change)
    // v4.12.3: room >= 5 kW for 60 s (one-cycle jumps of the room when the EV starts are ignored)
    phm.since3 = phRoomKw >= PHM_ROOM_TO3_KW ? (phm.since3 || now) : 0; phm.since1 = 0;
    const roomBig = !!phm.since3 && now - phm.since3 >= 60000;
    const keep3 = phm.lastWant === 3 && phRoomKw >= PHM_ROOM_TO1_MAX_KW;   // v4.12.3: hold a 3-phase wish
    phWant = phL1Trip || roomBig || keep3 ? 3 : 1;
    phWhy = phL1Trip ? 'grid L1 ' + phL1A + ' A > 31 A' : roomBig ? 'peak room ' + phRoomKw.toFixed(1) + ' kW >= 5.0 kW' : 'peak room ' + phRoomKw.toFixed(1) + ' kW on 1 phase';
} else {
    const needs3 = phSurplusKw >= PHM_TO3_KW;
    phm.since3 = needs3 ? (phm.since3 || now) : 0; phm.since1 = 0;
    const ready = phL1Trip || (phm.lastWant === 3 && needs3) || (needs3 && now - phm.since3 >= PHM_TO3_MS && phDwellOk);
    phWant = ready ? 3 : 1;
    phWhy = phL1Trip ? 'grid L1 ' + phL1A + ' A > 31 A' : ready ? 'PV surplus ' + phSurplusKw.toFixed(1) + ' kW >= 4.8 kW' : 'PV surplus on 1 phase';
}
if (phWant !== null && phWant !== EV_PH && phm.lastWant !== phWant) {
    phm.lastReqTs = now; phm.switches++;
    reason.push('EV phases: ' + EV_PH + ' -> ' + phWant + ' (' + phWhy + ')');
}
if (phWant !== null) phm.lastWant = phWant;
flow.set('ev_phase_mgr_v1', phm);
flow.set('ev_phase_request_v1', {
    version: 1, ts: now, want: phWant, current: EV_PH, reason: phWhy, eligible: phEligible,
    surplusKw: Math.round(phSurplusKw * 10) / 10, switches: phm.switches,
    gridRoomMode: phGridRoomMode, roomKw: phRoomKw === null ? null : Math.round(phRoomKw * 10) / 10
});
if (EV_PH === 1 && connected) reason.push('EV on 1 phase (' + EV_MIN_KW + '-' + EV_MAX_KW + ' kW)');

// =====================================================================
// v4.6.0 PEAK GUARD (capaciteitstarief) — decision tree §15
// =====================================================================
// Fluvius charges the highest QUARTER-HOUR average import power of each
// month (rolling 12-month average, min 2.5 kW). The guard keeps the
// running quarter under the cap (default 8 kW) by spending a per-quarter
// energy BUDGET: allowed power now = remaining budget / remaining time.
// Consumption up to the peak this month has ALREADY reached costs nothing
// extra for this month, so the effective cap = max(cap, month peak so far).
// Order of measures when the quarter would go over the budget:
//   1. house + hot water + (critical) EV are never limited (no-miss);
//   2. the battery covers the excess (shave). For excess caused by the EV
//      at most 30 min per event (user 28/11: "30 minuten bijspringen"),
//      for non-shiftable load until the SoC floor;
//   3. space heating pauses (heat pump planner, max 45 min, then 30 min free);
//   4. the EV is throttled (min 4.2 kW) or paused (resumes at 4.6 kW room);
//   5. grid charging of the battery never creates a peak (charge cap).
// v4.6.2 (user 29/11: 'absoluut niet boven 8 kW'): nothing exceeds the cap any more.
// - SMART EV: planned under the cap only; a deadline EV gets battery help without
//   the 30-min limit but is throttled like any EV (8 kW wins over the EV target).
// - Hot water (heat pump ~12.6 kW, cannot be limited via CN105): the battery covers up
//   to 5 kW; if the quarter would still go over, hot water pauses for the rest of the
//   quarter (global peak_guard_v1.dhwPause -> planner blocks DHW, resumes next quarter).
// - Battery charge for the next planned hot-water run (dynamic reserve): needed energy
//   = (DHW + house - target, max 5 kW) x run time / 0.93 + 5 % floor, charged in the
//   cheapest quarters before the run within the budget; below it no economic discharge,
//   UNLESS (v4.10.4) the run is > 1 h away and cheaper quarters before it can certainly
//   refill it: then economic discharge down to the minimum reserve (default 5 %).
// Stale grid data: the guard is inactive (the stale-data fail-safe rules).
// State: flow 'peak_guard_state_v1' + history 'peak_hist_v1' (store 'file').
// Output: flow + global 'peak_guard_v1' (planner, EV planner, dashboard).
// =====================================================================
const PEAK_STORE = 'file';
const PEAK_Q_MS = 900000;
const PEAK_MARGIN_W = 300;               // aim this far below the cap
const PEAK_EV_BATT_MAX_MS = 30 * 60000;  // battery keeps the EV going at most 30 min per event
const PEAK_EV_BATT_REARM_MS = 30 * 60000;// new event after 30 min without EV shaving
const PEAK_BATT_MAX_W = 5000;
const PEAK_BATT_FLOOR_SOC = 5;           // no shaving below this SoC (v4.10.4: 10 -> 5 %, user 3/12)
const PEAK_REFILL_LOSS = 1 / (0.93 * 0.93);   // v4.10.4: discharge now + refill later (both ways)
// v4.10.6 (5/12 04:00, quarter 8.35 kW): hot water ramps 3 -> 13 kW in ~15 min and the SMA follows a
// setpoint only after ~50 s, then at ~1 kW/min (log 5/12 04:00-04:06). The guard reacted to the excess
// of the moment (0.9 kW at 04:00) and the battery reached 4.8 kW only at 04:06: 9-10.6 kW grid in the
// first minutes. During a hot-water run the battery now starts early: grid aimed at target - 2.5 kW.
const PEAK_DHW_EARLY_W = 2500;
const PEAK_BATT_RAMP_WPS = 16;           // measured SMA ramp ~0.95 kW/min after the dead time
const PEAK_FILL_MARGIN = 1.3;            // v4.10.6: hot-water reserve +30 % (Modbus outage / SMA AUTO drain, longer run)
const PEAK_FILL_DEADLINE_MS = 30 * 60000;// v4.10.6: reserve charged at the latest 30 min before the run
const PEAK_HP_PAUSE_AFTER_MS = 60000;    // heating pause after 1 min over budget
const PEAK_HP_PAUSE_MIN_MS = 10 * 60000;
const PEAK_HP_PAUSE_MAX_MS = 45 * 60000;
const PEAK_HP_COOLDOWN_MS = 30 * 60000;
const PEAK_EV_RESUME_W = 4600;
const PEAK_EV_RESUME_MS = 60000;

const peakCfg = {
    enabled: s.peak_enabled !== false,
    capW: clamp(n(s.peak_cap_kw, 8), 4, 20) * 1000,
    reserveSoc: clamp(n(s.peak_reserve_soc, 5), 0, 60)    // v4.10.4: default 10 -> 5 % (user 3/12)
};
const peakMonthKey = localDateKey(nowDate).slice(0, 7);
let peakHist = flow.get('peak_hist_v1', PEAK_STORE) || {};
if (!peakHist.months || typeof peakHist.months !== 'object') peakHist.months = {};
if (!peakHist.days || typeof peakHist.days !== 'object') peakHist.days = {};
// one-time seed from the Fluvius portal (user screenshot 28/11/2026): peak of
// November 2026 = 22.49 kW (24/11 03:15), 12-month average 16.6 kW
if (!peakHist.seeded) {
    const nov = peakHist.months['2026-11'];
    if (!nov || nov.kw < 22.49) peakHist.months['2026-11'] = { kw: 22.49, at: '24/11 03:15', src: 'Fluvius' };
    peakHist.fluviusAvg12 = 16.6; peakHist.fluviusAvg12At = '28/11/2026';
    peakHist.seeded = true;
    flow.set('peak_hist_v1', peakHist, PEAK_STORE);
}
let pg = flow.get('peak_guard_state_v1', PEAK_STORE) || {};
const peakQStart = Math.floor(now / PEAK_Q_MS) * PEAK_Q_MS;
if (pg.qStart !== peakQStart) {
    // close the previous quarter (only when measured for >= 10 of its 15 min)
    if (pg.qStart && (pg.secs || 0) >= 600) {
        const qKw = Math.round(pg.eWh * 4 / (pg.secs / 900)) / 1000;   // scaled to a full quarter
        const qd = new Date(pg.qStart);
        const dk = localDateKey(qd), mk = dk.slice(0, 7);
        const label = dk.slice(8, 10) + '/' + dk.slice(5, 7) + ' ' +
            String(qd.getHours()).padStart(2, '0') + ':' + String(qd.getMinutes()).padStart(2, '0');
        const d = peakHist.days[dk] || { kw: 0, at: null };
        if (qKw > d.kw) { d.kw = qKw; d.at = label; }
        peakHist.days[dk] = d;
        const m = peakHist.months[mk] || { kw: 0, at: null, src: 'EMS' };
        if (qKw > m.kw) { m.kw = qKw; m.at = label; m.src = 'EMS'; }
        peakHist.months[mk] = m;
        const dkeys = Object.keys(peakHist.days).sort();
        while (dkeys.length > 400) delete peakHist.days[dkeys.shift()];
        const mkeys = Object.keys(peakHist.months).sort();
        while (mkeys.length > 25) delete peakHist.months[mkeys.shift()];
        peakHist.lastQ = { start: pg.qStart, kw: qKw };
        flow.set('peak_hist_v1', peakHist, PEAK_STORE);
    }
    pg.qStart = peakQStart; pg.eWh = 0; pg.secs = 0;
}
// integrate the three-phase net import (P_Grid > 0 = import, as the Fluvius meter)
const peakDt = pg.lastTs ? clamp((now - pg.lastTs) / 1000, 0, 15) : 0;
if (gridDataFresh && peakDt > 0) {
    pg.eWh += Math.max(0, P_Grid) * peakDt / 3600;
    pg.secs = (pg.secs || 0) + peakDt;
}
pg.lastTs = now;

const peakMonthW = (Number(peakHist.months[peakMonthKey]?.kw) || 0) * 1000;
// v4.9.1 (user 2/12): the cap is ALWAYS the configured 8 kW. Before, the month peak raised
// the cap: one unguarded quarter (1/12 00:00, EV) ratcheted December to 12 kW, after which
// the guard let every later peak up to 12 kW through. The month peak is display-only now.
const peakEffCapW = peakCfg.capW;
const peakLeftS = Math.max(60, (peakQStart + PEAK_Q_MS - now) / 1000);
const peakBudgetWh = (peakEffCapW - PEAK_MARGIN_W) * 0.25 - pg.eWh;
// Allowed power now: the target plus the energy ahead of / behind schedule, spread
// over the remaining time but at least 5 min. Without that floor the controller
// becomes unstable in the last minutes (device delays 10-30 s), at the cost of at
// most a few % above the target in the worst case (covered by the 300 W margin).
const peakTargetW = peakEffCapW - PEAK_MARGIN_W;
const peakAheadWh = peakBudgetWh - peakTargetW * peakLeftS / 3600;
const peakAllowedW = clamp(peakTargetW + peakAheadWh * 3600 / Math.max(300, peakLeftS), 0, peakEffCapW + 3000);
// v4.12.0 (8/12 03:15, 8.23 kW): behind schedule, the 5-min floor let the battery charge in the last minutes of
// an over-budget quarter (after a hot-water pause). Battery GRID CHARGING (shiftable) now uses the real time
// left (min 30 s) when the quarter is behind; everything else keeps the stable 5-min rule.
const peakLeftRawS = Math.max(30, (peakQStart + PEAK_Q_MS - now) / 1000);
const peakAllowedChargeW = peakAheadWh < 0
    ? clamp(peakTargetW + peakAheadWh * 3600 / peakLeftRawS, 0, peakAllowedW) : peakAllowedW;
// what the grid would import without the EV and the battery (house + heat pump - PV)
const peakBaseW = P_Grid_ctrl - (Actual_P_EV > 100 ? Actual_P_EV : 0) + P_Batt_ctrl;
const peakEvReqW = Math.max(0, evKwReq * 1000);
const peakWp = global.get('wp_status') || {};
const peakWpFresh = Number(peakWp.ts) > 0 && now - Number(peakWp.ts) < 120000;
const peakHpHeating = peakWpFresh && peakWp.state === 'heat';
const peakHpDhw = peakWpFresh && peakWp.state === 'dhw';
const peakSp = flow.get('ev_smart_plan_v1') || {};
const peakEvCritical = smartEvActive && peakEvReqW > 0 && peakSp.capOverride === true &&
    Number(peakSp.updatedTs) > 0 && now - Number(peakSp.updatedTs) <= 60000;
const peakActive = peakCfg.enabled && gridDataFresh && !fullAfnameNegative;
// v4.9.0 (user 30/11 22:08): manual EV charging may go ABOVE the cap when the user explicitly
// allows it (dashboard switch 'boven capaciteitstarief-piek', switched off automatically when
// the car is unplugged or another EV mode is chosen). The guard then steps aside: no EV
// throttling, no battery shaving (battery never feeds the EV), no heating/hot-water pauses.
// The L1/overcurrent protection above still applies.
const peakEvOverAllowed = manualActive && manualKw > 0 && s.ev_manual_over_peak === true && peakEvReqW > 0;
const peakSocOk = SOC > PEAK_BATT_FLOOR_SOC;
// v4.9.1: the battery never covers EV load. The 40149 writer refuses every discharge while
// the EV is not idle (user rule: battery never feeds the EV), so the guard must not count
// on it then: the EV itself is throttled / paused first (it is the shiftable load).
const peakEvBusy = Actual_P_EV > 100 || flow.get('EV_Charging') === true;
// v4.9.1 delivery check: a shave command that the battery does not follow (SMA refuses,
// write failures, BMS limit) for 150 s -> battery counts as unavailable for 15 min, so the
// EV / heating / hot-water fallbacks take over instead of trusting a phantom discharge.
{
    const measW = Number(flow.get('P_Batt'));
    const cmdW = Number(flow.get('peak_shave_cmd_w')) || 0;
    if (cmdW >= 500 && !peakEvBusy && Number.isFinite(measW) && measW < 0.3 * cmdW) {
        if (!pg.shaveMissSince) pg.shaveMissSince = now;
        if (now - pg.shaveMissSince >= 150000) {
            pg.battFailUntil = now + 15 * 60000; pg.shaveMissSince = 0;
            reason.push('Peak guard: battery did not follow the shave command -> not counted for 15 min');
        }
    } else pg.shaveMissSince = 0;
}
const peakBattFail = Number(pg.battFailUntil) > now;
// v4.14.1 (26/12 13:30, quarter 8.0-8.1 kW): the route caps a shave at peakSafeDischargeW(): with any PV in
// daylight 3.9 kW (L1 limit minus a worst-case PV jump), while the guard counted on 5 kW -> the hot-water
// pause came too late. The guard now counts on the cap of the previous cycle (max 60 s old).
const peakCapPrev = flow.get('peak_batt_phase_cap_v1') || {};
const peakBattCapW = Number(peakCapPrev.ts) > 0 && now - Number(peakCapPrev.ts) <= 60000 &&
    Number.isFinite(Number(peakCapPrev.w)) ? clamp(Number(peakCapPrev.w), 0, PEAK_BATT_MAX_W) : PEAK_BATT_MAX_W;
const peakBattAvailW = peakActive && peakSocOk && !peakEvBusy && !peakBattFail && peakBattCapW >= 200 ? peakBattCapW : 0;

let peakShaveW = 0, peakEvMaxW = EV_MAX_KW * 1000, peakStatus = 'OK', peakEvLimited = false;
const peakOverW = peakBaseW + peakEvReqW - peakAllowedW;
const peakOverNonShiftW = Math.max(0, peakBaseW - peakAllowedW);
if (!peakActive || peakEvOverAllowed) {
    peakStatus = !peakActive ? (!peakCfg.enabled ? 'UIT' : !gridDataFresh ? 'GEEN_METING' : 'NEGATIEVE_PRIJS') : 'EV_BOVEN_PIEK';
    if (peakActive) reason.push('Peak guard: manual EV above the cap (allowed by the user)');
    pg.evPaused = false; pg.hpPause = false; pg.overSince = 0; pg.dhwPauseQ = 0;
} else {
    // ---- 2. battery: non-shiftable excess (no time limit), EV excess (max 30 min) ----
    const shaveNs = Math.min(peakOverNonShiftW, peakBattAvailW);
    // v4.9.1: what the battery cannot cover (all of it while the EV charges) comes off the EV
    let evOverW = Math.max(0, peakOverW - shaveNs);
    // v4.10.6: hot water running -> start shaving early (grid aimed at target - 2.5 kW, never into
    // export), so the slow SMA ramp is done before the heat pump reaches full power. Not counted
    // as room for the EV (the battery never feeds the EV; it is 0 anyway while the EV charges).
    let shaveEarly = 0;
    if (peakHpDhw && pg.dhwPauseQ !== peakQStart && peakBattAvailW > 0) {
        const aimW = Math.min(peakAllowedW, peakTargetW) - PEAK_DHW_EARLY_W;
        shaveEarly = Math.max(0, Math.min(peakBaseW - aimW, peakBaseW - PEAK_MARGIN_W, peakBattAvailW) - shaveNs);
    }
    const evBattOk = false;   // v4.9.1: never battery for the EV (writer blocks it anyway)
    let shaveEv = 0;
    // ---- 4. EV throttle / pause for what the battery does not cover ----
    const evRestW = evOverW - shaveEv;
    // v4.12.1 (13/12): only an EV that is NOT paused can be (re)paused here. Before, a paused EV
    // whose request does not fit completely (PRIJS asks 11 kW) was re-paused every cycle and its
    // resume timer reset -> paused until the mode changed (13/12 03:50 hot water -> no charging).
    if (peakEvReqW > 0 && evRestW > 0 && !pg.evPaused) {
        const evAllowW = Math.floor((peakEvReqW - evRestW) / 100) * 100;
        if (evAllowW >= EV_MIN_KW * 1000) { peakEvMaxW = evAllowW; peakEvLimited = true; }
        else { pg.evPaused = true; pg.evResumeSince = 0; pg.evPausedTs = now; }
    }
    if (pg.evPaused) {
        const roomW = peakAllowedW - peakBaseW + (evBattOk ? Math.max(0, peakBattAvailW - shaveNs) : 0);
        // v4.12.1: resume only on lasting room (cap minus house), not on the catch-up room late in
        // a quarter -> no stop/start of the car every quarter while the house uses 4-7 kW.
        const steadyRoomW = Math.min(peakAllowedW, peakTargetW) - peakBaseW;
        if (peakEvReqW === 0) pg.evPaused = false;
        // v4.12.2: on 1 phase the EV runs from 1.4 kW -> resume from 1.9 kW of lasting room
        else if (steadyRoomW >= (EV_PH === 1 ? EV_MIN_KW * 1000 + PEAK_MARGIN_W + 200
            : Math.max(PEAK_EV_RESUME_W, EV_MIN_KW * 1000 + PEAK_MARGIN_W))) {
            if (!pg.evResumeSince) pg.evResumeSince = now;
            if (now - pg.evResumeSince >= PEAK_EV_RESUME_MS) pg.evPaused = false;
        } else pg.evResumeSince = 0;
        if (pg.evPaused) { peakEvMaxW = 0; peakEvLimited = true; shaveEv = 0; }
        else {
            const fitW = Math.floor((peakAllowedW - peakBaseW) / 100) * 100;
            peakEvMaxW = Math.max(EV_MIN_KW * 1000, Math.min(peakEvReqW, fitW + (evBattOk ? Math.max(0, peakBattAvailW - shaveNs) : 0)));
            shaveEv = evBattOk ? Math.max(0, Math.min(peakEvMaxW - fitW, peakBattAvailW - shaveNs)) : 0;
            peakEvLimited = peakEvMaxW < peakEvReqW;
        }
    }
    if (shaveEv > 0) { if (!pg.evShaveStartTs) pg.evShaveStartTs = now; pg.evShaveLastTs = now; }
    peakShaveW = Math.ceil((shaveNs + shaveEarly + shaveEv) / 100) * 100;
    // ---- 3. space-heating pause (never hot water) ----
    // heating pauses for house/heat-pump excess (spares the battery) or for a critical EV,
    // not to make room for an EV that can simply wait
    const hpTriggerW = peakOverNonShiftW + (peakEvCritical ? evOverW : 0);
    if (hpTriggerW > PEAK_MARGIN_W) { if (!pg.overSince) pg.overSince = now; } else pg.overSince = 0;
    if (pg.hpPause) {
        const ranMs = now - (pg.hpPauseTs || now);
        const hpW = clamp(n(pg.hpW, 2500), 1000, 6000);
        const fitsAgain = peakBaseW + (peakEvCritical ? peakEvReqW : 0) + hpW <= peakAllowedW - PEAK_MARGIN_W;
        if (ranMs >= PEAK_HP_PAUSE_MAX_MS || (ranMs >= PEAK_HP_PAUSE_MIN_MS && fitsAgain)) {
            pg.hpPause = false; pg.hpCoolUntil = now + PEAK_HP_COOLDOWN_MS;
        } else if (ranMs >= 120000 && !pg.hpWLearned && Number.isFinite(pg.hpBaseBefore)) {
            pg.hpW = clamp(pg.hpBaseBefore - peakBaseW, 1000, 6000); pg.hpWLearned = true;
        }
    } else if (peakHpHeating && pg.overSince && now - pg.overSince >= PEAK_HP_PAUSE_AFTER_MS &&
        !(pg.hpCoolUntil && now < pg.hpCoolUntil)) {
        pg.hpPause = true; pg.hpPauseTs = now; pg.hpBaseBefore = peakBaseW; pg.hpWLearned = false;
    }
    peakStatus = peakShaveW > 0 ? 'BATTERIJ_ONTLAADT' : peakEvLimited ? (peakEvMaxW > 0 ? 'EV_BEPERKT' : 'EV_GEPAUZEERD')
        : pg.hpPause ? 'VERWARMING_PAUZE' : 'OK';
    // ---- v4.6.2 hot-water pause: run as long as the quarter allows, then pause the rest ----
    if (pg.dhwPauseQ === peakQStart) {
        // v4.14.3: the stop is also seen when the heat pump leaves 'dhw' (30/12: the house kept 6-9 kW
        // after the stop, so 'base < houseW + 3 kW' never came).
        if (!pg.dhwStopSeen && (peakBaseW < pg.houseW + 3000 || (peakWpFresh && peakWp.state !== 'dhw'))) {
            pg.dhwStopSeen = true; pg.dhwStopTs = now;
            pg.dhwStopS = Math.round(0.7 * clamp(n(pg.dhwStopS, 120), 20, 400) + 0.3 * clamp((now - pg.dhwPauseTs) / 1000, 10, 400));
        }
        // v4.14.3: learn the heat-pump draw during hot water = base just before the pause minus the base
        // 45-90 s after the stop (compressor ramped down).
        if (pg.dhwStopSeen && !pg.hpDhwLearnedQ && Number(pg.dhwStopTs) > 0 && now - pg.dhwStopTs >= 45000 &&
            now - pg.dhwStopTs <= 90000 && peakWpFresh && peakWp.state !== 'dhw' && Number.isFinite(pg.dhwPauseBaseW)) {
            const drop = pg.dhwPauseBaseW - peakBaseW;
            if (drop >= 1500 && drop <= 14000) {
                pg.hpDhwW = Math.round(0.5 * clamp(n(pg.hpDhwW, drop), 1500, 14000) + 0.5 * drop);
                if (Number(pg.dhwPauseHz) >= 30) pg.hpWPerHz = Math.round(0.5 * clamp(n(pg.hpWPerHz, 100), 60, 160) + 0.5 * clamp(drop / pg.dhwPauseHz, 60, 160));
            }
            pg.hpDhwLearnedQ = peakQStart;
        }
    } else if (peakHpDhw) {
        const leftS = (peakQStart + PEAK_Q_MS - now) / 1000;
        const delayS = Math.min(leftS, clamp(n(pg.dhwStopS, 120), 20, 400));
        // v4.10.6: the battery delivers what it does now + the SMA ramp, not its maximum at once
        const battEffW = Math.min(peakBattAvailW, Math.max(0, P_Batt_ctrl) + PEAK_BATT_RAMP_WPS * delayS / 2);
        const runImportW = Math.max(0, peakBaseW - battEffW);
        // v4.14.1: the house load during the pause = mean of the long-term idle load and the load of the
        // last minutes before the run (26/12: learned ~1 kW, real 1.3-3 kW after the pause, 3-5 kW before).
        const idleRecentW = Number(pg.idleRecentTs) > 0 && now - Number(pg.idleRecentTs) <= 3600000
            ? clamp(n(pg.idleRecentW, 0), 0, 4000) : 0;
        const houseLongW = Math.max(0, n(pg.houseW, 1000));
        // v4.14.3 (30/12 11:45, 8,13 kW: cooking started during the run, 6-9 kW after the pause): also
        // the load measured now minus the heat-pump draw (learned, default 80 % of the learned run power,
        // max 9 kW). At low compressor speed this is too low and the other terms win; never above 8 kW.
        // Heat-pump draw now = compressor Hz (global 'ecodan', fresh) x learned W/Hz (default 100 W/Hz:
        // 26/12 and 30/12 ±9,2 kW at 92 Hz); without Hz the learned draw, default 9 kW.
        const ecoV = ((global.get('ecodan') || {}).v) || {};
        const ecoFresh = Number((global.get('ecodan') || {}).lastRx) > 0 && now - Number((global.get('ecodan') || {}).lastRx) <= 60000;
        const hzNow = ecoFresh ? Number(ecoV.compressorHz) : NaN;
        const wPerHz = clamp(n(pg.hpWPerHz, 100), 60, 160);
        const hpDhwEstW = Number.isFinite(hzNow) && hzNow >= 20 ? clamp(hzNow * wPerHz, 1500, 14000)
            : clamp(n(pg.hpDhwW, 9000), 1500, 14000);
        const nowOtherW = Math.max(0, peakBaseW - hpDhwEstW);
        const pausedW = Math.min(8000, Math.max(houseLongW, (houseLongW + idleRecentW) / 2, nowOtherW));
        const projWh = pg.eWh + runImportW * delayS / 3600 + pausedW * Math.max(0, leftS - delayS) / 3600;
        if (projWh >= peakTargetW * 0.25 - 20) {
            pg.dhwPauseQ = peakQStart; pg.dhwPauseTs = now; pg.dhwStopSeen = false;
            pg.dhwPauseBaseW = peakBaseW; pg.dhwStopTs = 0; pg.hpDhwLearnedQ = 0;
            pg.dhwPauseHz = Number.isFinite(hzNow) ? hzNow : null;
            reason.push('Peak guard: hot water paused for the rest of this quarter');
        }
    }
    if (pg.dhwPauseQ === peakQStart) peakStatus = 'WARMWATER_PAUZE';
}
// v4.6.2 learn house load (heat pump idle, no PV) and the heat-pump power during hot water
if (gridDataFresh && peakWpFresh && peakWp.state === 'idle' && (Number(flow.get('P_PV')) || 0) < 50 && peakBaseW > 0)
    pg.houseW = Math.round(0.99 * clamp(n(pg.houseW, 1000), 200, 4000) + 0.01 * clamp(peakBaseW, 200, 4000));
if (gridDataFresh && peakWpFresh && peakWp.state === 'idle' && peakDt > 0) {
    const a = clamp(peakDt / 180, 0, 1);
    pg.idleRecentW = Math.round((1 - a) * clamp(n(pg.idleRecentW, peakBaseW), 0, 8000) + a * clamp(peakBaseW, 0, 8000));
    pg.idleRecentTs = now;
}
if (gridDataFresh && peakHpDhw && peakBaseW - n(pg.houseW, 1000) > 6000)
    pg.dhwW = Math.round(0.98 * clamp(n(pg.dhwW, 12500), 4000, 16000) + 0.02 * clamp(peakBaseW - n(pg.houseW, 1000), 4000, 16000));
// 5. room for grid charging the battery within the budget (after the EV limit)
const peakEvCmdW = Math.min(peakEvReqW, peakEvMaxW);
const peakBattChargeMaxW = peakActive
    ? Math.max(0, Math.floor((peakAllowedChargeW - (peakBaseW + peakEvCmdW)) / 100) * 100) : PEAK_BATT_MAX_W;
// v4.6.2 dynamic reserve: battery energy needed for the next planned hot-water run,
// charged in the cheapest quarters before it (only while the cap can still be kept
// this month: once the month peak is above the cap nothing is needed).
const peakReserveOn = peakActive && peakEffCapW <= peakCfg.capW + 1;
const PEAK_BATT_KWH = BATTERY_CAPACITY_KWH;
let peakReserveFillW = 0, peakNeed = null, peakHoldSoc = null;
if (peakReserveOn) {
    const wpf = global.get('wp_forecast') || {};
    const houseW = clamp(n(pg.houseW, 1000), 200, 4000);
    const dhwRuns = (Array.isArray(wpf.dhw) ? wpf.dhw : [])
        .filter(x => Array.isArray(x) && x[1] > now && x[0] < now + 24 * 3600000).sort((a, b) => a[0] - b[0]);
    let run = dhwRuns[0];
    let reqSoc = peakCfg.reserveSoc;
    // v4.10.0 extreme price day (user 2/12): battery 100 % before the next extreme-price block
    // (global ems_extreme_v1, 'Extreme stroomprijs' node). Same machinery as the hot-water
    // reserve: hold (no economic discharge) + charge in the cheapest quarters before the block.
    const xpG = global.get('ems_extreme_v1');
    const xpBlock = xpG && xpG.v === 1 && Array.isArray(xpG.blocks) && xpG.ts > now - 3 * 3600000
        ? xpG.blocks.filter(b => b.from > now && b.from < now + 24 * 3600000).sort((a, b) => a.from - b.from)[0] : null;
    let xpNeed = false;
    const dhwNow = !!run && run[0] <= now && run[1] > now;      // a hot-water run in progress keeps its own reserve
    // v4.10.3: never while an extreme block is running (3/12 16:00: today's block was on, the
    // reserve for TOMORROW's block kept the battery at 98 % instead of using it now)
    const xpInBlock = !!xpG && Array.isArray(xpG.blocks) && xpG.blocks.some(b => b.from <= now && b.to > now);
    if (xpBlock && !dhwNow && !xpInBlock) { run = [xpBlock.from, xpBlock.to, 0]; xpNeed = true; }
    if (xpNeed) {
        // v4.10.2: the SMA reports 99 % when full (top-off is slow / not shown) -> 99 % counts as full;
        // with 100 the reserve kept commanding 3 kW for 45 min at 99 % (3/12 06:30-07:15)
        reqSoc = 99;
        peakNeed = { start: run[0], end: run[1], kwh: 0, soc: 99, plannedQ: 0, xp: true };
    } else if (run) {
        const runW = Math.max(n(pg.dhwW, 12500), Number(run[2]) || 0);
        // v4.10.6: early shaving (target - 2.5 kW) over the whole run, + 30 % margin
        const excessW = Math.min(PEAK_BATT_MAX_W, Math.max(0, runW + houseW - (peakTargetW - PEAK_DHW_EARLY_W)));
        const durH = Math.max(0.25, (run[1] - Math.max(run[0], now)) / 3600000);
        const needKwh = excessW / 1000 * durH / 0.93 * PEAK_FILL_MARGIN;
        reqSoc = Math.max(peakCfg.reserveSoc, PEAK_BATT_FLOOR_SOC + needKwh / PEAK_BATT_KWH * 100);
        peakNeed = { start: run[0], end: run[1], kwh: Math.round(needKwh * 10) / 10, soc: Math.ceil(reqSoc), plannedQ: 0 };
    }
    if (run && peakNeed) {
        // charge plan: cheapest quarters before the run, power within the budget
        const price = {};
        for (const k of ['day_price_slots', 'day_ahead_price_slots']) {
            const rows = flow.get(k);
            if (Array.isArray(rows)) for (const r of rows) if (r && Number.isFinite(r.afname_c_kwh)) price[r.start_ms] = r.afname_c_kwh;
        }
        const evSp = flow.get('ev_smart_plan_v1') || {};
        const evKwAt = t => { let kw = 0; for (const w of (Array.isArray(evSp.windows) ? evSp.windows : [])) if (t >= w.startMs && t < w.endMs) kw = Math.max(kw, Number(w.kw) || 10.5); return kw; };
        const hpKwAt = t => { let kw = 0; if (Array.isArray(wpf.plan)) for (const x of wpf.plan) if (Array.isArray(x) && t >= x[0] && t < x[0] + 1800000) kw = Math.max(kw, (Number(x[1]) || 0) * 2); return kw; };
        // v4.10.6: a hot-water reserve is charged at the latest 30 min before the run (5/12: charged
        // until 03:45 for a run at 03:46); the extreme-price reserve keeps the block start.
        const fillEnd = xpNeed ? run[0] : run[0] - PEAK_FILL_DEADLINE_MS - PEAK_Q_MS + 1;   // last quarter ends by the deadline
        const candsBefore = (fromQ, untilMs) => {
            const cands = [];
            for (let q = fromQ; q < untilMs; q += PEAK_Q_MS) {
                const p = q === peakQStart && priceValid ? fullAfnamePrice : price[q];
                if (!Number.isFinite(p)) continue;
                if (xpNeed && dhwRuns.some(r => q + PEAK_Q_MS > r[0] && q < r[1])) continue;   // no room during a hot-water run
                const roomW = Math.min(3000, peakTargetW - houseW - (hpKwAt(q) + evKwAt(q)) * 1000);
                if (roomW < 500) continue;
                const frac = q === peakQStart ? (peakQStart + PEAK_Q_MS - now) / PEAK_Q_MS : 1;
                // v4.10.6: x0.8 - the SMA starts ~50 s late and ramps ~1 kW/min (5/12: a planned 3 kW quarter gave ~0.6 kWh)
                cands.push({ q, p, w: Math.floor(roomW / 100) * 100, kwh: roomW / 1000 * 0.25 * frac * 0.8 });
            }
            return cands;
        };
        if (SOC < reqSoc && run[0] > now) {
            const deficitKwh = (reqSoc - SOC) / 100 * PEAK_BATT_KWH / 0.93;
            let cands = candsBefore(peakQStart, fillEnd);
            // past the deadline (still short): every quarter up to the run. Before the deadline a short
            // plan charges in every remaining quarter (sum < deficit below) instead of spilling past it.
            if (!cands.length) cands = candsBefore(peakQStart, run[0]);
            cands.sort((a, b) => a.p - b.p || a.q - b.q);
            let sum = 0; const picked = new Set();
            for (const c of cands) { if (sum >= deficitKwh) break; picked.add(c.q); sum += c.kwh; }
            peakNeed.plannedQ = picked.size;
            const cur = cands.find(c => c.q === peakQStart);
            // charge now when this quarter is one of the cheapest, or when the plan cannot cover it
            if (cur && (picked.has(peakQStart) || sum < deficitKwh)) peakReserveFillW = Math.min(cur.w, peakBattChargeMaxW);
        }
        // v4.10.4 (user 3/12 20:16): a hot-water reserve does not have to be held NOW when the
        // run is more than 1 h away and quarters before it that are cheaper than now (after
        // battery losses + the minimum net margin) can refill it from the minimum reserve with
        // 50 % slack. Then economic discharge may go down to the minimum reserve (default 5 %);
        // the charge plan above refills in the cheapest quarters. 3/12 20:12: SoC 18 %, 82.6 c,
        // SMART_HOLD_PEAK_RESERVE kept the battery idle for a run at night refilled at ~40 c.
        // Not for the extreme-price reserve (99 % before a block, v4.10.0) and not during a run.
        if (!xpNeed && run[0] > now + 3600000 && priceValid && Number.isFinite(fullAfnamePrice)) {
            const floorSoc = peakCfg.reserveSoc;
            const refillKwh = Math.max(0, reqSoc - floorSoc) / 100 * PEAK_BATT_KWH / 0.93;
            const marginC = Number.isFinite(Number(flow.get('smart_min_net_saving_c'))) ? Number(flow.get('smart_min_net_saving_c')) : 3.5;
            const cheap = candsBefore(peakQStart + PEAK_Q_MS, fillEnd).filter(c => c.p * PEAK_REFILL_LOSS + marginC <= fullAfnamePrice);
            const capKwh = cheap.reduce((a, c) => a + c.kwh, 0);
            if (capKwh >= refillKwh * 1.5) {
                peakHoldSoc = floorSoc;
                peakNeed.flex = true; peakNeed.floorSoc = floorSoc;
                peakNeed.cheapQ = cheap.length; peakNeed.cheapKwh = Math.round(capKwh * 10) / 10;
            }
        }
    }
    peakNeed = peakNeed || { soc: Math.ceil(reqSoc) };
    peakNeed.soc = Math.ceil(reqSoc);
    if (peakHoldSoc === null) peakHoldSoc = Math.ceil(reqSoc);
}
pg.status = peakStatus;
flow.set('peak_guard_state_v1', pg, PEAK_STORE);

const peakGuard = {
    v: 1, ts: now, enabled: peakCfg.enabled, active: peakActive, status: peakStatus,
    capW: peakCfg.capW, effCapW: peakEffCapW, monthPeakW: Math.round(peakMonthW),
    reserveSoc: peakReserveOn && peakNeed ? peakNeed.soc : 0, reserveCfgSoc: peakCfg.reserveSoc, reserveNeed: peakNeed,
    holdSoc: peakReserveOn && peakNeed ? Math.ceil(peakHoldSoc) : 0,   // v4.10.4: below this no economic discharge
    dhwPause: pg.dhwPauseQ === peakQStart, dhwW: Math.round(n(pg.dhwW, 12500)), houseW: Math.round(n(pg.houseW, 1000)),
    hpDhwW: Number.isFinite(pg.hpDhwW) ? Math.round(pg.hpDhwW) : null, hpWPerHz: Number.isFinite(pg.hpWPerHz) ? pg.hpWPerHz : null,
    allowedW: Math.round(peakAllowedW),
    quarterKwhSoFar: Math.round(pg.eWh) / 1000, quarterSecs: Math.round(pg.secs || 0),
    quarterForecastKw: Math.round((pg.eWh + Math.max(0, P_Grid_ctrl) * peakLeftS / 3600) * 4) / 1000,
    baseW: Math.round(peakBaseW), evReqW: Math.round(peakEvReqW), evMaxW: peakEvMaxW,
    evLimited: peakEvLimited, evCritical: peakEvCritical, shaveW: peakShaveW,
    battChargeMaxW: peakBattChargeMaxW, reserveFillW: peakReserveFillW,
    battFail: peakBattFail, evBusy: peakEvBusy,
    hpPause: pg.hpPause === true, evShaveMin: pg.evShaveStartTs ? Math.round((now - pg.evShaveStartTs) / 60000) : 0
};
flow.set('peak_guard_v1', peakGuard);
global.set('peak_guard_v1', peakGuard);

if (peakActive && peakEvMaxW < peakEvReqW) {
    evKwReq = peakEvMaxW >= EV_MIN_KW * 1000 ? Math.floor(peakEvMaxW / 100) / 10 : 0;
    reason.push('Peak guard: EV ' + (evKwReq > 0 ? 'limited to ' + evKwReq.toFixed(1) + ' kW' : 'paused') +
        ' (allowed ' + Math.round(peakAllowedW) + ' W, base ' + Math.round(peakBaseW) + ' W)');
}
if (peakShaveW > 0) reason.push('Peak guard: battery shaves ' + peakShaveW + ' W');
if (pg.hpPause) reason.push('Peak guard: space heating paused');
// ===================== END v4.6.0 PEAK GUARD =========================


// -------------------------
// Battery decision
// -------------------------
let battMode = s.battery_mode;
let battW = 0;
let battControl = 'AUTO';

if (battMode === 'CHARGE') {
    battControl = 'CHARGE';
    battW = -5000;
}
else if (battMode === 'HOLD') {
    battControl = 'HOLD';
    battW = 0;
}
else {

    // Negative afname has priority over forecast and over "EV active = hold".
    if (fullAfnameNegative) {
        if (connected && s.ev_enabled && evKwReq > 0) {
            const BATTERY_L1_CURRENT_LIMIT_A = 34;
            const BATTERY_MIN_CHARGE_W = 500;
            const BATTERY_MAX_CHARGE_W_LOCAL = batteryChargeLimitBySoc(SOC);

            let evCurrentA = clamp(
                (evKwReq * 1000) / (EV_DIV),
                0,
                16
            );

            let batteryChargeCurrentA = Math.max(0, -P_Batt_ctrl / 230);

            // I1 already includes the actual EV current.
            // So remove the actual EV current first, then reserve room for the EV target.
            let actualEvCurrentA = Actual_P_EV > 100
                ? clamp(Actual_P_EV / (EV_DIV), 0, 16)
                : 0;

            // I1 already excludes battery charging current.
            // Only remove actual EV current before reserving
            // capacity for the requested EV charging current.

            let currentWithoutBatteryAndEvA =
                I1 - actualEvCurrentA;

            let remainingBatteryCurrentA =
                BATTERY_L1_CURRENT_LIMIT_A -
                currentWithoutBatteryAndEvA -
                evCurrentA;
            let allowedBatteryChargeW =
                Math.floor(remainingBatteryCurrentA * 230 / 100) * 100;

            allowedBatteryChargeW = clamp(
                allowedBatteryChargeW,
                0,
                BATTERY_MAX_CHARGE_W_LOCAL
            );

            if (allowedBatteryChargeW >= BATTERY_MIN_CHARGE_W) {
                battControl = 'CHARGE';
                battW = -allowedBatteryChargeW;
                reason.push(`Negative afname: EV max, battery charging ${allowedBatteryChargeW}W with remaining L1 headroom`);
            } else {
                battControl = 'HOLD';
                battW = 0;
                reason.push('Negative afname: EV max, no L1 headroom for battery');
            }
        } else {
            battControl = 'CHARGE';
            battW = -batteryChargeLimitBySoc(SOC);
            reason.push('Negative afname: battery charging');
        }
    }
    else if (
        s.ems_mode === 'WINTER' &&
        winterBatteryPlan.active &&
        winterBatteryPlan.chargeNow &&
        SOC < 100
    ) {
        /*
         * Demand-aware WINTER charging.
         *
         * The planner calculates only the energy deficit required before the
         * next cheaper eligible opportunity (or the remaining planning horizon
         * if no cheaper opportunity exists).
         */
        let requestedBatteryChargeW =
            clamp(
                n(
                    winterBatteryPlan
                        .chargePowerW,
                    0
                ),
                0,
                batteryChargeLimitBySoc(
                    SOC
                )
            );

        let allowedBatteryChargeW =
            requestedBatteryChargeW;

        /*
         * If the EV happens to charge simultaneously, respect the existing
         * L1 current-headroom protection. The WINTER battery price logic
         * itself remains independent from the EV decision.
         */
        if (
            connected &&
            s.ev_enabled &&
            evKwReq > 0
        ) {
            const BATTERY_L1_CURRENT_LIMIT_A = 34;

            let evCurrentA =
                clamp(
                    (evKwReq * 1000) /
                    (EV_DIV),
                    0,
                    16
                );

            let batteryChargeCurrentA =
                Math.max(
                    0,
                    -P_Batt_ctrl / 230
                );

            let actualEvCurrentA =
                Actual_P_EV > 100
                    ? clamp(
                        Actual_P_EV /
                        (EV_DIV),
                        0,
                        16
                    )
                    : 0;

            // I1 already excludes battery charging current.
            // Do not subtract it a second time.

            let currentWithoutBatteryAndEvA =
                I1 -
                actualEvCurrentA;

            let remainingBatteryCurrentA =
                BATTERY_L1_CURRENT_LIMIT_A -
                currentWithoutBatteryAndEvA -
                evCurrentA;

            allowedBatteryChargeW =
                Math.floor(
                    remainingBatteryCurrentA *
                    230 /
                    100
                ) *
                100;

            allowedBatteryChargeW =
                clamp(
                    allowedBatteryChargeW,
                    0,
                    requestedBatteryChargeW
                );
        }

        if (
            allowedBatteryChargeW >= 500
        ) {
            battControl =
                'CHARGE';

            battW =
                -allowedBatteryChargeW;

            reason.push(
                `WINTER ${winterBatteryPlan.mode} battery charging: ` +
                `${allowedBatteryChargeW}W at ` +
                `${fullAfnamePrice.toFixed(2)} c/kWh; ` +
                `deficit ${n(winterBatteryPlan.deficitKwh).toFixed(2)}kWh`
            );
        }
        else {
            battControl =
                'HOLD';

            battW = 0;

            reason.push(
                'WINTER battery charging required, ' +
                'but insufficient L1/SoC charging headroom'
            );
        }
    }
    else if (
        s.ems_mode === 'WINTER' &&
        winterBatteryPlan.active &&
        winterBatteryPlan.holdNow
    ) {
        /*
         * Preserve battery energy for higher-price Home demand.
         * The planner only HOLDs when using the battery now would consume
         * energy that is economically more valuable before the next cheaper
         * charging opportunity.
         */
        battControl = 'HOLD';
        battW = 0;

        reason.push(
            winterBatteryPlan.status
        );
    }
    else if (forecastActive) {

        // ------------------------------------------------
        // REAL-TIME PV SURPLUS CHECK
        //
        // Grid:
        //   > 0 = import
        //   < 0 = export
        //
        // Battery:
        //   > 0 = discharge
        //   < 0 = charge
        //
        // Direct PV surplus available before battery:
        //
        //   -P_Grid - P_Batt
        //
        // Examples:
        //
        //   Grid -500W, Batt -2000W
        //   => 2500W genuine PV surplus
        //
        //   Grid +500W, Batt -2000W
        //   => 1500W genuine PV surplus
        // ------------------------------------------------

        let batteryReadTs =
            n(
                flow.get(
                    'diag_battery_power_read_ts'
                ),
                0
            );

        let batteryDataFresh =
            batteryReadTs > 0 &&
            (now - batteryReadTs) < 45000;

        let actualPvSurplusW = 0;

        if (
            gridDataFresh &&
            batteryDataFresh
        ) {
            actualPvSurplusW =
                Math.max(
                    0,
                    -P_Grid_ctrl -
                    P_Batt_ctrl
                );
        }


        // Forecast determines what we WANT to charge.
        // Actual surplus determines what we CAN charge
        // without deliberately importing from the grid.
        let allowedForecastChargeW =
            Math.min(
                Math.max(
                    0,
                    n(
                        forecastPlan
                            .chargePowerW,
                        0
                    )
                ),
                actualPvSurplusW,
                batteryChargeLimitBySoc(
                    SOC
                ),
                BATTERY_MAX_CHARGE_W
            );

        // Clean 100 W steps.
        allowedForecastChargeW =
            Math.floor(
                allowedForecastChargeW /
                100
            ) * 100;


        // Diagnostics
        flow.set(
            'forecast_actual_pv_surplus_w',
            Math.round(
                actualPvSurplusW
            )
        );

        flow.set(
            'forecast_actual_charge_allowed_w',
            allowedForecastChargeW
        );


        if (
            forecastPlan.chargeNow &&
            SOC < 99.5 &&
            gridDataFresh &&
            batteryDataFresh &&
            allowedForecastChargeW >=
            FORECAST_MIN_CHARGE_W
        ) {
            battControl = 'CHARGE';
            battW =
                -allowedForecastChargeW;

            reason.push(
                forecastPlan.note +
                ` | actual PV surplus ` +
                `${Math.round(actualPvSurplusW)}W`
            );
        }
        else {
            battControl = 'HOLD';
            battW = 0;

            if (
                forecastPlan.chargeNow &&
                (!gridDataFresh ||
                    !batteryDataFresh)
            ) {
                reason.push(
                    'Forecast charge waiting: ' +
                    'real-time power data stale'
                );
            }
            else if (
                forecastPlan.chargeNow &&
                actualPvSurplusW <
                FORECAST_MIN_CHARGE_W
            ) {
                reason.push(
                    `Forecast charge waiting: ` +
                    `actual PV surplus only ` +
                    `${Math.round(actualPvSurplusW)}W`
                );
            }
            else {
                reason.push(
                    forecastPlan.note
                );
            }
        }
    }

    else if (batteryEvSupportActive) {
        /*
         * Battery → EV support
         *
         * Battery support is allowed only when Manual EV is active.
         * In Manual + Solar mode, battery support may cover the Manual
         * minimum, but may not support EV charging above that minimum.
         */

        let maxBatterySupportW =
            clamp(
                n(s.battery_ev_support_max_kw, 3) * 1000,
                500,
                5000
            );

        /*
         * Reconstruct grid demand before current battery discharge.
         *
         * P_Batt_ctrl > 0 means the battery is already discharging.
         */
        let gridNeedWithoutBatteryW =
            P_Grid_ctrl +
            Math.max(0, P_Batt_ctrl);

        /*
 * Manual EV battery support aims for zero grid import.
 *
 * Do not use GRID_TARGET_W here. That 800 W target is only intended
 * for Solar EV surplus regulation.
 */
        let requiredSupportW =
            Math.max(
                0,
                gridNeedWithoutBatteryW -
                BATTERY_EV_GRID_TARGET_W
            );

        /*
         * Ignore very small residual deviations to prevent battery-command
         * chatter around zero grid power.
         */
        if (
            requiredSupportW <
            BATTERY_EV_GRID_DEADBAND_W
        ) {
            requiredSupportW = 0;
        }
        /*
         * Manual + Solar:
         *
         * Battery may only support up to the Manual EV target.
         * EV power above Manual must be supplied by solar.
         */
        let manualTargetW =
            Math.max(0, manualKw * 1000);

        let evPowerAboveManualW =
            Math.max(
                0,
                Actual_P_EV - manualTargetW
            );

        requiredSupportW =
            Math.max(
                0,
                requiredSupportW - evPowerAboveManualW
            );

        let requestedBatteryDischargeW =
            clamp(
                Math.round(requiredSupportW / 100) * 100,
                0,
                maxBatterySupportW
            );

        if (
            requestedBatteryDischargeW >=
            BATTERY_EV_SUPPORT_MIN_W
        ) {
            battControl = 'DISCHARGE';
            battW = requestedBatteryDischargeW;

            reason.push(
                `Battery supports Manual EV with ` +
                `${requestedBatteryDischargeW}W; ` +
                `grid target ${BATTERY_EV_GRID_TARGET_W}W; ` +
                `maximum ${Math.round(maxBatterySupportW)}W`
            );
        }
        else {
            /*
             * No discharge is required.
             * The battery may still absorb genuine remaining PV surplus.
             */

            let batterySocLimitW =
                batteryChargeLimitBySoc(SOC);

            let batteryAlreadyChargingW =
                Math.max(0, -P_Batt_ctrl);

            let surplusAvailableForBatteryW =
                Math.max(
                    0,
                    batteryAlreadyChargingW - P_Grid_ctrl
                );

            let requestedBatteryChargeW =
                clamp(
                    Math.round(
                        surplusAvailableForBatteryW / 100
                    ) * 100,
                    0,
                    batterySocLimitW
                );

            if (
                requestedBatteryChargeW >=
                BATTERY_EV_SUPPORT_MIN_W
            ) {
                battControl = 'CHARGE';
                battW = -requestedBatteryChargeW;

                reason.push(
                    `Battery EV support enabled; no discharge needed, ` +
                    `absorbing ${requestedBatteryChargeW}W PV surplus`
                );
            }
            else {
                battControl = 'HOLD';
                battW = 0;

                reason.push(
                    'Battery EV support enabled; no discharge or PV-surplus charge needed'
                );
            }
        }
    }
    else if (Actual_P_EV > 100 || evKwReq > 0) {
        /*
         * EV charging is active without Battery → EV support.
         *
         * Battery discharge is blocked.
         *
         * For Solar-only EV, do not actively command battery charging while
         * the EV target is being regulated. Let EV control settle first.
         * Otherwise the EV and battery compete for the same changing surplus.
         */
        if (
            s.ev_solar &&
            !hasManualOrTimer
        ) {
            battControl = 'HOLD';
            battW = 0;

            reason.push(
                'Solar-only EV active: battery held to prevent EV/battery control cycling'
            );
        }
        else {
            const BATTERY_MIN_SURPLUS_CHARGE_W = 300;

            let batterySocLimitW =
                batteryChargeLimitBySoc(SOC);

            /*
             * Direct physical surplus after current EV and home consumption.
             *
             * Do not base the next battery command on existing battery charge,
             * because measured battery power has a slower update interval.
             */
            let directBatterySurplusW = Math.max(
                0,
                P_PV -
                P_Home -
                Actual_P_EV -
                GRID_TARGET_W
            );

            let requestedBatteryChargeW =
                clamp(
                    Math.round(
                        directBatterySurplusW / 100
                    ) * 100,
                    0,
                    batterySocLimitW
                );

            if (
                requestedBatteryChargeW >=
                BATTERY_MIN_SURPLUS_CHARGE_W &&
                batterySocLimitW > 0
            ) {
                battControl = 'CHARGE';
                battW = -requestedBatteryChargeW;

                reason.push(
                    `EV active: battery discharge blocked; ` +
                    `absorbing ${requestedBatteryChargeW}W direct PV surplus`
                );
            }
            else {
                battControl = 'HOLD';
                battW = 0;

                reason.push(
                    'EV active: battery discharge blocked; no direct PV surplus available'
                );
            }
        }
    }
    else {
        battControl = 'AUTO';
        battW = 0;
    }
}
// ----------------------------------------------------
// FINAL WINTER BATTERY DASHBOARD STATUS
// ----------------------------------------------------

let winterBatteryStatus =
    winterBatteryPlan.status;

let winterBatteryChargingNow = false;
let winterBatteryHoldingNow = false;
let winterBatteryPostponed =
    winterBatteryPlan.postponed === true;

if (s.ems_mode === 'WINTER') {

    if (battMode === 'CHARGE') {
        winterBatteryStatus =
            'Charging now — manual BAT CHARGE';

        winterBatteryChargingNow = true;
        winterBatteryHoldingNow = false;
    }

    else if (battMode === 'HOLD') {
        winterBatteryStatus =
            'Not charging — manual BAT HOLD';

        winterBatteryHoldingNow = true;
        winterBatteryPostponed = false;
    }

    else if (fullAfnameNegative) {
        if (battControl === 'CHARGE') {
            winterBatteryStatus =
                'Charging now — negative electricity price';

            winterBatteryChargingNow = true;
        }
        else {
            winterBatteryStatus =
                'Not charging — insufficient L1 headroom';
        }

        winterBatteryHoldingNow = false;
        winterBatteryPostponed = false;
    }

    else if (winterBatteryPlan.chargeNow) {
        if (
            battControl === 'CHARGE' &&
            battW < 0
        ) {
            winterBatteryStatus =
                `${winterBatteryPlan.status} | actual ${Math.abs(Math.round(battW))}W`;

            winterBatteryChargingNow = true;
        }
        else {
            winterBatteryStatus =
                'Charging required — waiting for L1/SoC charging headroom';
        }

        winterBatteryHoldingNow = false;
        winterBatteryPostponed = false;
    }

    else if (
        winterBatteryPlan.holdNow &&
        battControl === 'HOLD'
    ) {
        winterBatteryStatus =
            winterBatteryPlan.status;

        winterBatteryHoldingNow = true;
        winterBatteryPostponed = true;
    }
}

winterBatteryPlan.status =
    winterBatteryStatus;

flow.set(
    'winter_battery_plan',
    winterBatteryPlan
);

// -------------------------
// Solar decision
// -------------------------
let solarKw = 10;

const SOLAR_NEG_INJECTION_MARGIN_W = 800;

if (s.solar_mode === 'MANUAL') {
    solarKw = clamp(n(s.solar_kw, 10), 0, 10);
}

else if (probeActive && evAvailableForCharging) {
    solarKw = 10;
    reason.push('Solar probe active');
}
else {
    if ((s.ems_mode === 'SUMMER' || ['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)) && injectieNegative && fullAfnameNegative) {
        solarKw = 0;
        reason.push('Negative injectie + negative afname: PV stopped, charge from grid');
    }
    else if ((s.ems_mode === 'SUMMER' || ['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)) && injectieNegative && !fullAfnameNegative) {
        let batteryAllowanceW = batteryChargeLimitBySoc(SOC);

        let evTargetW = connected && s.ev_enabled
            ? Math.round(evKwReq * 1000)
            : 0;

        let desiredPvW =
            Math.max(0, P_Home) +
            Math.max(0, evTargetW) +
            Math.max(0, batteryAllowanceW) +
            SOLAR_NEG_INJECTION_MARGIN_W;

        // Anti-cycling:
        // If we are importing only briefly/moderately, do not aggressively change down.
        // Keep at least the previous solar limit during the allowed grace window.
        if (P_Grid_ctrl > 0 && allowTemporaryGridImport('PV_negative_injection_import_grace_start')) {
            desiredPvW = Math.max(desiredPvW, prevSolarKw * 1000);
            reason.push('Negative injectie: temporary import grace active');
        }
        else if (P_Grid_ctrl <= 0) {
            flow.set('PV_negative_injection_import_grace_start', 0);
        }

        solarKw = clamp(Math.ceil(desiredPvW / 100) / 10, 0, 10);

        reason.push(
            `Negative injectie, positive afname: PV limited to ${solarKw.toFixed(1)}kW for home + battery allowance + EV, target import 800W`
        );
    }
    else if (evAvailableForCharging && s.ev_solar) {
        solarKw = 10;
        reason.push('Solar EV active: PV forced to max');
    }

    else if (forecastActive) {
        solarKw = 10;
        reason.push('Forecast based: PV open for export/charging');
    }
    else if (SOC < 95) {
        solarKw = 10;
        reason.push('Battery below 95%: PV forced to max');
    }
    else {
        solarKw = 10;
    }
}

// ----------------------------------------------------
// FAIL SAFE: stale SMA Home Manager / grid data
// ----------------------------------------------------

if (!gridDataFresh) {

    // Grid current/import is unknown:
    // stop controllable loads that depend on it.
    evKwReq = 0;

    // Release battery back to SMA's own control.
    battControl = 'AUTO';
    battW = 0;

    // Do not curtail PV based on stale grid measurements.
    solarKw = 10;

    safety = true;

    reason.push(
        'Grid data stale: EV stopped, battery AUTO, PV open'
    );
}

// ============================================================
// EV CHARGING — BATTERY DISCHARGE PROTECTION
// ============================================================
//
// Rule:
// When the EV is charging or charging is requested:
//
// - Battery CHARGE is allowed.
// - Battery HOLD is allowed.
// - Battery DISCHARGE is prohibited.
// - Battery AUTO is replaced by HOLD.
//
// This preserves economically attractive WINTER charging,
// negative-price charging and eligible PV-surplus charging.
//
// The safeguard takes priority over optional Battery -> EV
// support and over an AUTO fallback during stale grid data.
// ============================================================

const evActiveForBatteryProtection =
    Actual_P_EV > 100 ||
    evKwReq > 0;

if (
    evActiveForBatteryProtection &&
    (
        battControl === 'DISCHARGE' ||
        battControl === 'AUTO'
    )
) {

    battControl = 'HOLD';
    battW = 0;

    // Prevent the Battery -> EV support flag from
    // reporting an active discharge-support decision.
    batteryEvSupportActive = false;

    reason.push(
        'EV active: battery discharge prohibited; ' +
        'HOLD unless price/PV charging is selected'
    );

}

// v4.13.3: battery forced to SMA AUTO by a data/safety block or a Modbus fault latch. The EMS can
// not hold the battery then, and SMA AUTO would feed the EV from the battery (25/12 01:29-01:44:
// up to 5 kW). Pause the EV until the battery route is normal again (15 s on / 30 s off).
// Only routes that are NOT caused by EV demand (no deadlock with the EV-protection HOLD).
const BATT_FB_ROUTES = ['SMART_SAFETY_FALLBACK_SMA_AUTO', 'SMART_RECOVERY_STABILIZING_SMA_AUTO',
    'SMART_WAIT_QUARTER_PLAN_SMA_AUTO', 'SMART_INVALID_ACTION_SMA_AUTO', 'MODBUS_FAULT_LATCHED_MANUAL_RESET_REQUIRED',
    'FAILSAFE_AUTO_REQUEST', 'SMA_EV_PROTECTION_UNAVAILABLE_AUTO_FALLBACK'];
const prevRouteV3 = flow.get('ems_unified_battery_route_v3') || {};
const fbLatchedNow = flow.get('ems_writer_fault_latched') === true;
const fbRouteNow = fbLatchedNow || (prevRouteV3.actualControl === 'AUTO' &&
    BATT_FB_ROUTES.includes(String(prevRouteV3.status || '')) &&
    Number.isFinite(Number(prevRouteV3.updatedTs)) && now - Number(prevRouteV3.updatedTs) < 60000);
const evBattFb = context.get('ev_batt_fb_v4133') || { since: 0, okSince: 0, active: false, route: '', warned: false };
if (fbRouteNow) {
    evBattFb.okSince = 0;
    if (!evBattFb.since) evBattFb.since = now;
    evBattFb.route = fbLatchedNow ? 'MODBUS_FAULT_LATCHED' : String(prevRouteV3.status || '');
    if (now - evBattFb.since >= 15000) evBattFb.active = true;
} else {
    evBattFb.since = 0;
    if (evBattFb.active) {
        if (!evBattFb.okSince) evBattFb.okSince = now;
        if (now - evBattFb.okSince >= 30000) { evBattFb.active = false; evBattFb.warned = false; }
    }
}
const evBattFbAllowed = manualActive && s.battery_ev_support_enabled === true;   // user allows battery -> EV
// v4.14.3 (user 1/1): time limit. After 45 min of fallback the EV charges again when the user's goal
// needs it: manual charging, or SMART DOEL whose ready time is at risk (time left <= time needed x 1,15
// + 30 min, or deadline passed). SMART PRIJS / PV have no deadline and stay paused.
const EV_FB_LIMIT_MS = 45 * 60000;
let evBattFbOverride = '';
if (evBattFb.active && evBattFb.since && now - evBattFb.since >= EV_FB_LIMIT_MS && evKwReq > 0 && connected) {
    if (manualActive) evBattFbOverride = 'MAN';
    else if (smartEvActive) {
        const spF = flow.get('ev_smart_plan_v1') || {};
        const dlF = Number(spF.deadlineTs), needF = Number(spF.needKwh), kwF = Math.max(1, Number(spF.chargeKw) || EV_MAX_KW);
        if (spF.state === 'DEADLINE_PASSED' || (Number.isFinite(dlF) && Number.isFinite(needF) && needF > 0 &&
            dlF - now <= needF / kwF * 3600000 * 1.15 + 1800000)) evBattFbOverride = 'DEADLINE';
    }
}
if (evBattFbOverride && !evBattFb.overrideWarned) {
    node.warn('EV laadt ondanks batterij-noodstand (' + evBattFb.route + ', > 45 min): ' +
        (evBattFbOverride === 'MAN' ? 'handmatig laden' : 'SMART DOEL-tijdstip in gevaar') + ' - de batterij kan de wagen mee voeden');
    evBattFb.overrideWarned = true;
}
if (!evBattFb.active) evBattFb.overrideWarned = false;
if (evBattFbOverride) reason.push('EV: battery fallback > 45 min -> charging anyway (' + evBattFbOverride + ')');
const evBattFbPause = evBattFb.active && !evBattFbAllowed && !evBattFbOverride && connected && s.ev_enabled === true;
if (evBattFbPause) {
    if ((evKwReq > 0 || Actual_P_EV > 100) && !evBattFb.warned) {
        node.warn('EV gepauzeerd: batterij in noodstand (' + evBattFb.route + '), SMA AUTO zou de wagen laden');
        evBattFb.warned = true;
    }
    if (evKwReq > 0) reason.push('EV paused: battery in SMA AUTO fallback (' + evBattFb.route + ')');
    evKwReq = 0;
}
context.set('ev_batt_fb_v4133', evBattFb);
flow.set('ev_batt_fallback_pause_v1', { active: evBattFbPause, since: evBattFb.since || null, route: evBattFb.route,
    override: evBattFbOverride || null, ts: now });

let evA = evKwReq > 0 ? clamp((evKwReq * 1000) / (EV_DIV), 6, 16) : 0;
// v4.12.0: evcc keep-alive alert (EV-data parser) -> shown in the EMS status line
const evApiAlert = flow.get('ev_api_alert_v1');
const evApiAlertText = evApiAlert && evApiAlert.active ? ' | EV-DATA: ' + String(evApiAlert.text || '').slice(0, 80) : '';

if (!connected || !s.ev_enabled || evFullThisConnection) {
    evKwReq = 0;
    evA = 0;
}

flow.set('ems_ev_kw_target', evKwReq);
flow.set('ems_ev_a_target', evA);
flow.set('ems_battery_target_w', battW);
flow.set('ems_battery_control', battControl);
flow.set('ems_safety_active', safety);
flow.set('ems_available_solar_for_ev_w', availableSolarForEV);
flow.set('ems_solar_target_kw', solarKw);

function tsText(ts) {
    if (!ts || !isFinite(Number(ts))) return '--';
    return new Date(Number(ts)).toLocaleTimeString('nl-BE', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    });
}

let evReason = 'Normal logic';
// v4.12.2: compact EV decision for 'Log EMS history 24h' (why the EV did / did not charge)
flow.set('ems_ev_decision_v1', {
    v: 1, ts: now, kw: Math.round(evKwReq * 10) / 10, a: Math.round(evA * 10) / 10, ph: EV_PH,
    why: !connected ? 'NC' : !s.ev_enabled ? 'OFF' : evBattFbPause ? 'BATT_FB' : evFullThisConnection ? 'FULL'
        : fullAfnameNegative ? 'NEG' : priceEvActive ? (priceKw > 0 ? 'PRICE' : 'PRICE_WAIT')
        : smartEvActive ? (smartPlanCharge ? 'SMART' : smartPvActive ? 'SMART_PV' : 'SMART_WAIT')
        : winterEvPriceActive ? 'WINTER' : manualActive && manualKw > 0 ? 'MAN'
        : s.ev_solar ? 'SOLAR' : 'IDLE',
    peak: peakEvLimited ? (peakEvMaxW > 0 ? 'LIM' : 'PAUSE') : '',
    room: Math.round((Math.min(peakAllowedW, peakTargetW) - peakBaseW) / 100) / 10,
    st: String(flow.get('smart_ev_state_code') || ''), full: evFullThisConnection,
    // v4.12.4 diagnostics of the phase manager (14-15/12: no 1-phase switch live, simulation does switch)
    pm: { w: phWant, r: String(phWhy).slice(0, 40), au: phAuto, fr: EV_PH_FRESH,
        age: EV_PH_STATE.ts ? Math.round((now - Number(EV_PH_STATE.ts)) / 1000) : null,
        el: phEligible, gm: phGridMode, pg: phPgFresh, rk: phRoomKw === null ? null : Math.round(phRoomKw * 10) / 10,
        l1: phL1A, sw: phm.switches, dh: phDhwSoon, bl: phSafetyBlocked, s1: phm.since1 ? Math.round((now - phm.since1) / 1000) : 0 }
});
let batteryReason = 'Normal logic';
let solarReason = 'Normal logic';

if (!connected) {
    evReason = 'EV not connected';
}
else if (!s.ev_enabled) {
    evReason = 'EV master disabled';
}
else if (evBattFbPause) {
    evReason = 'EV paused: battery in SMA AUTO fallback (' + evBattFb.route + ')';   // v4.13.3
}
else if (fullAfnameNegative && evKwReq > 0) {
    evReason = 'Negative afname price: EV max charge';
}
else if (evFullThisConnection) {
    evReason = 'EV appears full: paused, re-test ' + (function () {
        const rt = n(flow.get('EV_full_set_ts'), 0) + EV_FULL_RETRY_MS;
        return new Date(rt).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' });
    })() + ' (or change EV mode / replug)';
}
else if (priceEvActive && priceKw > 0 && evKwReq > 0) {
    evReason = 'PRICE EV: charging (' + priceEvInfo.priceNowC + ' <= ' + priceEvInfo.thresholdC + ' c/kWh)';
}
else if (smartEvActive) {
    const st = smartEvInfo ? smartEvInfo.state : 'NO_PLAN';
    evReason = !smartEvInfo || !smartEvInfo.planFresh ? 'SMART EV: no fresh plan, charging (safe default)' :
        evKwReq > 0 ? 'SMART EV: charging (' + st + ')' : 'SMART EV: waiting (' + st + ')';
}
else if (winterEvPriceActive) {
    evReason =
        `WINTER cheap price: minimum ` +
        `${winterEvTargetKw.toFixed(1)}kW ` +
        `at ${fullAfnamePrice.toFixed(2)} c/kWh`;
}
else if (manualActive && manualKw > 0) {
    evReason =
        `Manual EV: ${manualKw.toFixed(1)}kW`;
}
else if (priceEvActive && !(s.ev_solar && evKwReq > 0)) {
    evReason = 'PRICE EV: waiting (' + (priceEvInfo ? priceEvInfo.state : 'NO_PLAN') +
        (priceEvInfo && priceEvInfo.priceNowC !== null && priceEvInfo.priceNowC > priceEvInfo.thresholdC ? ', ' + priceEvInfo.priceNowC + ' > ' + priceEvInfo.thresholdC + ' c/kWh' : '') + ')';   // v4.13: only when above the threshold
}
else if (s.ev_timer && schedulerActive && timerKw > 0) {
    evReason = `Timer EV active: ${timerKw.toFixed(1)}kW`;
}
else if (s.ev_solar && evKwReq > 0) {
    evReason = 'Solar EV: surplus/grace logic active';
}
else if (s.ev_solar) {
    evReason = 'Solar EV: waiting for sufficient surplus';
}

if (
    battControl === 'DISCHARGE' &&
    battW > 0 &&
    batteryEvSupportActive
) {
    batteryReason =
        `Battery supports Manual EV with ` +
        `${Math.round(battW)}W; ` +
        `SoC ${Math.round(SOC)}%`;
}
else if (
    battControl === 'CHARGE' &&
    battW < 0 &&
    fullAfnameNegative &&
    connected &&
    s.ev_enabled
) {
    batteryReason =
        'Negative afname: EV priority, battery limited by L1 headroom';
}
else if (
    battControl === 'CHARGE' &&
    battW < 0 &&
    fullAfnameNegative
) {
    batteryReason =
        'Negative afname: battery charging';
}
else if (
    s.ems_mode === 'WINTER' &&
    winterBatteryPlan.chargeNow &&
    battControl === 'CHARGE' &&
    battW < 0
) {
    batteryReason =
        `WINTER ${winterBatteryPlan.mode}: charging ` +
        `${Math.abs(Math.round(battW))}W at ` +
        `${fullAfnamePrice.toFixed(2)} c/kWh; ` +
        `planned deficit ${n(winterBatteryPlan.deficitKwh).toFixed(2)}kWh`;
}
else if (
    s.ems_mode === 'WINTER' &&
    winterBatteryPlan.chargeNow &&
    battControl === 'HOLD'
) {
    batteryReason =
        'WINTER battery charging required, but insufficient L1/SoC headroom';
}
else if (
    s.ems_mode === 'WINTER' &&
    winterBatteryPlan.holdNow &&
    battControl === 'HOLD'
) {
    batteryReason =
        winterBatteryPlan.status;
}
else if (
    s.ems_mode === 'WINTER' &&
    winterBatteryPlan.active &&
    !winterBatteryPlan.chargeNow
) {
    batteryReason =
        winterBatteryPlan.status +
        (
            battControl === 'HOLD' &&
                !winterBatteryPlan.holdNow
                ? ' | battery held by existing EV protection'
                : ''
        );
}
else if (forecastActive) {
    batteryReason =
        forecastPlan.note || 'Forecast-based charging';
}

else if (
    battControl === 'CHARGE' &&
    battW < 0 &&
    batteryEvSupportActive
) {
    batteryReason =
        'Battery EV support enabled; remaining PV surplus charges battery';
}
else if (
    battControl === 'HOLD' &&
    batteryEvSupportActive
) {
    batteryReason =
        'Battery EV support enabled; no battery support currently required';
}
else if (
    battControl === 'CHARGE' &&
    battW < 0 &&
    (Actual_P_EV > 100 || evKwReq > 0)
) {
    batteryReason =
        'EV active: battery discharge blocked; remaining PV surplus charges battery';
}
else if (
    battControl === 'HOLD' &&
    (Actual_P_EV > 100 || evKwReq > 0)
) {
    batteryReason =
        'EV active: battery discharge blocked; no remaining PV surplus';
}
else if (battControl === 'HOLD') {
    batteryReason = 'Battery hold mode';
}
else if (battControl === 'AUTO') {
    batteryReason = 'Battery AUTO';
}
if (probeActive && evAvailableForCharging) {
    solarReason = 'Solar probe active';
}
else if ((s.ems_mode === 'SUMMER' || ['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)) && injectieNegative && fullAfnameNegative) {
    solarReason = 'Negative injectie + negative full afname: PV stopped, grid charging preferred';
}
else if ((s.ems_mode === 'SUMMER' || ['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)) && injectieNegative && !fullAfnameNegative) {
    solarReason = 'Negative injectie, positive full afname: PV limited for local use';
}
else if (evAvailableForCharging && s.ev_solar) {
    solarReason = 'Solar EV active: PV forced to max';
}

else if (forecastActive) {
    solarReason = 'Forecast active: PV open';
}
else if (SOC < 95) {
    solarReason = 'Battery below 95%: PV open';
}

let nextProbeText = 'not scheduled';
let probeStatus = 'inactive';

if (probeActive) {
    let remainingMs = Math.max(0, SOLAR_PROBE_DURATION_MS - probeAge);
    probeStatus = `active, ${Math.round(remainingMs / 1000)}s remaining`;
    nextProbeText = 'probe running now';
}
else if (probeAllowed) {
    let nextProbeTs = Math.max(now, probeLast + SOLAR_PROBE_INTERVAL_MS);
    nextProbeText = tsText(nextProbeTs);
}
else {
    probeStatus = 'not allowed now';
}

let importGraceText = 'inactive';
let graceStart = n(flow.get('EV_solar_import_grace_start'), 0);
if (graceStart > 0) {
    let importW = Math.max(0, P_Grid_ctrl);
    let ageSec = Math.round((now - graceStart) / 1000);
    importGraceText = `${Math.round(importW)}W import, ${ageSec}s elapsed`;
}

let decisionTrace = [];

decisionTrace.push(`${s.ems_mode} mode`);

if (priceValid) {
    decisionTrace.push(`Price data OK: afname ${buy.toFixed(2)}, injectie ${sell.toFixed(2)}`);
} else {
    decisionTrace.push('Price data invalid');
}

if (connected) decisionTrace.push('EV connected');
else decisionTrace.push('EV not connected');

if (s.ev_enabled) decisionTrace.push('EV charging enabled');
else decisionTrace.push('EV charging disabled');

decisionTrace.push(evReason);
decisionTrace.push(batteryReason);
decisionTrace.push(solarReason);

if (safety) {
    decisionTrace.push('Safety intervention active');
}

if (s.ems_mode === 'WINTER') {
    if (winterBatteryPriceMode === 'RELATIVE') {
        decisionTrace.push(
            `WINTER battery strategy RELATIVE rolling: ` +
            `delta ${winterBatteryDelta.toFixed(2)} c/kWh; ` +
            `known to ${winterBatteryPlan.horizonEndText || '--'}`
        );
    }
    else {
        decisionTrace.push(
            `WINTER battery strategy ABSOLUTE: <= ${winterBatteryThreshold.toFixed(2)} c/kWh; ` +
            `known to ${winterBatteryPlan.horizonEndText || '--'}`
        );
    }

    if (winterBatteryPlan.highestFuturePrice !== null) {
        decisionTrace.push(
            `Future peak ${Number(winterBatteryPlan.highestFuturePrice).toFixed(2)} c/kWh ` +
            `at ${winterBatteryPlan.highestFutureTime}`
        );
    }

    decisionTrace.push(
        `WINTER battery: ${winterBatteryStatus}`
    );
}

flow.set('ems_decision_dashboard', {
    lastDecisionTs: now,
    nextDecisionTs: now + 5000,

    mode: s.ems_mode,
    priceValid,
    buy,
    sell,
    quarter: q,

    evConnected: connected,
    evEnabled: s.ev_enabled,
    evSolar: s.ev_solar,
    evManual: s.ev_manual,
    manualActive,
    evManualKw: s.ev_manual_kw,
    evTimer: false,
    evPrice: s.ev_price === true,
    evPriceThresholdC: s.ev_price_threshold_c ?? null,
    evPriceKw: priceKw,

    batteryMode: s.battery_mode,
    soc: SOC,

    solarMode: s.solar_mode,

    forecastBased: s.forecast_based,
    forecastEvEnabled: s.forecast_ev_enabled,
    forecastEvKwh: s.forecast_ev_kwh,

    evTargetKw: evKwReq,
    evTargetA: evA,
    evActualW: Actual_P_EV,
    evReason,

    batteryTargetW: battW,
    batteryControl: battControl,
    batteryReason,
    batteryEvSupportEnabled:
        s.battery_ev_support_enabled,

    batteryEvSupportMaxKw:
        s.battery_ev_support_max_kw,

    batteryEvSupportActive,


    winterBatteryPriceMode:
        winterBatteryPriceMode,

    winterBatteryThreshold:
        n(s.winter_battery_threshold),

    winterBatteryDelta:
        n(s.winter_battery_delta, 5),

    winterBatteryHorizonEnd:
        winterBatteryPlan.horizonEndText,

    winterBatteryHighestFuturePrice:
        winterBatteryPlan.highestFuturePrice,

    winterBatteryHighestFutureTime:
        winterBatteryPlan.highestFutureTime,

    winterBatteryNextLowerPrice:
        winterBatteryPlan.nextLowerPrice,

    winterBatteryNextLowerTime:
        winterBatteryPlan.nextLowerTime,

    winterBatteryProtectedDemandKwh:
        winterBatteryPlan.protectedDemandKwh,

    winterBatteryPlan,

    winterBatteryStatus,

    winterBatteryChargingNow,

    winterBatteryHoldingNow,

    winterBatteryPostponed,

    solarTargetKw: solarKw,
    pvActualW: P_PV,
    solarReason,

    evFullThisConnection,
    evFullNoPowerStart,

    evState,

    probeStatus,
    nextProbeText,
    importGraceText,

    trace: decisionTrace,
    safety
});

let evMsg = { payload: evA, topic: 'EV current A' };
let batEnable = { payload: (battControl === 'AUTO' ? 803 : 802), topic: 'Battery external control' };
let batPower = { payload: battW, topic: 'Battery power W' };
let solarMsg = { payload: solarKw, topic: 'Solar limit kW' };

let probeText = probeActive
    ? ` | ⚠️ SOLAR CHECK ACTIVE ${(Math.max(0, SOLAR_PROBE_DURATION_MS - probeAge) / 1000).toFixed(0)}s`
    : '';

let forecastText = forecastActive
    ? ` | Forecast ON need ${n(forecastPlan.requiredKwh).toFixed(1)}kWh q${q} ${forecastPlan.currentSelected ? 'CHARGE' : 'HOLD'}`
    : (s.forecast_based ? ' | Forecast waiting for PV/price data' : '');

let status = {
    payload: `${s.ems_mode} | EV enabled ${s.ev_enabled ? 'ON' : 'OFF'} | EV target ${evKwReq.toFixed(1)}kW (${evA.toFixed(1)}A, ${EV_PH} phase${EV_PH === 1 ? '' : 's'})${evApiAlertText} | EV actual ${(Actual_P_EV / 1000).toFixed(1)}kW | SolarForEV ${(availableSolarForEV / 1000).toFixed(1)}kW | Batt ${battControl} | Solar ${solarKw.toFixed(1)}kW${forecastText}${probeText}${safety ? ' | SAFETY ' + reason.join(', ') : reason.length ? ' | ' + reason.join(', ') : ''}`,
    color: (safety || probeActive) ? 'orange' : 'green'
};

let phase = {
    payload: `L1 ${I1.toFixed(1)}A | L2 ${I2.toFixed(1)}A | L3 ${I3.toFixed(1)}A | EV ${Actual_I1_EV.toFixed(1)}/${Actual_I2_EV.toFixed(1)}/${Actual_I3_EV.toFixed(1)}A`,
    color: Math.max(I1, I2, I3) > 35 ? 'red' : 'black'
};

const THRESHOLD = 50;

let powerMsg = {
    payload: {
        grid_w: P_Grid,
        pv_w: P_PV,
        batt_w: P_Batt,
        home_w: P_Home,
        soc: SOC,
        ev_w: Actual_P_EV,
        total_load_w: P_Total_Load,
        ev_target_kw: evKwReq,
        ev_target_a: evA,
        available_solar_for_ev_w: availableSolarForEV,
        solar_target_kw: solarKw,
        ev_enabled: s.ev_enabled,
        ev_manual: s.ev_manual,
        ev_manual_active: manualActive,
        ev_manual_kw: manualKw,
        ev_solar: s.ev_solar,
        solar_probe_active: probeActive,
        forecast_based: forecastActive,
        forecast_plan: forecastPlan,
        ev_full: evFullThisConnection,
        ev_state: evState
    },
    P_Grid: P_Grid,
    P_Batt: P_Batt,
    P_PV: P_PV,
    P_EV: Actual_P_EV,
    Battery_Soc: SOC,
    EV_Connected: connected,
    P_Home: P_Home,
    P_Total_Load_Including_EV: P_Total_Load,
    battery_ev_support_enabled:
        s.battery_ev_support_enabled,

    battery_ev_support_max_kw:
        s.battery_ev_support_max_kw,

    battery_ev_support_active:
        batteryEvSupportActive,
};

// Display only: use a SINGLE coherent arithmetic snapshot instead of mixing
// smoothed Home (4x + EMS average) with instantaneous Grid/PV/Battery/EV.
// The control and safety decisions above remain exactly as computed.
const displaySnap = flow.get('ems_energy_display_snapshot_v336');
if (displaySnap && Number.isFinite(displaySnap.ts) &&
    now >= displaySnap.ts && now - displaySnap.ts <= 12000) {
    powerMsg.P_Grid = displaySnap.grid.tot;
    powerMsg.P_PV = displaySnap.pv.tot;
    powerMsg.P_Batt = displaySnap.batt.tot;
    powerMsg.P_EV = displaySnap.ev.tot;
    powerMsg.P_Home = displaySnap.home.tot;
    powerMsg.Battery_Soc = displaySnap.batt.soc;
    powerMsg.displayStatus = displaySnap.status;
    powerMsg.displayDetail = displaySnap.detail;
    powerMsg.displayAgeSec = Math.round((now - displaySnap.ts) / 1000);
} else {
    powerMsg.P_Home = null;
    powerMsg.displayStatus = 'SNAPSHOT_MISSING';
    powerMsg.displayDetail = 'Waiting for energy snapshot; do not interpret sums';
}
// Flow arrows are derived exclusively from displayed (same-tick) numbers.
const P_PV_display = Number(powerMsg.P_PV) || 0;
const P_Batt_display = Number(powerMsg.P_Batt) || 0;
const P_Grid_display = Number(powerMsg.P_Grid) || 0;
const P_Home_display = Number(powerMsg.P_Home) || 0;
const Actual_P_EV_display = Number(powerMsg.P_EV) || 0;
powerMsg.showPV_Home = P_PV_display > THRESHOLD && P_Home_display > THRESHOLD;
powerMsg.showPV_EV = P_PV_display > THRESHOLD && Actual_P_EV_display > THRESHOLD;
powerMsg.showPV_Batt = P_PV_display > THRESHOLD && P_Batt_display < -THRESHOLD;
powerMsg.showPV_Grid = P_PV_display > THRESHOLD && P_Grid_display < -THRESHOLD;
powerMsg.showBatt_Home = P_Batt_display > THRESHOLD && P_Home_display > THRESHOLD;
powerMsg.showBatt_EV = P_Batt_display > THRESHOLD && Actual_P_EV_display > THRESHOLD;
powerMsg.showBatt_Grid = P_Batt_display > THRESHOLD && P_Grid_display < -THRESHOLD;
powerMsg.showGrid_Home = P_Grid_display > THRESHOLD && P_Home_display > THRESHOLD;
powerMsg.showGrid_EV = P_Grid_display > THRESHOLD && Actual_P_EV_display > THRESHOLD;
powerMsg.showGrid_Batt = P_Grid_display > THRESHOLD && P_Batt_display < -THRESHOLD;
powerMsg.dischargeDuringEvWarning =
    P_Batt_display > 250 && Actual_P_EV_display > 300;

flow.set('EV_solar_previous_for_probe', connected && s.ev_enabled && s.ev_solar);



// ================================================================
// CONSOLIDATED SMART SAFETY + FUTURE BATTERY MODE ROUTE
// SHADOW ONLY / NO WRITES: legacy EV/BAT/PV outputs unchanged.
// Economic optimiser v3.3 runs separately at 60s; this evaluation
// happens within the EXISTING EMS 5s function. No shadow tick nodes.
// ================================================================
function evaluateSmartBatteryShadowInMainEMS() {
    /* SMART BATTERY EXECUTION SIMULATOR — SHADOW v1.1
     * Reads SMART v3.3 plan and existing EMS measurements every 5 s.
     * NEVER modifies live EMS / SMA / EV / PV control keys.
     * Converts a 15-minute economic schedule into a hypothetical battery request.
     * This is neither a command to SMA nor an assessment of production readiness.
     */
    const now = Date.now();
    const MAX_PLAN_AGE_MS = 90000;
    // EV state is re-observed from REAL successful Alfen Modbus responses.
    // No timestamp is inferred from a periodic timer or unchanged flow state.
    const EV_STATE_MAX_AGE_MS = 20000;
    // Existing hardware polls SoC every 120 s; allow 180 s, and report age >60 s.
    // Tightening to 60 s without changing the existing poll would falsely reject
    // approximately half of otherwise healthy samples.
    const SOC_POLL_PERIOD_MS = 120000;
    const SOC_HARD_MAX_AGE_MS = 180000;
    const SOC_PREFERRED_AGE_MS = 60000;
    const QMS = 900000;
    const MAX_BATT_W = 5000;
    const L1_MAX_A = 34;
    // v4.1: user rule "L1 always BELOW 33 A". The SMA charges ~10 % above its
    // setpoint (log 26/11: -4686 W at -4200) and I1_Grid is rounded to whole amps:
    // aim at 31.5 A instead of 33 A.
    const SAFETY_MARGIN_A = 2.5;
    const BATT_OVERSHOOT = 0.9;
    const maxCurrentA = L1_MAX_A - SAFETY_MARGIN_A;
    const n = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
    const num = v => n(v) === null ? null : v;
    const rounded = (v, dp = 0) => v === null || !Number.isFinite(v) ? null : Number(v.toFixed(dp));
    const recent = (ts, maxAge) => {
        const x = n(ts);
        return x !== null && x > 0 && now >= x && now - x <= maxAge;
    };
    const ageSeconds = ts => { const x = n(ts); return x !== null && x > 0 && now >= x ? rounded((now - x) / 1000, 1) : null; };
    const get = k => flow.get(k);
    const warnings = [];
    function warn(s) { if (!warnings.includes(s)) warnings.push(s); }
    const p = get('smart_unified_v3_plan');
    const schedule = get('smart_unified_v3_schedule');
    const planValid = !!p && p.valid === true && p.shadowOnly === true && String(p.version) === '3.3';
    const planFresh = planValid && recent(p.updatedTs, MAX_PLAN_AGE_MS);
    const priceValid = get('price_data_valid') === true;
    const priceDate = get('day_price_slots_date');
    const localDate = (() => { const d = new Date(now); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();
    const priceDated = priceDate === localDate;
    const planAge = planValid ? ageSeconds(p.updatedTs) : null;
    const slot = Array.isArray(schedule) ? schedule.find(s => s && Number.isFinite(s.start_ms) && s.start_ms <= now && now < s.start_ms + QMS) : null;
    const planCurrentSlot = planValid && slot && Array.isArray(schedule) && schedule.length > 0 && schedule[0].start_ms === slot.start_ms;
    const pAction = planValid ? String(p.currentQuarterAction || 'UNKNOWN') : 'INVALID';
    const sAction = slot ? String(slot.action) : null;
    const actionAgrees = planCurrentSlot && sAction === pAction;
    const planAudit = p?.gridProfitabilityAudit;
    const auditPass = planAudit?.passed === true && planAudit?.fallbackNoGrid !== true;
    const margin = n(p?.requiredNetSavingAfterLossesC);
    const auditedMargin = n(planAudit?.minVerifiedNetSavingC);
    const currentTariff = n(get('current_full_afname_price'));
    const slotTariff = n(slot?.buy_c);
    const priceAgrees = currentTariff !== null && slotTariff !== null && Math.abs(currentTariff - slotTariff) < 1.01;
    const cfg = get('ems_settings') || {};
    const batteryMode = String(cfg.battery_mode || 'AUTO');
    const mode = String(cfg.ems_mode || '?');
    const soc = n(get('Battery_Soc'));
    const socAgeSec = ageSeconds(get('diag_battery_soc_read_ts'));
    const socFresh = recent(get('diag_battery_soc_read_ts'), SOC_HARD_MAX_AGE_MS) && get('battery_modbus_soc_stale') !== true;
    const socAging = socFresh && socAgeSec !== null && socAgeSec > SOC_PREFERRED_AGE_MS / 1000;
    const batteryW = n(get('P_Batt'));
    const battFresh = recent(get('diag_battery_power_read_ts'), 45000) && get('battery_modbus_power_stale') !== true && batteryW !== null;
    const pvW = n(get('P_PV'));
    const homeW = n(get('P_Home_Consumption'));
    const gridW = n(get('P_Grid'));
    const gridI1 = n(get('I1_Grid'));
    const voltage = n(get('U1'));
    const homeFresh = recent(get('home_calculation_last_ts'), 15000) && get('home_consumption_battery_data_stale') !== true && homeW !== null && homeW >= 0;
    const pvFresh = recent(get('diag_pv_read_ts'), 15000) && pvW !== null && pvW >= 0;
    const gridFresh = recent(get('diag_grid_read_ts'), 15000) && gridI1 !== null && gridW !== null && voltage !== null && voltage >= 200 && voltage <= 255;
    // EV: trusting disconnected/idle EV=0 requires a FRESH PHYSICAL state.
    // A read-only tap on the existing Alfen Modbus read (register 1201) provides
    // independently timestamped, validated state without touching live EV keys.
    const evConnected = get('EV_Connected') === true;
    const evChargeState = get('EV_Charging');
    const evPoll = get('alfen_smart_read_active');
    const evStateTs = get('smart_ev_state_last_good_ts');
    const evStateAgeSec = ageSeconds(evStateTs);
    const evStateFresh = recent(evStateTs, EV_STATE_MAX_AGE_MS);
    const evStateCode = get('smart_ev_state_code');
    const evStateMatches = evStateFresh &&
        get('smart_ev_state_connected') === evConnected &&
        get('smart_ev_state_charging') === evChargeState;
    const evStateFreshnessVerified = evStateFresh && evStateMatches;
    const evTargetKw = Math.max(0, n(get('ems_ev_kw_target')) ?? 0);
    const evTargetA = Math.max(0, n(get('ems_ev_a_target')) ?? 0);
    const evPowerRaw = n(get('Actual_P_EV'));
    const evPowerFresh = recent(get('alfen_actual_power_last_good'), 20000) && evPowerRaw !== null && evPowerRaw >= 0;
    const evI1Raw = n(get('Actual_I1_EV'));
    const evI2Raw = n(get('Actual_I2_EV'));
    const evI3Raw = n(get('Actual_I3_EV'));
    const rawEvCurrentPowerW = [evI1Raw, evI2Raw, evI3Raw].every(x => x !== null)
        ? Math.max(0, evI1Raw * (voltage || 230) +
            evI2Raw * (n(get('U2')) || 230) +
            evI3Raw * (n(get('U3')) || 230)) : null;
    const evCurrentFresh = recent(get('alfen_actual_current_last_good'), 20000) &&
        [evI1Raw, evI2Raw, evI3Raw].every(x => x !== null && x >= 0 && x <= 80) &&
        rawEvCurrentPowerW !== null && rawEvCurrentPowerW <= 30000;
    const evMeasuredCurrentPowerW = evCurrentFresh ? rawEvCurrentPowerW : null;
    const inferredIdle = evStateFreshnessVerified && evConnected && evPoll === false &&
        evChargeState === false && evTargetKw <= 0.1 && evTargetA <= 0.1;
    // Physical currents give an independent observation of EV demand when
    // the real-power read is lost. Do NOT refresh the real-power timestamp.
    const evKnown = evStateFreshnessVerified &&
        (!evConnected || inferredIdle || evPowerFresh || evCurrentFresh);
    const evObservedW = !evKnown ? null : (!evConnected || inferredIdle ? 0 :
        evPowerFresh ? Math.max(evPowerRaw, evMeasuredCurrentPowerW || 0) : evMeasuredCurrentPowerW);
    const evSource = !evStateFreshnessVerified ? 'EV_STATE_UNVERIFIED' :
        !evConnected ? 'DISCONNECTED_VERIFIED' :
            inferredIdle ? 'CONNECTED_IDLE_VERIFIED' :
                evPowerFresh ? 'ALFEN_POWER_WITH_CURRENT_CROSSCHECK' :
                    evCurrentFresh ? 'PHYSICAL_EV_CURRENTS_ESTIMATE' : 'POWER_UNKNOWN';
    const evActive = evTargetKw > 0.1 || evTargetA > 0.1 || evChargeState === true || (evObservedW !== null && evObservedW > 100);
    const uncertainEv = !evKnown;
    const evI1Measured = evCurrentFresh ? evI1Raw : 0;
    const evActiveCurrentUnknown = evActive && !evCurrentFresh;
    // TargetA is a per-phase target, so it is a safer projection than assuming
    // all EV targets use balanced 3-phase operation.
    const pendingEvI1A = evActive ? Math.max(0, evTargetA - evI1Measured) : 0;
    const currentQuarterSeconds = slot ? Math.max(1, (slot.start_ms + QMS - now) / 1000) : null;
    const planQuarterSeconds = planValid ? Math.max(1, (schedule?.[0]?.start_ms + QMS - p.updatedTs) / 1000) : null;
    // Use the exact current SMART instantaneous rates from the 60-second plan;
    // those already convert the quarter's kWh based on the remaining fraction.
    let pvKw = planValid ? n(p.currentQuarterChargePvKw) : null;
    let gridKw = planValid ? n(p.currentQuarterChargeGridKw) : null;
    let dischargeKw = planValid ? n(p.currentQuarterDischargeToHomeKw) : null;
    // v3.4.0 EXPORT: battery -> grid part of the current quarter (0 for older plans).
    const exportKw = planValid ? (n(p.currentQuarterExportKw) ?? 0) : null;
    const plannedNow = { action: pAction, pvKw, gridKw, dischargeKw, exportKw };
    const live = { control: get('ems_battery_control') || 'UNKNOWN', powerW: get('ems_battery_target_w') ?? null, actualW: batteryW };
    const haveCore = planFresh && planCurrentSlot && actionAgrees;
    let commandMode = 'AUTO', commandW = 0, action = 'FALLBACK_AUTO';
    let solarSurplusW = null, l1MaxChargeW = null, chargeSocLimitW = null, gridBaseI1A = null;
    let feasiblePvW = 0, feasibleGridW = 0, feasibleDischargeW = 0;
    let gridEligibility = null;
    let loadFollowExtraW = 0, proposedExportW = 0;
    const exportEnabled = get('smart_export_enabled') !== false;
    const liveInjectionC = n(get('current_injectie_price'));
    const slotInjectionC = n(slot?.injectie_c);
    const injectionAgrees = liveInjectionC !== null && slotInjectionC !== null &&
        Math.abs(liveInjectionC - slotInjectionC) < 1.01;
    const exportGate = {
        requested: false, allowed: false, blocked: [],
        liveInjectionC, plannedInjectionC: slotInjectionC, switchOn: exportEnabled
    };
    if (!planValid) warn('No valid SMART v3.3 plan');
    if (planValid && !planFresh) warn('SMART plan stale (>90 s)');
    if (planValid && !slot) warn('Current quarter missing from SMART schedule');
    if (planValid && slot && !planCurrentSlot) warn('SMART schedule is waiting for quarter refresh');
    if (planValid && !actionAgrees) warn('Plan action / schedule quarter mismatch');
    if (!priceValid || !priceDated) warn('Current electricity prices invalid or not dated today');
    if (!gridFresh) warn('Grid/L1 voltage or current measurement stale');
    if (!battFresh) warn('Battery power measurement stale (required for L1 baseline)');
    if (!socFresh || soc === null || soc < 0 || soc > 100) warn('Battery SoC stale or invalid');
    if (!homeFresh) warn('Home consumption stale/estimated');
    if (!pvFresh) warn('PV power stale');
    if (!evKnown) warn('EV power unknown — cannot safely allocate solar or discharge');
    if (!evStateFresh) warn('No recent verified Alfen state response (max 20 s)');
    if (evStateFresh && !evStateMatches) warn('Alfen state tap does not match existing EV state');
    if (evActiveCurrentUnknown) warn('EV charging/requested but phase current data stale');
    if (inferredIdle) warn('EV idle 0 W inferred from a fresh verified physical Alfen state');
    if (socAging) warn('Battery SoC sample older than preferred 60 s (existing poll = 120 s)');
    if (batteryMode !== 'AUTO') warn('Manual battery override selected in existing EMS');
    if (slot?.price_estimated) warn('Current price is historical estimate, not verified');
    if (planValid && slot && (!Number.isFinite(pvKw) || !Number.isFinite(gridKw) || !Number.isFinite(dischargeKw))) warn('Non-finite SMART power target');
    let planKwhConsistent = true;
    if (planValid && slot) {
        // Make a direct check against the source quarter's scheduled energy
        // to detect a plan/schedule mismatch even when action labels agree.
        const fraction = Math.max(0.001, (slot.start_ms + QMS - p.updatedTs) / 3600000);
        const toleranceKw = Math.max(0.20, 0.001 / Math.max(0.015, fraction));
        const check = (a, b) => a !== null && Number.isFinite(b) && Math.abs(a - b / fraction) <= toleranceKw;
        if (!check(pvKw, slot.battery_charge_pv_kwh) ||
            !check(gridKw, slot.battery_charge_grid_kwh) ||
            !check(dischargeKw, slot.battery_discharge_to_home_kwh) ||
            !check(exportKw, n(slot.battery_discharge_export_kwh) ?? 0)) {
            planKwhConsistent = false; warn('SMART plan kW differs from quarter schedule kWh');
        }
    }
    const allMeasured = gridFresh && battFresh && socFresh && homeFresh && pvFresh && evKnown &&
        evStateFreshnessVerified && !evActiveCurrentUnknown;
    // Conservative L1 import calculation: measured grid phase current, plus
    // battery inverter's present AC power to remove its contribution.
    // If the battery is currently discharging, stopping it increases grid import.
    // If currently charging, removing that charge decreases grid import.
    if (gridFresh && battFresh) {
        gridBaseI1A = gridI1 + batteryW / voltage;
        // v3.4.0: if PV suddenly drops (cloud), L1 import rises by PV/3.
        // Reserve that now, so L1 stays under the limit at all times.
        const pvL1ShareA = pvFresh && pvW !== null ? Math.max(0, pvW) / 3 / voltage : 0;
        const projectedBaselineI1A = Math.max(0, gridBaseI1A + pendingEvI1A + pvL1ShareA);
        l1MaxChargeW = Math.max(0, Math.min(MAX_BATT_W, (maxCurrentA - projectedBaselineI1A) * voltage * BATT_OVERSHOOT));
    }
    if (soc !== null && socFresh) {
        chargeSocLimitW = soc <= 95 ? 5000 : soc <= 96 ? 4000 : soc <= 97 ? 3000 : soc <= 98 ? 2000 : soc < 100 ? 1000 : 0;
    }
    if (pvFresh && homeFresh && evKnown) solarSurplusW = Math.max(0, pvW - homeW - evObservedW);
    const validEconomicRead = haveCore && priceValid && priceDated && batteryMode === 'AUTO' && planKwhConsistent;
    const planPowerValid = exportKw !== null && exportKw >= 0 && exportKw <= 5.1 &&
        (dischargeKw === null || dischargeKw + exportKw <= 5.1) &&
        pvKw !== null && gridKw !== null && dischargeKw !== null &&
        pvKw >= 0 && gridKw >= 0 && dischargeKw >= 0 && pvKw <= 5.1 && gridKw <= 5.1 && dischargeKw <= 5.1;
    if (!planPowerValid) warn('SMART requested power outside expected range');
    // Live immediate price validation matters for grid arbitrage.
    const gridRequested = planValid && gridKw !== null && gridKw > 0.005;
    if (gridRequested) {
        gridEligibility = !!(auditPass && margin !== null && auditedMargin !== null &&
            auditedMargin + 0.02 >= margin && slot && !slot.price_estimated &&
            priceAgrees && planAudit.paidGridInputKwh > 0);
        if (!gridEligibility) warn('Paid-grid profitability or live-price validation failed');
    }
    if (planPowerValid && validEconomicRead && allMeasured) {
        if (evActive) { warn('EV charging/requested: prohibit all battery discharge'); }
        // Import headroom and SOC taper apply to both grid/PV battery charging.
        if ((pAction === 'CHARGE_PV' || pAction === 'CHARGE_MIXED' || pAction === 'CHARGE_GRID') &&
            l1MaxChargeW !== null && chargeSocLimitW !== null) {
            const chargeMax = Math.max(0, Math.min(MAX_BATT_W, l1MaxChargeW, chargeSocLimitW));
            const availableSolar = solarSurplusW === null ? 0 : solarSurplusW;
            // Never replace missing PV with paid grid charging.
            feasiblePvW = Math.min(chargeMax, Math.max(0, pvKw * 1000), availableSolar);
            const spare = Math.max(0, chargeMax - feasiblePvW);
            feasibleGridW = gridRequested && gridEligibility ? Math.min(spare, gridKw * 1000) : 0;
            if (gridRequested && !gridEligibility) warn('Blocked paid grid portion; PV part only');
            let total = feasiblePvW + feasibleGridW;
            // Below 100W the command would be ineffective/noisy.
            if (total >= 100) {
                commandMode = 'CHARGE'; commandW = -Math.round(total / 100) * 100;
                commandW = -Math.min(-commandW, MAX_BATT_W);
                action = feasiblePvW > 0 && feasibleGridW > 0 ? 'CHARGE_MIXED' :
                    feasibleGridW > 0 ? 'CHARGE_GRID' : 'CHARGE_PV';
            } else {
                commandMode = 'HOLD'; action = 'HOLD_NO_CHARGE_AVAILABLE';
                if (pvKw > 0 && availableSolar <= 0) warn('Forecast PV charge blocked: no measured solar surplus');
                if (chargeMax <= 0) warn('Charging blocked by L1 headroom or high SoC');
            }
        } else if (pAction === 'DISCHARGE' || pAction === 'DISCHARGE_EXPORT') {
            if (evActive || uncertainEv) {
                commandMode = 'HOLD'; action = 'HOLD_EV_PROTECTION';
            } else {
                const loadAfterPv = Math.max(0, homeW - pvW);
                // v3.4.0 LOAD FOLLOWING: the plan discharges at most the FORECAST
                // home load. If the real load is higher, the optimiser's extra
                // budget (only when a kWh is worth more now than later) may cover it.
                const lf = p?.loadFollow;
                const lfValid = !!(lf && lf.allowed === true &&
                    lf.quarterStartMs === slot?.start_ms && lf.planUpdatedTs === p?.updatedTs &&
                    Number.isFinite(lf.extraKw) && lf.extraKw > 0 && lf.extraKw <= 5.1 &&
                    !slot?.price_estimated && priceAgrees);
                const plannedHomeW = Math.max(0, dischargeKw * 1000);
                const homeTargetW = Math.min(loadAfterPv, plannedHomeW + (lfValid ? lf.extraKw * 1000 : 0));
                loadFollowExtraW = Math.max(0, homeTargetW - Math.min(loadAfterPv, plannedHomeW));
                // v3.4.0 EXPORT to grid: only with the dashboard switch on, a
                // verified slot, a POSITIVE live injection price that matches the
                // plan, and a verified idle/absent EV.
                if (exportKw > 0.05) {
                    exportGate.requested = true;
                    if (!exportEnabled) exportGate.blocked.push('SWITCH_OFF');
                    if (liveInjectionC === null || !(liveInjectionC > 0)) exportGate.blocked.push('INJECTION_PRICE_NOT_POSITIVE');
                    if (!injectionAgrees) exportGate.blocked.push('INJECTION_PRICE_MISMATCH');
                    if (slot?.price_estimated) exportGate.blocked.push('PRICE_ESTIMATED');
                    if (!evStateFreshnessVerified) exportGate.blocked.push('EV_STATE_UNVERIFIED');
                    exportGate.allowed = exportGate.blocked.length === 0;
                    if (!exportGate.allowed) warn('Battery export blocked: ' + exportGate.blocked.join(','));
                }
                proposedExportW = exportGate.allowed ? Math.round(exportKw * 1000) : 0;
                feasibleDischargeW = Math.min(MAX_BATT_W, homeTargetW + proposedExportW);
                if (feasibleDischargeW >= 100) {
                    commandMode = 'DISCHARGE'; commandW = Math.floor(feasibleDischargeW / 100) * 100;
                    action = proposedExportW > 0 ? 'DISCHARGE_EXPORT' : 'DISCHARGE_TO_HOME';
                } else { commandMode = 'HOLD'; action = 'HOLD_NO_HOME_DEMAND'; }
            }
        } else if (pAction === 'HOLD') {
            // The DP's 0.1 kWh energy grid can prevent a profitable SMALL
            // discharge in the final minutes of a quarter. A conservative
            // fractional FIRST-slot recommendation is computed in the
            // optimiser using the marginal value of stored energy AFTER
            // this quarter. This is NOT a stale-command keepalive.
            // All standard verified-price, fresh metering, EV protection,
            // mode, SoC and Modbus safety gates remain mandatory.
            const tail = p?.quarterTailDischarge;
            const tailValid = !!(
                tail?.eligible === true &&
                tail.reason === 'FRACTIONAL_DISCHARGE_PROFITABLE' &&
                tail.quarterStartMs === slot?.start_ms &&
                tail.planUpdatedTs === p?.updatedTs &&
                Number.isFinite(tail.requestedW) &&
                tail.requestedW >= 200 && tail.requestedW <= MAX_BATT_W &&
                !slot?.price_estimated && priceAgrees &&
                soc !== null && soc > 0 &&
                !evActive && !uncertainEv && evStateFreshnessVerified
            );
            if (tailValid) {
                const loadAfterPv = Math.max(0, homeW - pvW);
                feasibleDischargeW = Math.min(
                    MAX_BATT_W, tail.requestedW, loadAfterPv);
                // The real router + register 40149 writer independently
                // limit projected THREE-PHASE net import and L1 current.
                if (feasibleDischargeW >= 200) {
                    commandMode = 'DISCHARGE';
                    commandW = Math.floor(feasibleDischargeW / 100) * 100;
                    action = 'DISCHARGE_FRACTIONAL_QUARTER_TAIL';
                } else {
                    commandMode = 'HOLD';
                    action = 'HOLD_TAIL_NO_MEASURED_DEMAND';
                }
            } else {
                commandMode = 'HOLD'; action = 'HOLD_ECONOMIC';
            }
        } else { warn('Unknown SMART action ' + pAction); }
    }
    else {
        // Advisory only. Show how a conservative fallback would be chosen;
        // this result is NEVER actuated. EV protection must remain a priority.
        if (evActive || uncertainEv || !evStateFreshnessVerified) { commandMode = 'HOLD'; action = 'FALLBACK_HOLD_EV_UNVERIFIED'; }
        else { commandMode = 'AUTO'; action = 'FALLBACK_AUTO'; }
        if (batteryMode !== 'AUTO') {
            // SMART must not suggest issuing another command over a live manual selection.
            action = 'EXISTING_MANUAL_OVERRIDE';
            commandMode = 'MANUAL_OWNED';
            commandW = null;
        }
    }
    // Convert to standard current EMS semantics: AUTO=803, other modes=802.
    const simulatedControlRegister = commandMode === 'MANUAL_OWNED' ? null :
        commandMode === 'AUTO' ? 803 : 802;
    const shadowExecutionValid = !!(validEconomicRead && allMeasured && planPowerValid &&
        (!gridRequested || gridEligibility === true));
    const gateBlockers = [];
    function blockIf(ok, description) { if (!ok) gateBlockers.push(description); }
    blockIf(planFresh, 'SMART_PLAN_STALE_OR_INVALID');
    blockIf(planCurrentSlot && actionAgrees && planKwhConsistent, 'QUARTER_SCHEDULE_MISMATCH');
    blockIf(priceValid && priceDated, 'PRICE_INVALID');
    blockIf(batteryMode === 'AUTO', 'MANUAL_BATTERY_OVERRIDE');
    blockIf(gridFresh, 'GRID_L1_STALE');
    blockIf(pvFresh, 'PV_STALE');
    blockIf(homeFresh, 'HOME_ESTIMATED_OR_STALE');
    blockIf(battFresh, 'BATTERY_POWER_STALE');
    blockIf(socFresh && soc !== null && soc >= 0 && soc <= 100, 'BATTERY_SOC_STALE');
    blockIf(evStateFreshnessVerified, 'EV_STATE_STALE_OR_UNMATCHED');
    blockIf(evKnown, 'EV_POWER_UNKNOWN');
    blockIf(!evActiveCurrentUnknown, 'EV_L1_CURRENT_STALE_WHILE_ACTIVE');
    blockIf(planPowerValid, 'PLAN_POWER_INVALID');
    if (gridRequested) blockIf(gridEligibility === true, 'GRID_ECONOMIC_AUDIT_OR_PRICE_BLOCK');
    const gateStatus = shadowExecutionValid && gateBlockers.length === 0 ? 'PASS_SIMULATION_ONLY' : 'BLOCKED';
    const result = {
        version: '1.1', shadowOnly: true, safeForLive: false, hardwareWrites: 0,
        updatedTs: now, updatedLocal: new Date(now).toLocaleString('nl-BE'),
        existingMode: mode, batteryMode, planVersion: planValid ? '3.3' : p?.version || null,
        planAgeSec: planAge, planFresh, priceValid: priceValid && priceDated,
        sourceQuarterMs: slot?.start_ms ?? null, sourceQuarterLocal: slot?.local ?? null,
        safetyGate: { status: gateStatus, blockers: gateBlockers, liveApproved: false },
        evStateDiagnostic: {
            tapName: 'SMART EV state validity tap (Alfen register 1201)',
            stateCode: evStateCode || null, lastGoodTs: evStateTs || null,
            ageSec: evStateAgeSec, maxAgeSec: EV_STATE_MAX_AGE_MS / 1000,
            recent: evStateFresh, matchedToLiveContext: evStateMatches,
            verified: evStateFreshnessVerified,
            connected: evConnected, charging: evChargeState === true,
            idleInferredZero: inferredIdle, powerFresh: evPowerFresh,
            currentFresh: evCurrentFresh
        },
        batterySocPoll: {
            configuredPollSec: SOC_POLL_PERIOD_MS / 1000,
            preferredAgeSec: SOC_PREFERRED_AGE_MS / 1000,
            maximumAgeSec: SOC_HARD_MAX_AGE_MS / 1000,
            ageSec: socAgeSec, aging: socAging, accepted: socFresh,
            staleFlag: get('battery_modbus_soc_stale') === true
        },
        scheduledAction: sAction, currentPlanAction: pAction, planAndScheduleAgree: !!actionAgrees,
        proposedAction: action, proposedBatteryControl: commandMode,
        proposedBatteryPowerW: commandW, proposedControlRegister: simulatedControlRegister,
        proposedChargePvW: rounded(feasiblePvW), proposedChargeGridW: rounded(feasibleGridW),
        proposedDischargeToHomeW: rounded(Math.max(0, feasibleDischargeW - proposedExportW)),
        proposedExportW: rounded(proposedExportW), loadFollowExtraW: rounded(loadFollowExtraW),
        exportGate,
        plannedNow, plannedGridMarginC: margin, auditPass: !!auditPass,
        gridEligibility, requiredAuditedMarginC: auditedMargin,
        currentBuyPriceC: currentTariff, plannedBuyPriceC: slotTariff,
        observed: {
            batterySoc: soc, batteryPowerW: batteryW, gridPowerW: gridW,
            pvPowerW: pvW, homePowerW: homeW, evPowerW: evObservedW,
            evConnected, evActive, evPowerSource: evSource,
            evIdleInferred: inferredIdle, evStateFreshnessVerified,
            phase1GridA: gridI1, phase1VoltageV: voltage,
            phase1GridBaselineWithoutBatteryA: rounded(gridBaseI1A, 1),
            evPendingL1A: rounded(pendingEvI1A, 1),
            l1ImportCapA: L1_MAX_A, l1SafetyMarginA: SAFETY_MARGIN_A,
            phase1BatteryChargeHeadroomW: rounded(l1MaxChargeW),
            solarSurplusW: rounded(solarSurplusW), chargeSocLimitW
        },
        freshness: {
            grid: !!gridFresh, pv: !!pvFresh, home: !!homeFresh, batteryPower: !!battFresh,
            batterySoc: !!socFresh, evKnown: !!evKnown,
            gridAgeSec: ageSeconds(get('diag_grid_read_ts')),
            pvAgeSec: ageSeconds(get('diag_pv_read_ts')),
            homeAgeSec: ageSeconds(get('home_calculation_last_ts')),
            batteryPowerAgeSec: ageSeconds(get('diag_battery_power_read_ts')),
            batterySocAgeSec: socAgeSec, evStateAgeSec
        },
        shadowExecutionValid,
        commandIsSimulatedOnly: true,
        warnings: warnings.slice(0, 15),
        liveComparison: { actualControl: live.control, actualTargetW: live.powerW, actualBatteryW: live.actualW },
        note: 'Simulation only. Reads validated EV-state timestamps from an additional passive Modbus response tap; no extra polling or hardware writes. SoC normally updates every 120s; a 60s age is advisory, 180s hard limit. NOT approved for live control.'
    };

    return result;
}

const consolidatedNow = Date.now();
let smartInEngine = null;
let smartRouteErrors = [];
try {
    smartInEngine = evaluateSmartBatteryShadowInMainEMS();
} catch (smartError) {
    smartRouteErrors.push('SAFETY_EVALUATOR_EXCEPTION:' + String(smartError && smartError.message || smartError).slice(0, 150));
}

const requestedFutureMode = ['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)
    ? s.battery_operating_mode : 'SMART';
const futureManualAction = ['AUTO', 'HOLD', 'CHARGE', 'DISCHARGE'].includes(s.future_manual_action)
    ? s.future_manual_action : 'AUTO';
const futureManualKw = Math.max(0.5, Math.min(5, Number(s.future_manual_kw) || 3));
let futureControl = null;
let futureW = null;
let futureAction = null;
const consolidatedBlockers = [...smartRouteErrors];

if (requestedFutureMode === 'SMA') {
    futureControl = 'AUTO'; futureW = 0; futureAction = 'SMA_AUTO';
} else if (requestedFutureMode === 'MANUAL') {
    futureControl = futureManualAction; futureAction = 'MANUAL_' + futureManualAction;
    futureW = futureManualAction === 'CHARGE'
        ? -Math.min(Math.round(futureManualKw * 1000), batteryChargeLimitBySoc(SOC))
        : futureManualAction === 'DISCHARGE' ? Math.min(1000, Math.round(futureManualKw * 1000)) : 0;
    // This block is a candidate/preview only. The separate live router
    // below is responsible for the physical MANUAL command and safety gates.
    if (futureManualAction === 'CHARGE' && futureW < 0) {
        if (!smartInEngine || !smartInEngine.freshness?.grid ||
            !smartInEngine.freshness?.batteryPower || !smartInEngine.freshness?.batterySoc ||
            !smartInEngine.freshness?.evKnown) {
            consolidatedBlockers.push('MANUAL_PREVIEW_MEASUREMENTS_STALE');
            futureControl = null; futureW = null;
        } else {
            // Use already measured battery charging headroom on L1.
            const maxW = smartInEngine.observed?.phase1BatteryChargeHeadroomW;
            if (typeof maxW !== 'number' || !Number.isFinite(maxW)) {
                consolidatedBlockers.push('MANUAL_PREVIEW_L1_UNKNOWN');
                futureControl = null; futureW = null;
            } else {
                futureW = -Math.min(-futureW, Math.max(0, maxW));
                if (futureW >= 0) { futureControl = 'HOLD'; futureW = 0; }
            }
        }
    }
} else if (!smartInEngine || smartInEngine.safetyGate?.status !== 'PASS_SIMULATION_ONLY') {
    consolidatedBlockers.push('SMART_SAFETY_GATE_BLOCKED');
    if (smartInEngine?.safetyGate?.blockers)
        consolidatedBlockers.push(...smartInEngine.safetyGate.blockers.slice(0, 12));
} else {
    futureControl = smartInEngine.proposedBatteryControl;
    futureW = smartInEngine.proposedBatteryPowerW;
    futureAction = smartInEngine.proposedAction;
    if (!['AUTO', 'HOLD', 'CHARGE', 'DISCHARGE'].includes(futureControl) ||
        typeof futureW !== 'number' || !Number.isFinite(futureW) ||
        Math.abs(futureW) > 5000) {
        consolidatedBlockers.push('UNSUPPORTED_BATTERY_COMMAND');
        futureControl = null; futureW = null;
    }
}
// =====================================================================
// v3.4.4 (14 nov 2026): EV mode PRIJS (charge at max power only while the
// all-in purchase price of the current quarter <= threshold, until the car
// stops by itself; decision by the EV planner v2 in ev_smart_plan_v1.price).
// PRIJS and SMART exclude each other (SMART wins if both are set); Solar EV
// may add PV surplus on top. Manual EV wins. No fresh plan -> no price charging.
// Timer EV removed (timerKw = 0).
// v3.4.2 (11 nov 2026): WINTER cheap-price EV charging removed (sliders gone).
// v3.4.1 (11 nov 2026): EV mode SMART (target SoC by a chosen hour), plan from
// 'SMART EV planner' (flow ev_smart_plan_v1). Manual EV wins; Solar/Timer/WINTER
// EV pricing not used in SMART; no fresh plan -> charge (safe default).
// v3.4.0 (10 nov 2026): (1) battery EXPORT to the grid when the SMART plan
// asks for it, the dashboard switch is on, the live injection price is > 0 and
// equal to the plan, and the EV is verified idle; (2) LOAD FOLLOWING in a
// discharge quarter within the optimiser's economic budget; (3) L1 at all
// times: discharge <= 33 A x V - (PV max / 3) while PV produces, and charge
// headroom reserves the PV share on L1 (a cloud can remove it instantly).
// SMART AUTOMATIC v4: selecting SMART on the existing dashboard enables
// real CHARGE / HOLD / DISCHARGE through the EXISTING 40149/40151 writers.
// NO separate pilot Inject / time lease / duplicate Modbus writer.
// Strict: a simulation PASS is necessary, not sufficient: all live
// telemetry + economic gates + Modbus fault checks below must pass.
// =====================================================================
const SMART_AUTO_MAX_CHARGE_W = 5000;
const SMART_AUTO_MAX_DISCHARGE_W = 5000;
const SMART_DISCHARGE_GRID_MARGIN_W = 250;
// v3.4.0: PV inverter maximum AC power (SMA Tripower 10 kW, 3-phase).
const SMART_PV_MAX_W = pvSeasonMaxW();   // v4.14.1: 10 kW, October-March lower (see pvSeasonMaxW)
let smartDischargeCaps = null;
const smartAutoSelected = s.battery_operating_mode === 'SMART';
const smartDataGatesPassNow = smartAutoSelected &&
    consolidatedBlockers.length === 0 &&
    smartInEngine?.safetyGate?.status === 'PASS_SIMULATION_ONLY' &&
    smartInEngine?.shadowExecutionValid === true &&
    smartInEngine?.planFresh === true &&
    smartInEngine?.planAndScheduleAgree === true &&
    smartInEngine?.priceValid === true &&
    smartInEngine?.evStateDiagnostic?.verified === true &&
    smartInEngine?.freshness?.grid === true &&
    smartInEngine?.freshness?.batteryPower === true &&
    smartInEngine?.freshness?.batterySoc === true &&
    smartInEngine?.freshness?.pv === true &&
    smartInEngine?.freshness?.home === true &&
    smartInEngine?.freshness?.evKnown === true &&
    s.battery_mode === 'AUTO' &&
    flow.get('ems_writer_fault_latched') !== true;

// Bounded *re-entry* debounce only. Safety fallback remains IMMEDIATE.
// This never holds stale telemetry valid, never clears a WRITE fault, and
// never creates an external 802 session while measurements are invalid.
const recoverKey = 'ems_smart_reentry_v336';
const selectedAt = Number(flow.get('ems_new_mode_selected_ts') || 0);
let recover = flow.get(recoverKey) || {};
if (recover.selectedAt !== selectedAt) {
    recover = { selectedAt, recovering: false, healthySince: 0 };
}
// v3.3.14: the short QUARTER-BOUNDARY gap (the 60 s optimiser has not yet
// produced the plan for the new quarter, ALL telemetry fresh) is handled by
// the existing quarter pause (AUTO 803 only). It must NOT start the 30 s
// telemetry re-entry debounce, which is meant for real measurement problems.
// Same conditions as smartAutoQuarterPaused below, minus the debounce term.
const v3314QuarterMs = 15 * 60 * 1000;
const v3314QuarterAgeMs = consolidatedNow - Math.floor(consolidatedNow / v3314QuarterMs) * v3314QuarterMs;
const v3314GateBlockers = Array.isArray(smartInEngine?.safetyGate?.blockers)
    ? smartInEngine.safetyGate.blockers : [];
const smartQuarterGapOnly = smartAutoSelected && !smartDataGatesPassNow &&
    v3314QuarterAgeMs < 90 * 1000 &&
    v3314GateBlockers.length === 1 &&
    v3314GateBlockers[0] === 'QUARTER_SCHEDULE_MISMATCH' &&
    consolidatedBlockers.length === 2 &&
    consolidatedBlockers[0] === 'SMART_SAFETY_GATE_BLOCKED' &&
    consolidatedBlockers[1] === 'QUARTER_SCHEDULE_MISMATCH' &&
    smartInEngine?.planFresh === true &&
    smartInEngine?.priceValid === true &&
    smartInEngine?.evStateDiagnostic?.verified === true &&
    smartInEngine?.freshness?.grid === true &&
    smartInEngine?.freshness?.batteryPower === true &&
    smartInEngine?.freshness?.batterySoc === true &&
    smartInEngine?.freshness?.pv === true &&
    smartInEngine?.freshness?.home === true &&
    smartInEngine?.freshness?.evKnown === true &&
    s.battery_mode === 'AUTO' &&
    flow.get('ems_writer_fault_latched') !== true;
if (!smartDataGatesPassNow) {
    if (smartQuarterGapOnly) {
        // Quarter gap only: keep the debounce state unchanged.
        recover.quarterGapSeenTs = consolidatedNow;
    } else {
        if (smartAutoSelected) {
            recover.recovering = true;
            // v3.4.8: remember WHY SMART is blocked (read-only, for the incident-logger;
            // a fallback shorter than its 10 s tick is otherwise invisible).
            recover.lastTrigger = { ts: consolidatedNow,
                blockers: consolidatedBlockers.slice(0, 6), gate: v3314GateBlockers.slice(0, 6) };
        }
        recover.healthySince = 0;
    }
} else if (recover.recovering) {
    if (!recover.healthySince) recover.healthySince = consolidatedNow;
}
const reentryWaitMs = recover.recovering && smartDataGatesPassNow
    ? Math.max(0, 30000 - (consolidatedNow - recover.healthySince)) : 0;
if (recover.recovering && reentryWaitMs === 0 && smartDataGatesPassNow) {
    recover.recovering = false;
    recover.healthySince = 0;
}
recover.waitMs = reentryWaitMs;
recover.lastGatePass = smartDataGatesPassNow;
recover.ts = consolidatedNow;
flow.set(recoverKey, recover);
const smartAutoDataOk = smartDataGatesPassNow && reentryWaitMs === 0;

// The 60s optimiser may briefly be behind a new 15-minute quarter.
// During this gap ONLY AUTO (803) is requested, never stale setpoints.
// Resume automatically when the updated validated plan arrives.
const SMART_QUARTER_MS = 15 * 60 * 1000;
const SMART_QUARTER_PAUSE_MAX_MS = 90 * 1000;
const smartQuarterStartMs = Math.floor(consolidatedNow / SMART_QUARTER_MS) * SMART_QUARTER_MS;
const smartQuarterAgeMs = consolidatedNow - smartQuarterStartMs;
const smartGateBlockers = Array.isArray(smartInEngine?.safetyGate?.blockers)
    ? smartInEngine.safetyGate.blockers : [];
const smartAutoQuarterPaused = smartAutoSelected && !smartAutoDataOk &&
    smartQuarterAgeMs < SMART_QUARTER_PAUSE_MAX_MS &&
    smartGateBlockers.length === 1 &&
    smartGateBlockers[0] === 'QUARTER_SCHEDULE_MISMATCH' &&
    consolidatedBlockers.length === 2 &&
    consolidatedBlockers[0] === 'SMART_SAFETY_GATE_BLOCKED' &&
    consolidatedBlockers[1] === 'QUARTER_SCHEDULE_MISMATCH' &&
    smartInEngine?.planFresh === true &&
    smartInEngine?.priceValid === true &&
    smartInEngine?.evStateDiagnostic?.verified === true &&
    smartInEngine?.freshness?.grid === true &&
    smartInEngine?.freshness?.batteryPower === true &&
    smartInEngine?.freshness?.batterySoc === true &&
    smartInEngine?.freshness?.pv === true &&
    smartInEngine?.freshness?.home === true &&
    smartInEngine?.freshness?.evKnown === true &&
    s.battery_mode === 'AUTO' &&
    flow.get('ems_writer_fault_latched') !== true;

// =====================================================================
// UNIFIED BATTERY MODE ROUTER — ONE hardware owner: existing EMS
// Existing EV and PV decisions are preserved. Live mode selection only
// activates after an EXPLICIT user click. SMART is deliberately locked
// pending onsite inverter command verification (smart_live_armed=false).
// =====================================================================
const activeBatteryMode = ['SMART', 'SMA', 'MANUAL'].includes(s.battery_operating_mode)
    ? s.battery_operating_mode : 'LEGACY';
flow.set('ems_active_battery_mode', activeBatteryMode);

// SMA remains autonomous (803) in normal operation. The existing user rule
// "never discharge the house battery into the EV" is an EXPLICIT exception:
// a verified EV charge/request may temporarily require external 802 + 0W HOLD.
// Retain HOLD demand for 30s after EV activity disappears, preventing 802/803
// oscillation during current ramps or short EV charging pauses.
// This timer never permits external control with stale safety measurements.
const SMA_EV_HOLD_RELEASE_MS = 30000;
const smaEvLastKey = 'sma_ev_hold_last_demand_ts';
if (activeBatteryMode === 'SMA' && evActiveForBatteryProtection) {
    context.set(smaEvLastKey, consolidatedNow);
}
const smaEvLastDemandTs = Number(context.get(smaEvLastKey)) || 0;
const smaEvHoldWindow = activeBatteryMode === 'SMA' &&
    smaEvLastDemandTs > 0 && consolidatedNow >= smaEvLastDemandTs &&
    (consolidatedNow - smaEvLastDemandTs) < SMA_EV_HOLD_RELEASE_MS;
const smaEvHoldDemand = activeBatteryMode === 'SMA' &&
    (evActiveForBatteryProtection || smaEvHoldWindow);

// MANUAL actions within one selected MANUAL session share one transition
// token. CHARGE -> HOLD -> CHARGE stays under the SAME verified 802 session,
// so HOLD only changes the 40149 setpoint to 0W (not 803 -> 802 again).
// Re-selecting MANUAL / switching to another mode still makes a new token.
// SMA AUTO and SMA EV HOLD keep their existing transition signatures.
const actionForSignature = activeBatteryMode === 'MANUAL'
    ? 'SESSION'
    : (smaEvHoldDemand ? 'EV_HOLD' : '');
const selectionSignature = activeBatteryMode + '|' + actionForSignature + '|' +
    String(Number(flow.get('ems_new_mode_selected_ts')) || 0);
let batteryTransition = flow.get('ems_battery_transition_v3_1') || {};
if (batteryTransition.signature !== selectionSignature || batteryTransition.rearmOnNextExternal === true) {
    const prev = Number(batteryTransition.counter) || 0;
    batteryTransition = {
        signature: selectionSignature,
        counter: prev + 1,
        token: String(consolidatedNow) + '-T' + (prev + 1),
        startedTs: consolidatedNow
    };
    flow.set('ems_battery_transition_v3_1', batteryTransition);
}
// Any previous external 802 handshake must be redone after a quarter pause.
// Latch once per UTC-aligned price quarter; don't rotate tokens every 5s.
if (smartAutoQuarterPaused &&
    Number(context.get('smart_pilot_rearmed_quarter_start')) !== smartQuarterStartMs) {
    batteryTransition.rearmOnNextExternal = true;
    flow.set('ems_battery_transition_v3_1', batteryTransition);
    context.set('smart_pilot_rearmed_quarter_start', smartQuarterStartMs);
}
const transitionToken = batteryTransition.token;

const priorLegacyCommand = { control: battControl, powerW: battW };
const writerControl = flow.get('ems_writer_40151') || {};
const writerPower = flow.get('ems_writer_40149') || {};
const controlPendingAge = writerControl.pending ? consolidatedNow - writerControl.pending.ts : 0;
const powerPendingAge = writerPower.pending ? consolidatedNow - writerPower.pending.ts : 0;
// IMPORTANT: writers do NOT overwrite a pending write at 15s any more.
// A 20s timeout is latched. Releasing to AUTO (803) may still be retried.
// v4.10.5: a request that was already in flight when this Engine instance started
// (deploy / restart, flow ems_engine_start_ts from On Start) can lose its callback
// without a transport fault (3/12 20:26:50 deploy -> 20:27:13 latch). Clear it
// without latching and re-arm: the next external control repeats the verified
// 803 -> 0 W -> 802 -> 0 W handshake, so a real Modbus problem still latches there.
const engineStartTs = Number(flow.get('ems_engine_start_ts')) || 0;
const lostAtEngineStart = p => {
    const ts = Number(p && p.ts);
    return engineStartTs > 0 && Number.isFinite(ts) && ts > 0 && ts <= engineStartTs + 1000 &&
        consolidatedNow - engineStartTs >= 0 && consolidatedNow - engineStartTs < 120000;
};
for (const [reg, key, w, age] of [[40151, 'ems_writer_40151', writerControl, controlPendingAge],
                                  [40149, 'ems_writer_40149', writerPower, powerPendingAge]]) {
    if (age > 20000 && w.pending && lostAtEngineStart(w.pending)) {
        const lost = w.pending;
        w.lastTimedOut = { ...lost, detectedTs: consolidatedNow, reason: 'LOST_AT_ENGINE_START' };
        w.lastError = 'LOST_AT_ENGINE_START';
        w.lastErrorTs = consolidatedNow;
        w.pending = null;
        flow.set(key, w);
        batteryTransition.rearmOnNextExternal = true;
        flow.set('ems_battery_transition_v3_1', batteryTransition);
        const lostLog = Array.isArray(flow.get('ems_writer_lost_at_start_v1')) ? flow.get('ems_writer_lost_at_start_v1') : [];
        lostLog.push({ ts: consolidatedNow, iso: new Date(consolidatedNow).toISOString(), register: reg,
            requestTs: Number(lost.ts) || null, value: Number.isFinite(Number(lost.value)) ? Number(lost.value) : null,
            source: 'EMS_ENGINE_PENDING_WATCHDOG' });
        flow.set('ems_writer_lost_at_start_v1', lostLog.slice(-20));
        node.warn('Batterij ' + reg + ': opdracht van vóór de herstart van de Engine zonder antwoord -> geen fout-latch, nieuwe handshake');
    }
}
const controlPendingAgeNow = writerControl.pending ? consolidatedNow - writerControl.pending.ts : 0;
const powerPendingAgeNow = writerPower.pending ? consolidatedNow - writerPower.pending.ts : 0;
const transportFault = (controlPendingAgeNow > 20000 || powerPendingAgeNow > 20000);
if (transportFault) {
    // The Engine can be FIRST to notice a write older than 20s. Previously
    // this latched a fault without preserving the original request or register.
    const oldControl = controlPendingAgeNow > 20000;
    const oldPower = powerPendingAgeNow > 20000;
    const reg = oldControl && (!oldPower || controlPendingAgeNow >= powerPendingAgeNow)
        ? 40151 : 40149;
    const pending = reg === 40151 ? writerControl.pending : writerPower.pending;
    emsLatchWriterFaultWithOrigin(reg, 'MODBUS_' + reg + '_PENDING_GT_20S',
        pending, 'EMS_ENGINE_PENDING_WATCHDOG',
        '40151AgeMs=' + controlPendingAgeNow + ',40149AgeMs=' + powerPendingAgeNow);
}
const faultLatched = flow.get('ems_writer_fault_latched') === true;
const batteryRouteSafety = [];
let realRouteStatus = 'LEGACY_NOT_MIGRATED';
if (activeBatteryMode !== 'LEGACY') {
    battControl = 'AUTO'; battW = 0;
    if (activeBatteryMode === 'SMART') {
        // Live execution from the existing validated economic optimiser.
        // NO forced grid discharge while EV demand is present/unknown.
        if (!smartAutoDataOk) {
            realRouteStatus = reentryWaitMs > 0 && smartDataGatesPassNow
                ? 'SMART_RECOVERY_STABILIZING_SMA_AUTO'
                : smartAutoQuarterPaused
                    ? 'SMART_WAIT_QUARTER_PLAN_SMA_AUTO'
                    : 'SMART_SAFETY_FALLBACK_SMA_AUTO';
            batteryRouteSafety.push(reentryWaitMs > 0 && smartDataGatesPassNow
                ? 'WAIT_30S_CONTINUOUSLY_FRESH_TELEMETRY'
                : smartAutoQuarterPaused
                    ? 'WAIT_NEXT_VALIDATED_QUARTER'
                    : 'SMART_DATA_OR_SAFETY_BLOCK');
            batteryRouteSafety.push(...consolidatedBlockers.slice(0, 6));
        } else if (futureControl === 'CHARGE' && Number.isFinite(futureW) && futureW < 0) {
            // The economic shadow already emits charge requests down to 100W.
            // Do not silently discard valid 100..499W commands here.
            // We only ROUND DOWN: never ask more than the validated plan.
            // The inverter/BMS may still limit very low physical charging.
            const power = Math.floor(Math.min(-futureW, SMART_AUTO_MAX_CHARGE_W) / 100) * 100;
            if (power >= 100) {
                battControl = 'CHARGE'; battW = -power;
                realRouteStatus = 'SMART_AUTO_CHARGE';
            } else {
                battControl = 'HOLD'; battW = 0;
                realRouteStatus = 'SMART_HOLD_SMALL_CHARGE_REQUEST';
            }
        } else if (futureControl === 'DISCHARGE' && Number.isFinite(futureW) && futureW > 0) {
            // 0% is not a software reserve: do not request power that BMS
            // cannot supply. BMS remains responsible for its physical minimum.
            const socNow = Number(flow.get('Battery_Soc'));
            // Belgian three-phase digital meters settle net energy across
            // phases. The battery is on L1: export on L1 can therefore be
            // economically useful while the three-phase SUM still imports.
            // Restrict discharge by TOTAL net grid import, not by L1 import.
            // Independently enforce a physical L1 current/export ceiling.
            // This does NOT guarantee zero instantaneous grid export.
            const rawTotalGrid = flow.get('P_Grid');
            const rawL1Grid = flow.get('P1_Grid');
            const rawMeasuredBatt = flow.get('P_Batt');
            const totalGrid = Number(rawTotalGrid);
            const l1Grid = Number(rawL1Grid);
            const measuredBatt = Number(rawMeasuredBatt);
            // Reuse the phase-current limit already applied by our
            // SMART safety evaluator (34A, less its 1A safety margin).
            const l1MaxCurrentA = Number(smartInEngine?.observed?.l1ImportCapA);
            const l1CurrentMarginA = Number(smartInEngine?.observed?.l1SafetyMarginA);
            const l1VoltageV = Number(smartInEngine?.observed?.phase1VoltageV);
            const phaseLimitValid = Number.isFinite(l1MaxCurrentA) &&
                Number.isFinite(l1CurrentMarginA) &&
                l1MaxCurrentA > l1CurrentMarginA &&
                l1CurrentMarginA >= 0 &&
                Number.isFinite(l1VoltageV) &&
                l1VoltageV >= 200 && l1VoltageV <= 255;
            const powerMeasurementsValid =
                typeof rawTotalGrid === 'number' && Number.isFinite(totalGrid) &&
                typeof rawL1Grid === 'number' && Number.isFinite(l1Grid) &&
                typeof rawMeasuredBatt === 'number' && Number.isFinite(measuredBatt);
            const evIsVerifiedInactive =
                smartInEngine?.observed?.evActive === false &&
                smartInEngine?.observed?.evStateFreshnessVerified === true &&
                smartInEngine?.freshness?.evKnown === true &&
                flow.get('EV_Charging') !== true &&
                Number(flow.get('ems_ev_kw_target') || 0) <= 0 &&
                Number(flow.get('ems_ev_a_target') || 0) <= 0;
            if (!evIsVerifiedInactive || !(socNow > 0) ||
                !powerMeasurementsValid || !phaseLimitValid) {
                battControl = 'HOLD'; battW = 0;
                realRouteStatus = 'SMART_HOLD_DISCHARGE_SAFETY';
            } else {
                // P_Batt > 0 means discharge. Add current battery power back
                // to both meter readings to estimate their no-battery state.
                const netImportWithoutBatteryW = totalGrid + measuredBatt;
                const l1ImportWithoutBatteryW = l1Grid + measuredBatt;
                // v3.4.0 EXPORT: net export is allowed ONLY for an export the
                // evaluator approved this cycle (switch on, live injection price
                // > 0 and equal to the plan, verified price, EV verified idle).
                // The live injection price is checked again here.
                const liveInjC = Number(flow.get('current_injectie_price'));
                const approvedExportW = futureAction === 'DISCHARGE_EXPORT' &&
                    flow.get('smart_export_enabled') !== false &&
                    Number.isFinite(liveInjC) && liveInjC > 0
                    ? Math.max(0, Math.min(SMART_AUTO_MAX_DISCHARGE_W,
                        Number(smartInEngine?.proposedExportW) || 0)) : 0;
                // Without approved export: keep importing >= 250 W on the
                // three-phase meter (unchanged). With export: net export up to
                // the approved amount, never more.
                const netDischargeCapW = approvedExportW > 0
                    ? Math.max(0, netImportWithoutBatteryW + approvedExportW)
                    : Math.max(0, netImportWithoutBatteryW - SMART_DISCHARGE_GRID_MARGIN_W);
                // L1 (battery phase) current limit, measured now: keep the
                // projected phase export within the 34A - 1A limit.
                const maxL1ExportW = (l1MaxCurrentA - l1CurrentMarginA) * l1VoltageV;
                const phaseDischargeCapW = Math.max(0,
                    l1ImportWithoutBatteryW + maxL1ExportW);
                // v3.4.0 L1 AT ALL TIMES: independent of measurements, assume
                // all L1 load may switch off and PV may jump to its maximum
                // (3-phase inverter: 1/3 on L1) before the next 5 s cycle.
                // At night (PV < 100 W) PV can only rise slowly: +500 W margin.
                const pvNowW = Math.max(0, Number(flow.get('P_PV')) || 0);
                const pvWorstW = pvNowW > 100 ? SMART_PV_MAX_W : pvNowW + 500;
                const l1WorstCaseCapW = Math.max(0, maxL1ExportW - pvWorstW / 3);
                const wanted = Math.floor(Math.max(0, Math.min(
                    futureW, SMART_AUTO_MAX_DISCHARGE_W,
                    netDischargeCapW, phaseDischargeCapW, l1WorstCaseCapW
                )) / 100) * 100;
                smartDischargeCaps = {
                    futureW, netDischargeCapW: Math.round(netDischargeCapW),
                    phaseDischargeCapW: Math.round(phaseDischargeCapW),
                    l1WorstCaseCapW: Math.round(l1WorstCaseCapW), approvedExportW, liveInjC,
                    wanted
                };
                if (wanted >= 200) {
                    battControl = 'DISCHARGE'; battW = wanted;
                    realRouteStatus = futureAction === 'DISCHARGE_FRACTIONAL_QUARTER_TAIL'
                        ? 'SMART_AUTO_DISCHARGE_QUARTER_TAIL'
                        : approvedExportW > 0 && wanted > netImportWithoutBatteryW
                            ? 'SMART_AUTO_DISCHARGE_EXPORT'
                            : 'SMART_AUTO_DISCHARGE';
                } else {
                    battControl = 'HOLD'; battW = 0;
                    realRouteStatus = 'SMART_HOLD_NO_SAFE_NET_HEADROOM';
                }
            }
        } else if (futureControl === 'HOLD' && Number(futureW) === 0) {
            battControl = 'HOLD'; battW = 0;
            realRouteStatus = 'SMART_AUTO_HOLD';
        } else if (futureControl === 'AUTO' && Number(futureW) === 0) {
            battControl = 'AUTO'; battW = 0;
            realRouteStatus = 'SMART_AUTO_RELEASE';
        } else {
            realRouteStatus = 'SMART_INVALID_ACTION_SMA_AUTO';
            batteryRouteSafety.push('SMART_UNSUPPORTED_SETPOINT');
        }
        // v4.6.0 PEAK GUARD (§15) on top of the economic SMART decision. Only with
        // valid SMART data. The direction-reversal guard below still applies.
        //  - shave: discharge at least peakGuard.shaveW (also while the EV charges:
        //    user 28/11, temporary peaks only; limits are in the guard);
        //  - grid charging never pushes the quarter over the budget;
        //  - reserve: below peakGuard.holdSoc (v4.10.4: reserve, or only the minimum
        //    reserve when it can be refilled cheaper in time) no economic discharge (and no SMA AUTO
        //    discharge at night); refill in a cheap quarter.
        if (smartAutoDataOk && peakGuard.active) {
            const socP = Number(flow.get('Battery_Soc'));
            const shaveSafeW = peakGuard.shaveW >= 200 ? peakSafeDischargeW() : 0;
            if (shaveSafeW >= 200) {
                const wantW = Math.min(shaveSafeW, Math.max(peakGuard.shaveW,
                    battControl === 'DISCHARGE' ? battW : 0));
                battControl = 'DISCHARGE'; battW = Math.floor(wantW / 100) * 100;
                realRouteStatus = 'PEAK_SHAVE_DISCHARGE';
            } else if (battControl === 'CHARGE' && -battW > peakGuard.battChargeMaxW) {
                const capW = Math.floor(peakGuard.battChargeMaxW / 100) * 100;
                if (capW >= 100) { battW = -capW; realRouteStatus = 'SMART_CHARGE_PEAK_LIMITED'; }
                else { battControl = 'HOLD'; battW = 0; realRouteStatus = 'SMART_HOLD_PEAK_LIMITED'; }
            } else if (Number.isFinite(socP) && socP <= peakGuard.holdSoc &&
                (battControl === 'DISCHARGE' ||
                 (battControl === 'AUTO' && (Number(flow.get('P_PV')) || 0) < 100))) {
                battControl = 'HOLD'; battW = 0;
                realRouteStatus = 'SMART_HOLD_PEAK_RESERVE';
            }
            // v4.10.0: also raise a smaller optimiser charge to the reserve fill (battery full before an extreme block)
            if (peakGuard.reserveFillW >= 500 && (battControl === 'HOLD' || battControl === 'AUTO' ||
                    (battControl === 'CHARGE' && -battW < peakGuard.reserveFillW)) &&
                realRouteStatus !== 'PEAK_SHAVE_DISCHARGE') {
                const l1W = Number(smartInEngine?.observed?.phase1BatteryChargeHeadroomW);
                const fillW = Math.floor(Math.min(peakGuard.reserveFillW, Number.isFinite(l1W) ? l1W : 0) / 100) * 100;
                if (fillW >= 500 && !(battControl === 'CHARGE' && -battW >= fillW)) {
                    battControl = 'CHARGE'; battW = -fillW;
                    realRouteStatus = 'SMART_CHARGE_PEAK_RESERVE';
                }
            }
        }
        // v4.10.2: never ask for a grid charge while the SMA reports full (>= 99 %): it does not
        // charge anyway and the dashboard showed 'laadt 0 kW van de gevraagde ...' (3/12 06:45-07:15)
        {
            const socF = Number(flow.get('Battery_Soc'));
            if (battControl === 'CHARGE' && Number.isFinite(socF) && socF >= 99) {
                battControl = 'HOLD'; battW = 0; realRouteStatus = 'SMART_HOLD_BATTERY_FULL';
            }
        }
        // Direction reversal is NEVER permitted with a lingering nonzero
        // setpoint. First command neutral HOLD; then wait for both a real
        // 40149=0 callback and a subsequent fresh near-zero battery sample.
        const pwrState = flow.get('ems_writer_40149') || {};
        const fromW = Number(pwrState.lastRequested);
        const changedDirection = (battW > 0 && fromW < 0) ||
            (battW < 0 && fromW > 0);
        const recentZero = pwrState.confirmed?.value === 0 &&
            pwrState.lastRequested === 0 && !pwrState.pending &&
            ['NORMAL', 'POST_ENABLE_ZERO'].includes(pwrState.confirmed?.stage) &&
            Number(flow.get('diag_battery_power_read_ts')) >= Number(pwrState.confirmed?.ts) &&
            Math.abs(Number(flow.get('P_Batt'))) <= 150;
        if (changedDirection) {
            battControl = 'HOLD'; battW = 0;
            realRouteStatus = 'SMART_WAIT_NEUTRAL_BEFORE_DIRECTION_CHANGE';
        } else if (battW !== 0 && fromW === 0 && pwrState.confirmed?.value === 0 &&
            !recentZero && Number.isFinite(pwrState.confirmed?.ts) &&
            pwrState.confirmed.transitionToken ===
            (flow.get('ems_battery_transition_v3_1') || {}).token &&
            (pwrState.lastNonzeroSign === -Math.sign(battW))) {
            battControl = 'HOLD'; battW = 0;
            realRouteStatus = 'SMART_WAIT_PHYSICAL_NEUTRAL';
        }
        // Preserve last nonzero direction through HOLD so the neutral
        // guard cannot be bypassed simply by writing 0W once.
        if (battW !== 0) {
            const sign = Math.sign(battW);
            if (pwrState.lastNonzeroSign !== sign &&
                pwrState.lastNonzeroSign != null &&
                !recentZero && Number.isFinite(pwrState.confirmed?.ts) &&
                pwrState.confirmed.transitionToken ===
                (flow.get('ems_battery_transition_v3_1') || {}).token) {
                battControl = 'HOLD'; battW = 0;
                realRouteStatus = 'SMART_WAIT_PHYSICAL_NEUTRAL';
            }
        }
    } else if (activeBatteryMode === 'MANUAL') {
        const a = s.future_manual_action || 'AUTO';
        if (a === 'HOLD') {
            battControl = 'HOLD'; realRouteStatus = 'MANUAL_HOLD';
        } else if (a === 'CHARGE') {
            // MANUAL charging only requires physical L1 grid/battery power,
            // SoC, and confirmed EV state/current for grid headroom.
            // It must NOT jump to 803 because PV or Alfen REAL POWER is briefly
            // stale: neither is needed to enforce L1 current for a manual charge.
            const manualEvCurrentRequired =
                flow.get('EV_Charging') === true ||
                Number(flow.get('ems_ev_a_target') || 0) > 0.1 ||
                Number(flow.get('ems_ev_kw_target') || 0) > 0.1;
            const freshInput = smartInEngine && smartInEngine.freshness &&
                smartInEngine.freshness.grid === true &&
                smartInEngine.freshness.batteryPower === true &&
                smartInEngine.freshness.batterySoc === true &&
                smartInEngine.evStateDiagnostic?.verified === true &&
                (!manualEvCurrentRequired ||
                    smartInEngine.evStateDiagnostic?.currentFresh === true) &&
                gridDataFresh;
            const headroom = smartInEngine?.observed?.phase1BatteryChargeHeadroomW;
            const manualRecoveryKey = 'ems_manual_charge_reentry_v336';
            const manualSelectionTs = Number(flow.get('ems_new_mode_selected_ts') || 0);
            let manualRecovery = flow.get(manualRecoveryKey) || {};
            if (manualRecovery.selectedAt !== manualSelectionTs) {
                manualRecovery = { selectedAt: manualSelectionTs, recovering: false, healthySince: 0 };
            }
            const dataReady = !!(freshInput && Number.isFinite(headroom));
            if (!dataReady) {
                manualRecovery.recovering = true;
                manualRecovery.healthySince = 0;
            } else if (manualRecovery.recovering && !manualRecovery.healthySince) {
                manualRecovery.healthySince = consolidatedNow;
            }
            const manualWaitMs = dataReady && manualRecovery.recovering
                ? Math.max(0, 30000 - (consolidatedNow - manualRecovery.healthySince)) : 0;
            if (dataReady && manualWaitMs === 0) manualRecovery.recovering = false;
            manualRecovery.waitMs = manualWaitMs;
            manualRecovery.dataReady = dataReady;
            manualRecovery.ts = consolidatedNow;
            flow.set(manualRecoveryKey, manualRecovery);
            // v3.3.7: if MANUAL already has an ACKed external 802 session,
            // transient stale READ telemetry must stop CHARGE, not release it
            // to SMA AUTO/803. 803 lets SMA autonomously discharge up to 5kW,
            // exactly the wrong behaviour for a selected MANUAL CHARGE.
            // HOLD/0W is permitted ONLY under a proven CURRENT transport
            // session, with no pending 40151, no hard WRITE fault, and both
            // zero-phase handshake callbacks for this token. Transport ACKs
            // are not physical inverter readback.
            const externalHoldAvailable =
                !faultLatched && flow.get('ems_writer_fault_latched') !== true &&
                writerControl.confirmed?.value === 802 &&
                writerControl.confirmed?.transitionToken === transitionToken &&
                writerControl.lastRequested === 802 && !writerControl.pending &&
                writerControl.externalSessionConfirmed?.token === transitionToken &&
                writerPower.prearmConfirmed?.token === transitionToken &&
                writerPower.postEnableZeroConfirmed?.token === transitionToken &&
                Number(writerPower.postEnableZeroConfirmed.ts) >=
                Number(writerControl.externalSessionConfirmed.ts);
            if (!dataReady || manualWaitMs > 0) {
                battControl = externalHoldAvailable ? 'HOLD' : 'AUTO'; battW = 0;
                realRouteStatus = !dataReady
                    ? (externalHoldAvailable ? 'MANUAL_PAUSED_DATA_STALE_EXTERNAL_HOLD'
                        : 'MANUAL_DATA_STALE_NO_CONFIRMED_802_AUTO')
                    : (externalHoldAvailable ? 'MANUAL_RECOVERY_STABILIZING_EXTERNAL_HOLD'
                        : 'MANUAL_RECOVERY_STABILIZING_SMA_AUTO');
                batteryRouteSafety.push(!dataReady ? 'REQUIRED_PHYSICAL_MEASUREMENTS_UNAVAILABLE'
                    : 'WAIT_30S_CONTINUOUSLY_FRESH_MEASUREMENTS');
            } else {
                // v3.3.8 FIX 1: L1 charge limit WITHOUT self-oscillation.
                // The battery sits on L1, so its own charging current is part of
                // the measured L1 grid current. Grid L1 arrives every 1-5 s, but
                // battery power only every ~15 s and the SMA follows a new
                // setpoint with ~10-15 s delay. The old formula (I1 + P_Batt/U)
                // mixed a NEW grid sample with an OLD battery sample and so saw
                // the battery's own current as house load -> HOLD -> restart.
                //  - REDUCE: only from the measured L1 grid current (always
                //    current; no battery term needed) when it exceeds the limit.
                //  - INCREASE: only when the battery reading was taken at least
                //    15 s after our last setpoint change, so grid and battery
                //    samples describe the same physical state.
                //  - Otherwise: keep the current setpoint unchanged.
                const l1Obs = smartInEngine?.observed || {};
                const l1CtrlKey = 'ems_manual_l1_ctrl_v338';
                const l1SelectedAt = Number(flow.get('ems_new_mode_selected_ts') || 0);
                let l1c = flow.get(l1CtrlKey) || {};
                if (l1c.selectedAt !== l1SelectedAt) {
                    l1c = { selectedAt: l1SelectedAt, allowedW: 0, changedTs: 0 };
                }
                const l1LimitA = Number(l1Obs.l1ImportCapA) - Number(l1Obs.l1SafetyMarginA);
                const l1GridA = Number(l1Obs.phase1GridA);
                const l1Volt = Number(l1Obs.phase1VoltageV);
                const l1EvPendingA = Math.max(0, Number(l1Obs.evPendingL1A) || 0);
                const l1BattReadTs = Number(flow.get('diag_battery_power_read_ts')) || 0;
                const L1_ALIGN_MS = 15000;
                const l1Aligned = l1BattReadTs >= (Number(l1c.changedTs) || 0) + L1_ALIGN_MS;
                const l1InputsOk = Number.isFinite(l1LimitA) && l1LimitA > 0 &&
                    Number.isFinite(l1GridA) && Number.isFinite(l1Volt) &&
                    l1Volt >= 200 && l1Volt <= 255;
                const prevAllowedW = Math.max(0, Number(l1c.allowedW) || 0);
                const overA = l1InputsOk ? l1GridA + l1EvPendingA - l1LimitA : NaN;
                let nextAllowedW = prevAllowedW;
                let l1Decision = 'KEEP_WAIT_ALIGNED_BATTERY_SAMPLE';
                if (!l1InputsOk) {
                    nextAllowedW = 0;
                    l1Decision = 'L1_INPUT_INVALID_STOP';
                } else if (overA > 0) {
                    // Over the limit NOW: remove the excess plus a 200 W margin.
                    // The SMA needs ~10-15 s to follow a new setpoint. Within 15 s
                    // after a reduction, the grid still shows the OLD battery
                    // current, so we only react to load that came ON TOP of what
                    // the previous reduction already removed (no double count,
                    // which would otherwise drive the setpoint to 0 W).
                    const sinceReduceMs = consolidatedNow - (Number(l1c.lastReduceTs) || 0);
                    const inFlight = sinceReduceMs < 15000 && Number.isFinite(Number(l1c.gridAtReduceA));
                    const extraA = inFlight ? (l1GridA + l1EvPendingA) - Number(l1c.gridAtReduceA) : overA;
                    if (extraA > 0.5) {
                        nextAllowedW = Math.max(0, Math.floor((prevAllowedW - extraA * l1Volt - 200) / 100) * 100);
                        l1c.lastReduceTs = consolidatedNow;
                        l1c.gridAtReduceA = l1GridA + l1EvPendingA;
                        l1Decision = inFlight ? 'REDUCE_EXTRA_LOAD_DURING_PREVIOUS_REDUCTION' : 'REDUCE_L1_OVER_LIMIT';
                    } else {
                        l1Decision = 'OVER_LIMIT_PREVIOUS_REDUCTION_IN_PROGRESS';
                    }
                } else if (l1Aligned) {
                    // Grid and battery samples are consistent: full recompute.
                    nextAllowedW = Math.max(0, Math.floor(Math.max(0, Number(headroom) || 0) / 100) * 100);
                    l1Decision = nextAllowedW > prevAllowedW ? 'INCREASE_ALIGNED' : 'RECOMPUTE_ALIGNED';
                }
                if (Math.abs(nextAllowedW - prevAllowedW) >= 100) l1c.changedTs = consolidatedNow;
                l1c.allowedW = nextAllowedW;
                l1c.decision = l1Decision;
                l1c.ts = consolidatedNow;
                l1c.gridA = l1GridA; l1c.limitA = l1LimitA; l1c.evPendingA = l1EvPendingA;
                l1c.rawHeadroomW = Number.isFinite(Number(headroom)) ? Math.round(Number(headroom)) : null;
                l1c.batteryReadAgeMs = l1BattReadTs ? consolidatedNow - l1BattReadTs : null;
                l1c.aligned = l1Aligned;
                flow.set(l1CtrlKey, l1c);
                const watts = Math.min(Math.round((Number(s.future_manual_kw) || 3) * 1000),
                    batteryChargeLimitBySoc(SOC), nextAllowedW, 5000);
                const headroomKey = 'ems_manual_headroom_reentry_v336';
                const selectedAt = Number(flow.get('ems_new_mode_selected_ts') || 0);
                let hr = flow.get(headroomKey) || {};
                if (hr.selectedAt !== selectedAt) hr = { selectedAt, recovering: false, healthySince: 0 };
                if (watts < 500) {
                    hr.recovering = true;
                    hr.healthySince = 0;
                } else if (hr.recovering && !hr.healthySince) {
                    hr.healthySince = consolidatedNow;
                }
                const headroomWaitMs = watts >= 500 && hr.recovering
                    ? Math.max(0, 15000 - (consolidatedNow - hr.healthySince)) : 0;
                if (watts >= 500 && headroomWaitMs === 0) hr.recovering = false;
                hr.waitMs = headroomWaitMs; hr.headroomW = headroom;
                hr.ts = consolidatedNow;
                flow.set(headroomKey, hr);
                if (watts < 500) {
                    battControl = 'HOLD'; battW = 0;
                    realRouteStatus = 'MANUAL_NO_L1_HEADROOM';
                } else if (headroomWaitMs > 0) {
                    battControl = 'HOLD'; battW = 0;
                    realRouteStatus = 'MANUAL_L1_HEADROOM_STABILIZING_HOLD';
                    batteryRouteSafety.push('WAIT_15S_STABLE_L1_HEADROOM');
                } else {
                    battControl = 'CHARGE'; battW = -watts;
                    realRouteStatus = 'MANUAL_CHARGE';
                }
            }
        } else if (a === 'DISCHARGE') {
            // Temporary explicit physical DISCHARGE commissioning test ONLY.
            // SMART remains discharge-locked. A mode click or engine restart
            // cannot arm the 5-minute in-memory lease.
            const lease = flow.get('ems_manual_discharge_test_v1') || {};
            const leaseOk = lease.armed === true &&
                Number.isFinite(lease.createdTs) && Number.isFinite(lease.expiresTs) &&
                consolidatedNow >= lease.createdTs && consolidatedNow < lease.expiresTs &&
                lease.expiresTs - lease.createdTs <= 300000 &&
                lease.transitionToken === transitionToken;
            const telemetryOk = smartInEngine?.freshness?.grid === true &&
                smartInEngine?.freshness?.batteryPower === true &&
                smartInEngine?.freshness?.batterySoc === true &&
                smartInEngine?.freshness?.pv === true &&
                smartInEngine?.freshness?.home === true &&
                smartInEngine?.evStateDiagnostic?.verified === true &&
                smartInEngine?.freshness?.evKnown === true && gridDataFresh;
            const evIdle = flow.get('EV_Connected') === false &&
                flow.get('EV_Charging') === false &&
                flow.get('smart_ev_state_connected') === false &&
                flow.get('smart_ev_state_charging') === false &&
                !evActiveForBatteryProtection &&
                Number(flow.get('ems_ev_kw_target') || 0) <= 0 &&
                Number(flow.get('ems_ev_a_target') || 0) <= 0;
            const gridW = Number(flow.get('P_Grid'));
            const gridL1W = Number(flow.get('P1_Grid'));
            const measuredBattW = Number(flow.get('P_Batt'));
            const gridWOk = Number.isFinite(gridW) && Number.isFinite(gridL1W) &&
                Number.isFinite(measuredBattW);
            // No artificial test SoC reserve; inverter/BMS sets physical limit.
            const invalidSoc = !(Number.isFinite(SOC) && SOC >= 0 && SOC <= 100);
            // MANUAL physical commissioning: test the requested signed 40149
            // discharge setpoint directly, independent of L1 / total import.
            // This is NOT SMA AUTO's load-following behaviour: grid export MAY
            // occur, especially on L1. Strict cap <=1kW and <=5 min remains.
            const requestedManualW = Number(s.future_manual_kw) * 1000;
            const boundedW = Number.isFinite(requestedManualW)
                ? Math.max(0, Math.min(1000, Math.floor(requestedManualW / 100) * 100))
                : 0;
            // Reverse direction only AFTER a freshly confirmed 0 W setpoint.
            // This also works after a just-completed MANUAL CHARGE.
            const neutral = writerPower.confirmed?.value === 0 &&
                writerPower.confirmed?.transitionToken === transitionToken &&
                ['NORMAL', 'POST_ENABLE_ZERO'].includes(writerPower.confirmed?.stage) &&
                writerPower.lastRequested === 0 && !writerPower.pending;
            const neutralMeasured = neutral &&
                Number.isFinite(measuredBattW) && Math.abs(measuredBattW) <= 100 &&
                Number(flow.get('diag_battery_power_read_ts') || 0) >= writerPower.confirmed.ts;
            if (!leaseOk || invalidSoc) {
                // End the one-shot test by requesting release to SMA (803).
                // The normal 40151 writer still demands a fresh transport ACK.
                battControl = 'AUTO'; battW = 0;
                realRouteStatus = invalidSoc ? 'MANUAL_DISCHARGE_SOC_INVALID_AUTO' : 'MANUAL_DISCHARGE_TEST_END_AUTO';
                batteryRouteSafety.push(invalidSoc ? 'SOC_INVALID_OR_OUT_OF_RANGE' : 'EXPLICIT_DISCHARGE_LEASE_NOT_VALID');
                if (lease.armed === true) {
                    flow.set('ems_manual_discharge_test_v1', {
                        armed: false, reason: invalidSoc ? 'SOC_INVALID' : 'LEASE_EXPIRED', ts: consolidatedNow
                    });
                }
            } else if (!telemetryOk || !evIdle || !gridWOk) {
                battControl = 'AUTO'; battW = 0;
                realRouteStatus = 'MANUAL_DISCHARGE_TELEMETRY_OR_EV_FAILSAFE_AUTO';
                batteryRouteSafety.push('DISCHARGE_CRITICAL_MEASUREMENT_OR_EV_UNAVAILABLE');
                flow.set('ems_manual_discharge_test_v1', { armed: false, reason: 'SAFETY_FAIL', ts: consolidatedNow });
            } else if (boundedW <= 0) {
                battControl = 'HOLD'; battW = 0;
                realRouteStatus = 'MANUAL_DISCHARGE_HOLD_INVALID_SETPOINT';
                batteryRouteSafety.push('INVALID_DISCHARGE_TEST_SETPOINT');
            } else if (writerPower.lastRequested < 0 ||
                (!neutralMeasured && measuredBattW < -100)) {
                battControl = 'HOLD'; battW = 0;
                realRouteStatus = 'WAIT_NEUTRAL_BEFORE_DISCHARGE';
                batteryRouteSafety.push('ZERO_SETPOINT_AND_PHYSICAL_ZERO_REQUIRED');
            } else {
                battControl = 'DISCHARGE'; battW = boundedW;
                realRouteStatus = 'MANUAL_DISCHARGE_TEST';
            }
        } else { realRouteStatus = 'MANUAL_AUTO'; }
    } else {
        // SMA is AUTO unless EV charge/request requires an explicit temporary HOLD.
        // HARDWARE: HOLD means 802 with a zero-watt target; NEVER directly send
        // 802 here. The common 803 -> 0W -> 802 -> 0W staging below applies.
        if (smaEvHoldDemand) {
            battControl = 'HOLD'; battW = 0;
            realRouteStatus = 'SMA_EV_PROTECTION_HOLD_REQUESTED';
            batteryRouteSafety.push('SMA_EV_HOLD_REQUIRES_EXTERNAL_802');
            // v4.6.0 peak guard (§15): during the EV HOLD session the battery may
            // shave a temporary peak (same safe limits as SMART). Without the EV
            // the SMA (AUTO) already covers the import itself.
            const shaveSafeW = peakGuard.active && peakGuard.shaveW >= 200 &&
                Number(flow.get('Battery_Soc')) > 10 ? peakSafeDischargeW() : 0;
            if (shaveSafeW >= 200) {
                battControl = 'DISCHARGE';
                battW = Math.floor(Math.min(shaveSafeW, peakGuard.shaveW) / 100) * 100;
                realRouteStatus = 'PEAK_SHAVE_DISCHARGE';
            }
        } else {
            realRouteStatus = 'SMA_AUTO';
        }
    }

    // v3.3.7: PHYSICAL EXECUTION MONITOR for an ACKed MANUAL CHARGE.
    // This never fabricates a readback of 40149/40151. It compares a fresh
    // *physical* battery power reading after a confirmed charge setpoint.
    // A persistent wrong-direction result halts further CHARGE requests
    // under the SAME external 802 session, requesting an urgent 0W HOLD.
    // Operator must explicitly press M CHARGE again to re-arm this guard.
    if (activeBatteryMode === 'MANUAL') {
        const rawGuard = flow.get('ems_manual_execution_guard_v337') || {};
        const operatorRetryTs = Number(flow.get('ems_manual_charge_operator_retry_ts_v337')) || 0;
        const selectedAt = Number(flow.get('ems_new_mode_selected_ts')) || 0;
        let g = rawGuard;
        if (g.operatorRetryTs !== operatorRetryTs || g.selectedAt !== selectedAt) {
            g = {
                selectedAt, operatorRetryTs, latched: false,
                firstWrongTs: 0, lastWrongReadTs: 0, wrongCount: 0
            };
        }
        const pAck = writerPower.confirmed || {};
        const cAck = writerControl.confirmed || {};
        const battRead = Number(flow.get('diag_battery_power_read_ts'));
        const actualBatt = flow.get('P_Batt');
        const measurementFresh = typeof actualBatt === 'number' &&
            Number.isFinite(actualBatt) && Number.isFinite(battRead) &&
            battRead > 0 && consolidatedNow >= battRead &&
            consolidatedNow - battRead <= 20000;
        const chargeCommandAcked =
            cAck.value === 802 && cAck.transitionToken === transitionToken &&
            writerControl.lastRequested === 802 && !writerControl.pending &&
            pAck.transitionToken === transitionToken && pAck.value <= -500 &&
            writerPower.lastRequested <= -500 && !writerPower.pending &&
            Number.isFinite(pAck.ts) && consolidatedNow - pAck.ts >= 15000 &&
            measurementFresh && battRead >= pAck.ts + 10000;
        // A contradictory physical sample is enough to suspend CHARGE
        // immediately. A SECOND independent sample proves persistence and
        // latches the stop. It must also work after an urgent 0W HOLD has
        // replaced the negative setpoint: otherwise the monitor would reset
        // its own evidence on the first protection cycle.
        const mismatchFollowUp = Number(g.firstWrongTs) > 0 &&
            cAck.value === 802 && cAck.transitionToken === transitionToken &&
            writerControl.lastRequested === 802 && !writerControl.pending;
        const physicalWrong = s.future_manual_action === 'CHARGE' &&
            !g.latched && measurementFresh && actualBatt > 600 &&
            (chargeCommandAcked || mismatchFollowUp);
        if (physicalWrong) {
            if (!g.firstWrongTs) g.firstWrongTs = battRead;
            if (battRead > Number(g.lastWrongReadTs || 0) + 7000) {
                g.wrongCount = Math.min(100, (g.wrongCount || 0) + 1);
                g.lastWrongReadTs = battRead;
            }
            g.protectiveHold = true;
            if (g.wrongCount >= 2 && battRead - g.firstWrongTs >= 8000) {
                g.latched = true;
                g.latchedTs = consolidatedNow;
                g.reason = 'ACKED_MANUAL_CHARGE_BUT_MEASURED_DISCHARGE';
                node.warn('MANUAL CHARGE STOP: persistent physical battery discharge following negative 40149 transport ACK. Holding 802+0W if available. Operator inspection required.');
            }
        } else if (!g.latched && Number(g.firstWrongTs) > 0 &&
            measurementFresh && battRead > Number(g.lastWrongReadTs || 0) &&
            actualBatt <= 300) {
            // One truly new, direction-safe reading after HOLD clears the
            // PROVISIONAL mismatch. Persistently wrong readings latch.
            g.firstWrongTs = 0;
            g.lastWrongReadTs = 0;
            g.wrongCount = 0;
            g.protectiveHold = false;
        }
        const guardHoldAvailable = cAck.value === 802 &&
            cAck.transitionToken === transitionToken &&
            writerControl.lastRequested === 802 && !writerControl.pending &&
            !faultLatched;
        if ((g.latched || g.protectiveHold) && s.future_manual_action === 'CHARGE' &&
            guardHoldAvailable) {
            battControl = 'HOLD'; battW = 0;
            realRouteStatus = g.latched
                ? 'MANUAL_CHARGE_HALTED_UNEXPECTED_DISCHARGE'
                : 'MANUAL_CHARGE_PROTECTIVE_HOLD_WRONG_DIRECTION';
            batteryRouteSafety.push(g.reason || 'PHYSICAL_DISCHARGE_DURING_CHARGE_REQUEST');
        }
        g.lastMeasuredW = measurementFresh ? actualBatt : null;
        g.lastMeasuredTs = measurementFresh ? battRead : null;
        g.chargerCommandAcked = !!chargeCommandAcked;
        g.externalAckValue = cAck.value ?? null;
        g.lastUpdatedTs = consolidatedNow;
        flow.set('ems_manual_execution_guard_v337', g);
    }

    // Preserve the original no-discharge rule in MANUAL. SMART is hard-locked
    // and explicitly reverts to 803 below; SMA has its own staged HOLD above.
    if (activeBatteryMode === 'MANUAL' &&
        evActiveForBatteryProtection && ['AUTO', 'DISCHARGE'].includes(battControl) &&
        gridDataFresh && smartInEngine?.evStateDiagnostic?.verified === true) {
        battControl = 'HOLD'; battW = 0;
        batteryRouteSafety.push('EV_ACTIVE_NO_BATTERY_DISCHARGE');
        realRouteStatus += ':EV_HOLD';
    }
    // Unknown grid or stale Alfen state cannot authorize external charging/discharging.
    if (!gridDataFresh || !smartInEngine?.evStateDiagnostic?.verified ||
        !smartInEngine?.freshness?.batteryPower || !smartInEngine?.freshness?.batterySoc) {
        // MANUAL with a previously ACKed external 802/0W handshake can
        // stay HOLD during READ outages. It does NOT continue charging.
        // A hard WRITE fault, uncertain 802 or any pending 40151 still
        // demands AUTO as before. This guard is NOT a hard-fault bypass.
        const safeManualHold = activeBatteryMode === 'MANUAL' &&
            !faultLatched && flow.get('ems_writer_fault_latched') !== true &&
            writerControl.confirmed?.value === 802 &&
            writerControl.confirmed?.transitionToken === transitionToken &&
            writerControl.lastRequested === 802 && !writerControl.pending &&
            writerControl.externalSessionConfirmed?.token === transitionToken &&
            writerPower.prearmConfirmed?.token === transitionToken &&
            writerPower.postEnableZeroConfirmed?.token === transitionToken &&
            Number(writerPower.postEnableZeroConfirmed.ts) >=
            Number(writerControl.externalSessionConfirmed.ts);
        battControl = safeManualHold ? 'HOLD' : 'AUTO'; battW = 0;
        batteryRouteSafety.push(safeManualHold
            ? 'CRITICAL_TELEMETRY_STALE_EXTERNAL_HOLD_NO_CHARGE'
            : 'CRITICAL_TELEMETRY_STALE_AUTO_RELEASE');
        realRouteStatus = safeManualHold
            ? 'MANUAL_PAUSED_STALE_TELEMETRY_EXTERNAL_HOLD'
            : (smaEvHoldDemand ? 'SMA_EV_PROTECTION_UNAVAILABLE_AUTO_FALLBACK'
                : 'FAILSAFE_AUTO_REQUEST');
    }
    // Detect missing transport callbacks; request AUTO release but never claim verified.
    if (faultLatched) {
        battControl = 'AUTO'; battW = 0;
        batteryRouteSafety.push('MODBUS_FAULT_LATCHED_AUTO_RELEASE_UNVERIFIED');
        realRouteStatus = 'MODBUS_FAULT_LATCHED_MANUAL_RESET_REQUIRED';
    }
    // SMART uses 802 only while all automatic live gates are satisfied.
    // Any missing measurement, missing plan or fault requests 803 instead.
    if (activeBatteryMode === 'SMART' && (!smartAutoDataOk || faultLatched)) {
        battControl = 'AUTO'; battW = 0;
        if (!faultLatched && !smartAutoQuarterPaused && reentryWaitMs === 0)
            realRouteStatus = 'SMART_SAFETY_FALLBACK_SMA_AUTO';
    }
    // No separate time lease. A transient telemetry issue requests 803,
    // then SMART automatically resumes after fresh data + new handshake.
    // If an enabled external session falls back to AUTO without a change
    // in the selected MANUAL action, invalidate its old prearm/enable ACKs.
    // Returning to external control must start with a NEW 0 W prearm.
    if (['MANUAL', 'SMART'].includes(activeBatteryMode) && battControl === 'AUTO' &&
        writerControl.confirmed?.value === 802 &&
        writerControl.confirmed.transitionToken === transitionToken &&
        writerControl.lastRequested === 802) {
        batteryTransition.rearmOnNextExternal = true;
        flow.set('ems_battery_transition_v3_1', batteryTransition);
    }
    // Every SMART, MANUAL and SMA-EV external transition is sequenced:
    // 0. NEW for EV protection: require a fresh 803 AUTO transport callback
    //    for THIS token before attempting the neutral prearm write.
    // 1. Request 0 W while AUTO; await its transport callback.
    // 2. Request 802 external control; await a NEW callback for this token.
    // 3. Request 0 W again under external control; await that callback.
    // 4. Only then allow a nonzero MANUAL CHARGE setpoint. SMA EV always 0W.
    // Callbacks are TRANSPORT-level only: no physical register readback proof.
    if (battControl !== 'AUTO') {
        const mustFirstConfirmAuto = activeBatteryMode === 'SMA' || activeBatteryMode === 'SMART';
        const auto803Ok = writerControl.confirmed?.value === 803 &&
            writerControl.confirmed.transitionToken === transitionToken &&
            writerControl.confirmed.ts >= batteryTransition.startedTs &&
            writerControl.lastRequested === 803 && !writerControl.pending;
        const prearmOk = writerPower.prearmConfirmed?.token === transitionToken &&
            writerPower.prearmConfirmed.ts >= batteryTransition.startedTs;
        const enableOk = writerControl.confirmed?.value === 802 &&
            writerControl.confirmed.transitionToken === transitionToken &&
            writerControl.confirmed.ts >= batteryTransition.startedTs &&
            writerControl.lastRequested === 802 &&
            (!writerControl.pending || writerControl.pending.value !== 803);
        const initialEnable = writerControl.externalSessionConfirmed;
        // Do not re-run the 0W handshake after an ordinary 802 heartbeat.
        // It is anchored to the FIRST 802 confirmation for this session.
        const postZeroOk = enableOk &&
            initialEnable?.token === transitionToken &&
            writerPower.postEnableZeroConfirmed?.token === transitionToken &&
            writerPower.postEnableZeroConfirmed.ts >= initialEnable.ts;
        if (mustFirstConfirmAuto && !prearmOk && !auto803Ok) {
            // Output 2 requests 803. No 0W prearm while AUTO is unconfirmed.
            battControl = 'AUTO'; battW = 0;
            realRouteStatus = 'WAIT_AUTO_803_ACK_BEFORE_EV_HOLD';
            batteryRouteSafety.push('CURRENT_TRANSITION_AUTO_803_ACK_REQUIRED');
        } else if (!prearmOk) {
            // Output 2 remains 803. Only the neutral zero setpoint is permitted.
            batPower.ems_prearm_zero = true;
            battControl = 'AUTO'; battW = 0;
            realRouteStatus = 'WAIT_PREARM_ZERO_ACK';
            batteryRouteSafety.push('PREARM_ZERO_REQUIRED');
        } else if (!enableOk) {
            battControl = 'HOLD'; battW = 0;
            realRouteStatus = 'WAIT_EXTERNAL_802_ACK';
            batteryRouteSafety.push('EXTERNAL_ENABLE_ACK_REQUIRED');
        } else if (!postZeroOk) {
            battControl = 'HOLD'; battW = 0;
            batPower.ems_post_enable_zero = true;
            realRouteStatus = 'WAIT_POST_ENABLE_ZERO_ACK';
            batteryRouteSafety.push('POST_ENABLE_ZERO_ACK_REQUIRED');
        } else if (battControl === 'HOLD') {
            // Existing external 802 session: do not restart the handshake.
            // When transitioning from -W charging to HOLD, show a clear
            // pending status until the NEW normal 0W write is acknowledged.
            // Initial POST_ENABLE_ZERO is sufficient if no later nonzero
            // write has been requested in this external session.
            const latest = writerPower.confirmed;
            const newestPowerRequestZero = writerPower.lastRequested === 0;
            const neutralAck = newestPowerRequestZero && !writerPower.pending &&
                latest?.value === 0 && latest.transitionToken === transitionToken &&
                ['NORMAL', 'POST_ENABLE_ZERO'].includes(latest.stage) &&
                latest.ts >= initialEnable.ts;
            if (!neutralAck) {
                realRouteStatus = 'WAIT_HOLD_ZERO_ACK';
                batteryRouteSafety.push('HOLD_ZERO_SETPOINT_ACK_REQUIRED');
            }
        }
    }
    // Keep all actual outputs and HomeConsumption fallback consistent with live route.
    if (battControl !== 'DISCHARGE') batteryEvSupportActive = false;
    powerMsg.battery_ev_support_active = batteryEvSupportActive;
    flow.set('ems_battery_control', battControl);
    flow.set('ems_battery_target_w', battW);
    batEnable.payload = battControl === 'AUTO' ? 803 : 802;
    batPower.payload = battW;
    // Carry the transition identity end-to-end through both existing writers.
    batEnable.ems_transition_token = transitionToken;
    batPower.ems_transition_token = transitionToken;
    status.payload += ' | BATTERY MODE ' + activeBatteryMode + ' ' + realRouteStatus +
        ' | ACTUAL ' + battControl + ' ' + battW + 'W';
    if (batteryRouteSafety.length) status.color = 'orange';
    const db = flow.get('ems_decision_dashboard');
    if (db && typeof db === 'object') {
        db.batteryControl = battControl; db.batteryTargetW = battW;
        db.batteryMode = activeBatteryMode; db.batteryRouteStatus = realRouteStatus;
        flow.set('ems_decision_dashboard', db);
    }
}
// v4.9.1: remember the shave that was really commanded this cycle (delivery check, next cycle)
{ const capW = peakBattPhaseCapW(); flow.set('peak_batt_phase_cap_v1', capW === null ? { w: null, ts: 0 } : { w: capW, ts: now }); }
{   // v4.14.1: daily PV maximum (14 days) for pvSeasonMaxW()
    const pvW = Number(flow.get('P_PV'));
    if (Number.isFinite(pvW) && pvW >= 0 && pvW < 20000) {
        const pm = flow.get('pv_max_14d_v1') || {};
        const days = pm.days && typeof pm.days === 'object' ? pm.days : {};
        const dk = localDateKey(nowDate);
        if (!(Number(days[dk]) >= pvW)) {
            days[dk] = Math.round(pvW);
            const ks = Object.keys(days).sort(); while (ks.length > 16) delete days[ks.shift()];
            flow.set('pv_max_14d_v1', { days, updatedTs: now });
        }
    }
}
flow.set('peak_shave_cmd_w', String(realRouteStatus).indexOf('PEAK_SHAVE_DISCHARGE') === 0 && battControl === 'DISCHARGE' ? Math.max(0, Number(battW) || 0) : 0);
flow.set('ems_unified_battery_route_v3', {
    updatedTs: consolidatedNow, mode: activeBatteryMode, status: realRouteStatus,
    actualControl: battControl, actualPowerW: battW,
    // v3.4.0 diagnostics: discharge limits of this cycle, export gate, load following.
    smartDischargeCaps,
    smartExportGate: smartInEngine?.exportGate ?? null,
    smartLoadFollowExtraW: smartInEngine?.loadFollowExtraW ?? null,
    // A valid SHADOW economic plan is NOT the same as live approval.
    smartReady: !!(smartInEngine &&
        smartInEngine.planFresh === true &&
        smartInEngine.planAndScheduleAgree === true &&
        smartInEngine.priceValid === true &&
        smartInEngine.shadowExecutionValid === true &&
        smartInEngine.safetyGate?.status === 'PASS_SIMULATION_ONLY' &&
        smartInEngine.evStateDiagnostic?.verified === true &&
        consolidatedBlockers.length === 0),
    smartPlanAgeSec: smartInEngine?.planAgeSec ?? null,
    smartShadowSafetyStatus: smartInEngine?.safetyGate?.status ?? 'UNAVAILABLE',
    smartShadowBlockers: smartInEngine?.safetyGate?.blockers?.slice(0, 12) ?? [],
    transitionToken: activeBatteryMode === 'LEGACY' ? null : transitionToken,
    transitionStartedTs: activeBatteryMode === 'LEGACY' ? null : batteryTransition.startedTs,
    prearmZeroAckForTransition: writerPower.prearmConfirmed?.token === transitionToken,
    external802AckForTransition: writerControl.confirmed?.value === 802 &&
        writerControl.confirmed.transitionToken === transitionToken,
    postEnableZeroAckForTransition: writerPower.postEnableZeroConfirmed?.token === transitionToken,
    // Transport ACK only. This does NOT assert physically measured 0W.
    holdZeroSetpointAckForTransition: writerPower.confirmed?.value === 0 &&
        writerPower.confirmed?.transitionToken === transitionToken &&
        ['NORMAL', 'POST_ENABLE_ZERO'].includes(writerPower.confirmed?.stage) &&
        writerPower.lastRequested === 0 && !writerPower.pending,
    smartLiveArmed: smartAutoDataOk && !faultLatched,
    smartHardwareHardLocked: !(smartAutoDataOk && !faultLatched),
    smartPilot: {
        version: 'AUTOMATIC_V4',
        armed: false, // legacy pilot removed: no ARM click required
        expiresInSec: 0,
        maxChargeW: SMART_AUTO_MAX_CHARGE_W,
        authorisedNow: smartAutoDataOk && !faultLatched,
        pausedForQuarterRefresh: smartAutoQuarterPaused,
        quarterRefreshPauseMaxSec: SMART_QUARTER_PAUSE_MAX_MS / 1000,
        lastStopReason: null,
        sourceAction: smartInEngine?.proposedBatteryControl ?? null,
        sourcePowerW: smartInEngine?.proposedBatteryPowerW ?? null,
        forcedDischargeAllowed: true,
        note: 'Automatic live SMART. No pilot. Command acknowledgements are not physical readback.'
    },
    modbusFaultLatched: faultLatched,
    blockers: batteryRouteSafety.slice(0, 12),
    legacyBeforeRoute: priorLegacyCommand,
    modbus40151: {
        pending: !!writerControl.pending,
        pendingAgeSec: writerControl.pending ? Math.round(controlPendingAge / 1000) : null,
        confirmedValue: writerControl.confirmed?.value ?? null,
        confirmedAgeSec: writerControl.confirmed ? Math.round((consolidatedNow - writerControl.confirmed.ts) / 1000) : null,
        confirmedTransitionToken: writerControl.confirmed?.transitionToken ?? null,
        ackForCurrentTransition: writerControl.confirmed?.transitionToken === transitionToken,
        lastRequested: writerControl.lastRequested ?? null,
        callbackTransportOnly: true
    },
    modbus40149: {
        pending: !!writerPower.pending,
        pendingAgeSec: writerPower.pending ? Math.round(powerPendingAge / 1000) : null,
        confirmedValue: writerPower.confirmed?.value ?? null,
        confirmedAgeSec: writerPower.confirmed ? Math.round((consolidatedNow - writerPower.confirmed.ts) / 1000) : null,
        confirmedStage: writerPower.confirmed?.stage ?? null,
        confirmedTransitionToken: writerPower.confirmed?.transitionToken ?? null,
        callbackTransportOnly: true
    },
    hardwareExecutionProven: false,
    hardwareReleaseReadbackVerified: false,
    manualDischargeTest: {
        armed: (flow.get('ems_manual_discharge_test_v1') || {}).armed === true,
        remainingSec: Math.max(0, Math.ceil((((flow.get('ems_manual_discharge_test_v1') || {}).expiresTs || 0) - consolidatedNow) / 1000)),
        maxW: 1000, minStartSoc: null, stopSoc: null,
        requestedW: battControl === 'DISCHARGE' ? battW : 0,
        measuredBatteryW: Number(flow.get('P_Batt')) || 0,
        gridImportW: Number(flow.get('P_Grid')) || 0,
        gridL1ImportW: Number(flow.get('P1_Grid')) || 0,
        noExportPhysicallyGuaranteed: false
    },
    // The software can request HOLD, but cannot claim zero discharge until
    // independent inverter readback / actual battery power verifies it.
    smaEvProtection: {
        demandNow: activeBatteryMode === 'SMA' && evActiveForBatteryProtection,
        holdDemandActive: smaEvHoldDemand,
        releaseDelaySec: SMA_EV_HOLD_RELEASE_MS / 1000,
        remainingDelaySec: smaEvHoldWindow
            ? Math.max(0, Math.ceil((SMA_EV_HOLD_RELEASE_MS -
                (consolidatedNow - smaEvLastDemandTs)) / 1000)) : 0,
        externalHoldRequested: activeBatteryMode === 'SMA' &&
            smaEvHoldDemand && battControl === 'HOLD',
        physicalNoDischargeVerified: false,
        note: 'SMA AUTO except verified EV HOLD request; Modbus write ACK != physical 802/readback.'
    }
});

// READ-ONLY diagnostic of MANUAL charge gating; records why a target stops.
if (activeBatteryMode === 'MANUAL') {
    flow.set('ems_manual_charge_diagnostic_v336', {
        ts: consolidatedNow, action: String(s.future_manual_action || 'AUTO'),
        routeStatus: realRouteStatus, control: battControl,
        requestedW: battW, measuredBatteryW: Number(flow.get('P_Batt')),
        l1GridA: Number(flow.get('I1_Grid')),
        l1VoltageV: Number(flow.get('U1')),
        maxAvailableChargeW: smartInEngine?.observed?.phase1BatteryChargeHeadroomW ?? null,
        evCharging: flow.get('EV_Charging') === true,
        evStateVerified: smartInEngine?.evStateDiagnostic?.verified === true,
        evCurrentFresh: smartInEngine?.evStateDiagnostic?.currentFresh === true,
        evRealPowerFresh: smartInEngine?.evStateDiagnostic?.powerFresh === true,
        pvFresh: smartInEngine?.freshness?.pv === true,
        gridFresh: smartInEngine?.freshness?.grid === true,
        batteryPowerFresh: smartInEngine?.freshness?.batteryPower === true,
        batterySocFresh: smartInEngine?.freshness?.batterySoc === true,
        recovery: flow.get('ems_manual_charge_reentry_v336') || null,
        headroomRecovery: flow.get('ems_manual_headroom_reentry_v336') || null,
        l1Controller: flow.get('ems_manual_l1_ctrl_v338') || null
    });
}
// Display separates requested mode, actual Modbus command and advisory SMART.
// A MANUAL preview is never labelled an economic SMART recommendation.
const modeEffectiveDisplay = faultLatched
    ? 'SMA AUTO (MODBUS FAILURE FALLBACK)'
    : battControl === 'AUTO'
        ? 'SMA AUTO' + (activeBatteryMode === 'MANUAL' ? ' (M AUTO/fallback)' : '')
        : 'EXTERNAL ' + battControl + ' (802 requested)';
const smartRecommendationForUi = smartInEngine &&
    ['CHARGE', 'HOLD', 'AUTO', 'DISCHARGE'].includes(smartInEngine.proposedBatteryControl)
    ? {
        control: smartInEngine.proposedBatteryControl,
        powerW: Number.isFinite(smartInEngine.proposedBatteryPowerW)
            ? smartInEngine.proposedBatteryPowerW : null,
        action: smartInEngine.proposedAction || null,
        advisoryOnly: true,
        safetyStatus: smartInEngine.safetyGate?.status || 'UNKNOWN'
    } : null;
const lastRecoveryUiRaw = flow.get('ems_sma_fault_recovery_v3_2') || {};
const lastFaultTsUi = Math.max(
    Number((flow.get('ems_writer_40149') || {}).lastErrorTs) || 0,
    Number((flow.get('ems_writer_40151') || {}).lastErrorTs) || 0
);
// Do not present an older successful reset as recovery from the NEW fault.
const lastRecoveryUi = Number(lastRecoveryUiRaw.ts) >= lastFaultTsUi
    ? lastRecoveryUiRaw : {};
const lastWriterErrorUi = (flow.get('ems_writer_40149') || {}).lastError ||
    (flow.get('ems_writer_40151') || {}).lastError || null;
const shadowRoute = {
    faultLatched,
    effectiveModeText: modeEffectiveDisplay,
    selectedManualAction: activeBatteryMode === 'MANUAL' ? (s.future_manual_action || 'AUTO') : null,
    smartRecommendation: smartRecommendationForUi,
    manualPreview: activeBatteryMode === 'MANUAL' ? {
        control: futureControl, powerW: futureW, advisoryOnly: true
    } : null,
    lastFaultReason: lastWriterErrorUi,
    // The watchdog stores bounded recovery diagnostics; output remains READ ONLY.
    recoveryMonitor: flow.get('ems_smart_recovery_monitor_v1') || null,
    lastRecovery: lastRecoveryUi,
    writerVerification: {
        confirmedValue: writerControl.confirmed?.value ?? null,
        pending: !!writerControl.pending
    },
    version: 'UNIFIED_V3_0', updatedTs: consolidatedNow,
    selectedFutureMode: requestedFutureMode,
    activeBatteryOperatingMode: activeBatteryMode, liveRouteStatus: realRouteStatus,
    futureManualAction, futureManualKw,
    status: consolidatedBlockers.length ? 'BLOCKED_SHADOW' : 'READY_SHADOW',
    blockers: consolidatedBlockers,
    candidate: futureControl === null ? null : {
        control: futureControl, powerW: futureW, action: futureAction,
        register: futureControl === 'AUTO' ? 803 : 802
    },
    actual: {
        legacyMode: s.ems_mode, batteryControl: battControl,
        batteryPowerW: battW, register: batEnable.payload,
        measuredBatteryW: P_Batt, evCurrentA: evMsg.payload, pvLimitKw: solarMsg.payload
    },
    smartPlanVersion: smartInEngine?.planVersion ?? null,
    smartPlanAgeSec: smartInEngine?.planAgeSec ?? null,
    evVerified: smartInEngine?.evStateDiagnostic?.verified === true,
    socAgeSec: smartInEngine?.batterySocPoll?.ageSec ?? null,
    safetyStatus: smartInEngine?.safetyGate?.status || 'NOT_AVAILABLE',
    liveBatteryControlEnabled: activeBatteryMode !== 'LEGACY',
    actuationHardLocked: !(smartAutoDataOk && !faultLatched),
    shadowOnly: false,
    safeForLive: smartAutoDataOk && !faultLatched,
    pilotLiveChargeHold: false,
    smartAutomaticLive: smartAutoDataOk && !faultLatched,
    hardwareWritesFromRoute: activeBatteryMode === 'LEGACY' ? 0 : null,
    hardwareOwner: 'SINGLE_EXISTING_EMS_ENGINE',
    attention: activeBatteryMode === 'LEGACY'
        ? 'Legacy hardware unchanged until explicit mode selection'
        : activeBatteryMode === 'SMART'
            ? (smartAutoDataOk && !faultLatched
                ? 'SMART AUTOMATIC CHARGE/HOLD/DISCHARGE; fail-safe AUTO on missing data'
                : 'SMART SAFETY FALLBACK: SMA AUTO requested')
            : 'Modbus callback is not physical inverter readback.'

};
// Single compact diagnostic object; no continuously growing arrays.
flow.set('ems_consolidated_smart_v1', shadowRoute);
// Retain compatibility for monitoring the safety snapshot; no independent 5s tick.
if (smartInEngine) flow.set('smart_execution_shadow_v1', smartInEngine);
let routeUiMsg = null;
const routeUiKey = activeBatteryMode + '|' + realRouteStatus + '|' + shadowRoute.status + '|' +
    String(futureControl) + '|' + String(futureW) + '|' + battControl + '|' + battW +
    '|FAULT:' + String(faultLatched) + '|RESET:' + String(lastRecoveryUi.ts || 0) +
    '|MANUAL:' + String(shadowRoute.selectedManualAction);
if (context.get('consolidated_route_ui_key') !== routeUiKey ||
    consolidatedNow - (Number(context.get('consolidated_route_ui_ts')) || 0) >= 15000) {
    context.set('consolidated_route_ui_key', routeUiKey);
    context.set('consolidated_route_ui_ts', consolidatedNow);
    routeUiMsg = { payload: shadowRoute };
}
// First seven outputs EXACTLY preserve existing EV/BAT/PV/writer wiring.
// Eighth output is a READ-ONLY dashboard template on the existing EV_new tab.
return [evMsg, batEnable, batPower, solarMsg, status, phase, powerMsg, routeUiMsg];
