#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
EMS Tesla in evcc — v2 (23/12/2026)
  v2: de sleutels komen uit een tekstbestand ~/tesla_sleutels.txt (plakken in de terminal lukte niet);
      het bestand wordt na gebruik overschreven en gewist. Zonder bestand: verborgen invoer zoals in v1.
  Voegt de Tesla toe aan ~/evcc-eqb/evcc.yaml (naast de Mercedes), zodat de EMS de laadstand
  van beide wagens kan lezen. De sleutels (Client ID, Access Token, Refresh Token) vraagt dit
  script zelf, verborgen; ze komen NIET op het scherm, niet in de chat en niet in een zip.
  Node-RED: het commando van "evcc vehicle (EQB)" leest voortaan ENKEL de Mercedes (anders zou de
  EMS de laadstand van de Tesla als die van de Mercedes kunnen aanzien). De Tesla-lezing in de
  EMS zelf (herkenning T/M, dashboard) komt in de volgende EMS-update.

  python3 ems_tesla_v2.py                 -> proefrun: controles, toont wat er zou gebeuren
  python3 ems_tesla_v2.py --uitvoeren     -> sleutels invoeren, evcc.yaml bijwerken (backup 600),
                                             beide wagens testen, Node-RED-commando aanpassen
  python3 ems_tesla_v2.py --test          -> beide wagens opnieuw uitlezen (afgeschermde uitvoer)
  python3 ems_tesla_v2.py --herstel-yaml ~/ems_backups/evcc_yaml_<datum>.yaml
  python3 ems_tesla_v2.py --herstel ems_flows_backup_<datum>.json   (Node-RED terugzetten, typ JA)
"""
import argparse, getpass, hashlib, json, os, re, shutil, subprocess, sys, time
import urllib.error, urllib.parse, urllib.request

REPLACE = []
OPTIONAL = []
SETS = []
NEWNODES = []
HOME = os.path.expanduser("~")
EV_DIR = os.path.join(HOME, "evcc-eqb")
YAML = os.path.join(EV_DIR, "evcc.yaml")
DB = os.path.join(EV_DIR, "evcc.db")
EXEC_ID = "evapi_exec_v1"
OLD_CMD = "nice -n 19 ionice -c3 evcc -c $HOME/evcc-eqb/evcc.yaml --database $HOME/evcc-eqb/evcc.db vehicle 2>&1"
TESLA_NAME = "tesla"
KEYFILE = os.path.join(HOME, "tesla_sleutels.txt")
UUID_RE = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"


def read_text(path):
    raw = open(path, "rb").read()
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"): return raw.decode("utf-16", "replace")      # PowerShell 5 '>'
    return raw.decode("utf-8-sig", "replace")

def keys_from_text(text):
    """(clientId, accessToken, refreshToken, problems) - recognised by their form, labels don't matter"""
    text = re.sub(r"\x1b\[[0-9;]*[~A-Za-z]", " ", text)
    words = re.findall(r"[A-Za-z0-9._\-]{20,}", text)
    acc = sorted({w for w in words if w.startswith("eyJ") and len(w) > 100}, key=len)
    ref = sorted({w for w in words if re.match(r"^(EU_|NA_)[A-Za-z0-9._\-]{20,}$", w)}, key=len)
    cid = sorted({w for w in words if re.fullmatch(UUID_RE, w)})
    prob = []
    if len(cid) != 1: prob.append("Client ID (formaat xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx): %d gevonden, verwacht 1" % len(cid))
    if len(acc) != 1: prob.append("Access Token (begint met 'eyJ'): %d gevonden, verwacht 1" % len(acc))
    if len(ref) != 1: prob.append("Refresh Token (begint met 'EU_'): %d gevonden, verwacht 1" % len(ref))
    return (cid[0] if len(cid) == 1 else None, acc[-1] if len(acc) == 1 else None,
            ref[-1] if len(ref) == 1 else None, prob)

