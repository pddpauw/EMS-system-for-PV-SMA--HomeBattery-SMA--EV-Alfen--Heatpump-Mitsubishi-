<!-- Node-RED ui-template node "Alfen fasetest kaart" (id aft_card) -->
<template>
<div class="aft">
  <div v-if="!d" class="dim">Wachten op gegevens van de fasetest (elke 5 s)…</div>
  <template v-else>
    <div class="top">
      <div class="big" :class="d.phases === 1 ? 'one' : 'three'">{{ d.phases ? d.phases + ' fase' + (d.phases === 1 ? '' : 'n') : '?' }}</div>
      <div class="sub">
        <div>Register 1215 · gelezen {{ d.phasesAgeS === null ? '-' : d.phasesAgeS + ' s geleden' }}</div>
        <div v-if="d.pending" class="wait">Wacht op bevestiging: {{ d.pending }} fase(n)…</div>
        <div v-if="d.onePhaseMin !== null">Op 1 fase sinds {{ d.onePhaseMin }} min</div>
        <div>Automatisch wisselen: <b :class="d.auto ? 'ok' : 'dim'">{{ d.auto ? 'aan' : 'uit' }}</b>
          <span v-if="d.auto && d.req"> · EMS wil {{ d.req.want }} fase{{ d.req.want === 1 ? '' : 'n' }} ({{ d.req.reason }}){{ d.req.surplusKw !== undefined ? ' · overschot ' + fmt(d.req.surplusKw) + ' kW' : '' }}</span></div>
        <div v-if="d.phys !== null" :class="d.physOk === false ? 'bad' : 'ok'">
          Auto laadt fysiek op {{ d.phys }} fase(n){{ d.physOk === false ? ' — verschilt van het register!' : '' }}
        </div>
        <div v-if="d.windowLeftS > 0" class="dim">Test-log elke 5 s, nog {{ Math.ceil(d.windowLeftS / 60) }} min</div>
      </div>
    </div>
    <div v-if="d.warn" class="warn">{{ d.warn }}</div>

    <table class="vals">
      <tr><td>Wagen</td><td>{{ d.snap.conn ? (d.snap.chg ? 'laadt' : 'verbonden') : 'niet verbonden' }}{{ d.snap.state ? ' (' + d.snap.state + ')' : '' }}</td></tr>
      <tr><td>EV-modus</td><td>{{ d.snap.manual ? 'Handmatig ' + fmt(d.snap.manualKw) + ' kW' : 'niet Handmatig' }}</td></tr>
      <tr><td>EV vermogen</td><td>{{ d.snap.pEv === null ? '-' : fmt(d.snap.pEv / 1000) + ' kW' }} · ingesteld {{ fmt(d.snap.setA) }} A · toegepast {{ fmt(d.snap.appliedA) }} A</td></tr>
      <tr><td>EV stroom L1/L2/L3</td><td>{{ amps(d.snap.iEv) }}</td></tr>
      <tr><td>Net L1/L2/L3</td><td :class="(d.snap.iGrid[0] || 0) > 28 ? 'bad' : ''">{{ amps(d.snap.iGrid) }}</td></tr>
      <tr><td>Batterij</td><td>{{ d.snap.pBatt === null ? '-' : fmt(d.snap.pBatt / 1000) + ' kW' }}</td></tr>
    </table>

    <div class="btns">
      <button @click="cmd('read')">Lees</button>
      <button :disabled="!d.canSet1 || d.pending !== null" @click="cmd('set1')">Zet op 1 fase</button>
      <button :disabled="d.pending !== null" @click="cmd('set3')">Zet op 3 fasen</button>
      <button @click="cmd('log')">Log 10 min</button>
      <button class="lite" @click="cmd('clear')">Lijst wissen</button>
      <button :class="d.auto ? '' : 'lite'" @click="cmd(d.auto ? 'auto_off' : 'auto_on')">{{ d.auto ? 'Automatisch uitzetten' : 'Automatisch aanzetten' }}</button>
    </div>
    <div v-if="!d.canSet1" class="dim">Met de knop kan 1 fase enkel in EV-modus Handmatig (of zonder wagen). Automatisch gebruikt de EMS 1 fase alleen voor laden op zonne-overschot (PV-OVERSCHOT, SMART tussen de geplande kwartieren).</div>

    <h4>Logboek (laatste 40)</h4>
    <div class="log">
      <div v-for="(l, i) in d.log" :key="i" :class="cls(l.ev)">
        {{ l.t }} {{ l.ev }} {{ l.txt }}<span class="dim"> · reg {{ l.ph || '?' }} · EV {{ l.pEv === null ? '-' : fmt(l.pEv / 1000) + ' kW' }} {{ amps(l.iEv) }} · net {{ amps(l.iGrid) }}</span>
      </div>
      <div v-if="!d.log.length" class="dim">Nog geen meldingen.</div>
    </div>
    <div class="dim">Volledig logbestand: ems_logs/alfen/alfen_fasetest_&lt;datum&gt;.jsonl — zit in <a href="/ems-logs" download>Alle logboeken</a>.</div>
  </template>
