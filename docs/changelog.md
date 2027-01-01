# Changelog

Short history of the EMS. Dates are 2026 unless noted.

## v4.14.3 — 1 Jan 2027
- Peak guard, hot water: during the pause projection the guard now also counts the load measured now minus what the heat pump draws (compressor Hz × learned W/Hz, default 100 W/Hz; learned from the drop after every pause). 30 Dec 11:45: a 29.5 °C tank was reheated at 92 Hz while cooking (house up to 15.9 kW) → quarter 8.13 kW; replay now 7.5 kW.
- EV pause during a battery fallback (v4.13.3) gets a time limit: after 45 min the EV charges anyway in manual mode, or in SMART DOEL when the ready time would otherwise be missed (the battery may then help the car; one log warning). SMART PRIJS / PV surplus stay paused.

## v4.14.2 — 30 Dec
- SMART battery optimiser yields to the Node-RED event loop between its DP passes (with cheap nights it needed 10–25 passes, 1.1–1.8 s on a Pi 3, which blocked Node-RED: up to 164 LAG events a day). Results are identical (180 replayed situations); the longest block dropped to about a third or less. A trigger that arrives during a run is not run in parallel but once more right after. Within a run, identical solve() configurations are reused.
- The minute log (`ems_history_24h`) now holds the car's state of charge while it is plugged in at home: `ev.car` (T/M), `ev.soc` (planner estimate), `ev.socRead` (last read), `ev.ps` / `ev.need` (active SMART plan). No position or VIN.

## v4.14.1 — 27 Dec
- Peak guard counts on what the battery may really deliver (the same L1 / worst-case-PV limit the battery route uses; 26 Dec: 3.9 kW instead of the assumed 5 kW → hot-water pause too late, quarter 8.0–8.1 kW), and on the load of the last minutes during a hot-water pause.
- October–March the worst-case PV jump for the L1 limit is 1.5 × the highest PV of the last 14 days, at least 6 kW (was always 10 kW), so the battery may give 5 kW in daylight again. Same rule in the 40149 writer. April–September unchanged.

## v4.14.0 — 25 Dec
- **Price outlook D+2..D+5** on the control page (card *Prijsindicatie komende dagen*): expected all-in price per hour for the 4 days after the known day-ahead prices, classified cheap / average / expensive (±8 % vs the all-in mean of the last 7 days), cheapest 3-hour block per day, uncertainty band. Indicative only: no decision uses it yet.
- Model: gradient-boosted trees (one per lead day) on the price level of the last 7 days, calendar/holidays and Open-Meteo weather forecasts (wind 100 m, solar radiation, temperature at 6 points in BE/NL/DE/FR). Trained on ENTSO-E BE prices 2015–2026; backtest with monthly retrain (2026): MAE 28–35 €/MWh vs 44 for "same as last week". Exported as JSON trees, predicted in plain Python on the Pi (06:40 and 14:40). Scripts: [`tools/prices/forecast/`](../tools/prices/forecast/).

## v4.13.3 — 25 Dec
- Fix: during the battery's SMA AUTO fallback (data block, Modbus write fault latched, failsafe) the inverter covers all house load from the battery, the car included. On 25 Dec 01:29–01:44 (write fault latched) the battery fed the EV with up to 5 kW (±0.9 kWh). The EV now pauses after 15 s of fallback and resumes 30 s after normal control returns. Exception: manual mode with "battery may support the EV" on. The EV card says "Gepauzeerd: batterij in noodstand".

## v4.13.2 — 24 Dec
- **ENTSO-E as backup price source.** Energy-Charts returned 503 for tomorrow's prices (24 Dec). When the Energy-Charts request fails, `tools/prices/ems_entsoe_prijs.py` fetches the BE day-ahead prices (A44, 15 min) from the ENTSO-E Transparency API and returns them in the Energy-Charts format to the same parser (same all-in formula). Token in `ems_geheim.json` (`entsoe_token`). Confirmed live on 24 Dec 15:51.

## v4.13.1 — 24 Dec
- Car recognition: a Tesla that says "plugged in" but is not at home (position vs `HOME_LAT`/`HOME_LON`, only yes/no kept) → Mercedes. Check afterwards: the SoC of the recognised car must rise with the kWh of the charger, otherwise the other car is read and the EMS switches once, or shows "ONZEKER". See [docs/ev-cars.md](ev-cars.md).

## v4.13.0 — 23 Dec
- **Second car (Tesla Model Y)** next to the Mercedes EQB, both read through the evcc CLI ([docs/ev-cars.md](ev-cars.md)). Automatic recognition of the car at the charger, dropdown to override, per-car capacity, "T 55%" / "M 72%" in the power flow. Read rhythm keeps the paid Tesla Fleet API cheap.
- **SMART PRIJS** (new default on every connection): fill the car to its own limit in the cheapest known quarters, never above the price threshold. SMART DOEL = the old SMART (x % by a time). Sliders replaced by dropdowns.

## v4.12.8 — 22 Dec
- Heat-pump planner: in holiday mode, planned hot-water jobs no longer reach the Engine's peak reserve (the battery was charged to 93 % for runs that would not happen).

