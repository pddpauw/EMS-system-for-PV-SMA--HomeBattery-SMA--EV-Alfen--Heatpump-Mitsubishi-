# EMS system for SMA (Battery and PV), Alfen charger (EV) and Mitsubishi (Heatpump)

Home energy management system (EMS) built in Node-RED. It controls an SMA home battery, an SMA PV inverter, an Alfen EV charger and a Mitsubishi Ecodan heat pump on a dynamic (quarter-hour) electricity contract, while keeping the capacity-tariff peak under a fixed cap.

**State:** EMS v4.12.2, Dashboard 2.0 only, December 2026. See [docs/changelog.md](docs/changelog.md).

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
4. **EV** — modes manual, PV surplus, SMART (ready at a time, cheapest quarters) and price threshold, always under the peak cap. Switches to 1 phase when only 1.4–4.5 kW is available (small PV surplus, or little room under the peak cap).
5. **PV** — curtailed only at negative injection prices.
6. **Heat pump** — own planner: hot water in the cheapest quarters (price × COP), heating day plan on price × COP × heat demand within a comfort band, fireplace and peak-guard blocks. Hardware, ESP firmware and Node-RED side: [docs/heatpump.md](docs/heatpump.md).
7. **Safety** — Modbus write handshake (803 → 0 W → 802 → 0 W), no direction change without a confirmed neutral, write faults latch to SMA AUTO with automatic recovery after transport glitches; stale measurements fall back to SMA AUTO.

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
| `archive/v1/` | First published version (WINTER/SUMMER modes, old dashboard). |

The `.js` / `.vue` files are copies for reading and diffing; `flows/ems_flows.json` is the source of truth.

## Using the flows

- Needs `node-red-contrib-modbus`, `node-red-contrib-buffer-parser`, `@flowfuse/node-red-dashboard`.
- `settings.js` needs a second context store: `contextStorage: { default: { module: 'memory' }, file: { module: 'localfilesystem' } }`.
- Secrets (passwords, tokens) are not in the flows: they live in `~/.node-red/ems_geheim.json` and Node-RED's credential file.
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
