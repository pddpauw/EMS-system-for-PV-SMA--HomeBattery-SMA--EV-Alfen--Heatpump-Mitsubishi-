#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# EMS ENTSO-E reserve price source v1 (EMS v4.13.2, 24/12/2026).
# Called by Node-RED (exec) when Energy-Charts gives no prices: python3 ems_entsoe_prijs.py YYYY-MM-DD
# Prints ONE line of JSON in the Energy-Charts /price format: {"unix_seconds":[...],"price":[...]}
# (EUR/MWh, day-ahead Belgium) for that LOCAL calendar day (Europe/Brussels), or {"error":..}.
# The token comes from ~/.node-red/ems_geheim.json ("entsoe_token") and is never printed.
import json, os, re, sys, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("Europe/Brussels")
except Exception:
    TZ = None
BE = "10YBE----------2"
API = "https://web-api.tp.entsoe.eu/api"


def out(o):
    print(json.dumps(o, separators=(",", ":"))); sys.exit(0)


def local_midnight_utc(d):
    if TZ: return datetime(d.year, d.month, d.day, tzinfo=TZ).astimezone(timezone.utc)
    t = datetime(d.year, d.month, d.day)  # host must be Europe/Brussels
    return datetime.fromtimestamp(t.timestamp(), timezone.utc)


def series(xml):
    root = ET.fromstring(xml)
    if "Acknowledgement" in root.tag:
        t = root.find(".//{*}Reason/{*}text")
        raise LookupError(t.text if t is not None else "no data")
    res = []
    for ts in root.iter():
        if not ts.tag.endswith("}TimeSeries"): continue
        seq = ts.find(".//{*}classificationSequence_AttributeInstanceComponent.position")
        for per in ts.findall("{*}Period"):
            step = {"PT15M": 15, "PT30M": 30, "PT60M": 60}.get(per.find("{*}resolution").text)
            if not step: continue
            t0 = datetime.strptime(per.find("{*}timeInterval/{*}start").text, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            t1 = datetime.strptime(per.find("{*}timeInterval/{*}end").text, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            n = int((t1 - t0).total_seconds() // 60 // step)
            vals = {int(p.find("{*}position").text): float(p.find("{*}price.amount").text) for p in per.findall("{*}Point")}
            pts, last = [], None
            for pos in range(1, n + 1):          # curve A03: a missing position repeats the previous price
                if pos in vals: last = vals[pos]
                if last is not None: pts.append((t0 + timedelta(minutes=step * (pos - 1)), last))
            res.append({"step": step, "seq": int(seq.text) if seq is not None else 1, "pts": pts})
    return res


def main():
    if len(sys.argv) != 2 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", sys.argv[1]): out({"error": "usage: YYYY-MM-DD"})
    d = datetime.strptime(sys.argv[1], "%Y-%m-%d").date()
    try:
        tok = json.load(open(os.path.expanduser("~/.node-red/ems_geheim.json"), encoding="utf-8")).get("entsoe_token")
    except Exception:
        tok = None
    if not tok: out({"error": "no entsoe_token in ems_geheim.json"})
    a = local_midnight_utc(d); b = local_midnight_utc(d + timedelta(days=1))
    q = {"securityToken": tok, "documentType": "A44", "in_Domain": BE, "out_Domain": BE,
         "periodStart": a.strftime("%Y%m%d%H%M"), "periodEnd": b.strftime("%Y%m%d%H%M")}
    try:
        with urllib.request.urlopen(API + "?" + urllib.parse.urlencode(q), timeout=40) as r: body = r.read()
    except urllib.error.HTTPError as e:
        txt = e.read().decode("utf-8", "replace").replace(tok, "<token>")
        m = re.search(r"<text>(.*?)</text>", txt, re.S)
        msg = (m.group(1).strip() if m else txt[:150])
        out({"error": "ENTSO-E HTTP %d: %s" % (e.code, msg[:150]), "nodata": bool(re.search(r"No matching data", msg, re.I))})
    except Exception as e:
        out({"error": "ENTSO-E unreachable: " + str(e).replace(tok, "<token>")[:150]})
    try:
        ss = series(body)
    except LookupError as e:
        out({"error": "ENTSO-E: " + str(e)[:150], "nodata": True})
    except ET.ParseError:
        out({"error": "ENTSO-E: no XML"})
    if not ss: out({"error": "ENTSO-E: no prices", "nodata": True})
    best = min(s["step"] for s in ss)        # quarter prices when available
    ss = sorted([s for s in ss if s["step"] == best], key=lambda s: s["seq"])
    m = {}
    for s in ss:                              # lowest sequence first, others only fill gaps
        for t, p in s["pts"]:
            if a <= t < b and t not in m: m[t] = p
    ts = sorted(m)
    step = timedelta(minutes=best)
    if not ts or ts[0] != a or ts[-1] + step != b or any(ts[i + 1] - ts[i] != step for i in range(len(ts) - 1)):
        out({"error": "ENTSO-E: incomplete day (%d prices)" % len(ts), "nodata": len(ts) == 0})
    out({"unix_seconds": [int(t.timestamp()) for t in ts], "price": [round(m[t], 2) for t in ts],
         "unit": "EUR / MWh", "source": "ENTSO-E", "resolution_min": best})


if __name__ == "__main__":
    main()
