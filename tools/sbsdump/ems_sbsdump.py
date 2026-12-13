#!/usr/bin/env python3
# =====================================================================
# EMS SBS network capture on fault (ems_sbsdump v1)
#
# Keeps the last minutes of network traffic between this Pi and the
# SMA Sunny Boy Storage in RAM (tcpdump -> stdout -> ring buffer).
# When a battery Modbus fault happens, the window around it is written
# to /home/pi/ems_logs/sbsdump/sbs_<date>_<time>.pcap plus a summary
# line in /home/pi/ems_logs/sbsdump/sbsdump_<date>.jsonl.
#
# Triggers:
#  - EMS incident log (ems_incidents_<year>-W<week>.jsonl):
#      MODBUS_ERROR from a battery node, WRITER_ERROR, LATCH_SET
#  - own detection: Modbus request to the SBS without answer > noresp_s
#  - SIGUSR1: manual snapshot (used by the installer as a self-test)
#
# Read only: sends nothing to the SBS, does not touch Node-RED.
# Rate limited: 1 snapshot per cooldown_s, max_per_day, disk cap.
# =====================================================================
import os, sys, json, time, struct, signal, threading, subprocess
import collections, re, pwd, datetime, glob, traceback

VERSION = 'sbsdump-v1'

CFG = dict(
    iface='eth0',
    sbs_ip='<SMA_SBS_IP>',
    snaplen=256,
    log_dir='/home/pi/ems_logs',
    out_dir='/home/pi/ems_logs/sbsdump',
    pre_s=300,              # seconds before the trigger to keep
    post_s=60,              # seconds after the trigger to wait/keep
    cooldown_s=1800,        # min. time between two automatic snapshots
    max_per_day=24,
    keep_s=420,             # RAM ring length (must be >= pre_s + post_s)
    max_buf_bytes=16 * 1024 * 1024,
    max_pcap_total=60 * 1024 * 1024,
    keep_days=70,
    noresp_s=5.0,
    status_every_s=3600,
    owner='pi',
    manual_post_s=5,
    tcpdump_cmd=None,       # test override (list)
    restart_wait_s=10,
)


def load_cfg():
    raw = os.environ.get('EMS_SBSDUMP_CFG')
    if raw:
        CFG.update(json.loads(raw))
    CFG['keep_s'] = max(CFG['keep_s'], CFG['pre_s'] + CFG['post_s'] + 30)


def log(*a):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


def tstr(ts):
    return datetime.datetime.fromtimestamp(ts).strftime('%Y-%m-%d %H:%M:%S')


def ip4(b):
    return '%d.%d.%d.%d' % tuple(b)


# ---------------------------------------------------------------------
# Packet decoding (Ethernet / 802.1Q / ARP / IPv4 / TCP / UDP / ICMP)
# ---------------------------------------------------------------------
def decode(data):
    if len(data) < 14:
        return None
    et = struct.unpack('!H', data[12:14])[0]
    off = 14
    if et == 0x8100 and len(data) >= 18:
        et = struct.unpack('!H', data[16:18])[0]
        off = 18
    if et == 0x0806 and len(data) >= off + 28:
        a = data[off:off + 28]
        return {'p': 'ARP', 'op': struct.unpack('!H', a[6:8])[0],
                'spa': ip4(a[14:18]), 'tpa': ip4(a[24:28])}
    if et != 0x0800 or len(data) < off + 20:
        return {'p': 'OTHER'}
    ihl = (data[off] & 15) * 4
    proto = data[off + 9]
    src, dst = ip4(data[off + 12:off + 16]), ip4(data[off + 16:off + 20])
    tot = struct.unpack('!H', data[off + 2:off + 4])[0]
    l4 = off + ihl
    ip_end = off + tot
    r = {'p': 'IP', 'src': src, 'dst': dst, 'proto': proto}
    if proto == 6 and len(data) >= l4 + 20:
        sp, dp, seq, ack = struct.unpack('!HHII', data[l4:l4 + 12])
        doff = (data[l4 + 12] >> 4) * 4
        fl = data[l4 + 13]
        plen = max(0, ip_end - (l4 + doff))
        r.update(p='TCP', sp=sp, dp=dp, seq=seq, fl=fl, plen=plen,
                 pl=data[l4 + doff:min(len(data), ip_end)])
    elif proto == 17 and len(data) >= l4 + 8:
        sp, dp = struct.unpack('!HH', data[l4:l4 + 4])
        r.update(p='UDP', sp=sp, dp=dp)
    elif proto == 1:
        r.update(p='ICMP')
    return r