def wipe(path):
    try:
        n = os.path.getsize(path)
        with open(path, "r+b") as f: f.write(b"0" * n); f.flush(); os.fsync(f.fileno())
        os.remove(path); return True
    except Exception: return False


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def http(method, url, token=None, body=None, headers=None, form=False):
    h = {"Node-RED-API-Version": "v2"}
    if headers: h.update(headers)
    data = None
    if body is not None:
        if form:
            data = urllib.parse.urlencode(body).encode(); h["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            data = json.dumps(body).encode(); h["Content-Type"] = "application/json"
    if token: h["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    with urllib.request.urlopen(req, timeout=60) as r:
        raw = r.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}


def get_flows(base, user):
    try:
        return http("GET", base + "/flows"), None
    except urllib.error.HTTPError as e:
        if e.code != 401: raise
    user = user or input("Node-RED gebruikersnaam: ").strip()
    pw = getpass.getpass("Node-RED wachtwoord: ")
    tok = http("POST", base + "/auth/token", body={"client_id": "node-red-admin", "grant_type": "password",
               "scope": "*", "username": user, "password": pw}, form=True)["access_token"]
    return http("GET", base + "/flows", token=tok), tok


def write_private(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f: f.write(text)
    os.chmod(path, 0o600)


def plan(flows):
    by = {n["id"]: n for n in flows}
    log, errors = [], []
    for nid, field, ok, code, label in REPLACE:
        cur = by.get(nid)
        if not cur:
            errors.append("%s (%s) niet gevonden" % (label, nid)); continue
        h = sha(cur.get(field) or "")
        if h != sha(code) and h not in ok:
            errors.append("%s (%s) is gewijzigd (sha %s): niet overschreven, stuur me een nieuwe export" % (label, nid, h))
    skip = set()
    for nid, field, ok, code, label in OPTIONAL:
        cur = by.get(nid)
        if cur:
            h = sha(cur.get(field) or "")
            if h != sha(code) and h not in ok: skip.add(nid)   # cosmetic: never block the install
    for n in NEWNODES:
        for k in ("z", "group"):
            if n.get(k) and n[k] not in by: errors.append("%s: %s %s niet gevonden" % (n["id"], k, n[k]))
        for out in n.get("wires") or []:
            for t in out:
                if t not in by and t not in {x["id"] for x in NEWNODES}: errors.append("%s: doel %s niet gevonden" % (n["id"], t))
    for nid, field, old, new, label in SETS:
        cur = by.get(nid)
        if not cur: errors.append("%s (%s) niet gevonden" % (label, nid))
        elif cur.get(field) not in (old, new): errors.append("%s (%s): %s is %r (verwacht %r): stuur me een nieuwe export" % (label, nid, field, cur.get(field), old))
    if errors: return flows, log, errors
    for n in NEWNODES:
        cur = by.get(n["id"])
        if cur is None:
            flows.append(json.loads(json.dumps(n))); log.append("nieuw:      %-12s %s" % (n["type"], n.get("name") or n.get("label")))
        elif {k: v for k, v in cur.items() if k not in ("x", "y")} == {k: v for k, v in n.items() if k not in ("x", "y")}:
            log.append("al aanwezig: %s" % (n.get("name") or n["id"]))
        else:
            keep = {k: cur[k] for k in ("x", "y") if k in cur}
            cur.clear(); cur.update(json.loads(json.dumps(n))); cur.update(keep); log.append("bijwerken:  %-12s %s" % (n["type"], n.get("name")))
    for nid, field, ok, code, label in REPLACE:
        cur = by[nid]
        if cur.get(field) == code: log.append("al bijgewerkt: %s" % label)
        else:
            cur[field] = code; log.append("bijwerken: %-12s %s" % (cur["type"], label))
    for nid, field, ok, code, label in OPTIONAL:
        cur = by.get(nid)
        if not cur: log.append("niet aanwezig (overgeslagen): %s" % label)
        elif nid in skip: log.append("zelf gewijzigd (overgeslagen, enkel tekst): %s" % label)
        elif cur.get(field) == code: log.append("al bijgewerkt: %s" % label)
        else:
            cur[field] = code; log.append("bijwerken: %-12s %s" % (cur["type"], label))
    for nid, field, old, new, label in SETS:
        cur = by[nid]
        if cur.get(field) == new: log.append("al bijgewerkt: %s (%s)" % (label, field))
        else: cur[field] = json.loads(json.dumps(new)); log.append("bijwerken: %-12s %s (%s)" % (cur["type"], label, field))
    return flows, log, errors



# ---------------------------------------------------------------- evcc.yaml
def vehicles_block(lines):
    """(start, end, indent, names): the 'vehicles:' list in the yaml (top level)"""
    start = next((i for i, l in enumerate(lines) if re.match(r"^vehicles:\s*(#.*)?$", l)), None)
    if start is None: return None
    end = len(lines)
    for i in range(start + 1, len(lines)):
        l = lines[i]
        if l.strip() and not l.startswith((" ", "\t", "-")) and not l.lstrip().startswith("#"):
            end = i; break
    items = [l for l in lines[start + 1:end] if re.match(r"^\s*-\s+name:", l)]
    if not items: return None
    indent = re.match(r"^(\s*)-", items[0]).group(1)
    names = [re.match(r"^\s*-\s+name:\s*['\"]?([^'\"#\s]+)", l).group(1) for l in items]
    # stop after the last non-empty line of the block
    last = end
    while last > start + 1 and not lines[last - 1].strip(): last -= 1
    return start, last, indent, names

def evcc_bin():
    return shutil.which("evcc")

def evcc_version():
    try:
        out = subprocess.run([evcc_bin(), "-v"], capture_output=True, text=True, timeout=30).stdout + ""
        m = re.search(r"(\d+)\.(\d+)\.(\d+)", out)
        return tuple(int(x) for x in m.groups()) if m else None
    except Exception: return None

def run_vehicle(name=None, timeout=150):
    cmd = ["nice", "-n", "19", "ionice", "-c3", evcc_bin(), "-c", YAML, "--database", DB, "vehicle"] + ([name] if name else [])
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired:
        return None, "time-out na %d s" % timeout

def mask(text, secrets=()):
    for s in secrets:
        if s: text = text.replace(s, "<geheim>")
    text = re.sub(r"\b([A-HJ-NPR-Z0-9]{3})[A-HJ-NPR-Z0-9]{10}([A-HJ-NPR-Z0-9]{4})\b", r"\1…\2", text)   # VIN
    text = re.sub(r"\b(?:ey|EU_|NA_)[A-Za-z0-9._\-]{20,}", "<token>", text)
    text = re.sub(r"[A-Za-z0-9._\-]{40,}", "<lang>", text)
    return text

def soc_of(text):
    m = re.search(r"SoC:\s*([0-9]+(?:\.[0-9]+)?)\s*%", text, re.I)
    return float(m.group(1)) if m else None

def test_both(mname, secrets=()):
    ok = True
    for name, lbl in ((mname, "Mercedes"), (TESLA_NAME, "Tesla")):
        print("\n--- %s (evcc vehicle %s) ---" % (lbl, name))
        rc, out = run_vehicle(name)
        print(mask(out.strip(), secrets)[-2500:] or "(geen uitvoer)")
        s = soc_of(out)
        print(">>> %s: %s" % (lbl, ("laadstand %s %%" % s) if s is not None else "GEEN laadstand (rc %s)" % rc))
        if s is None: ok = False
    print("\nKopieer gerust alles vanaf '--- Mercedes' naar de chat: VIN-nummers en sleutels zijn afgeschermd.")
    return ok

def ask_secret(prompt, check, hint):
    for _ in range(3):
        v = getpass.getpass(prompt + " (verborgen): ")
        v = re.sub(r"\x1b\[[0-9;]*[~A-Za-z]", "", v).strip().strip('"').strip("'")
        if check(v): return v
        print("  Ontvangen: %d tekens. Dat lijkt niet te kloppen (%s). Opnieuw." % (len(v), hint))
    raise SystemExit("Te veel foute pogingen, niets veranderd.")

def main():
    ap = argparse.ArgumentParser(description="EMS Tesla in evcc v1")
    ap.add_argument("--url", default="http://127.0.0.1:1880")
    ap.add_argument("--gebruiker", default=None)
    ap.add_argument("--uitvoeren", action="store_true")
    ap.add_argument("--test", action="store_true")
    ap.add_argument("--sleutelbestand", default=KEYFILE)
    ap.add_argument("--herstel", metavar="BACKUP")
    ap.add_argument("--herstel-yaml", metavar="YAMLBACKUP")
    a = ap.parse_args()
    base = a.url.rstrip("/")
    if a.herstel_yaml:
        if input("evcc.yaml terugzetten vanuit %s? typ JA: " % a.herstel_yaml).strip() != "JA": return 1
        shutil.copy2(os.path.expanduser(a.herstel_yaml), YAML); os.chmod(YAML, 0o600); print("Teruggezet."); return 0
    if a.herstel:
        data, token = get_flows(base, a.gebruiker)
        b = json.load(open(a.herstel, encoding="utf-8")); bf = b["flows"] if isinstance(b, dict) else b
        if input("Backup volledig terugzetten (FULL deploy, %d nodes)? typ JA: " % len(bf)).strip() != "JA": return 1
        print("Hersteld, rev:", http("POST", base + "/flows", token=token, body={"flows": bf, "rev": data.get("rev")},
                                    headers={"Node-RED-Deployment-Type": "full"}).get("rev")); return 0
    # ---- checks
    errs = []
    if not evcc_bin(): errs.append("evcc niet gevonden (which evcc)")
    if not os.path.isfile(YAML): errs.append("niet gevonden: " + YAML)
    ver = evcc_version() if evcc_bin() else None
    if ver and ver < (0, 133, 0): errs.append("evcc %s is te oud voor de Tesla Fleet API (nodig: 0.133 of later)" % ".".join(map(str, ver)))
    lines = open(YAML, encoding="utf-8").read().split("\n") if os.path.isfile(YAML) else []
    vb = vehicles_block(lines) if lines else None
    if lines and not vb: errs.append("geen 'vehicles:'-lijst met '- name:' gevonden in evcc.yaml: stuur me het bestand ZONDER sleutels/wachtwoorden")
    if errs:
        print("NIET UITGEVOERD:"); [print("  -", e) for e in errs]; return 3
    start, last, indent, names = vb
    mnames = [n for n in names if n != TESLA_NAME]
    if len(mnames) != 1:
        print("Verwacht precies 1 andere wagen in evcc.yaml (de Mercedes), gevonden: %s. Stuur me de namen." % ", ".join(names) or "-"); return 3
    mname = mnames[0]
    have_tesla = TESLA_NAME in names
    print("evcc %s, evcc.yaml: wagens %s" % (".".join(map(str, ver)) if ver else "?", ", ".join(names)))
    if a.test:
        return 0 if test_both(mname) else 2
    new_cmd = OLD_CMD.replace(" vehicle 2>&1", " vehicle %s 2>&1" % mname)
    data, token = get_flows(base, a.gebruiker)
    flows, rev = data["flows"], data.get("rev")
    SETS.append((EXEC_ID, "command", OLD_CMD, new_cmd, "evcc vehicle (EQB): enkel de Mercedes lezen"))
    original = json.loads(json.dumps(flows))
    new, log, errors = plan(flows)
    if errors:
        print("NIET UITGEVOERD - controles Node-RED mislukt:"); [print("  -", e) for e in errors]; return 3
    kf = os.path.expanduser(a.sleutelbestand)
    kcid = kacc = kref = None
    if os.path.isfile(kf):
        kcid, kacc, kref, kprob = keys_from_text(read_text(kf))
        if kprob:
            print("NIET UITGEVOERD - sleutelbestand %s klopt niet:" % kf); [print("  -", p) for p in kprob]
            print("Zet in het bestand de Client ID, de Access Token en de Refresh Token (elk op een eigen regel; labels mogen)."); return 3
        os.chmod(kf, 0o600)
        print("Sleutelbestand gevonden: Client ID (%d tekens), Access Token (%d tekens), Refresh Token (%d tekens)" % (len(kcid), len(kacc), len(kref)))
    else:
        print("Geen sleutelbestand %s: de sleutels worden verborgen gevraagd." % kf)
    print("Plan:")
    print("  - evcc.yaml: " + ("Tesla staat er al in (sleutels worden vervangen)" if have_tesla else "Tesla toevoegen als '%s' na '%s'" % (TESLA_NAME, mname)) + ", backup in ~/ems_backups (600), rechten 600")
    print("  - test: 'evcc vehicle %s' en 'evcc vehicle %s'" % (mname, TESLA_NAME))
    for l in log: print("  - Node-RED " + l)
    if not a.uitvoeren:
        print("\nPROEFRUN OK - er is niets veranderd. Voer uit met --uitvoeren (de sleutels worden dan gevraagd)."); return 0
    # ---- secrets
    if kcid:
        cid, acc, ref = kcid, kacc, kref
    else:
      print("\nPlak telkens een sleutel en druk Enter. Je ziet niets verschijnen: dat is normaal.")
      cid = ask_secret("Client ID van developer.tesla.com", lambda v: re.fullmatch(UUID_RE, v) is not None, "verwacht 36 tekens: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx")
      acc = ask_secret("Access Token", lambda v: v.startswith("ey") and len(v) > 100 and " " not in v, "begint met 'ey', zeer lang")
      ref = ask_secret("Refresh Token", lambda v: re.match(r"^(EU_|NA_)", v) is not None and len(v) > 30 and " " not in v, "begint met 'EU_'")
    secrets = (cid, acc, ref)
    # ---- yaml
    bdir = os.path.join(HOME, "ems_backups"); os.makedirs(bdir, exist_ok=True); os.chmod(bdir, 0o700)
    bk = os.path.join(bdir, "evcc_yaml_%s.yaml" % time.strftime("%Y%m%d_%H%M%S"))
    write_private(bk, "\n".join(lines))
    if have_tesla:   # remove the old tesla item
        s = next(i for i in range(start + 1, last) if re.match(r"^\s*-\s+name:\s*['\"]?%s\b" % TESLA_NAME, lines[i]))
        e = next((i for i in range(s + 1, last) if re.match(r"^%s-\s" % re.escape(indent), lines[i])), last)
        lines = lines[:s] + lines[e:]; start, last, indent, names = vehicles_block(lines)
    blk = [indent + "- name: " + TESLA_NAME,
           indent + "  type: template",
           indent + "  template: tesla",
           indent + "  title: Tesla",
           indent + '  clientId: "%s"' % cid,
           indent + '  accessToken: "%s"' % acc,
           indent + '  refreshToken: "%s"' % ref]
    lines = lines[:last] + blk + lines[last:]
    write_private(YAML, "\n".join(lines))
    print("evcc.yaml bijgewerkt (backup %s)." % bk)
    if kcid:
        print("Sleutelbestand op de Pi " + ("overschreven en gewist." if wipe(kf) else "kon NIET gewist worden: wis het zelf (rm %s)" % kf))
    old = os.path.join(HOME, "ems_tesla_v1.py")
    if os.path.isfile(old): os.remove(old)
    ok = test_both(mname, secrets)
    if not ok:
        print("\nNiet beide wagens gelezen. Is de Tesla in slaap? Open de Tesla-app (wekt de wagen) en probeer:")
        print("  python3 ems_tesla_v2.py --test")
        print("Node-RED is NIET aangepast. Terug naar de oude evcc.yaml: python3 ems_tesla_v2.py --herstel-yaml " + bk)
        return 2
    # ---- Node-RED: read only the Mercedes in the existing flow
    if new != original:
        bf = "ems_flows_backup_%s.json" % time.strftime("%Y%m%d_%H%M%S")
        write_private(bf, json.dumps({"rev": rev, "flows": original}, ensure_ascii=False))
        print("\nBackup:", bf, "(rechten 600)")
        r = http("POST", base + "/flows", token=token, body={"flows": new, "rev": rev}, headers={"Node-RED-Deployment-Type": "nodes"})
        print("Node-RED: 'evcc vehicle (EQB)' leest nu enkel '%s'. rev: %s" % (mname, r.get("rev")))
    print("\nKlaar. Wis nu ook tesla_sleutels.txt op je pc (in ems_logs).")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except urllib.error.HTTPError as e:
        print("HTTP-fout", e.code, e.read().decode("utf-8", "replace")[:300]); sys.exit(4)
    except urllib.error.URLError as e:
        print("Kan Node-RED niet bereiken:", e.reason); sys.exit(5)
    except KeyboardInterrupt:
        print("\nAfgebroken."); sys.exit(1)
