# Cars: state of charge of the Mercedes EQB and the Tesla Model Y

The EMS controls the **Alfen charger** itself (current, 1/3 phases). It also wants to know the
**state of charge (SoC) of the car**, for SMART planning ("x % by 07:00") and for "full".
The charger cannot tell it, so the EMS asks the car's cloud through **evcc**, only reading.

Two cars share one charger:

| | Mercedes EQB | Tesla Model Y Standard (2026) |
|---|---|---|
| evcc name | `eqb` | `tesla` |
| evcc template | `mercedes` | `tesla` (Tesla Fleet API) |
| Capacity used by the EMS | 67 kWh (`ems_settings.ev_capacity_kwh`) | 64 kWh (`ems_settings.ev_capacity_tesla_kwh`) |
| Cable state reported by the car | no | yes (`Charge status` A / B / C) |
| Cost per read | free | paid per request (Fleet API), monthly free credit |

## 1. evcc as a command-line tool only

evcc is installed on the Raspberry Pi, but **its service is disabled**: evcc does not control
the charger, Node-RED does. The EMS only runs the command

```
nice -n 19 ionice -c3 evcc -c $HOME/evcc-eqb/evcc.yaml --database $HOME/evcc-eqb/evcc.db vehicle <name> 2>&1
```

- `evcc.yaml` contains **only the vehicles** (no charger, no site). Rights 600.
- `evcc.db` is a separate database. evcc keeps the car logins (tokens) there and renews them itself.
- In Node-RED the exec node *evcc vehicle &lt;wagen&gt;* gets the name from `msg.evccArgs`
  (`addpay: evccArgs`, `append: 2>&1`). The node *EV-data parser* reads `SoC`, `Range`,
  `Limit Soc`, `Charge status` from the text and stores them per car (`ev_api_M_v1`, `ev_api_T_v1`).
  **GPS position and VIN are never stored or logged**; the parser only keeps "at home yes/no".
- Tested with evcc 0.319.0.

Example `evcc.yaml` (placeholders; the exact parameters of each template are in the evcc documentation; the real file stays on the Pi):

```yaml
vehicles:
  - name: eqb
    type: template
    template: mercedes
    title: EQB
    user: <MERCEDES_ME_ACCOUNT>
    region: EMEA
  - name: tesla
    type: template
    template: tesla
    title: Tesla
    clientId: "<TESLA_CLIENT_ID>"
    accessToken: "<TESLA_ACCESS_TOKEN>"
    refreshToken: "<TESLA_REFRESH_TOKEN>"
```

## 2. Mercedes EQB

- Vehicle template `mercedes` with the Mercedes me account. The login is done once on the Pi with
  evcc's own token command for this template (`evcc token eqb` with the same `-c`/`--database`
  options), as described in the evcc documentation. evcc then keeps and renews the tokens in `evcc.db`.
- The Mercedes cloud logs you out when it is not used for a long time. So the EMS reads the car
  **once a day** (11–21 h) even when it is not at home ("keep-alive"). If that fails 3 times or
  the error looks like a login problem, the EMS status line shows a warning.
- While it is plugged in at home: a read every 15 min (free).

## 3. Tesla Model Y (Tesla Fleet API)

Since 2024 Tesla only allows third-party access through the **Fleet API**, with your own
developer app. What was done (one time):

