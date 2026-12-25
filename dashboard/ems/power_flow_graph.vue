<!-- Node-RED ui-template node "power flow graph" (id d2w_a4c18c979cb968a7) -->
<template>
<div class="t-a4c18c979cb968a7">
<div style="background:#fff; width:100%; max-width:100%; font-family: Arial; overflow:hidden; min-height:180px; padding:8px 0 8px 0; position:relative;">
  <div v-if="view?.held" style="margin:0 8px 4px;text-align:center;background:#fff3cc;border:1px solid #e7c46a;border-radius:4px;font-size:11px;color:#7d5300;padding:3px;">
    Laatste volledige meetset ({{ view?.heldSeconds }} s geleden) — pijlen tijdelijk bevroren, niet LIVE.
  </div>
  <div v-if="!view?.held && view?.displayStatus==='DATA_INCOMPLETE'" style="margin:0 8px 4px;text-align:center;background:#fff0f0;border:1px solid #df9a9a;border-radius:4px;font-size:11px;color:#aa2020;padding:3px;">
    Een of meer metingen ontbreken / zijn te oud. Geen betrouwbare pijlen.
  </div>
  
  <div class="pf-mode" v-if="modeUi && !modeStale">
    <span :class="`pill ${(modeUi?.level) ?? ''}`">{{ modeUi?.label }}</span><span class="txt">{{ modeUi?.headline }}</span>
  </div>
  <div class="pf-mode" v-if="!modeUi || modeStale">
    <span class="pill">BATTERIJ</span><span class="txt">modus onbekend</span>
  </div>
  <div :style="{'opacity':view?.held ? 0.65 : 1}" style="display:grid; grid-template-columns: 1fr 1.2fr 1fr; grid-template-rows: 60px 48px 60px; align-items:center; justify-items:center; position:relative;">
    <!-- Top Row: PV, Battery, Grid -->
    <div style="grid-column:1; grid-row:1; text-align:center;">
      <svg width="56" height="60" viewBox="0 0 56 62">
        <g transform="translate(0,7)">
          <circle cx="19" cy="15" r="8" stroke="#41536A" stroke-width="2" fill="none" />
          <!-- Sunrays -->
          <line x1="19" y1="1" x2="19" y2="7" stroke="#41536A" stroke-width="1.5" />
          <line x1="27" y1="5" x2="23" y2="10" stroke="#41536A" stroke-width="1.5" />
          <line x1="34" y1="15" x2="28" y2="15" stroke="#41536A" stroke-width="1.5" />
          <line x1="27" y1="25" x2="23" y2="20" stroke="#41536A" stroke-width="1.5" />
          <line x1="19" y1="29" x2="19" y2="23" stroke="#41536A" stroke-width="1.5" />
          <line x1="11" y1="25" x2="15" y2="20" stroke="#41536A" stroke-width="1.5" />
          <line x1="4" y1="15" x2="10" y2="15" stroke="#41536A" stroke-width="1.5" />
          <line x1="11" y1="5" x2="15" y2="10" stroke="#41536A" stroke-width="1.5" />
          <!-- Panel -->
          <rect x="28" y="36" width="22" height="15" fill="none" stroke="#41536A" stroke-width="2" />
          <line x1="28" y1="40" x2="50" y2="40" stroke="#41536A" stroke-width="1" />
          <line x1="28" y1="45" x2="50" y2="45" stroke="#41536A" stroke-width="1" />
          <line x1="35.3" y1="36" x2="35.3" y2="51" stroke="#41536A" stroke-width="1" />
          <line x1="42.6" y1="36" x2="42.6" y2="51" stroke="#41536A" stroke-width="1" />
        </g>
      </svg>
      <div style="font-size:13px;line-height:15px;">
        PV<br><b v-if="view?.P_PV !== null && view?.P_PV !== undefined">{{ ngNum(view?.P_PV, 0) }} W</b><b v-if="view?.P_PV === null || view?.P_PV === undefined" style="color:#9b1c1c">—</b>
      </div>
    </div>
    <div style="grid-column:2; grid-row:1; text-align:center;">
      <svg width="65" height="60" viewBox="0 0 65 44">
        <rect x="8" y="10" width="42" height="24" rx="3.5" fill="none" stroke="#41536A" stroke-width="2" />
        <rect x="52" y="16" width="8" height="12" rx="3" fill="#41536A" />
        <g>
          <rect v-for="(i, $index) in ([]?.constructor(10) || [])" :key="$index" :x="(11 + $index*3.7)" y="13" width="3" height="18" :fill="( (view?.Battery_Soc > $index*10) ? '#8bc34a' : '#d8e8c3' )" stroke="none" rx="1" />
        </g>
        <text x="30" y="29" font-size="15" text-anchor="middle" fill="#41536A" font-family="Arial" font-weight="bold">
          {{ (view?.Battery_Soc !== null && view?.Battery_Soc !== undefined) ? view?.Battery_Soc : "—" }}%
        </text>
      </svg>
      <div style="font-size:13px;line-height:15px;">
        Batterij<br><b v-if="view?.P_Batt !== null && view?.P_Batt !== undefined">{{ ngNum(view?.P_Batt, 0) }} W</b><b v-if="view?.P_Batt === null || view?.P_Batt === undefined" style="color:#9b1c1c">—</b>
      </div>
    </div>
    <div style="grid-column:3; grid-row:1; text-align:center;">
      <svg width="56" height="60" viewBox="0 0 56 62">
        <rect x="26" y="16" width="4" height="26" rx="1.5" fill="#41536A" />
        <line x1="14" y1="30" x2="42" y2="30" stroke="#41536A" stroke-width="3" />
        <line x1="10" y1="40" x2="46" y2="40" stroke="#41536A" stroke-width="3" />
        <line x1="28" y1="16" x2="18" y2="5" stroke="#41536A" stroke-width="2" />
        <line x1="28" y1="16" x2="38" y2="5" stroke="#41536A" stroke-width="2" />
      </svg>
      <div style="font-size:13px;line-height:15px;">
        Net<br><b v-if="view?.P_Grid !== null && view?.P_Grid !== undefined">{{ ngNum(view?.P_Grid, 0) }} W</b><b v-if="view?.P_Grid === null || view?.P_Grid === undefined" style="color:#9b1c1c">—</b>
      </div>
    </div>

    <!-- v3.3.12: arrows drawn in PERCENT of the real card size (no square
         viewBox), so they line up with the icons at every width and arrow
         heads are never distorted. Same show* flags as before. -->
    <svg width="100%" height="100%" class="pf-arrows" style="position:absolute; left:0; top:0; pointer-events:none; z-index:0; overflow:visible;">
      <defs>
        <marker id="pfArrowBlue" markerWidth="8" markerHeight="8" refX="6.5" refY="4" orient="auto" markerUnits="userSpaceOnUse">
          <polygon points="0,0 8,4 0,8 2,4" fill="#2196f3" />
        </marker>
        <marker id="pfArrowGreen" markerWidth="8" markerHeight="8" refX="6.5" refY="4" orient="auto" markerUnits="userSpaceOnUse">
          <polygon points="0,0 8,4 0,8 2,4" fill="#4caf50" />
        </marker>
        <marker id="pfArrowPurple" markerWidth="8" markerHeight="8" refX="6.5" refY="4" orient="auto" markerUnits="userSpaceOnUse">
          <polygon points="0,0 8,4 0,8 2,4" fill="#673ab7" />
        </marker>
      </defs>
      <!-- to Home -->
      <line v-show="view?.showPV_Home" x1="19%" y1="54%" x2="29%" y2="68%" class="pf-l pf-blue" marker-end="url(#pfArrowBlue)" />
      <line v-show="view?.showBatt_Home" x1="45%" y1="54%" x2="36%" y2="68%" class="pf-l pf-green" marker-end="url(#pfArrowGreen)" />
      <line v-show="view?.showGrid_Home" x1="80%" y1="54%" x2="40%" y2="70%" class="pf-l pf-purple" marker-end="url(#pfArrowPurple)" />
      <!-- to EV -->
      <line v-show="view?.showPV_EV" x1="21%" y1="56%" x2="60%" y2="70%" class="pf-l pf-blue" marker-end="url(#pfArrowBlue)" />
      <line v-show="view?.showBatt_EV" x1="55%" y1="54%" x2="64%" y2="68%" class="pf-l pf-green" marker-end="url(#pfArrowGreen)" />
      <line v-show="view?.showGrid_EV" x1="82%" y1="54%" x2="71%" y2="68%" class="pf-l pf-purple" marker-end="url(#pfArrowPurple)" />
      <!-- top row -->
      <line v-show="view?.showPV_Batt" x1="25%" y1="22%" x2="38%" y2="22%" class="pf-l pf-blue" marker-end="url(#pfArrowBlue)" />
      <line v-show="view?.showBatt_Grid" x1="62%" y1="18%" x2="75%" y2="18%" class="pf-l pf-green" marker-end="url(#pfArrowGreen)" />
      <line v-show="view?.showGrid_Batt" x1="75%" y1="26%" x2="62%" y2="26%" class="pf-l pf-purple" marker-end="url(#pfArrowPurple)" />
      <line v-show="view?.showPV_Grid" x1="28%" y1="1%" x2="73%" y2="1%" class="pf-l pf-blue" marker-end="url(#pfArrowBlue)" />
      
    </svg>

    <!-- Home (bottom row) -->
    <div style="grid-column:1 / span 2; grid-row:3; text-align:center; padding-bottom:6px; z-index:1;">
      <svg width="56" height="44" viewBox="0 0 48 44">
        <polygon points="9,29 24,13 39,29" fill="none" stroke="#41536A" stroke-width="2.6" />
        <rect x="17" y="29" width="14" height="10" fill="none" stroke="#41536A" stroke-width="2.2" />
        <rect x="22" y="33" width="4" height="6" fill="#41536A" />
      </svg>
      <div style="font-size:13px;line-height:16px;">
        Huis<br><b v-if="view?.P_Home !== null && view?.P_Home !== undefined">{{ ngNum(view?.P_Home, 0) }} W</b><b v-if="view?.P_Home === null || view?.P_Home === undefined" style="color:#9b1c1c">—</b>
      </div>
    </div>
    <!-- EV (car) — v3.3.15: laadstand van de wagen IN het icoon (zoals de batterij).
         Alleen als de wagen thuis ingeplugd is én de laadstand gelezen werd na het insteken. -->
    <div style="grid-column:2 / span 2; grid-row:3; text-align:center; padding-bottom:6px; z-index:1;" :title="(evState()==='ok' ? 'Laadstand ' + (evApi?.carName || 'wagen') + ' (evcc), gelezen na het insteken, ' + evApi?.ageMin + ' min oud' + (evApi?.estimated ? ' + geladen via laadpunt' : '') : (evState()==='wait' ? 'Laadstand wordt opgehaald' : (evState()==='err' ? 'Geen bruikbare laadstand' + (evApi?.lastError ? ': ' + evApi?.lastError : '') : '')))">
      <svg width="65" height="44" viewBox="0 0 65 44" :style="{'opacity': (!view?.EV_Connected ? 0.3 : 1)}">
        <path d="M17 17 L23 7 Q24 6 25.5 6 L41 6 Q42.5 6 43.5 7 L51 17" style="fill:none;stroke:#41536A;stroke-width:2;stroke-linejoin:round" />
        <rect x="5" y="16" width="56" height="17" rx="5" fill="#fff" stroke="#41536A" stroke-width="2" />
        <g v-if="evState()">
          <rect v-for="(i, $index) in ([]?.constructor(10) || [])" :key="$index" :x="(8.5 + $index*4.95)" y="19" width="4.2" height="11" rx="1" stroke="none" :fill="( evState()==='ok' ? ((evApi?.socPct > $index*10) ? '#8bc34a' : '#d8e8c3') : '#e5e7eb' )" />
          <text x="33" y="29" font-size="12" text-anchor="middle" fill="#41536A" font-family="Arial" font-weight="bold">{{  (evApi?.car && evState() ? evApi.car + ' ' : '') + (evState()==='ok' ? (ngNum(evApi?.socPct, 0)) + '%' : (evState()==='wait' ? '…' : '?'))  }}</text>
        </g>
        <circle cx="17" cy="36" r="5" fill="#fff" stroke="#41536A" stroke-width="2" />
        <circle cx="49" cy="36" r="5" fill="#fff" stroke="#41536A" stroke-width="2" />
      </svg>
      <div style="font-size:13px;line-height:16px;">
        EV<br><b v-if="view?.P_EV !== null && view?.P_EV !== undefined">{{ ngNum(view?.P_EV, 0) }} W</b><b v-if="view?.P_EV === null || view?.P_EV === undefined" style="color:#9b1c1c">—</b>
      </div>
    </div>
  </div>
  <div class="pf-mode" v-if="wpLine && !wpStale()" style="margin:18px 8px 0;">
    <span class="pill" :style="{'background': wpCol(wpLine?.state)}">{{ wpLine?.label }}</span><span class="txt" style="white-space:normal;">{{ wpLine?.text }}</span>
  </div>
  <div v-if="view?.dischargeDuringEvWarning && !view?.held" style="font-size:10px;color:#b91c1c;font-weight:bold;text-align:center;line-height:12px;">
    WAARSCHUWING: batterij ontlaadt tijdens EV laden
  </div>