def mbap_frames(pl):
    """Yield (tid, fc) for every Modbus/TCP ADU in a TCP payload."""
    o = 0
    while o + 8 <= len(pl):
        tid, pid, ln = struct.unpack('!HHH', pl[o:o + 6])
        if pid != 0 or ln < 2 or ln > 260:
            return
        yield tid, pl[o + 7]
        o += 6 + ln


# ---------------------------------------------------------------------
# Analysis of a list of packets: (ts, data)
# ---------------------------------------------------------------------
def pct(v, q):
    if not v:
        return None
    v = sorted(v)
    return round(v[min(len(v) - 1, int(q * (len(v) - 1) + 0.5))], 1)


def analyse(pkts, sbs, trig_ts=None, noresp_s=5.0):
    st = dict(pkts=len(pkts), bytes=sum(len(d) for _, d in pkts))
    mb = dict(req=0, resp=0, exc=0, noResp=0, fc={})
    tcp = dict(synPi=0, synAckSbs=0, rstSbs=0, rstPi=0, finSbs=0, finPi=0,
               retransPi=0, retransSbs=0, conns=0)
    arp_sbs = collections.Counter()
    other = collections.Counter()
    pending = {}
    rtts = []
    seen = set()
    conns = set()
    resp_ts = []
    sbs_ts = []
    around = []
    for ts, d in pkts:
        r = decode(d)
        if not r:
            continue
        if r['p'] == 'ARP':
            if r['spa'] == sbs and r['op'] == 1:
                arp_sbs[r['tpa']] += 1
                sbs_ts.append(ts)
            continue
        if r['p'] not in ('TCP', 'UDP', 'ICMP'):
            continue
        from_sbs = r['src'] == sbs
        if from_sbs:
            sbs_ts.append(ts)
        if r['p'] != 'TCP':
            other[r['p'] + ('_from_sbs' if from_sbs else '_to_sbs')] += 1
            continue
        fl = r['fl']
        peer = (r['dst'], r['dp']) if from_sbs else (r['src'], r['sp'])
        port502 = (r['sp'] == 502) if from_sbs else (r['dp'] == 502)
        if not port502:
            other['TCP_other_port'] += 1
            continue
        conns.add(peer)
        side = 'Sbs' if from_sbs else 'Pi'
        if fl & 0x02:
            if from_sbs and fl & 0x10:
                tcp['synAckSbs'] += 1
            elif not from_sbs:
                tcp['synPi'] += 1
        if fl & 0x04:
            tcp['rst' + side] += 1
        if fl & 0x01:
            tcp['fin' + side] += 1
        flag_s = ''.join(c for c, b in (('S', 2), ('F', 1), ('R', 4)) if fl & b)
        if r['plen'] > 0:
            k = (r['src'], r['sp'], r['seq'], r['plen'])
            if k in seen:
                tcp['retrans' + side] += 1
                flag_s += 'r'
            seen.add(k)
        frames = list(mbap_frames(r['pl'])) if r['plen'] > 0 and 'r' not in flag_s else []
        for tid, fc in frames:
            key = (peer, tid)
            if from_sbs:
                mb['resp'] += 1
                resp_ts.append(ts)
                if fc & 0x80:
                    mb['exc'] += 1
                t0 = pending.pop(key, None)
                if t0 is not None:
                    rtts.append((ts - t0) * 1000)
            else:
                mb['req'] += 1
                mb['fc'][str(fc)] = mb['fc'].get(str(fc), 0) + 1
                pending.setdefault(key, ts)
        if trig_ts is not None and -30 <= ts - trig_ts <= 10:
            if frames or flag_s:
                around.append([round(ts - trig_ts, 2), 'sbs>pi' if from_sbs else 'pi>sbs',
                               peer[1], frames[0][0] if frames else None,
                               frames[0][1] if frames else None, flag_s])
    end = pkts[-1][0] if pkts else 0
    mb['noResp'] = sum(1 for t in pending.values() if end - t > noresp_s)
    mb['rttMs'] = dict(n=len(rtts), p50=pct(rtts, .5), p95=pct(rtts, .95),
                       max=round(max(rtts), 1) if rtts else None)

    def maxgap(v):
        return round(max((b - a for a, b in zip(v, v[1:])), default=0), 1)
    mb['maxRespGapS'] = maxgap(resp_ts + [end]) if resp_ts else None
    tcp['conns'] = len(conns)
    st.update(modbus=mb, tcp=tcp, arpFromSbs=dict(arp_sbs.most_common(8)),
              other=dict(other), sbsMaxSilentS=maxgap(sbs_ts + [end]) if sbs_ts else None)
    if trig_ts is not None:
        before = [t for t in sbs_ts if t <= trig_ts]
        st['sbsLastPktBeforeTrigS'] = round(trig_ts - before[-1], 1) if before else None
        st['aroundTrigger'] = [a for a in around if a[0] <= 0][-25:] + [a for a in around if a[0] > 0][:15]
    return st


