<!-- Node-RED ui-template node "Prijsindicatie komende dagen" (id d2w_pfi_v1) -->
<template>
  <div class="pfi">
    <div class="pfi-head">
      <span class="pfi-title">Prijsindicatie komende dagen</span>
      <span class="pfi-sub" v-if="card">schatting, geen echte prijzen · {{ card.madeTxt }}</span>
    </div>
    <div v-if="!card" class="pfi-empty">Nog geen indicatie (wordt 2x per dag berekend, om 06:40 en 14:40).</div>
    <template v-else>
      <div class="pfi-row" v-for="r in card.rows" :key="r.date">
        <div class="pfi-day">{{ r.label }}</div>
        <div class="pfi-chip" :class="'c-' + r.cls">{{ r.cls }}</div>
        <div class="pfi-mean">±{{ nl(r.meanC) }} c<span class="pfi-band"> (± {{ nl(r.bandC) }})</span></div>
        <div class="pfi-cheap">goedkoopst {{ r.cheap.from }}–{{ r.cheap.to }} u ±{{ nl(r.cheap.c) }} c</div>
        <svg class="pfi-spark" viewBox="0 0 120 30" preserveAspectRatio="none">
          <polygon :points="band(r)" class="pfi-bandpoly" />
          <polyline :points="line(r)" class="pfi-line" />
        </svg>
      </div>
      <div class="pfi-foot">Gemiddelde van de laatste 7 dagen: {{ nl(card.refC) }} c/kWh all-in.
        Goedkoop/duur = minstens 8 % onder/boven dat gemiddelde. De band is de typische fout van de voorspelling.</div>
      <div class="pfi-warn" v-if="card.warn">{{ card.warn }}</div>
    </template>
  </div>
</template>

<script>
export default {
  data() { return { card: null }; },
  watch: {
    msg: {
      handler(m) { if (m && m.payload && m.payload.v === 1 && Array.isArray(m.payload.rows)) this.card = m.payload; },
      immediate: true
    }
  },
  methods: {
    nl(v) { return Number.isFinite(Number(v)) ? String(Math.round(Number(v) * 10) / 10).replace('.', ',') : '–'; },
    scale() {
      let lo = Infinity, hi = -Infinity;
      for (const r of (this.card ? this.card.rows : [])) for (const v of r.hours) { lo = Math.min(lo, v - r.bandC); hi = Math.max(hi, v + r.bandC); }
      if (!(hi > lo)) { lo = 0; hi = 1; }
      return { lo, hi };
    },
    pts(r, off) {
      const s = this.scale();
      return r.hours.map((v, i) => (i * 120 / 23).toFixed(1) + ',' + (28 - (v + off - s.lo) / (s.hi - s.lo) * 26).toFixed(1));
    },
    line(r) { return this.pts(r, 0).join(' '); },
    band(r) { return this.pts(r, r.bandC).concat(this.pts(r, -r.bandC).reverse()).join(' '); }
  }
};
</script>

<style scoped>
.pfi { font-size: 13px; padding: 4px 2px; }
.pfi-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-bottom: 6px; }
.pfi-title { font-weight: 600; }
.pfi-sub { font-size: 11px; opacity: .7; }
.pfi-empty { opacity: .7; }
.pfi-row { display: grid; grid-template-columns: 62px 78px 92px 1fr 120px; align-items: center; gap: 6px;
  padding: 4px 0; border-top: 1px solid rgba(128,128,128,.2); }
.pfi-day { font-weight: 600; }
.pfi-chip { font-size: 11px; text-align: center; border-radius: 10px; padding: 1px 6px; }
.c-goedkoop { background: rgba(46,160,67,.18); color: #2ea043; }
.c-gemiddeld { background: rgba(128,128,128,.18); }
.c-duur { background: rgba(214,69,65,.18); color: #d64541; }
.pfi-band { font-size: 11px; opacity: .65; }
.pfi-cheap { font-size: 12px; opacity: .85; }
.pfi-spark { width: 120px; height: 30px; }
.pfi-bandpoly { fill: rgba(54,162,235,.18); stroke: none; }
.pfi-line { fill: none; stroke: rgba(54,162,235,1); stroke-width: 1.5; stroke-dasharray: 4 2; }
.pfi-foot { font-size: 11px; opacity: .7; margin-top: 6px; }
.pfi-warn { font-size: 12px; color: #d64541; margin-top: 4px; }
@media (max-width: 520px) {
  .pfi-row { grid-template-columns: 56px 74px 1fr 90px; }
  .pfi-cheap { grid-column: 1 / span 3; grid-row: 2; font-size: 11px; }
  .pfi-spark { width: 90px; }
}
</style>