</div>
</div>
</template>

<script>

export default {
    // D2 ui-template accepts only: data, computed, methods, watch, mounted, unmounted.
    // Each is regenerated from its own source, so all helpers live inside data().
    data() {
        // ---- AngularJS compatibility shim (D1 -> D2 port) ----
        const angular = { copy: x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x))),
            isDefined: x => x !== undefined, isNumber: x => typeof x === 'number', isArray: Array.isArray };
        const s = { __w: [], __d: [], __ready: false, __pending: null, __bound: false };
        let scope = s;
        s.__setScope = function (p) { scope = p; };
        // external scripts (Chart.js 2.9.4 for the old canvas charts), loaded once per page
        s.__loadScripts = function (urls) {
            return Promise.all(urls.map(u => {
                window.__d2scripts = window.__d2scripts || {};
                if (!window.__d2scripts[u]) {
                    window.__d2scripts[u] = new Promise((res) => {
                        const el = document.createElement('script'); el.src = u; el.onload = res;
                        el.onerror = () => { console.error('script load failed', u); res(); };
                        document.head.appendChild(el);
                    });
                }
                return window.__d2scripts[u];
            }));
        };
        s.$watch = function (k, fn) { if (k === 'msg') s.__w.push(fn); };
        s.$on = function (ev, fn) { if (ev === '$destroy') s.__d.push(fn); };
        s.ngNum = function (v, d) {
            if (v === null || v === undefined || v === '' || isNaN(Number(v))) return '';
            v = Number(v);
            return d === null || d === undefined
                ? v.toLocaleString('en-US', { maximumFractionDigits: 3 })
                : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
        };
        s.ngDate = function (v, f) {
            if (v === null || v === undefined || v === '') return '';
            const d = new Date(v); if (isNaN(d)) return '';
            const p = x => String(x).padStart(2, '0');
            return String(f).replace('yyyy', d.getFullYear()).replace('dd', p(d.getDate())).replace('MM', p(d.getMonth() + 1))
                .replace('HH', p(d.getHours())).replace('mm', p(d.getMinutes())).replace('ss', p(d.getSeconds()));
        };
        // ---- old controller (runs once; its functions use `scope`, re-pointed to the reactive data in mounted) ----
        s.__init = function () {

  // Power Flow UI v3.3.12b (more space under mode badge): arrows in percent of the real card (fixes hidden /
  // misplaced arrows), battery-mode badge, footer text removed.
  // Based on v3.3.6a: UI-ONLY debounce of INCOMPLETE dashboard samples.
// No flow context writes, no Modbus writes, no EMS control changes.

  
  const HOLD_MS = 12000; // maximum UI-only grace AFTER last complete dashboard payload
  const fields = ['P_PV','P_Batt','P_Grid','P_Home','P_EV'];
  const flags = ['showPV_Home','showPV_EV','showPV_Batt','showPV_Grid',
    'showBatt_Home','showBatt_EV','showBatt_Grid',
    'showGrid_Home','showGrid_EV','showGrid_Batt'];
  let lastComplete = null;
  let lastCompleteReceivedAt = 0;
  function complete(m) {
    return m && m.displayStatus !== 'SNAPSHOT_MISSING' &&
      m.displayStatus !== 'UNPHYSICAL_TRANSIENT_CHECK' &&
      fields.every(function(k){return typeof m[k] === 'number' && isFinite(m[k]);}) &&
      m.P_Home >= -100;
  }
  scope.view = {P_PV:null,P_Batt:null,P_Grid:null,P_Home:null,P_EV:null,
    Battery_Soc:null,displayStatus:'DATA_INCOMPLETE',
    displayDetail:'Nog geen volledige meetset',held:false};
  // Battery-mode badge: separate message from the status presenter
  // (topic 'battery_mode_ui'). It must NEVER be treated as an energy sample.
  scope.modeUi=null;
  scope.modeStale=false;
  // v3.3.14: EV-laadstand (via evcc) IN het auto-icoon; topic 'ev_api_ui'. Alleen weergave;
  // v4.13: met de letter van de wagen ervoor (T = Tesla, M = Mercedes);
  // alleen getoond als de Alfen zegt dat de wagen thuis ingeplugd is.
  scope.evApi=null;
  let evApiReceivedAt=0;
  scope.evApiStale=function(){ return !evApiReceivedAt || Date.now()-evApiReceivedAt>120000; };
  // v3.3.15: one display state for the car. Right after opening/refreshing the
  // page no EV message has arrived yet: show 'waiting' instead of an empty car.
  scope.evState=function(){
    if (scope.evApi && !scope.evApiStale()) {
      if (!scope.evApi.connected) return null;
      return scope.evApi.usable ? 'ok' : (scope.evApi.waiting ? 'wait' : 'err');
    }
    return scope.view && scope.view.EV_Connected ? 'wait' : null;
  };
  let modeReceivedAt=0;
  // v4.5: heat-pump line under house/EV (topic 'wp_line', from 'Warmtepomp-regel stroomschema'); display only
  scope.wpLine=null;
  let wpReceivedAt=0;
  scope.wpStale=function(){ return !wpReceivedAt || Date.now()-wpReceivedAt>120000; };
  scope.wpCol=function(s){ return {heat:'#c4501a', dhw:'#5a3fd0', df:'#007a5e'}[s] || '#6b7280'; };
  scope.$watch('msg',function pfHandle(m){
    if (!m) return;
    // D2: 'pf_bundle' carries the last message of every source, so a page reload shows everything at once
    if (m.topic==='pf_bundle') { (m.parts||[]).forEach(function(p){ if (p) pfHandle(p); }); return; }
    const t=Date.now();
    if (m.topic==='ev_api_ui') {
      scope.evApi=m.payload||null;
      evApiReceivedAt=t;
      return;
    }
    if (m.topic==='wp_line') {
      scope.wpLine=m.payload||null;
      wpReceivedAt=t;
      return;
    }
    if (m.topic==='battery_mode_ui') {
      scope.modeUi=m.payload||null;
      modeReceivedAt=t;
      scope.modeStale=false;
      return;
    }
    scope.modeStale=!modeReceivedAt || t-modeReceivedAt>30000;
    if (complete(m)) {
      // Normal live snapshot: use ONLY the current engine output.
      lastComplete=angular.copy(m);
      lastCompleteReceivedAt=t;
      scope.view=angular.copy(m);
      scope.view.held=false;
      scope.view.heldSeconds=0;
    } else if(lastComplete && t-lastCompleteReceivedAt <= HOLD_MS) {
      // Very short display-only hold. NOT a valid new physical reading.
      scope.view=angular.copy(lastComplete);
      scope.view.held=true;
      scope.view.heldSeconds=Math.max(0,Math.round((t-lastCompleteReceivedAt)/1000));
      scope.view.displayStatus='LAST_COMPLETE_SNAPSHOT_HELD';
      scope.view.displayDetail='Laatste invoer: '+String(m.displayStatus||'INCOMPLETE');
      // A safety warning must never be inferred from a stale sample.
      scope.view.dischargeDuringEvWarning=false;
    } else {
      // Persistent missing telemetry: display unknowns and NO arrows.
      // Do NOT invent Home or EV=0, or keep presenting stale values as live.
      const x=angular.copy(m);
      fields.forEach(function(k){x[k]=null;});
      flags.forEach(function(k){x[k]=false;});
      x.displayStatus='DATA_INCOMPLETE';
      x.displayDetail='Geen volledige energiebalans; laatste oorzaak: '+String(m.displayStatus||'onbekend');
      x.held=false;
      x.heldSeconds=0;
      x.dischargeDuringEvWarning=false;
      scope.view=x;
    }
  });


        };
        if (!false) s.__init();
        
        return s;
    },
    mounted() {
        const d = this.$data;
        this.d2bind();
        if (false) d.__init();   // this controller looks up its DOM elements when it starts
        // run the old controller's msg handlers only when the DOM exists and the scripts are loaded
        d.__loadScripts([]).then(() => {
            d.__ready = true;
            if (d.__pending) { const m = d.__pending; d.__pending = null; this.$nextTick(() => this.ngDispatch(m)); }
        });
    },
    unmounted() { (this.$data.__d || []).forEach(fn => { try { fn(); } catch (e) { } }); },
    methods: {
        // point the old controller's `scope` at the reactive data; scope.msg / scope.send come from D2
        d2bind() {
            const d = this.$data;
            if (d.__bound) return;
            d.__bound = true;
            const vm = this;
            d.__setScope(new Proxy(d, { get(t, k) { return k === 'msg' ? vm.msg : k === 'send' ? (m => vm.send(m)) : t[k]; } }));
        },
        ngDispatch(m) { this.$data.__w.forEach(fn => { try { fn(m); } catch (e) { console.error('[D2 template]', e); } }); }
    },
    watch: {
        msg: {
            handler(m) {
                this.d2bind();
                if (!m || (m.payload === undefined && m.topic === undefined)) return;
                if (!this.$data.__ready) { this.$data.__pending = m; return; }
                this.$nextTick(() => this.ngDispatch(m));
            },
            immediate: true
        }
    }
};
</script>