# ---------------------------------------------------------------------
# Capture thread: tcpdump -> pcap stream on stdout -> RAM ring
# ---------------------------------------------------------------------
class Capture(threading.Thread):
    def __init__(self, live):
        super().__init__(daemon=True)
        self.lock = threading.Lock()
        self.buf = collections.deque()
        self.bytes = 0
        self.total = 0
        self.restarts = 0
        self.proc = None
        self.stop = False
        self.live = live
        self.last_err = None

    def cmd(self):
        if CFG['tcpdump_cmd']:
            return CFG['tcpdump_cmd']
        return ['tcpdump', '-i', CFG['iface'], '-n', '-s', str(CFG['snaplen']),
                '-U', '-w', '-', 'host', CFG['sbs_ip']]

    def run(self):
        while not self.stop:
            try:
                self.read_stream()
            except Exception as e:
                self.last_err = repr(e)
                log('capture error:', repr(e))
            if self.stop:
                break
            self.restarts += 1
            time.sleep(CFG['restart_wait_s'])

    def read_stream(self):
        self.proc = subprocess.Popen(self.cmd(), stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, bufsize=0)
        f = self.proc.stdout

        def readn(n):
            b = b''
            while len(b) < n:
                c = f.read(n - len(b))
                if not c:
                    return None
                b += c
            return b
        try:
            gh = readn(24)
            if gh is None:
                raise IOError('tcpdump stopped (no header)')
            magic = gh[:4]
            if magic in (b'\xd4\xc3\xb2\xa1', b'\x4d\x3c\xb2\xa1'):
                en = '<'
            elif magic in (b'\xa1\xb2\xc3\xd4', b'\xa1\xb2\x3c\x4d'):
                en = '>'
            else:
                raise IOError('not a pcap stream')
            nano = magic in (b'\x4d\x3c\xb2\xa1', b'\xa1\xb2\x3c\x4d')
            link = struct.unpack(en + 'I', gh[20:24])[0]
            if link != 1:
                raise IOError('link type %d, expected Ethernet' % link)
            log('capture running:', ' '.join(self.cmd()))
            while not self.stop:
                h = readn(16)
                if h is None:
                    raise IOError('tcpdump stopped')
                s, sub, incl, orig = struct.unpack(en + 'IIII', h)
                d = readn(incl)
                if d is None:
                    raise IOError('tcpdump stopped')
                ts = s + sub / (1e9 if nano else 1e6)
                self.add(ts, orig, d)
        finally:
            try:
                self.proc.kill()
                self.proc.wait(5)
            except Exception:
                pass

    def add(self, ts, orig, d):
        with self.lock:
            self.buf.append((ts, orig, d))
            self.bytes += len(d) + 16
            self.total += 1
            lim = ts - CFG['keep_s']
            while self.buf and (self.buf[0][0] < lim or self.bytes > CFG['max_buf_bytes']):
                o = self.buf.popleft()
                self.bytes -= len(o[2]) + 16
        try:
            self.live.feed(ts, d)
        except Exception as e:
            self.last_err = 'live: ' + repr(e)

    def window(self, t0, t1):
        with self.lock:
            return [p for p in self.buf if t0 <= p[0] <= t1]

    def shutdown(self):
        self.stop = True
        try:
            if self.proc:
                self.proc.kill()
        except Exception:
            pass