1. **Developer account** on [developer.tesla.com](https://developer.tesla.com): create an
   application (allowed origin and redirect URI as the token tool asks; scope: vehicle
   information, read only). Billing is pay per use, with a monthly free credit; the read rhythm
   below keeps the use well inside it.
2. **Tokens**: the MyTeslaMate *Tokens Generator* (run on the PC, with your own Client ID) signs in
   at Tesla and gives an **access token** (`eyJ…`, valid 8 h) and a **refresh token** (`EU_…`,
   single use: every renewal returns a new one).
3. **Put them on the Pi** with [`tools/evcc/ems_tesla_v2.py`](../tools/evcc/ems_tesla_v2.py). Pasting
   into a hidden prompt over `ssh -t` from PowerShell did not work, so the script reads
   `~/tesla_sleutels.txt` (copied with `scp`):
   - it recognises the three keys by their form (UUID / `eyJ…` / `EU_…`); labels or the whole
     output of the token tool may be in the file;
   - it backs up `evcc.yaml` (600), adds the `tesla` vehicle, overwrites and deletes the key file;
   - it reads both cars with VIN and keys masked;
   - only if both give a SoC, it makes the Node-RED exec node read a car **by name**. Before
     that, `evcc vehicle` without a name listed every car, and the parser took the first SoC.
4. **Token renewal**: verified on 24 Dec 2026. After the 8 h of the first access token, two
   reads in a row both worked, so evcc renews the token and **stores the rotated refresh token** in
   `evcc.db`. Nothing to do by hand as long as the car is read at least every few weeks: the EMS
   reads the Tesla once a day when it was not read for 7 days.
5. **Cost**: the Fleet API charges per request. So the Tesla is read only when needed:
   30 s after plugging in, then every hour while charging and every 4 h otherwise. A sleeping
   Tesla is not woken up. A sleeping or offline car is not treated as a login error.

## 4. Which car is plugged in?

The Alfen does not know which car is connected. The EMS decides it like this
(`EV-data planner v3`, `src/ems/ev_data_planner_v1_thuis_ingeplugd.js`):

1. 30 s after plugging in, the **Tesla is read first**. It reports its own cable state:
   - `Charge status` B or C (plugged in / charging) **and at home** → Tesla;
   - A (not plugged in) → Mercedes;
   - asleep or offline → Mercedes (plugging in always wakes a Tesla);
   - plugged in but **not at home** (charging elsewhere) → Mercedes.
2. "At home" = the car's position within a small radius of `HOME_LAT`/`HOME_LON` (environment,
   from `ems_geheim.json`, the same values the PV forecast uses). The installer measured the
   Tesla's distance once and chose the radius (≥ 1 km). Only the yes/no is kept.
3. **Check afterwards**: once the charger delivered a few kWh, the SoC of the recognised car must
   rise accordingly (≥ 40 % of the expected rise). If it does not, and the other car's SoC does,
   the EMS switches once and says so on the card. If neither rises, the card shows "ONZEKER".
4. Dashboard dropdown **"Wagen aan de laadpaal"** (Automatisch / Tesla / Mercedes) overrides it;
   it goes back to automatic after unplugging.

Both cars may stand in the carport together: there is only one charger, and a Tesla that says
"plugged in" at home can only be on that charger (it never charges on a wall socket here).

The power-flow card shows the letter in the car icon: **T 55%** or **M 72%** (the estimate of the
SMART planner: last read + energy delivered by the charger since then).

## 5. Charging modes

- **HANDMATIG** (fixed kW), **PV-OVERSCHOT**, **SMART DOEL** (x % by a time, cheapest quarters).
- **SMART PRIJS** (default for every new connection since v4.13.0): fill the car up to its own
  charge limit in the **cheapest known quarters**, but never in a quarter above the threshold
  (all-in c/kWh). Not enough cheap quarters: it charges what fits and waits for the next prices.
  Without a SoC it charges in every quarter under the threshold.
- The peak cap (8 kW), L1 < 33 A and "the home battery never charges the EV" apply in all modes.
  Since v4.13.3 the EV is also paused while the battery is in its SMA AUTO fallback (data block
  or Modbus fault), because SMA AUTO would cover the car from the battery. Since v4.14.3 that pause
  has a time limit: after 45 min the car charges anyway in manual mode, or in SMART DOEL when the
  ready time would otherwise be missed. SMART PRIJS and PV surplus stay paused (no deadline).
- After a real unplug the modes go back to SMART PRIJS (no deadline). A SMART DOEL ready time is
  set per connection.

## 6. State of charge in the minute log

Since v4.14.2 `ems_history_24h` contains, while a car is plugged in at home, `ev.car` (T/M),
`ev.soc` (estimate: last read + energy of the charger since), `ev.socRead` (last read of the car)
and `ev.ps` / `ev.need` (state and kWh still needed of the active SMART plan). No position or VIN.
