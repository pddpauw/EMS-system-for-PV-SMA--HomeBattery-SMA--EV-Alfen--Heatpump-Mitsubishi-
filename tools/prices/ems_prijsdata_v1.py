#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
EMS prijsdata v1 (23/12/2026) — haalt de gegevens op voor de backtest van een prijsvoorspelling.
Enkel lezen van publieke data; niets in Node-RED wordt aangeraakt.

  ENTSO-E (token uit ~/.node-red/ems_geheim.json, "entsoe_token"):
    - day-ahead prijzen België, Duitsland-Luxemburg, Frankrijk, Nederland      (sinds 1/1/2023)
    - werkelijke productie wind + zon in dezelfde zones                        (sinds 1/1/2023)
    - verbruik (werkelijk + day-ahead verwachting) België en Duitsland        (sinds 1/1/2023)
  Open-Meteo (gratis, geen sleutel):
    - weer zoals het was (ERA5) op 6 punten: wind 100 m, zonnestraling, temperatuur (sinds 1/1/2023)
    - weersverwachtingen zoals ze 1..7 dagen vooraf gemaakt werden            (sinds 1/1/2024)

  Alles komt in ~/ems_prijsdata/ als kleine .csv.gz-bestanden (één per reeks en periode).
  Al opgehaalde stukken worden overgeslagen: onderbreken en opnieuw starten mag altijd.

  python3 ems_prijsdata_v1.py            -> proefrun: toont wat er opgehaald zou worden
  python3 ems_prijsdata_v1.py --ophalen  -> ophalen (±15-40 min op een Pi 3), daarna pakket maken
  python3 ems_prijsdata_v1.py --pakket   -> enkel ~/ems_prijsdata.tgz maken (om naar de pc te kopiëren)