# ---------------------------------------------------------------------
# Live detector: Modbus request without answer, and running stats
# ---------------------------------------------------------------------
class Live:
    def __init__(self, sbs):
        self.sbs = sbs
        self.lock = threading.Lock()
        self.pending = {}
        self.reset_stats()

    def reset_stats(self):
        self.req = self.resp = self.noresp = self.exc = self.rst = 0
        self.rtts = []

    def feed(self, ts, d):
        r = decode(d)
        if not r or r['p'] != 'TCP':
            return
        from_sbs = r['src'] == self.sbs
        if from_sbs and r['sp'] != 502 or (not from_sbs and (r['dst'] != self.sbs or r['dp'] != 502)):
            return
        peer = (r['dst'], r['dp']) if from_sbs else (r['src'], r['sp'])
        with self.lock:
            if from_sbs and r['fl'] & 0x04:
                self.rst += 1
            if r['plen'] <= 0:
                return
            for tid, fc in mbap_frames(r['pl']):
                k = (peer, tid)
                if from_sbs:
                    self.resp += 1
                    if fc & 0x80:
                        self.exc += 1
                    t0 = self.pending.pop(k, None)
                    if t0 is not None and len(self.rtts) < 20000:
                        self.rtts.append((ts - t0) * 1000)
                else:
                    self.req += 1
                    self.pending.setdefault(k, ts)

    def check(self, now):
        out = []
        with self.lock:
            for k, t0 in list(self.pending.items()):
                if now - t0 > CFG['noresp_s']:
                    del self.pending[k]
                    self.noresp += 1
                    out.append((t0, k))
        return out

    def stats(self):
        with self.lock:
            s = dict(req=self.req, resp=self.resp, noResp=self.noresp, exc=self.exc,
                     rstFromSbs=self.rst,
                     rttMs=dict(n=len(self.rtts), p50=pct(self.rtts, .5),
                                p95=pct(self.rtts, .95),
                                max=round(max(self.rtts), 1) if self.rtts else None))
            self.reset_stats()
        return s


# ---------------------------------------------------------------------
# Incident log follower
# ---------------------------------------------------------------------
BATT_SRC = re.compile(r'battery|Write SB|SBS', re.I)


def incident_path(ts):
    y, w, _ = datetime.date.fromtimestamp(ts).isocalendar()
    return os.path.join(CFG['log_dir'], 'ems_incidents_%d-W%02d.jsonl' % (y, w))


class Follower:
    """Follows the current and the previous incident file (week change,
    and in case the logger uses another time zone around midnight)."""

    def __init__(self):
        now = time.time()
        self.offs = {}
        for p in self.paths(now):
            try:
                self.offs[p] = [os.path.getsize(p), b'']
            except OSError:
                self.offs[p] = [0, b'']

    @staticmethod
    def paths(now):
        return sorted({incident_path(now), incident_path(now - 7200), incident_path(now + 7200)})

    def poll(self, now):
        out = []
        cand = self.paths(now)
        for p in cand:
            if p not in self.offs:
                self.offs[p] = [0, b'']      # new file after start: read from the beginning
            out += self.read(p)
        for p in list(self.offs):
            if p not in cand:
                del self.offs[p]
        return out

    def read(self, path):
        st = self.offs[path]
        try:
            size = os.path.getsize(path)
        except OSError:
            return []
        if size < st[0]:
            st[0], st[1] = 0, b''
        if size == st[0]:
            return []
        with open(path, 'rb') as f:
            f.seek(st[0])
            data = f.read(min(size - st[0], 4 * 1024 * 1024))
        st[0] += len(data)
        data = st[1] + data
        lines = data.split(b'\n')
        st[1] = lines.pop()
        out = []
        for ln in lines:
            try:
                rec = json.loads(ln)
            except Exception:
                continue
            ev, src = rec.get('ev'), str(rec.get('src', ''))
            if (ev == 'MODBUS_ERROR' and BATT_SRC.search(src)) or ev in ('WRITER_ERROR', 'LATCH_SET'):
                ts = rec.get('ts')
                ts = ts / 1000.0 if isinstance(ts, (int, float)) else time.time()
                out.append(dict(ts=ts, ev=ev, src=src, msg=str(rec.get('msg', ''))[:120]))
        return out


