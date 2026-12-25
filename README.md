# EMS system for SMA (Battery and PV), Alfen charger (EV) and Mitsubishi (Heatpump)

Home energy management system (EMS) built in Node-RED. It controls an SMA home battery, an SMA PV inverter, an Alfen EV charger and a Mitsubishi Ecodan heat pump on a dynamic (quarter-hour) electricity contract, while keeping the capacity-tariff peak under a fixed cap.

**State:** EMS v4.14.0, Dashboard 2.0 only, December 2026. See [docs/changelog.md](docs/changelog.md).

## Hardware

| Part | Device | Link |
|---|---|---|
| PV | SMA Sunny Tripower 10 kW (3-phase) | Modbus TCP |
| Grid meter | SMA Sunny Home Manager 2.0 | Speedwire multicast (UDP 9522) |
| Battery | SMA Sunny Boy Storage SBS 5.0 + 16 kWh HV battery, on L1 | Modbus TCP (40151 = 802 external / 803 auto, 40149 = setpoint W) |
| EV charger | Alfen, 4.2–11 kW on 3 phases or 1.4–3.6 kW on 1 phase (switched automatically) | Modbus TCP |
| Heat pump | Mitsubishi Ecodan Zubadan 23 kW + FTC6 hydrobox, 300 L boiler | ESP32 (Olimex ESP32-POE-ISO) on CN105, UDP bridge — how it works: [docs/heatpump.md](docs/heatpump.md), firmware: [firmware/ecodan.yaml](firmware/ecodan.yaml) |
| Controller | Raspberry Pi 3B, Node-RED 4.0.9, Node.js 22 | |

## What it does

The Engine runs every 5 s. In short (full rules with the reason behind each one: [docs/decision-tree.md](docs/decision-tree.md)):