"""
import argparse, csv, gzip, io, json, os, re, sys, tarfile, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone

HOME = os.path.expanduser("~")
OUT = os.path.join(HOME, "ems_prijsdata")
SECRET = os.path.join(HOME, ".node-red", "ems_geheim.json")
API = "https://web-api.tp.entsoe.eu/api"
START = date(2023, 1, 1)
ZONES = {"BE": "10YBE----------2", "DE": "10Y1001A1001A82H", "FR": "10YFR-RTE------C", "NL": "10YNL----------L"}
LOAD_ZONES = ["BE", "DE"]
PSR = {"B16": "zon", "B18": "wind_zee", "B19": "wind_land"}
POINTS = {  # weather points (lat, lon)
    "be_midden": (50.85, 4.35), "noordzee": (51.70, 3.00), "de_noord": (53.50, 9.50),
    "de_zuid": (48.70, 10.50), "nl": (52.40, 5.20), "fr_noord": (49.50, 2.50)}
WX = ["temperature_2m", "wind_speed_100m", "shortwave_radiation", "cloud_cover"]
UA = {"User-Agent": "ems-prijsdata/1 (private home EMS)"}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def get(url, params, tries=4):
    q = url + "?" + urllib.parse.urlencode(params)
    for i in range(tries):
        try:
            req = urllib.request.Request(q, headers=UA)
            with urllib.request.urlopen(req, timeout=180) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            body = e.read()
            if e.code in (429, 500, 502, 503, 504) and i < tries - 1:
                time.sleep(20 * (i + 1)); continue
            return e.code, body
        except Exception as e:
            if i < tries - 1: time.sleep(15 * (i + 1)); continue
            return None, str(e).encode()
    return None, b""


def scrub(b, tok):
    return b.decode("utf-8", "replace").replace(tok, "<token>") if tok else b.decode("utf-8", "replace")


def parse_entsoe(xml):
    """-> list of (ts_utc_iso, key, value); key = psrType or '' ; handles A03 curves (missing = previous)"""
    root = ET.fromstring(xml)
    if "Acknowledgement" in root.tag:
        t = root.find(".//{*}Reason/{*}text")
        raise LookupError(t.text if t is not None else "geen data")
    rows = []
    for ts in root.iter():
        if not ts.tag.endswith("}TimeSeries"): continue
        psr = ts.find(".//{*}MktPSRType/{*}psrType")
        key = psr.text if psr is not None else ""
        # load: in- or outBiddingZone; generation: consumption series (outBiddingZone) are negative -> skip
        if ts.find("{*}outBiddingZone_Domain.mRID") is not None and ts.find("{*}inBiddingZone_Domain.mRID") is None and key:
            continue
        for per in ts.findall("{*}Period"):
            st = per.find("{*}timeInterval/{*}start").text
            en = per.find("{*}timeInterval/{*}end").text
            res = per.find("{*}resolution").text
            step = {"PT15M": 15, "PT30M": 30, "PT60M": 60, "P1D": 1440}.get(res)
            if not step: continue
            t0 = datetime.strptime(st, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            t1 = datetime.strptime(en, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            n = int((t1 - t0).total_seconds() // 60 // step)
            vals = {}
            for p in per.findall("{*}Point"):
                pos = int(p.find("{*}position").text)
                v = p.find("{*}price.amount")
                if v is None: v = p.find("{*}quantity")
                vals[pos] = float(v.text)
            last = None
            for pos in range(1, n + 1):
                if pos in vals: last = vals[pos]
                if last is None: continue
                rows.append(((t0 + timedelta(minutes=step * (pos - 1))).strftime("%Y-%m-%dT%H:%MZ"), key, last))
    return rows


def save(path, header, rows):
    tmp = path + ".tmp"
    with gzip.open(tmp, "wt", newline="") as f:
        w = csv.writer(f); w.writerow(header); w.writerows(rows)
    os.replace(tmp, path)


def months(a, b):
    d = date(a.year, a.month, 1)
    while d < b:
        n = date(d.year + (d.month // 12), d.month % 12 + 1, 1)
        yield d, min(n, b)
        d = n


def jobs(today):
    end = today  # up to yesterday 23:00 UTC (+ day-ahead of today/tomorrow for prices)
    J = []
    for z, code in ZONES.items():
        for a, b in months(START, end + timedelta(days=2)):
            J.append(("entsoe", "prijs_%s_%s" % (z, a.strftime("%Y%m")), {"documentType": "A44", "in_Domain": code, "out_Domain": code}, a, b, ["ts_utc", "eur_mwh"]))
        for a, b in months(START, end):
            J.append(("entsoe", "prod_%s_%s" % (z, a.strftime("%Y%m")), {"documentType": "A75", "processType": "A16", "in_Domain": code}, a, b, ["ts_utc", "psr", "mw"]))
    for z in LOAD_ZONES:
        for a, b in months(START, end):
            J.append(("entsoe", "verbruik_%s_%s" % (z, a.strftime("%Y%m")), {"documentType": "A65", "processType": "A16", "outBiddingZone_Domain": ZONES[z]}, a, b, ["ts_utc", "mw"]))
            J.append(("entsoe", "verbruikvw_%s_%s" % (z, a.strftime("%Y%m")), {"documentType": "A65", "processType": "A01", "outBiddingZone_Domain": ZONES[z]}, a, b, ["ts_utc", "mw"]))
    for p, (lat, lon) in POINTS.items():
        for yr in range(START.year, end.year + 1):
            a = date(yr, 1, 1); b = min(date(yr + 1, 1, 1), end - timedelta(days=5))  # ERA5 lags ~5 days
            if a < b: J.append(("era5", "weer_%s_%d" % (p, yr), {"latitude": lat, "longitude": lon}, a, b, None))
        for a, b in months(date(2024, 1, 1), end):
            J.append(("prevrun", "weervw_%s_%s" % (p, a.strftime("%Y%m")), {"latitude": lat, "longitude": lon}, a, b, None))
    return J


def run_job(j, tok):
    kind, name, params, a, b, header = j
    path = os.path.join(OUT, name + ".csv.gz")
    if os.path.exists(path): return "skip"
    complete_month = b <= date.today() - timedelta(days=(6 if kind == "era5" else 2))
    if kind == "entsoe":
        q = dict(params, securityToken=tok,
                 periodStart=(datetime(a.year, a.month, a.day) - timedelta(hours=1)).strftime("%Y%m%d%H%M"),
                 periodEnd=(datetime(b.year, b.month, b.day) - timedelta(hours=1)).strftime("%Y%m%d%H%M"))
        code, body = get(API, q)
        if code != 200:
            txt = scrub(body, tok)
            m = re.search(r"<text>(.*?)</text>", txt, re.S)
            msg = (m.group(1).strip() if m else txt[:200])
            if code == 400 and re.search(r"No matching data", msg, re.I):
                if complete_month: save(path, header, [])
                return "geen data"
            return "FOUT %s: %s" % (code, msg[:160])
        try:
            rows = parse_entsoe(body)
        except LookupError as e:
            if complete_month: save(path, header, [])
            return "geen data (%s)" % str(e)[:60]
        if header == ["ts_utc", "eur_mwh"] or header == ["ts_utc", "mw"]:
            rows = [(t, v) for t, k, v in rows]
        rows.sort()
        if not complete_month: path = path.replace(".csv.gz", "_deel.csv.gz")
        save(path, header, rows)
        return "%d rijen" % len(rows)
    if kind == "era5":
        q = dict(params, start_date=a.isoformat(), end_date=(b - timedelta(days=1)).isoformat(), hourly=",".join(WX), timezone="UTC")
        code, body = get("https://archive-api.open-meteo.com/v1/archive", q)
    else:
        vars_ = ",".join("%s_previous_day%d" % (v, d) for v in WX for d in (1, 2, 3, 5, 7))
        q = dict(params, start_date=a.isoformat(), end_date=(b - timedelta(days=1)).isoformat(), hourly=vars_, timezone="UTC")
        code, body = get("https://previous-runs-api.open-meteo.com/v1/forecast", q)
    if code != 200:
        return "FOUT %s: %s" % (code, body[:200].decode("utf-8", "replace"))
    d = json.loads(body)
    h = d.get("hourly") or {}
    keys = [k for k in h if k != "time"]
    rows = [[t] + [h[k][i] for k in keys] for i, t in enumerate(h.get("time", []))]
    if not complete_month: path = path.replace(".csv.gz", "_deel.csv.gz")
    save(path, ["ts_utc"] + keys, rows)
    return "%d rijen" % len(rows)


def pakket():
    dst = os.path.join(HOME, "ems_prijsdata.tgz")
    with tarfile.open(dst, "w:gz") as t:
        for f in sorted(os.listdir(OUT)):
            if f.endswith(".csv.gz"): t.add(os.path.join(OUT, f), arcname="ems_prijsdata/" + f)
    log("Pakket: %s (%.1f MB)" % (dst, os.path.getsize(dst) / 1e6))


def main():
    ap = argparse.ArgumentParser(description="EMS prijsdata v1")
    ap.add_argument("--ophalen", action="store_true")
    ap.add_argument("--pakket", action="store_true")
    a = ap.parse_args()
    if a.pakket:
        pakket(); return 0
    try:
        tok = json.load(open(SECRET, encoding="utf-8")).get("entsoe_token")
    except Exception:
        tok = None
    if not tok:
        print("Geen entsoe_token in %s: eerst ems_entsoe_v1.py." % SECRET); return 3
    J = jobs(date.today())
    os.makedirs(OUT, exist_ok=True)
    for f in os.listdir(OUT):          # partial (current month) files are fetched again
        if f.endswith("_deel.csv.gz"): os.remove(os.path.join(OUT, f))
    todo = [j for j in J if not os.path.exists(os.path.join(OUT, j[1] + ".csv.gz"))]
    by = {}
    for j in todo: by[j[0]] = by.get(j[0], 0) + 1
    print("Map: %s · stukken: %d totaal, %d nog op te halen (%s)" % (OUT, len(J), len(todo), ", ".join("%s %d" % kv for kv in by.items())))
    if not a.ophalen:
        print("\nPROEFRUN OK - er is niets opgehaald. Start met --ophalen."); return 0
    fouten = 0
    for i, j in enumerate(todo, 1):
        r = run_job(j, tok)
        if r.startswith("FOUT"): fouten += 1
        log("[%d/%d] %s: %s" % (i, len(todo), j[1], r))
        time.sleep(1.5 if j[0] == "entsoe" else 2.5)
    log("Klaar: %d fouten." % fouten + (" Opnieuw starten haalt enkel de ontbrekende stukken." if fouten else ""))
    pakket()
    return 0 if not fouten else 2


if __name__ == "__main__":
    try: sys.exit(main())
    except KeyboardInterrupt: print("\nAfgebroken (opnieuw starten gaat verder waar het stopte)."); sys.exit(1)