<style>
.t-a4c18c979cb968a7 .pf-evlink {
      font-size: 12px;
      font-weight: bold;
      line-height: 14px;
      margin-top: 2px;
      white-space: nowrap;
    }
.t-a4c18c979cb968a7 .pf-mode {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      margin: 2px 8px 14px;
      font-size: 11px;
      line-height: 14px;
      color: #3d4555;
      min-height: 18px;
    }
.t-a4c18c979cb968a7 .pf-mode .pill {
      font-weight: bold;
      color: #fff;
      border-radius: 9px;
      padding: 2px 8px;
      white-space: nowrap;
      background: #7a8395;
    }
.t-a4c18c979cb968a7 .pf-mode .pill.ok, .t-a4c18c979cb968a7 .pf-mode .pill.info {
      background: #1e8e3e;
    }
.t-a4c18c979cb968a7 .pf-mode .pill.pause, .t-a4c18c979cb968a7 .pf-mode .pill.transit {
      background: #c99400;
    }
.t-a4c18c979cb968a7 .pf-mode .pill.warn {
      background: #e07b00;
    }
.t-a4c18c979cb968a7 .pf-mode .pill.error {
      background: #b42318;
    }
.t-a4c18c979cb968a7 .pf-mode .txt {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
.t-a4c18c979cb968a7 .pf-arrows .pf-l {
          stroke-width: 2.2px;
          stroke-dasharray: 6 8;
          animation: pfFlow 1.1s linear infinite;
        }
.t-a4c18c979cb968a7 .pf-arrows .pf-blue {
          stroke: #2196f3;
        }
.t-a4c18c979cb968a7 .pf-arrows .pf-green {
          stroke: #4caf50;
        }
.t-a4c18c979cb968a7 .pf-arrows .pf-purple {
          stroke: #673ab7;
        }

        @keyframes pfFlow {
          to {
            stroke-dashoffset: -14;
          }
        }
</style>