1. **Hard rules first** — L1 current < 33 A, never inject at a negative injection price, the home battery never charges the EV, hot water is never missed, the quarter-hour peak stays under the cap (8 kW).
2. **Battery (SMART mode)** — a dynamic-programming optimiser plans charge / discharge / hold per quarter over all known prices, the learned home load (incl. the planned heat-pump energy) and the PV forecast. Grid charging only when a later discharge earns the configured net margin.
3. **Peak guard** — keeps every quarter under the cap: battery shaves, space heating pauses, the EV is throttled or paused, a hot-water run pauses for the rest of a quarter; the battery keeps a reserve for the next planned hot-water run.
4. **EV** — modes manual, PV surplus, SMART DOEL (x % by a time, cheapest quarters) and SMART PRIJS (full in the cheapest quarters, never above a price threshold), always under the peak cap. Two cars (Mercedes EQB, Tesla Model Y); their state of charge comes from the car clouds via the evcc CLI — see [Cars](#cars-mercedes-eqb-and-tesla-via-evcc). Switches automatically between 3 and 1 phase when only 1.4–4.5 kW is available (small PV surplus, or little room under the peak cap) — see [EV on 1 or 3 phases](#ev-on-1-or-3-phases).
5. **PV** — curtailed only at negative injection prices.
   **Prices** — day-ahead from Energy-Charts, ENTSO-E as backup; an indicative outlook for D+2..D+5 on the dashboard.
6. **Heat pump** — own planner: hot water in the cheapest quarters (price × COP), heating day plan on price × COP × heat demand within a comfort band, fireplace and peak-guard blocks. Hardware, ESP firmware and Node-RED side: [docs/heatpump.md](docs/heatpump.md).
7. **Safety** — Modbus write handshake (803 → 0 W → 802 → 0 W), no direction change without a confirmed neutral, write faults latch to SMA AUTO with automatic recovery after transport glitches; stale measurements fall back to SMA AUTO.

## EV on 1 or 3 phases

On 3 phases an EV needs at least 6 A × 3 × 230 V ≈ 4.2 kW. On 1 phase it can charge from 6 A × 230 V ≈ 1.4 kW, up to ≈ 3.6 kW at 16 A. The EMS switches the Alfen between both, so that the car keeps charging when only a little power is available:

- **PV surplus** (PV surplus mode, and SMART between its planned quarters): to 1 phase at 1.6–4.2 kW surplus for 2 min, back to 3 phases at ≥ 4.8 kW for 3 min.
- **Grid charging under the peak cap** (price mode, SMART planned quarter): to 1 phase when the room under the cap (8 kW − 0.3 kW − house load) is 1.7–4.5 kW for 2 min, back to 3 phases at ≥ 5.0 kW for 1 min. Example: with the heat pump heating at 4–7 kW the car charged 4.0 kWh instead of 0.5 kWh in 1.5 h.
- **Safety:** 1 phase loads L1 only, so the switch needs grid L1 ≤ 25 A; above 31 A it returns to 3 phases and blocks 1 phase for 30 min. At least 10 min between switches, at most 6 per connection. No new switch to 1 phase while a heat-pump hot-water run is on or starts within 15 min (the run takes all the room a minute later).
- **How:** the node *Alfen fasen* (`src/ems/alfen_fasetest.js`) writes Alfen register **1215** (1 = one phase, 3 = three phases; function code 6) on request of the Engine, and checks the result. Measured on 12 Dec 2026: 3 → 1 phase pauses charging ±70 s, 1 → 3 phases ±15 s, no reboot. The Dashboard 2.0 page *Test* has a card to read and switch the register by hand and to turn the automatic switching on or off.

### Alfen setup (ACE Service Installer)

Phase switching over Modbus is **not** on by default. It has to be set up on the charger with the **Alfen ACE Service Installer** (needs an installer account, requested via [support.alfen.com](https://support.alfen.com)):

1. The charger needs the **Active Load Balancing** licence (this enables the Modbus TCP slave).
2. In ACE, tab **Load Balancing**: tick *Active Load Balancing* and set the data source to the energy-management system (Modbus TCP/IP), so the charger accepts current setpoints from the EMS (registers 1210/1211). Check the setpoint *validity time* and the *safe current*: the EMS rewrites the setpoint every few seconds, and the charger falls back to the safe current if it stops.
3. In the same settings, enable **"Allow 1- and 3-phased charging"**. Without it the charger refuses or ignores writes to register 1215, and only the 3-phase range works.
4. The charger itself must be a 3-phase model with the 1/3-phase switching relay.

Label names can differ slightly between ACE versions. After the setup, test with the *Test* card (with a car that is charging) before turning the automatic switching on: the card shows the register value **and** the phases that really carry current.

## Cars: Mercedes EQB and Tesla via evcc

The Alfen charger cannot tell the state of charge of the car, so the EMS reads it from the car's cloud with the **evcc command-line tool** (`evcc vehicle <name>`; the evcc service itself is off — Node-RED controls the charger). Full description: [docs/ev-cars.md](docs/ev-cars.md).

- **Mercedes EQB** — evcc template `mercedes` with the Mercedes me account; free; read every 15 min while plugged in, plus a daily keep-alive so the login does not expire.
- **Tesla Model Y** — evcc template `tesla` with an **own Tesla Fleet API app** (developer.tesla.com, pay per use with a monthly free credit). Access and refresh token made once with the MyTeslaMate token generator and put on the Pi with [`tools/evcc/ems_tesla_v2.py`](tools/evcc/ems_tesla_v2.py) (from a file, never typed in a chat). evcc renews the access token and stores the rotated refresh token itself (checked after 8 h). Read 30 s after plugging in, then hourly while charging, every 4 h otherwise.
- **Which car is plugged in?** The Tesla is read first: plugged in at home → Tesla, otherwise → Mercedes. Afterwards the SoC rise is checked against the kWh of the charger; a dropdown overrides it.
- No VIN, token or GPS position is stored or logged; for the position only "at home yes/no" is kept.

## Screenshots

Dashboard 2.0 (texts in Dutch), 13 Dec 2026.

**Overview** — prices yesterday / today / tomorrow (purchase and injection, c/kWh) and the live power flow between PV, battery, grid, house and EV:

<img src="docs/img/dashboard-overview.png" alt="Overview: prices and power flow" width="450">

**Control** — battery modes (SMART, SMA, manual …) with the reason for the current action, PV inverter, indoor climate, heat-pump control with the planned hot-water runs, and EV charging (manual, PV surplus, SMART, price):

![Control page](docs/img/dashboard-control.png)

**Financial & analysis** — cost and savings per period, energy and cost breakdown, capacity-tariff peak, Modbus diagnostics, 24 h history and the "why" of every decision:

![Financial and analysis page](docs/img/dashboard-analysis.png)

## Repository layout

| Path | Content |
|---|---|
| `flows/ems_flows.json` | Node-RED export of the tabs *SMA EMS v3 - Modbus only* and *Warmtepomp* (plus the config nodes they use). Home-automation tabs are not included. |
| `src/ems/` | Every function node of the EMS tab as a `.js` file (main ones: `ems_decision_engine_unified_battery_modes_v3.js`, `smart_unified_battery_optimiser_v3_3_shadow.js`, `battery_40149_s32_value_only_new.js`, `battery_40151_u32_value_only.js`, `battery_modbus_watchdog.js`, `smart_ev_planner_v2.js`, `log_ems_financials.js`, `ems_incident_logger_v1.js`). |
| `src/heatpump/` | Heat-pump planner, Ecodan receiver/writer. |
| `dashboard/` | Dashboard 2.0 `ui-template` cards (Vue). |
| `firmware/ecodan.yaml` | ESPHome config of the Ecodan UDP bridge (uses `!secret`). |
| `docs/` | Decision tree, heat-pump control (hardware + ESP + Node-RED) and changelog. |
| `tools/sbsdump/` | Network capture of the SMA battery around a Modbus fault (Python + systemd). |
| `tools/evcc/` | Tesla tokens into the evcc vehicle config (`ems_tesla_v2.py`). |
| `tools/prices/` | ENTSO-E token setup and backup price fetch, price history download, and the D+2..D+5 price outlook (`forecast/`: features, training, model, Pi predictor). |
| `archive/v1/` | First published version (WINTER/SUMMER modes, old dashboard). |

The `.js` / `.vue` files are copies for reading and diffing; `flows/ems_flows.json` is the source of truth.

## Using the flows

- Needs `node-red-contrib-modbus`, `node-red-contrib-buffer-parser`, `@flowfuse/node-red-dashboard`.
- `settings.js` needs a second context store: `contextStorage: { default: { module: 'memory' }, file: { module: 'localfilesystem' } }`.
- Secrets (passwords, tokens) are not in the flows: they live in `~/.node-red/ems_geheim.json`, Node-RED's credential file and evcc's own `evcc.yaml` / `evcc.db` (car logins).
- Optional: evcc ≥ 0.133 (CLI only) for the car SoC; Python 3 for the ENTSO-E backup and the price outlook (no extra packages on the Pi).
- IP addresses are replaced by placeholders; fill in your own before importing:

  | Placeholder | Device |
  |---|---|
  | `<NODE_RED_IP>` | the Node-RED machine (also the interface of the Home Manager multicast receiver) |
  | `<SMA_SBS_IP>` | SMA Sunny Boy Storage (battery) |
  | `<SMA_TRIPOWER_IP>` | SMA Sunny Tripower (PV) |
  | `<ALFEN_IP>` | Alfen charger |
  | `<ECODAN_ESP_IP>` | ESP32 Ecodan bridge |
  | `<SENSOR_PI_IP>` | Raspberry Pi with the office temperature sensor |
  | `<GATEWAY_IP>` | LAN gateway (firmware only) |

- Modbus unit ids and register maps are specific to this installation.
- Dashboard texts are in Dutch; code comments are in English.

## Disclaimer

Personal project, shared as is. It writes to a battery inverter, an EV charger and a heat pump: check every register, limit and safety rule against your own installation before using any of it.
