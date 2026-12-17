# EMS decision tree

_Extracted from the header of the Engine function node (`src/ems/ems_decision_engine_unified_battery_modes_v3.js`), state of EMS v4.12.6 (17 Dec 2026)._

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
