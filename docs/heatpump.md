# Heat pump control (Mitsubishi Ecodan via ESP32 on CN105)

The EMS controls a Mitsubishi Ecodan air-to-water heat pump directly, without Home Assistant, MELCloud or the Mitsubishi Wi-Fi adapter. An ESP32 talks to the FTC controller over its CN105 service connector and exchanges short UDP text messages with Node-RED. Node-RED decides; the ESP only translates and adds safety timers.

```
 Node-RED (Raspberry Pi)                 ESP32 (ESPHome)                  Ecodan FTC6
 ┌─────────────────────────┐  UDP 1235   ┌──────────────────────┐  CN105   ┌──────────────┐
 │ Warmtepomp planner      │──SEND=…────▶│ ecodan component     │─serial──▶│ hydrobox     │
 │ Ecodan schrijver        │             │ (gekkekoe/esphome-   │ 2400 8E1 │ controller   │
 │ Ecodan ontvangst        │◀──REPLY=…───│  ecodan-hp) + UDP    │◀─────────│              │
 │ Ecodan-brug → EMS       │  UDP 1246   │ glue, TTLs, watchdog │          └──────────────┘
 └─────────────────────────┘             └──────────────────────┘
```

## Hardware

| Part | Device / detail |
|---|---|
| Heat pump | Outdoor unit PUHZ-SHW230YKA2 (Zubadan 23 kW, 3-phase), hydrobox ERSE-YM9ED with FTC6 controller (firmware 17.00), 9 kW booster heater on its own 3~400 V supply, 302 L hot-water tank, 200 L buffer. One zone, radiators, no cooling. |
| Controller | Olimex **ESP32-POE-ISO-WROVER**, powered over PoE, wired Ethernet (LAN8720), fixed IP. Galvanic isolation from the LAN side. |
| Level shifter | Olimex **UEXT-3TO5V** (ESP32 3.3 V ↔ CN105 5 V), connected with the UEXT ribbon cable. |
| Cable | 80 cm CN105 cable (PAP-05V-S housing) with Dupont ends. |
| Pull-up | **10 kΩ between CN105 pin 3 (5 V) and pin 4 (TX of the heat pump).** |

![ESP32 in the Ecodan hydrobox](img/ecodan-esp32-installed.jpg)

*The ESP32-POE-ISO and the level shifter in the red box next to the FTC6 board, powered and connected by one PoE cable.*

### Wiring

![CN105 wiring with the 10 kΩ pull-up](img/cn105-wiring.svg)


CN105 on the FTC6, pin 1 at the top:

| CN105 pin | Wire colour (this cable) | Signal | To UEXT-3TO5V (5 V side) |
|---|---|---|---|
| 1 | blue | 12 V | not connected |
| 2 | green | GND | pin 2 (GND) |
| 3 | yellow | 5 V | not connected (only feeds the pull-up) |
| 4 | black | TX of the heat pump (open collector) | pin 4 (RXD) |
| 5 | red | RX of the heat pump | pin 3 (TXD) |

**Do not forget the 10 kΩ resistor.** The FTC transmit line is **open collector**. Without a pull-up it stays at ~0.3 V and the ESP never receives anything ("No reply received from the heatpump"). The level shifter does not provide a pull-up on its 5 V side, so a 10 kΩ resistor from pin 3 (5 V) to pin 4 is required. The ESP is powered by PoE, not by CN105.

## Firmware on the ESP32

[`firmware/ecodan.yaml`](../firmware/ecodan.yaml) — ESPHome (built with 2026.10), ESP-IDF framework.