# ---------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------
def owner_ids():
    try:
        p = pwd.getpwnam(CFG['owner'])
        return p.pw_uid, p.pw_gid
    except KeyError:
        return None


def chown(path):
    ids = owner_ids()
    if ids and os.geteuid() == 0:
        try:
            os.chown(path, *ids)
        except OSError:
            pass


def ensure_out():
    if not os.path.isdir(CFG['out_dir']):
        os.makedirs(CFG['out_dir'], exist_ok=True)
        chown(CFG['out_dir'])


def write_jsonl(rec):
    ensure_out()
    p = os.path.join(CFG['out_dir'], 'sbsdump_%s.jsonl' % time.strftime('%Y-%m-%d'))
    new = not os.path.exists(p)
    with open(p, 'a') as f:
        f.write(json.dumps(rec, separators=(',', ':')) + '\n')
    if new:
        chown(p)


def write_pcap(path, pkts):
    tmp = path + '.tmp'
    with open(tmp, 'wb') as f:
        f.write(struct.pack('<IHHiIII', 0xa1b2c3d4, 2, 4, 0, 0, CFG['snaplen'], 1))
        for ts, orig, d in pkts:
            s = int(ts)
            us = int(round((ts - s) * 1e6))
            if us >= 1000000:
                s, us = s + 1, us - 1000000
            f.write(struct.pack('<IIII', s, us, len(d), orig))
            f.write(d)
    os.replace(tmp, path)
    chown(path)


def cleanup(now):
    ensure_out()
    cut = now - CFG['keep_days'] * 86400
    files = sorted(glob.glob(os.path.join(CFG['out_dir'], 'sbs_*.pcap')))
    for p in glob.glob(os.path.join(CFG['out_dir'], '*')):
        try:
            if os.path.getmtime(p) < cut:
                os.remove(p)
        except OSError:
            pass
    files = [p for p in files if os.path.exists(p)]
    total = sum(os.path.getsize(p) for p in files)
    while files and total > CFG['max_pcap_total']:
        p = files.pop(0)
        total -= os.path.getsize(p)
        os.remove(p)