</div>
</template>

<script>
export default {
    // Dashboard 2.0: Alfen 1/3-phase card (page Test; v4.12.0 with automatic switching). Data from function "Alfen fasen" (topic 'aft').
    data() { return { d: null }; },
    watch: {
        msg: { handler: function (m) { if (m && m.topic === 'aft' && m.payload) this.d = m.payload; }, deep: false }
    },
    methods: {
        cmd(action) { this.send({ topic: 'aft_cmd', payload: { action: action } }); },
        fmt(v) { return v === null || v === undefined || !isFinite(v) ? '-' : (Math.round(v * 10) / 10).toString().replace('.', ','); },
        amps(a) { return Array.isArray(a) ? a.map(x => this.fmt(x)).join(' / ') + ' A' : '-'; },
        cls(ev) {
            if (/Error|notConfirmed|revertFailed|refused/.test(ev)) return 'bad';
            if (/autoRevert|write/.test(ev)) return 'act';
            if (/confirmed|phaseRead|physPhases/.test(ev)) return 'ok';
            return '';
        }
    },
    mounted() {
        const m = this.msg;
        if (m && m.topic === 'aft' && m.payload) this.d = m.payload;
    }
};
</script>

<style>
.aft { font-size:12px; line-height:1.35; width:100%; }
.aft .top { display:flex; gap:12px; align-items:center; margin-bottom:6px; }
.aft .big { font-size:26px; font-weight:bold; padding:4px 12px; border-radius:6px; white-space:nowrap; }
.aft .big.three { background:#e8f4fa; color:#0094CE; }
.aft .big.one { background:#fff4e0; color:#c77700; }
.aft .sub div { margin:1px 0; }
.aft .warn { background:#fdecea; color:#b3261e; border-radius:4px; padding:4px 8px; margin:4px 0; }
.aft .wait { color:#c77700; }
.aft .ok { color:#2e7d32; }
.aft .bad { color:#d64541; }
.aft .act { color:#c77700; }
.aft .dim { color:#888; font-size:11px; }
.aft table.vals { border-collapse:collapse; margin:4px 0 8px; }
.aft table.vals td { padding:1px 8px 1px 0; vertical-align:top; }
.aft table.vals td:first-child { color:#7a8395; white-space:nowrap; }
.aft .btns { display:flex; flex-wrap:wrap; gap:6px; margin:6px 0 4px; }
.aft button { border:1px solid #0094CE; background:#fff; color:#0094CE; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:12px; }
.aft button:hover:not(:disabled) { background:#0094CE; color:#fff; }
.aft button:disabled { border-color:#ccc; color:#aaa; cursor:default; }
.aft button.lite { border-color:#bbb; color:#777; }
.aft h4 { margin:8px 0 4px; font-size:13px; font-weight:bold; color:#0094CE; }
.aft .log { max-height:260px; overflow:auto; font-family:monospace; font-size:11px; background:#f6f7f9; border-radius:4px; padding:4px 6px; margin-bottom:6px; }
.aft .log .dim { font-size:10px; }
.aft a { color:#0094CE; }
</style>
