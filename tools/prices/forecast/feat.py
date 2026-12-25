# Shared feature builder (identical in training and on the Pi). Pure Python.
from datetime import date, timedelta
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