## v4.12.7 — 19 Dec
- Hot-water runs are planned with the tank temperature **expected at their start**, not the temperature now. The planner learns the mean tank drop per quarter of the day (weekday and weekend apart; EWMA 0.3 per day; seeded from the log of 25 Nov–18 Dec, every morning ~48 → 15–20 °C from showers). Quarters with a hot-water run, the 3-way valve on hot water, no link or holiday mode are not learned.
- Why: on 19 Dec the afternoon run was planned at night as a short one (tank 48 °C). Only after the showers (09:30, 20 °C) did it become a 45–60 min run, and the battery reserve for the peak cap was charged at 23.5–24.4 c instead of 20.7 c at 06:00. Replayed with the new planner: the long run is known at 05:45, and the reserve (4.9 kWh) is charged from 04:45 at 20.8 c on average.
- A run no longer starts before the showers expected in its window (≥ 8 K of drop still to come before the deadline), unless no other moment is left; on weekends the afternoon run moves to after ~11:00.
- Switch `dhwDrawPlan` (default on); off = exactly the old planning. The heat-pump dashboard shows "boiler bij start ±.. °C" under each planned run.

## v4.12.6 — 17 Dec
- First automatic 1-phase switch live on 17 Dec 00:51 (confirmed by the charger in 0.8 s; back to 3 phases at 01:08 in 1.2 s). But it fell on the start of a planned hot-water run: the heat pump ramped up, the room under the peak cap went from 3.4 to −3 kW and the car charged ±5 s on 1 phase. Now there is no new switch to 1 phase while a hot-water run is on (`wp_status`) or planned to start within 15 min (`wp_forecast`). Heating with a steady room still switches. Diagnostics: `ev.pm.dh` in the 24 h history.

## v4.12.5 — 16 Dec
- Real cause of the missing switch: the node *Alfen fasen* kept the state of its first test version in its context store, without the field `lastAutoTs`. `now − undefined` = NaN, so the rule "≥ 60 s since the last automatic switch" was never true and the register was never written (16 Dec 04:45–06:33: the Engine asked 1 phase for 1.8 h). Missing fields are now filled in when the node starts. A refused switch (L1 > 25 A) is logged every 10 min instead of once.
- Lesson: when a node with persisted context is upgraded, fill in every new field and test with the old state.

## v4.12.4 — 15 Dec
- Diagnostics only: the Engine writes the inputs of the phase decision every cycle (`ems_ev_decision_v1.pm`: wish, reason, automatic on, fresh data, eligible, grid-room mode, room, L1, switches, safety block, time in window) and the 24 h history keeps them (`ev.pm`). Control unchanged.

## v4.12.3 — 14 Dec
- Fix in the EV phase manager: the 10-min rest between phase switches was measured from the request itself, so a 1-phase wish lasted one Engine cycle and the phase node (own 5 s timer) never saw it (14 Dec 04:39–05:27: 50 min with 2.7–3.5 kW room, no switch). The rest now runs from the last real switch of the charger, and a wish is held until it is done or no longer fits. Back to 3 phases on grid-room charging after 60 s ≥ 5 kW room.

## v4.12.2 — 13 Dec
- EV on 1 phase also when it charges from the grid (PRIJS, SMART planned quarter) and the peak room (8 kW cap − 0.3 kW − house load) is too small for 3 phases (1.7–4.5 kW for 2 min); back to 3 phases at once from 5.0 kW. Same safety rules as on PV (grid L1 ≤ 25 A to switch, > 31 A → 3 phases and no 1 phase for 30 min, ≥ 10 min between switches, max 6 per connection). Replay of 13 Dec 06:00–07:30 (heating 4–7 kW): 0.5 → 4.0 kWh, quarter peak 7.65 kW.
- The 24 h history records every minute why the EV does (not) charge: target kW/A, phases, reason (PRICE, PRICE_WAIT, SMART, MAN, FULL, …), peak limit, room, Alfen state, and the peak-guard status.

## v4.12.1 — 13 Dec
- Fix (old bug): an EV paused by the peak guard (e.g. for a hot-water run) stayed paused as long as its request did not fit completely. PRIJS and SMART ask 11 kW, which never fits under 8 kW, so the car did not charge again until the mode was changed (13 Dec 03:50 → 10:35). Now it resumes on lasting room (≥ 4.6 kW, cap minus house, not the catch-up room late in a quarter) and charges with what fits.
- "EV full" only while the Alfen offers current (state B2), after a 5 min wake-up grace and 10 min without power (was 2 min in any state). Re-tested every hour; an EV mode change clears it.

## v4.12.0 — 12 Dec
- EV switches automatically between 1 and 3 phases (Alfen register 1215, live-tested 12 Dec: 3→1 ±70 s pause, 1→3 ±15 s). 1 phase charges from PV surplus from 1.4 kW instead of 4.2 kW (PV surplus mode and SMART between planned quarters). The test card got an "automatic on/off" switch.
- SMART EV also charges from PV surplus between its planned quarters.
- Peak guard: no battery top-up at the end of a quarter that is already over budget (8 Dec 03:15: 8.23 kW).
- PV forecast corrected during the day (measured vs. expected) and planned with a learned cautious margin (the yield reached 3 days out of 4).
- Heat pump: pre-heating ("more") only when the price rises ≥ 20 % within 8 h, flow temperature then max 34 °C; legionella waits a day when tomorrow afternoon is clearly sunnier.
- evcc: daily keep-alive read of the car so the API token does not expire; alert in the EMS status when it fails.

## D2 v16 — 11 Dec
- Page "Financieel & analyse": Financial first, "Momentwaarden" always at the bottom (masonry v16).
- Heat-pump day-plan strip: planned hot-water runs in their own colour (same colours as the state chart).

## Tools — 11 Dec
- [`tools/sbsdump`](../tools/sbsdump/): network capture of the SMA battery around a Modbus fault. It found the cause of the Modbus time-outs of 6–11 Dec: an SMA web page left open in a browser.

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
