#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# EMS prijsindicatie v1 (EMS v4.14.0, 25/12/2026) — called by Node-RED (exec), prints ONE line of JSON.
# Day-ahead spot price indication (EUR/MWh) for the 4 days after the last day with known prices.
# Model: gradient boosted trees (trained on 2024-2026, see model file), evaluated in pure Python.
# Inputs: recent BE day-ahead prices (ENTSO-E, token from ~/.node-red/ems_geheim.json, never printed)
#         and the Open-Meteo weather forecast for 6 points (free, no key).
import json, math, os, re, sys, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
TZ = ZoneInfo("Europe/Brussels")
MODEL = os.path.expanduser("~/ems_prijsprognose_model.json")
POINTS = {"be_midden": (50.85, 4.35), "noordzee": (51.70, 3.00), "de_noord": (53.50, 9.50),
          "de_zuid": (48.70, 10.50), "nl": (52.40, 5.20), "fr_noord": (49.50, 2.50)}
UA = {"User-Agent": "ems-prijsindicatie/1 (private home EMS)"}

# Shared feature builder (identical in training and on the Pi). Pure Python.
PTS = ["be_midden", "noordzee", "de_noord", "de_zuid", "nl", "fr_noord"]
VARS = (("wind_speed_100m", "w"), ("shortwave_radiation", "r"), ("temperature_2m", "t"), ("cloud_cover", "c"))

