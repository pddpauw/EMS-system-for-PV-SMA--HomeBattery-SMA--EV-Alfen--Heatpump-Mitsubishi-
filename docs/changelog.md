# Changelog

Short history of the EMS. Dates are 2026.

## v4.10.8 — 6 Dec
- New Dashboard 2.0 page "Test" with an Alfen 1/3-phase test card: read register 1215, switch to 1 or 3 phases, live EV and grid current per phase, and a log. The physical phase count (phases with EV current > 2 A while the car draws > 500 W) is shown next to the register value, because the register alone is not proof.
- Every action, write acknowledgement, read-back confirmation and a 5 s sample for 10 minutes go to `ems_logs/alfen/alfen_fasetest_<date>.jsonl`.
- Safety: 1 phase only in EV mode Manual (or without a car) and with grid L1 ≤ 25 A; automatic return to 3 phases when the EV mode is no longer Manual, the car is away > 10 min, after 120 min on 1 phase, or grid L1 > 31 A for 10 s (max 5 retries, then a warning). Writes use function code 6, falling back to 16 once if the charger refuses.
- Test tool only: the Engine still assumes 3 phases.

## v4.10.7 — 6 Dec
- Home Manager multicast: length filter now before the 1-per-5 s rate limiter. Before, a non-telemetry Speedwire packet could win a 5 s window and be dropped by the filter afterwards; three in a row = 15 s without grid data and a 30–40 s fallback to SMA AUTO (GRID_L1_STALE, 1–15× per day).
- Battery status card: power reading flagged "not live" from 40 s instead of 15 s (it is polled every 15 s; the Engine uses 45 s).

## v5.0.0 — 5 Dec
- Old dashboard (node-red-dashboard 1, `/ui`) removed; everything runs on Dashboard 2.0 (`/dashboard`).
- 57 old input widgets that also forwarded messages to the logic replaced by function nodes with the same id and wires that forward exactly the same (checked against the original widget code).
- The two `ui_time_scheduler` nodes replaced by function nodes with the same id (same stored timers) plus a one-minute tick.

## v4.10.6 — 5 Dec
- Peak pause of a hot-water run now also releases `dhwForce`: the FTC ignores `blockDHW` while a run is forced (5 Dec 04:11, quarter ended at 8.35 kW).
- During a hot-water run the battery starts early (grid aimed at the target − 2.5 kW): the SMA follows a setpoint only after ~50 s and then at ~1 kW/min.
- Hot-water reserve: early shaving + 30 % margin, charged at the latest 30 min before the run.

## v4.11.0 — 4 Dec
- Battery optimiser: home load forecast = learned load without heat pump + planned heat-pump energy (heating plan + hot-water runs) from the heat-pump planner.

## v4.10.5 — 4 Dec
- A Modbus write still in flight when the Engine restarts (deploy) no longer latches a write fault; the transition handshake is re-armed.
- Forecast.Solar outages: one warning per outage instead of one per poll.

## v4.10.0 – v4.10.4 — 2–3 Dec
- Extreme price days: battery full before the block, no hot water and lower heating band in the block, red band in the price graph.
- Battery may discharge to the minimum reserve (5 %) when the hot-water reserve can certainly be refilled cheaper before the run.
- No charge requests while the SMA reports 99 %.

## v4.9.x — 30 Nov – 2 Dec
- Manual EV above the peak cap only with an explicit switch (red card + banner).
- Cap is always 8 kW (no ratchet on the month peak); the battery never covers EV load; shave delivery check.
- Radiator plug off after a restart.

## v4.6.0 – v4.8.0 — 28–30 Nov
- Peak guard (capacity tariff, quarter-hour peak ≤ 8 kW): battery shave, heating pause, EV throttle/pause, hot-water pause, battery reserve for the next hot-water run.
- Heat pump: soft warm-up, office schedule per weekday, legionella at 55 °C + 60 min.

## v4.0 – v4.5 — 26–28 Nov
- Heat-pump energy and COP from the Ecodan counters, financial overview v2 (sums add up exactly), phase-current monitor, heating day plan on price × COP × heat demand.

## v3.4.x – v3.9 — 8–25 Nov
- SMART battery optimiser (dynamic programming over all known quarter prices), Modbus writers with safety handshake and auto-recovery, EV modes (manual / PV surplus / SMART / price), incident logger, Ecodan UDP bridge (ESP32 + CN105) and heat-pump planner.