# ---------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------
class Main:
    def __init__(self):
        self.live = Live(CFG['sbs_ip'])
        self.cap = Capture(self.live)
        self.fol = Follower()
        self.job = None              # pending snapshot
        self.last_snap = 0.0
        self.day = time.strftime('%Y-%m-%d')
        self.day_count = 0
        self.suppressed = 0
        self.snaps = 0
        self.manual = False
        self.stop = False
        self.last_manual = 0.0

    def trigger(self, ev, now):
        if self.job:
            self.add_event(self.job, ev)
            return
        manual = ev['ev'] == 'MANUAL'
        if not manual:
            if now - self.last_snap < CFG['cooldown_s'] or self.day_count >= CFG['max_per_day']:
                self.suppressed += 1
                return
        post = CFG['manual_post_s'] if manual else CFG['post_s']
        self.job = dict(t=ev['ts'], due=max(now, ev['ts']) + post, first=ev, agg={},
                        manual=manual, post=post)
        log('trigger:', ev['ev'], ev.get('src', ''), '-> snapshot in %d s' % post)

    @staticmethod
    def add_event(job, ev):
        # further events while a snapshot is pending: counted per kind
        src = 'modbus' if ev['ev'] == 'NO_RESPONSE' else ev.get('src', '')
        k = ev['ev'] + '|' + src
        a = job['agg'].get(k)
        if a is None:
            if len(job['agg']) >= 20:
                return
            a = job['agg'][k] = dict(ev=ev['ev'], src=src, n=0, first=tstr(ev['ts']))
        a['n'] += 1
        a['last'] = tstr(ev['ts'])

    def snapshot(self, now):
        j = self.job
        self.job = None
        t = j['t']
        t0 = t - CFG['pre_s']
        t1 = t + j['post']
        pkts = self.cap.window(t0, t1)
        ensure_out()
        name = 'sbs_%s%s.pcap' % (datetime.datetime.fromtimestamp(t).strftime('%Y%m%d_%H%M%S'),
                                  '_test' if j['manual'] else '')
        path = os.path.join(CFG['out_dir'], name)
        if pkts:
            write_pcap(path, pkts)
        st = analyse([(p[0], p[2]) for p in pkts], CFG['sbs_ip'], t, CFG['noresp_s'])
        first = j['first']
        rec = dict(ts=int(t * 1000), t=tstr(t), ev='SNAPSHOT', ver=VERSION,
                   file=name if pkts else None, test=j['manual'],
                   trigger=dict(ev=first['ev'], src=first.get('src', ''), msg=first.get('msg', '')),
                   firstT=tstr(first['ts']),
                   events=list(j['agg'].values()), suppressedSinceLast=self.suppressed,
                   window=dict(fromS=-CFG['pre_s'], toS=j['post'],
                               bufFrom=tstr(pkts[0][0]) if pkts else None),
                   stats=st)
        write_jsonl(rec)
        self.suppressed = 0
        if not j['manual']:
            self.last_snap = t
            self.day_count += 1
        self.snaps += 1
        cleanup(now)
        log('snapshot written:', name if pkts else '(no packets)', 'pkts=%d' % len(pkts))

    def status(self, kind, now):
        rec = dict(ts=int(now * 1000), t=tstr(now), ev=kind, ver=VERSION,
                   capturedPkts=self.cap.total, bufPkts=len(self.cap.buf),
                   bufBytes=self.cap.bytes, snapshotsToday=self.day_count,
                   suppressed=self.suppressed, tcpdumpRestarts=self.cap.restarts,
                   lastErr=self.cap.last_err)
        if kind == 'START':
            rec['cfg'] = {k: CFG[k] for k in ('iface', 'pre_s', 'post_s', 'cooldown_s',
                                                'max_per_day', 'noresp_s')}
        else:
            rec['modbus'] = self.live.stats()
        write_jsonl(rec)

    def run(self):
        signal.signal(signal.SIGTERM, lambda *a: setattr(self, 'stop', True))
        signal.signal(signal.SIGINT, lambda *a: setattr(self, 'stop', True))
        signal.signal(signal.SIGUSR1, lambda *a: setattr(self, 'manual', True))
        self.cap.start()
        now = time.time()
        self.status('START', now)
        self.live.stats()
        next_status = now + CFG['status_every_s']
        next_clean = now + 3600
        log('started', VERSION)
        while not self.stop:
            time.sleep(1)
            now = time.time()
            try:
                d = time.strftime('%Y-%m-%d')
                if d != self.day:
                    self.day, self.day_count = d, 0
                if self.manual:
                    self.manual = False
                    if now - self.last_manual > 10:
                        self.last_manual = now
                        self.trigger(dict(ts=now, ev='MANUAL', src='SIGUSR1'), now)
                for ev in self.fol.poll(now):
                    self.trigger(ev, now)
                for t0, k in self.live.check(now):
                    self.trigger(dict(ts=t0, ev='NO_RESPONSE', src='modbus tid %d' % k[1],
                                      msg='geen antwoord binnen %g s' % CFG['noresp_s']), now)
                if self.job and now >= self.job['due']:
                    self.snapshot(now)
                if now >= next_status:
                    next_status = now + CFG['status_every_s']
                    self.status('STATUS', now)
                if now >= next_clean:
                    next_clean = now + 3600
                    cleanup(now)
            except Exception:
                log('loop error:', traceback.format_exc())
                time.sleep(5)
        if self.job:
            try:
                self.snapshot(time.time())
            except Exception:
                pass
        self.cap.shutdown()
        try:
            self.status('STOP', time.time())
        except Exception:
            pass
        log('stopped')


if __name__ == '__main__':
    load_cfg()
    Main().run()