- **CN105 protocol:** the `ecodan` component from [gekkekoe/esphome-ecodan-hp](https://github.com/gekkekoe/esphome-ecodan-hp) (packages base, energy, request-codes, zone1, server-control-z1, labels-nl). A local copy needs `#include <map>` in `components/ecodan/ecodan.h` for ESPHome 2026.10.
- **No Home Assistant API** on purpose; a small web page (digest auth) and OTA updates (both passwords via `!secret`).
- **UDP glue** (lambdas in the YAML), same text style as the Arduinos in the house:
  - Node-RED → ESP, port 1235: `SEND=name:value`, `REQUEST=name`, `REQUEST=all`, `REQUEST=ping`.
  - ESP → Node-RED, port 1246: `REPLY=name:value` for every change reported by the FTC, `HEARTBEAT` every 60 s, `REPLY=link:ok|down`, `REPLY=boot:<version>`.
  - A `REPLY` to a `SEND` is only sent when the FTC itself reports the new value, so Node-RED knows the write really happened. If the FTC is already in the requested state there is no write and the `REPLY` comes at once.
- **Writable values:** `dhwSetpoint` (40–60 °C, the FTC limits), `dhwForce`, `dhwMode` (eco/normal), `z1Room` (10–30 °C), `z1Flow` (20–60 °C), `heatingMode` (room/flow/curve), `holiday`, `serverControl`, `blockDHW`, `blockHeat`. Deliberately **no** `power`: the EMS can never switch the heat pump off.
- **Blocks expire by themselves:** `blockDHW:on,30` / `blockHeat:on,30` (minutes, 5–240, default 30). Node-RED refreshes them every 15 min; when they are not refreshed the FTC returns to normal operation (`REPLY=expired:blockDHW`). Blocks only work under server control.
- **Watchdog:** 20 min without any message from Node-RED while server control is on → server control off (all blocks cleared, the FTC follows its own timers again) and, if Node-RED had set flow-temperature mode, back to room-temperature mode. Node-RED sends `REQUEST=ping` every minute.
- **Read values:** status (heating / dhw / legionella / frost / idle), compressor and frequency, defrost, booster/immersion heater, 3-way valve, error code, outside / flow / return / tank (2 sensors) / room temperature, flow rate, output power, pump power, energy in/out per day and per category (heating / hot water), compressor starts, run hours, and the block flags the FTC really applies (`ftcBlockDHW`, `ftcBlockHeat`).
- **Flashing:** OTA from a Windows laptop with ESPHome in a venv (`esphome run ecodan.yaml --device <ECODAN_ESP_IP>`). `secrets.yaml` holds the OTA and web passwords.

## Software in Node-RED (tab *Warmtepomp*)

| Node | File | Role |
|---|---|---|
| Ecodan ontvangst | [`src/heatpump/ecodan_ontvangst.js`](../src/heatpump/ecodan_ontvangst.js) | Parses `REPLY=`/`HEARTBEAT` into global `ecodan` (values + timestamps + events: boot, watchdog, expired, error) and passes every reply to the writer. |
| Ecodan schrijver | [`src/heatpump/ecodan_schrijver.js`](../src/heatpump/ecodan_schrijver.js) | "Reliable SEND": compares the planner's desired state with the actual FTC state and sends one `SEND=` at a time in a fixed order (holiday → serverControl → heatingMode → blocks → setpoints → dhwMode → dhwForce). Waits 20 s for the confirming `REPLY`, max 3 tries then a 5 min pause, minimum gaps per value (setpoints 2 min, heating mode 5 min), refreshes blocks every 15 min with a 45 min TTL, pings every minute. Keeps no state of its own: after a restart it rebuilds from desired vs. actual. |
| Warmtepomp planner | [`src/heatpump/warmtepomp_planner.js`](../src/heatpump/warmtepomp_planner.js) | All decisions (below). Publishes the heat-pump state and plan to the EMS (`wp_status`, `wp_forecast`). State in the `file` context store, so it survives deploys and restarts. |
| Ecodan-brug: EMS-gegevens | [`src/ems/ecodan_brug_ems_gegevens.js`](../src/ems/ecodan_brug_ems_gegevens.js) | Passes EMS data (grid, phase currents, battery, PV, prices, PV forecast per day) to the planner as global `ecodan_ems`. |
| Ecodan meetlogger | [`src/ems/ecodan_meetlogger_v1.js`](../src/ems/ecodan_meetlogger_v1.js) | One JSON line per change and a snapshot per minute to `ems_logs/ecodan/ecodan_<date>.jsonl` (used for COP and tuning). |
| Warmtepomp sturing | [`dashboard/heatpump/warmtepomp_sturing.vue`](../dashboard/heatpump/warmtepomp_sturing.vue) | Dashboard card: state, day plan strip (heating levels + planned hot-water runs), buttons and settings. |

![Heat-pump card on the dashboard](img/dashboard-heatpump.png)

*Dashboard card: mode (EMS / standalone / holiday), live state, and the hot-water jobs with the planned run, price and status.*

### Planner modes

- **EMS** — server control on. Hot water is blocked except for the runs the planner starts; heating follows the day plan.
- **ZELFSTANDIG** (standalone) — server control off; the FTC follows its own timers and room thermostat. Also what the ESP watchdog falls back to.
- **VAKANTIE** (holiday) — holiday mode on and hot water blocked until the return date, then back to EMS.

### Hot water

- Two jobs per day: **ready by 05:00** (window 23:00–05:00) and **ready by 17:00** (window 10:00–17:00), 45 °C. For each job the planner picks the cheapest run of quarters in the window, using an *effective* price: the purchase price, or the injection price for the part the PV forecast says would otherwise be exported, divided by the expected COP. The run length is learned (tank rise per hour) and computed from the tank temperature **expected at the start**: the planner learns the mean tank drop per quarter of the day (weekday / weekend, showers included), so the afternoon run after the morning showers is known to be long already at night, and a run does not start just before the expected showers of its window (since v4.12.7).
- A job is skipped when the tank is already within 3 K of the target, and on an extreme-price window.
- **PV boost** to 55 °C when the house really exports > 5 kW for 10 min in the afternoon.
- **Legionella** once a week with the compressor only (no electric heater): 55 °C at the tank sensor, then ≥ 54 °C for 60 min, on the warmest afternoon 6–8 days after the last success. Since v4.12.0 it also waits a day when tomorrow afternoon is clearly sunnier (≥ 3 kWh more PV and ≥ 1.5×). Day 8 is a hard limit.
- A run is started with `blockDHW:off` + `dhwForce:on`, followed until the tank reaches the target, re-forced once if the FTC stops early (defrost), and ended by blocking again.
- **Peak guard:** a hot-water run (~10–12 kW electric on this unit) is the biggest load in the house. The EMS keeps a battery reserve for the next planned run and shaves with the battery during the run; if even that cannot keep the quarter under 8 kW, the run pauses for the rest of the quarter (`dhwForce` released as well, the FTC ignores `blockDHW` while forced) and continues in the next one.

### Space heating

- Node-RED sets the **flow temperature** (`heatingMode:flow`, `z1Flow`) instead of letting the FTC run its room thermostat: a heating curve from the measured heat loss (W/K) and the radiator characteristic, slowly corrected on the room temperature.
- **Day plan** (dynamic programming per quarter): levels *off / low / minimum / more* within a comfort band around the room target, chosen on price × COP (outside temperature, flow temperature) × heat demand. "More" (pre-heating) only when the price rises ≥ 20 % within 8 h, with the flow temperature capped at 34 °C (v4.12.0, from COP measurements: hotter pre-heating was not cheaper).
- Soft warm-up after a pause, minimum gaps between setpoint changes, anti-cycling.
- **Fireplace:** while the fireplace fan runs, heating is off (the fireplace heats the house).
- **Office schedule** per weekday and **peak guard**: heating pauses when the house and the heat pump together would break the quarter cap.

### What the EMS gets back

The planned heat-pump energy per quarter (heating plan + hot-water runs) goes into the battery optimiser's load forecast, and the live state (`wp_status`) into the peak guard, so the battery is charged before a planned hot-water run and the EV makes room for it.

## Lessons learned

- Open-collector TX on CN105: the 10 kΩ pull-up was the difference between "no reply" and a working link.
- "DHW prohibited" is a single FTC flag shared by its own timer and server control; `blockDHW` is only reliable under server control, and a *forced* run ignores it.
- The FTC needs 10–30 s to act on a write and reports the result itself: waiting for that report (instead of trusting the UDP send) removed all "lost" commands.
- Measured on this unit: a hot-water run takes 20–30 min at ~10–12 kW electric (COP ~1.7–2); heating ~3–7 kW electric depending on the level. Shifting hot water to cheap quarters and heating at a low flow temperature for longer pay off; pre-heating at a high flow temperature does not (lower COP).