def easter(y):
    a = y % 19; b = y // 100; c = y % 100; d = b // 4; e = b % 4; f = (b + 8) // 25; g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30; i = c // 4; k = c % 4; l = (32 + 2 * e + 2 * i - h - k) % 7; m = (a + 11 * h + 22 * l) // 451
    return date(y, (h + l - 7 * m + 114) // 31, ((h + l - 7 * m + 114) % 31) + 1)

def holidays(y0, y1):
    H = set()
    for y in range(y0, y1 + 1):
        e = easter(y)
        H |= {date(y, 1, 1), date(y, 5, 1), date(y, 7, 21), date(y, 8, 15), date(y, 11, 1), date(y, 11, 11), date(y, 12, 25),
              date(y, 12, 26), date(y, 10, 3), e + timedelta(1), e + timedelta(39), e + timedelta(50), e - timedelta(2),
              date(y, 12, 24), date(y, 12, 31)}
    return H

FEATS = ["h", "b_lw", "b_m7", "lvl7", "lvl1", "dow", "hol", "mon", "doy"] + \
        [p[:4] + s for p in PTS for _, s in VARS] + ["wN"]

def row(T, L, h, dayp, wx, H):
    """T target local date, L last local date with known prices, h hour 0..23.
    dayp: {date: [24 spot prices]} (needs L-6..L and T-7); wx: {pt|var: value} for (T,h).
    Returns feature list or None."""
    hist = [L - timedelta(i) for i in range(7)]
    if any(x not in dayp for x in hist) or (T - timedelta(7)) not in dayp: return None
    m7 = sum(dayp[x][h] for x in hist) / 7.0
    lvl7 = sum(sum(dayp[x]) / 24.0 for x in hist) / 7.0
    lvl1 = sum(dayp[L]) / 24.0
    r = {"h": h, "b_lw": dayp[T - timedelta(7)][h], "b_m7": m7, "lvl7": lvl7, "lvl1": lvl1, "dow": T.weekday(),
         "hol": 1 if T in H else 0, "mon": T.month, "doy": T.timetuple().tm_yday}
    for p in PTS:
        for v, s in VARS:
            x = wx.get(p + "|" + v)
            r[p[:4] + s] = float("nan") if x is None else float(x)
    ws = [r[k] for k in ("noorw", "de_nw", "nlw", "be_mw") if r[k] == r[k]]
    r["wN"] = sum(ws) / len(ws) if ws else float("nan")
    return [r[f] for f in FEATS]


def out(o):
    print(json.dumps(o, separators=(",", ":"))); sys.exit(0)


def get(url, timeout=60):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return r.read()


def prices(tok, d0, d1):
    """hourly mean spot per local day {date: [24]} for local days d0..d1 (complete days only)"""
    a = datetime(d0.year, d0.month, d0.day, tzinfo=TZ).astimezone(timezone.utc)
    b = datetime(d1.year, d1.month, d1.day, tzinfo=TZ).astimezone(timezone.utc) + timedelta(days=1)
    q = {"securityToken": tok, "documentType": "A44", "in_Domain": "10YBE----------2", "out_Domain": "10YBE----------2",
         "periodStart": a.strftime("%Y%m%d%H%M"), "periodEnd": b.strftime("%Y%m%d%H%M")}
    try:
        body = get("https://web-api.tp.entsoe.eu/api?" + urllib.parse.urlencode(q))
    except Exception as e:
        raise RuntimeError("ENTSO-E: " + str(e).replace(tok, "<token>")[:120])
    root = ET.fromstring(body)
    if "Acknowledgement" in root.tag: raise RuntimeError("ENTSO-E: geen prijzen")
    best = {}
    for ts in root.iter():
        if not ts.tag.endswith("}TimeSeries"): continue
        for per in ts.findall("{*}Period"):
            step = {"PT15M": 15, "PT30M": 30, "PT60M": 60}.get(per.find("{*}resolution").text)
            if not step: continue
            t0 = datetime.strptime(per.find("{*}timeInterval/{*}start").text, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            t1 = datetime.strptime(per.find("{*}timeInterval/{*}end").text, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            n = int((t1 - t0).total_seconds() // 60 // step)
            vals = {int(p.find("{*}position").text): float(p.find("{*}price.amount").text) for p in per.findall("{*}Point")}
            last = None
            for pos in range(1, n + 1):
                if pos in vals: last = vals[pos]
                if last is None: continue
                t = t0 + timedelta(minutes=step * (pos - 1))
                if t not in best or step < best[t][0]: best[t] = (step, last)
    acc = {}
    for t, (step, p) in best.items():
        lt = t.astimezone(TZ); acc.setdefault(lt.date(), {}).setdefault(lt.hour, []).append(p)
    dayp = {}
    for d, hrs in acc.items():
        if len(hrs) < 23: continue
        row = [sum(hrs[h]) / len(hrs[h]) if h in hrs else None for h in range(24)]
        for h in range(24):            # DST day with 23 hours: repeat the previous hour
            if row[h] is None: row[h] = row[h - 1] if h else row[h + 1]
        dayp[d] = row
    return dayp


def weather():
    lats = ",".join(str(v[0]) for v in POINTS.values()); lons = ",".join(str(v[1]) for v in POINTS.values())
    q = {"latitude": lats, "longitude": lons, "hourly": ",".join(v for v, _ in VARS), "timezone": "UTC", "forecast_days": 8}
    d = json.loads(get("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q)))
    if isinstance(d, dict): d = [d]
    wx = {}
    for pt, loc in zip(POINTS, d):
        h = loc.get("hourly") or {}
        for i, ts in enumerate(h.get("time", [])):
            lt = datetime.strptime(ts, "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc).astimezone(TZ)
            slot = wx.setdefault((lt.date(), lt.hour), {})
            for v, _ in VARS:
                x = (h.get(v) or [None] * (i + 1))[i]
                if x is not None: slot[pt + "|" + v] = x
    return wx


def predict(m, x):
    s = m["base"]
    for t in m["trees"]:
        i = 0
        while not t[i][5]:
            f, thr, ml, l, r = t[i][0], t[i][1], t[i][2], t[i][3], t[i][4]
            v = x[f]
            i = (l if ml else r) if v != v else (l if v <= thr else r)
        s += t[i][6]
    return s


def main(today=None):
    try:
        M = json.load(open(MODEL, encoding="utf-8"))
    except Exception as e:
        out({"ok": False, "error": "model niet gevonden: " + str(e)[:80]})
    try:
        tok = json.load(open(os.path.expanduser("~/.node-red/ems_geheim.json"), encoding="utf-8")).get("entsoe_token")
    except Exception:
        tok = None
    if not tok: out({"ok": False, "error": "geen entsoe_token"})
    today = today or datetime.now(TZ).date()
    try:
        dayp = prices(tok, today - timedelta(days=9), today + timedelta(days=1))
    except Exception as e:
        out({"ok": False, "error": str(e)[:160]})
    known = sorted(d for d in dayp if d <= today + timedelta(days=1))
    if not known: out({"ok": False, "error": "geen recente prijzen"})
    L = known[-1]
    try:
        wx = weather()
    except Exception as e:
        out({"ok": False, "error": "Open-Meteo: " + str(e)[:120]})
    H = holidays(today.year - 1, today.year + 1)
    lv = FEATS.index("lvl7")
    days = []
    for k in (2, 3, 4, 5):
        m = M["models"].get(str(k))
        T = L + timedelta(days=k - 1)
        vals = []
        for h in range(24):
            x = row(T, L, h, dayp, wx.get((T, h), {}), H)
            if x is None: vals = None; break
            vals.append(round(predict(m, x) + (x[lv] if M.get("target") == "y-lvl7" else 0), 2))
        if vals: days.append({"date": T.isoformat(), "k": k, "mae": m["mae"], "spot": vals})
    hist = [L - timedelta(i) for i in range(7)]
    lvl7 = sum(sum(dayp[d]) / 24 for d in hist if d in dayp) / max(1, sum(1 for d in hist if d in dayp))
    out({"ok": True, "made": datetime.now(TZ).isoformat(timespec="minutes"), "last": L.isoformat(),
         "lvl7": round(lvl7, 2), "model": M.get("trained"), "days": days})


if __name__ == "__main__":
    main()
