#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
EMS ENTSO-E token v1 (23/12/2026)
  Zet de ENTSO-E Web API-token in ~/.node-red/ems_geheim.json (sleutel "entsoe_token") en test hem
  met de day-ahead prijzen van België. De token komt NOOIT op het scherm.
  De token komt uit ~/entsoe_token.txt (scp vanaf de pc); dat bestand wordt daarna overschreven en gewist.

  python3 ems_entsoe_v1.py              -> proefrun: zoekt de token, toont alleen de lengte
  python3 ems_entsoe_v1.py --uitvoeren  -> wegschrijven (backup van ems_geheim.json, rechten 600) + test
  python3 ems_entsoe_v1.py --test       -> enkel testen met de token uit ems_geheim.json
"""
import argparse, json, os, re, shutil, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

HOME = os.path.expanduser("~")
SECRET = os.path.join(HOME, ".node-red", "ems_geheim.json")
KEYFILE = os.path.join(HOME, "entsoe_token.txt")
UUID_RE = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
BE = "10YBE----------2"
API = "https://web-api.tp.entsoe.eu/api"


def read_text(path):
    raw = open(path, "rb").read()
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"): return raw.decode("utf-16", "replace")
    return raw.decode("utf-8-sig", "replace")


def token_from_file(path):
    found = sorted(set(re.findall(UUID_RE, read_text(path))))
    return found[0] if len(found) == 1 else None, len(found)


def wipe(path):
    try:
        n = os.path.getsize(path)
        with open(path, "r+b") as f: f.write(b"0" * n); f.flush(); os.fsync(f.fileno())
        os.remove(path); return True
    except Exception: return False


def write_private(path, text):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f: f.write(text)
    os.chmod(tmp, 0o600); os.replace(tmp, path)


def test(token):
    """day-ahead prices BE for today + tomorrow (if published)"""
    now = datetime.now(timezone.utc)
    start = (now - timedelta(days=1)).strftime("%Y%m%d2300")
    end = (now + timedelta(days=1)).strftime("%Y%m%d2300")
    q = {"securityToken": token, "documentType": "A44", "in_Domain": BE, "out_Domain": BE,
         "periodStart": start, "periodEnd": end}
    try:
        with urllib.request.urlopen(API + "?" + urllib.parse.urlencode(q), timeout=60) as r:
            body = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        txt = e.read().decode("utf-8", "replace")
        m = re.search(r"<text>(.*?)</text>", txt, re.S)
        print("  ENTSO-E antwoordt HTTP %d: %s" % (e.code, (m.group(1).strip() if m else txt[:200]).replace(token, "<token>")))
        if e.code == 401: print("  -> token ongeldig of nog niet actief (soms enkele minuten na 'Generate Token').")
        return False
    except Exception as e:
        print("  Geen verbinding met ENTSO-E:", str(e).replace(token, "<token>")); return False
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        print("  Onverwacht antwoord (geen XML)."); return False
    ns = {"n": root.tag.split("}")[0].strip("{")} if root.tag.startswith("{") else {"n": ""}
    if "Acknowledgement" in root.tag:
        t = root.find(".//n:Reason/n:text", ns)
        print("  ENTSO-E: " + (t.text if t is not None else "geen data")); return False
    prices = [float(p.text) for p in root.findall(".//n:Point/n:price.amount", ns)]
    res = [x.text for x in root.findall(".//n:Period/n:resolution", ns)]
    if not prices:
        print("  Antwoord zonder prijzen."); return False
    print("  OK: %d prijspunten (resolutie %s), day-ahead België %.2f .. %.2f EUR/MWh (excl. kosten/btw)"
          % (len(prices), ",".join(sorted(set(res))), min(prices), max(prices)))
    return True


def main():
    ap = argparse.ArgumentParser(description="EMS ENTSO-E token v1")
    ap.add_argument("--uitvoeren", action="store_true")
    ap.add_argument("--test", action="store_true")
    a = ap.parse_args()
    data = {}
    if os.path.isfile(SECRET):
        try: data = json.load(open(SECRET, encoding="utf-8"))
        except Exception as e: print("NIET UITGEVOERD: %s is geen geldige JSON (%s)" % (SECRET, e)); return 3
        if not isinstance(data, dict): print("NIET UITGEVOERD: %s is geen JSON-object" % SECRET); return 3
    if a.test:
        tok = data.get("entsoe_token")
        if not tok: print("Geen entsoe_token in %s." % SECRET); return 3
        print("Test met de token uit ems_geheim.json (%d tekens):" % len(tok))
        return 0 if test(tok) else 2
    if not os.path.isfile(KEYFILE):
        print("NIET UITGEVOERD: %s niet gevonden (eerst entsoe_token.txt kopiëren)." % KEYFILE); return 3
    os.chmod(KEYFILE, 0o600)
    tok, n = token_from_file(KEYFILE)
    if not tok:
        print("NIET UITGEVOERD: %d tokens gevonden in %s, verwacht 1 (formaat xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)." % (n, KEYFILE)); return 3
    print("Token gevonden (%d tekens). %s: %s" % (len(tok), SECRET, "entsoe_token wordt " + ("vervangen" if data.get("entsoe_token") else "toegevoegd")))
    print("Andere sleutels in ems_geheim.json blijven ongewijzigd (%d)." % len([k for k in data if k != "entsoe_token"]))
    if not a.uitvoeren:
        print("\nPROEFRUN OK - er is niets veranderd. Voer uit met --uitvoeren."); return 0
    if os.path.isfile(SECRET):
        bdir = os.path.join(HOME, "ems_backups"); os.makedirs(bdir, exist_ok=True); os.chmod(bdir, 0o700)
        bk = os.path.join(bdir, "ems_geheim_%s.json" % time.strftime("%Y%m%d_%H%M%S"))
        shutil.copy2(SECRET, bk); os.chmod(bk, 0o600)
        print("Backup:", bk)
    data["entsoe_token"] = tok
    write_private(SECRET, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    print("ems_geheim.json bijgewerkt (rechten 600).")
    print("entsoe_token.txt op de Pi " + ("overschreven en gewist." if wipe(KEYFILE) else "kon NIET gewist worden: rm ~/entsoe_token.txt"))
    print("\nTest:")
    ok = test(tok)
    print("\nKlaar." if ok else "\nToken staat erin, maar de test lukte niet (zie hierboven). Later opnieuw: python3 ems_entsoe_v1.py --test")
    print("Wis nu ook entsoe_token.txt op je pc.")
    return 0 if ok else 2


if __name__ == "__main__":
    try: sys.exit(main())
    except KeyboardInterrupt: print("\nAfgebroken."); sys.exit(1)
