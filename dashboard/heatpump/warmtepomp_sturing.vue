<!-- Node-RED ui-template node "Warmtepomp sturing" (id d2w_wp_ui) -->
<template>
<div class="t-wp-ui">
<div class="wp" v-if="!d"><span class="dim">Wachten op gegevens van de warmtepomp…</span></div>
<div class="wp" v-if="d">
  <div class="xpban" v-if="d?.xp">
    <div v-if="d?.xp?.text"><b>&#9888; {{ d?.xp?.text }}</b></div>
    <div v-if="d?.xp?.text">Verwarming: vooraf tot 1 °C warmer, tijdens de dure uren mag het tot 1 °C kouder worden. Warm water nooit in die uren.</div>
    <div v-for="(s, $index) in (d?.xp?.skip || [])" :key="$index" class="xpskip">WARM WATER {{ s }} OVERGESLAGEN (extreme prijs): enkel wat nog in de boiler zit. Toch opwarmen: knop "Warm water nu".</div>
  </div>
  <div class="row">
    <button :class="{on:d?.mode=='EMS'}" @click="mode('EMS')">EMS</button>
    <button :class="{on:d?.mode=='ZELFSTANDIG'}" @click="mode('ZELFSTANDIG')">Zelfstandig</button>
    <button :class="{on:d?.mode=='VAKANTIE'}" @click="mode('VAKANTIE')">Vakantie</button>
    <input type="date" v-model="f.until" title="terug op" style="width:118px" v-if="d?.mode!='VAKANTIE'">
    <span v-if="d?.mode=='VAKANTIE'" class="dim">{{ d?.holidayUntil ? 'terug op ' + d?.holidayUntil : 'geen terugkeerdatum' }}</span>
    <span :class="d?.link ? 'good' : 'bad'" style="margin-left:auto">{{ d?.link ? '● verbonden' : '● geen verbinding' }}</span>
  </div>

  <h4>Nu</h4>
  <div class="grid">
    <div><div class="k">Toestand</div><div class="v">{{ stTxt() }}</div></div>
    <div><div class="k">Boiler</div><div class="v">{{ n(d?.tank) }} °C</div></div>
    <div><div class="k">Kamer V1 (Ecodan) / V0 (bureau)</div><div class="v">{{ n(d?.room) }} / {{ d?.heat?.v0==null ? '–' : n(d?.heat?.v0) }} °C</div></div>
    <div><div class="k">Buiten ({{ d?.outSrc }})</div><div class="v">{{ n(d?.out) }} °C <span class="dim" style="font-size:11px" v-if="d?.outSrc=='poort'">Ecodan {{ n(d?.heat?.toutEco) }}</span></div></div>
    <div><div class="k">Aanvoer / retour</div><div class="v">{{ n(d?.flow) }} / {{ n(d?.ret) }}</div></div>
    <div><div class="k">Compressor</div><div class="v">{{ d?.comp=='on' ? (n(d?.hz) + ' Hz') : 'uit' }}<span class="bad" v-if="d?.booster=='on'"> + booster</span></div></div>
  </div>
  <div class="row dim" style="font-size:11px">
    Warm water: {{ d?.block=='on' ? 'geblokkeerd door EMS' : (d?.ftcBlock=='on' ? 'geblokkeerd door FTC-timer' : 'vrij') }} · doel {{ n(d?.dhwSet) }} °C · prijs nu {{ n(d?.price) }} c/kWh
  </div>

  <h4>Warm water</h4>
  <div v-if="d?.run" class="row"><b>Bezig ({{ reason(d?.run?.reason) }}, {{ d?.run?.mode=='eco' ? 'Eco' : 'Normaal' }}) sinds {{ d?.run?.since }}, doel {{ d?.run?.target }} °C<span v-if="d?.run?.cop"> · COP {{ n(d?.run?.cop) }}</span></b>
    <button class="warn" @click="cmd({action:'dhwStop'})">Stop</button></div>
  <table>
    <tr><th>Klaar tegen</th><th>Gepland</th><th>stand</th><th>c/kWh</th><th>oude tijd</th><th>Status</th></tr>
    <tr v-for="(p, $index) in (d?.plans || [])" :key="$index">
      <td>{{ p?.key?.slice(5,10)?.split('-')?.reverse()?.join('/') }} {{ p?.dl }}</td>
      <td>{{ p?.fallback ? 'bij opening' : (p?.start + '–' + p?.end) }}<span v-if="p?.target>45"> · {{ p?.target }} °C<span v-if="p?.legio"> (legionella)</span></span><br v-if="p?.status=='gepland' && p?.tankExp!=null"><small v-if="p?.status=='gepland' && p?.tankExp!=null" style="opacity:.7">boiler bij start ±{{ Math.round(p?.tankExp) }} °C</small></td>
      <td>{{ p?.mode=='eco' ? 'Eco' : 'Normaal' }}</td>
      <td>{{ p?.avg==null ? '–' : p?.avg?.toFixed(1) }}</td><td>{{ p?.baseAvg==null ? '–' : p?.baseAvg?.toFixed(1) }}</td>
      <td>{{ p?.status }}</td>
    </tr>
  </table>
  <div class="row dim" style="font-size:11px" v-if="d?.mode!='EMS'">Planning is enkel actief in modus EMS.</div>
  <div class="row">
    Stand
    <button :class="{on:d?.cfg?.dhwModeSel=='auto'}" @click="cmd({action:'cfg', cfg:{dhwModeSel:'auto'}})">Auto</button>
    <button :class="{on:d?.cfg?.dhwModeSel=='eco'}" @click="cmd({action:'cfg', cfg:{dhwModeSel:'eco'}})">Eco</button>
    <button :class="{on:d?.cfg?.dhwModeSel=='normal'}" @click="cmd({action:'cfg', cfg:{dhwModeSel:'normal'}})">Normaal</button>
    <span v-if="d?.cfg?.dhwModeSel=='auto'">Eco vanaf
      <button @click="cmd({action:'cfg', cfg:{dhwEcoMinOutDelta:-1}})">−</button><b>{{ d?.cfg?.dhwEcoMinOut }} °C</b><button @click="cmd({action:'cfg', cfg:{dhwEcoMinOutDelta:1}})">+</button> buiten</span>
  </div>
  <div class="row">
    <button :class="{on:d?.cfg?.refill?.on}" @click="cmd({action:'cfg', cfg:{refill:{on:!d.cfg.refill.on}}})">Meteen terug opwarmen onder</button>
    <button @click="cmd({action:'cfg', cfg:{refill:{belowDelta:-1}}})">−</button><b>{{ d?.cfg?.refill?.below }} °C</b><button @click="cmd({action:'cfg', cfg:{refill:{belowDelta:1}}})">+</button>
    <span class="dim" v-if="d?.cfg?.refill?.on">AAN tot {{ d?.cfg?.refill?.until }}, daarna vanzelf uit</span>
    <span class="dim" v-if="!d?.cfg?.refill?.on">bv. bij gasten; staat {{ d?.cfg?.refill?.hours }} u aan</span>
  </div>
  <div class="row">
    <button :class="{on:d?.cfg?.dhwCopPlan}" @click="cmd({action:'cfg', cfg:{dhwCopPlan:!d.cfg.dhwCopPlan}})">Moment kiezen op prijs én COP</button>
    <span class="dim">opwarmen ±{{ d?.rate }} °C/u (Normaal) · ±{{ d?.rateEco }} °C/u (Eco)</span>
  </div>
  <div class="dim" style="font-size:11px">Auto: geplande beurten in Eco (trager, lagere aanvoer) zolang het buiten minstens zo warm is; "Warm water nu" en legionella (55 °C) in Normaal.</div>
  <table v-if="d?.dhwRuns && d?.dhwRuns?.length" style="margin-top:4px">
    <tr><th>Laatste beurten</th><th>stand</th><th>min</th><th>kWh</th><th>COP</th><th>buiten</th></tr>
    <tr v-for="(x, $index) in (d?.dhwRuns || [])" :key="$index"><td>{{ x?.t }}</td><td>{{ x?.mode=='eco' ? 'Eco' : 'Normaal' }}</td><td>{{ x?.min }}</td><td>{{ n(x?.kwh) }}</td><td>{{ n(x?.cop) }}</td><td>{{ x?.tout==null ? '–' : x?.tout + ' °C' }}</td></tr>
  </table>
  <div class="row bad" style="font-size:11px" v-if="d?.wait">{{ d?.wait }}</div>

  <h4>Verwarming</h4>
  <div class="row">
    <button :class="{on:d?.cfg?.heatEms}" @click="cmd({action:'cfg', cfg:{heatEms:!d.cfg.heatEms}})">Aanvoer door EMS</button>
    <button :class="{on:d?.cfg?.dayPlan}" @click="cmd({action:'cfg', cfg:{dayPlan:!d.cfg.dayPlan}})">Dagplanning (prijs × COP × warmtevraag)</button>
    <span class="dim">Ecodan-modus: {{ hmTxt(d?.heat?.mode) }}</span>
  </div>
  <div class="row bad" v-if="d?.heat?.why"><b>Verwarming uit: {{ d?.heat?.why }}</b></div>
  <div class="row" v-if="d?.heat?.active && d?.heat?.sent!=null && !d?.heat?.why">
    Aanvoerdoel <b>{{ n(d?.heat?.sent) }} °C</b>
    <span class="dim" v-if="d?.heat?.plan">= dagplan: {{ actTxt(d?.heat?.act) }}<span v-if="d?.heat?.ac?.soft"> · zachte start (max. 3 °C boven de aanvoer)</span></span>
    <span class="dim" v-if="!d?.heat?.plan">= stooklijn {{ n(d?.heat?.curve) }} · kamer {{ sg(d?.heat?.p + d?.heat?.i) }}<span v-if="d?.heat?.ac?.soft"> · zachte start</span></span>
  </div>
  <div class="row dim" style="font-size:11px">
    Kamerdoel {{ n(d?.heat?.tset) }} °C<span v-if="d?.heat?.band"> · toegelaten nu {{ n(d?.heat?.band?.lo) }}–{{ n(d?.heat?.band?.hi) }} °C<span v-if="d?.heat?.band?.office"> (bureau-uren)</span></span><span v-if="d?.roomOverride"> · manueel tot {{ d?.roomOverride?.until }}</span>
  </div>
  <div class="row dim" v-if="!d?.heat?.active && d?.cfg?.heatEms">Actief zodra modus EMS en verbinding OK.</div>
  <div class="cop" v-if="d?.heat?.plan">
    <div class="ctitle">Dagplan komende 24 u
      <span class="lg"><i style="background:#f8c4a4"></i>laag (FTC schakelt zelf) <i style="background:#f47230"></i>minimum vermogen <i style="background:#a8420f"></i>meer warmte <i style="background:#6a4ce2"></i>warm water <i style="background:#37474f;height:3px;vertical-align:2px"></i>bureau-uren</span></div>
    <svg viewBox="0 0 300 66">
      <line class="ax" x1="20" y1="42" x2="300" y2="42"></line>
      <text x="0" :y="(pT(pRange()?.[1]) + 3)">{{ n(pRange()?.[1]) }}</text><text x="0" :y="(pT(pRange()?.[0]) + 3)">{{ n(pRange()?.[0]) }}</text>
      <polyline class="ln" stroke="#ec4647" :points="(pLine())"></polyline>
      <g v-for="(x, $index) in (d?.heat?.plan?.strip || [])" :key="$index">
        <rect :x="(cx($index) + 0.5)" y="44" width="4.8" height="11" rx="1" :fill="(dhwAt($index) ? '#6a4ce2' : actCol(x?.[1]))"></rect>
        <rect v-if="x?.[4]" :x="(cx($index))" y="56.5" width="5.8" height="2" fill="#37474f"></rect>
        <rect class="hit" :x="(cx($index))" y="0" width="5.8" height="60"><title>{{ x?.[0] }}: {{ dhwAt($index) ? dhwTxt($index) + ' · ' : '' }}{{ actTxt(x?.[1]) }} · kamer ±{{ n(x?.[2]) }} °C · {{ n(x?.[3]) }} kWh</title></rect>
        <text v-if="$index % 6 === 0" :x="(cx($index))" y="66">{{ x?.[0] }}</text>
      </g>
    </svg>
    <div class="dim" style="font-size:11px">Rode lijn: verwachte kamertemperatuur (Ecodan-sensor). Verwarmen {{ d?.heat?.plan?.blocks?.length ? d?.heat?.plan?.blocks?.join(', ') : 'niet nodig' }}
      (~ laag, + meer warmte) · ±{{ n(d?.heat?.plan?.kwh) }} kWh stroom · € {{ d?.heat?.plan?.cost?.toFixed(2) }}
      (stooklijn zonder prijsplanning: € {{ d?.heat?.plan?.costB?.toFixed(2) }}; start- en pendelverliezen inbegrepen).</div>
  </div>
  <div class="set">
    <div class="lb">Bureau (V0) <button class="sw" :class="{on:d?.heat?.office?.on}" @click="cmd({action:'cfg', cfg:{office:{on:!d.heat.office.on}}})">{{ d?.heat?.office?.on ? 'aan' : 'uit' }}</button>
      <small>volgens bureauschema (onder Dag / nacht) · nu {{ d?.heat?.v0==null ? '–' : n(d?.heat?.v0) + ' °C' }}<span v-if="d?.heat?.learn?.v0Off!=null"> · {{ n(-d?.heat?.learn?.v0Off) }} °C {{ d?.heat?.learn?.v0Off < 0 ? 'kouder' : 'warmer' }} dan Ecodan</span></small></div>
    <div class="stp"><b>{{ officeToday() }}</b></div>
    <div class="lb">Mag zakken overdag</div>
    <div class="stp"><button @click="cmd({action:'cfg', cfg:{dayDipDelta:-0.1}})">−</button><b>−{{ n(d?.cfg?.dayDipK) }} °C</b><button @click="cmd({action:'cfg', cfg:{dayDipDelta:0.1}})">+</button></div>
    <div class="lb">Mag zakken 's nachts</div>
    <div class="stp"><button @click="cmd({action:'cfg', cfg:{nightDipDelta:-0.5}})">−</button><b>−{{ n(d?.heat?.nightDipK) }} °C</b><button @click="cmd({action:'cfg', cfg:{nightDipDelta:0.5}})">+</button></div>
    <div class="lb">Mag stijgen boven doel<small>om goedkope uren te benutten</small></div>
    <div class="stp"><button @click="cmd({action:'cfg', cfg:{bandUpDelta:-0.1}})">−</button><b>+{{ n(d?.cfg?.bandUpK) }} °C</b><button @click="cmd({action:'cfg', cfg:{bandUpDelta:0.1}})">+</button></div>
    <div class="lb">Stooklijn<small>{{ d?.cfg?.dayPlan ? 'enkel zonder dagplanning of bij manuele kamertemp.' : 'bij 0 °C buiten: ' + n(d?.heat?.flow0) + ' °C aanvoer' }}</small></div>
    <div class="stp"><button @click="cmd({action:'cfg', cfg:{curveDelta:-0.5}})">−</button><b>{{ sg(d?.cfg?.curveOffset) }} °C</b><button @click="cmd({action:'cfg', cfg:{curveDelta:0.5}})">+</button></div>
    <div class="lb" v-if="!d?.cfg?.dayPlan">Minder compressorstarts<small v-if="d?.cfg?.antiCycle">{{ d?.heat?.ac?.floor!=null ? 'aanvoer min. ' + n(d?.heat?.ac?.floor) + ' °C (blijft draaien)' : d?.heat?.ac?.starts3h + ' starts laatste 3 u' }}</small></div>
    <div class="stp" v-if="!d?.cfg?.dayPlan"><button class="sw" style="width:auto" :class="{on:d?.cfg?.antiCycle}" @click="cmd({action:'cfg', cfg:{antiCycle:!d.cfg.antiCycle}})">{{ d?.cfg?.antiCycle ? 'aan' : 'uit' }}</button></div>
    <div class="lb">Zachte opwarming<small>{{ d?.cfg?.softWarm ? (d?.heat?.soft=='rem' ? 'compressor ' + d?.heat?.hz + ' Hz: aanvoer even onder het water (remt af)' : d?.heat?.soft=='ramp' ? 'aanvoer stijgt geleidelijk (max. 1 °C per 2,5 min)' : 'compressor zo laag mogelijk, betere COP') : 'uit: de FTC mag tot 110 Hz' }}</small></div>
    <div class="stp"><button class="sw" style="width:auto" :class="{on:d?.cfg?.softWarm}" @click="cmd({action:'cfg', cfg:{softWarm:!d.cfg.softWarm}})">{{ d?.cfg?.softWarm ? 'aan' : 'uit' }}</button></div>
    <div class="lb">Haard: verwarming uit<small>haard {{ d?.heat?.haardOn ? 'brandt (ventilator ' + d?.heat?.haardV + ')' : 'uit' }}</small></div>
    <div class="stp"><button class="sw" style="width:auto" :class="{on:d?.cfg?.haardBlock}" @click="cmd({action:'cfg', cfg:{haardBlock:!d.cfg.haardBlock}})">{{ d?.cfg?.haardBlock ? 'aan' : 'uit' }}</button></div>
  </div>
  <div class="row dim" style="font-size:11px" v-if="d?.heat?.starts24!=null">{{ d?.heat?.starts24 }} compressorstarts per 24 u</div>

  <h4>Warmtevraag (leert uit de eigen meting)</h4>
  <table class="need" v-if="d?.heat?.need">
    <tr><th></th><th>buiten</th><th>warmte</th><th>stroom</th></tr>
    <tr><td>Vandaag</td><td>{{ n(d?.heat?.need?.today?.tout) }} °C</td><td><b>{{ d?.heat?.need?.today?.heat }}</b> kWh</td><td>±{{ d?.heat?.need?.today?.elec }} kWh</td></tr>
    <tr><td>Morgen</td><td>{{ n(d?.heat?.need?.tomorrow?.tout) }} °C</td><td><b>{{ d?.heat?.need?.tomorrow?.heat }}</b> kWh</td><td>±{{ d?.heat?.need?.tomorrow?.elec }} kWh</td></tr>
    <tr v-for="(x, $index) in (d?.heat?.need?.similar || [])" :key="$index" class="dim"><td>{{ x?.d }} (gelijkaardig)</td><td>{{ n(x?.tout) }} °C</td><td>{{ ngNum(x?.heat, 0) }} kWh</td><td>{{ ngNum(x?.elec, 0) }} kWh</td></tr>
  </table>
  <div class="dim" style="font-size:11px" v-if="!d?.heat?.need?.similar?.length">Gelijkaardige dagen (±2 °C buiten): nog geen — de daggeschiedenis begint vannacht.</div>
  <table v-if="d?.heat?.need?.hist?.length" style="margin-top:4px">
    <tr><th>Dag</th><th>buiten</th><th>binnen</th><th>warmte</th><th>voorsp.</th><th>stroom</th></tr>
    <tr v-for="(x, $index) in (d?.heat?.need?.hist || [])" :key="$index"><td>{{ x?.d }}<span class="dim" v-if="x?.haard"> haard</span></td><td>{{ n(x?.tout) }}</td><td>{{ n(x?.tin) }}</td><td>{{ ngNum(x?.heat, 0) }}</td><td>{{ x?.pred==null ? '–' : x?.pred }}</td><td>{{ ngNum(x?.elec, 0) }}</td></tr>
  </table>
  <div class="dim" style="font-size:11px" v-if="d?.heat?.learn">
    Geleerd: warmteverlies {{ d?.heat?.learn?.ua }} W/°C<span v-if="d?.heat?.need?.regr"> (regressie {{ d?.heat?.need?.regr?.n }} dagen: {{ d?.heat?.need?.regr?.uaW }})</span> · warmtebuffer {{ n(d?.heat?.learn?.houseC) }} kWh/°C ·
    radiatoren {{ d?.heat?.learn?.radC }} · COP-factor {{ d?.heat?.learn?.eta }} · min. vermogen {{ n(d?.heat?.learn?.qMin) }} kW bij {{ d?.heat?.learn?.minHz }} Hz ·
    weersvoorspelling {{ fcTxt() }} t.o.v. de poortsensor. Warmte = Ecodan-teller zonder warm water; dagen met de haard tellen niet mee voor het warmteverlies.
  </div>

  <h4>Dag / nacht</h4>
  <div class="row">
    <button :class="{on:d?.cfg?.schedOn}" @click="cmd({action:'cfg', cfg:{sched:{on:!d.cfg.schedOn}}})">Weekschema</button>
    <span class="dim" style="font-size:11px">De dagplanning warmt tijdig op voor de dagtijd en laat 's nachts zakken waar dat goedkoper is.</span>
  </div>
  <table v-if="f?.sched">
    <tr><th>Dag</th><th>dag °C</th><th>vanaf</th><th>nacht °C</th><th>vanaf</th></tr>
    <tr v-for="(i, $index) in ([1,2,3,4,5,6,0] || [])" :key="$index">
      <td>{{ dayNames?.[i] }}</td>
      <td><input type="number" step="0.5" min="10" max="25" v-model="f.sched[i].d" style="width:46px"></td>
      <td><input type="text" v-model="f.sched[i].df" maxlength="5" style="width:44px"></td>
      <td><input type="number" step="0.5" min="10" max="25" v-model="f.sched[i].n" style="width:46px"></td>
      <td><input type="text" v-model="f.sched[i].nf" maxlength="5" style="width:44px"></td>
    </tr>
  </table>
  <div class="row">
    <button @click="saveSched()">Schema bewaren</button>
    <button @click="copyWeekdays()">Ma → di-vr</button>
    <button @click="loadSched()">Herladen</button>
  </div>

  <!-- v4.6.2: office (V0) schedule per weekday; the day plan keeps V0 at the aim (min. 0.5 °C lower) -->
  <h4>Bureau (V0)</h4>
  <table v-if="f?.office">
    <tr><th>Dag</th><th></th><th>bureau °C</th><th>van</th><th>tot</th></tr>
    <tr v-for="(i, $index) in ([1,2,3,4,5,6,0] || [])" :key="$index" :class="{dim: !f?.office?.[i]?.on}">
      <td>{{ dayNames?.[i] }}</td>
      <td><input type="checkbox" v-model="f.office[i].on"></td>
      <td><input type="number" step="0.5" min="15" max="24" v-model="f.office[i].aim" :disabled="!f?.office?.[i]?.on" style="width:46px"></td>
      <td><input type="text" v-model="f.office[i].from" maxlength="5" :disabled="!f?.office?.[i]?.on" style="width:44px"></td>
      <td><input type="text" v-model="f.office[i].to" maxlength="5" :disabled="!f?.office?.[i]?.on" style="width:44px"></td>
    </tr>
  </table>
  <div class="dim" style="font-size:11px">Doel voor het bureau; de dagplanning houdt V0 minstens 0,5 °C onder dat doel. Vinkje uit = geen bureau die dag.</div>
  <div class="row">
    <button @click="saveOffice()">Bureauschema bewaren</button>
    <button @click="copyOfficeWeekdays()">Ma → di-vr</button>
    <button @click="loadOffice()">Herladen</button>
  </div>

  <h4>Manueel</h4>
  <div class="row">Warm water nu tot
    <select v-model="f.dhw"><option v-for="t in [45,50,55,60]" :key="t" :value="t">{{ t }} °C</option></select>
    <button @click="cmd({action:'dhwNow', target:f.dhw})">Start</button>
  </div>
  <div class="row">Kamer
    <button @click="f.room=f.room-0.5">−</button><b>{{ f?.room?.toFixed(1) }} °C</b><button @click="f.room=f.room+0.5">+</button>
    <select v-model="f.hours"><option v-for="h in hourOpts" :key="h.v" :value="h.v">{{ h.v === 0 && d?.cfg?.schedOn ? 'tot volgende schakeling' : h.l }}</option></select>
    <button @click="cmd({action:'room', temp:f.room, hours:f.hours})">Toepassen</button>
    <button v-if="d?.roomOverride" @click="cmd({action:'roomReset'})">{{ d?.sched && d?.sched?.on ? 'Terug naar standaard schema' : 'Terug naar ' + n(d?.roomBase) + ' °C' }}</button>
  </div>
  <div class="row dim" style="font-size:11px" v-if="d?.roomOverride">Tijdelijk {{ d?.roomOverride?.temp }} °C tot {{ d?.roomOverride?.until }}</div>

  <h4>Rendement (COP)</h4>
  <div class="cop" v-if="d?.cop">
    <div class="grid">
      <div><div class="k">laatste uur</div><div class="v">{{ d?.cop?.now==null?'–':n(d?.cop?.now) }}</div></div>
      <div><div class="k">vandaag</div><div class="v">{{ d?.cop?.today==null?'–':n(d?.cop?.today) }}</div></div>
      <div><div class="k">vandaag stroom → warmte</div><div class="v" style="font-size:13px">{{ n(d?.cop?.inToday) }} → {{ n(d?.cop?.outToday) }} kWh</div></div>
    </div>
    <div class="ctitle">COP per half uur</div>
    <svg viewBox="0 0 300 70">
      <line class="ax" x1="20" y1="60" x2="300" y2="60"></line>
      <line class="ax" x1="20" y1="36" x2="300" y2="36" stroke-dasharray="2,3"></line>
      <line class="ax" x1="20" y1="12" x2="300" y2="12" stroke-dasharray="2,3"></line>
      <text x="0" y="63">0</text><text x="0" y="39">2</text><text x="0" y="15">4</text>
      <g v-for="(b, $index) in (d?.cop?.hist || [])" :key="$index">
        <rect v-if="b?.cop!=null" class="bar" :x="(cx($index) + 0.5)" :y="(60 - copH(b?.cop))" width="4.8" :height="(copH(b?.cop))" rx="1"></rect>
        <rect class="hit" :x="(cx($index))" y="0" width="5.8" height="70"><title>{{ b?.t }}: COP {{ b?.cop==null?'–':n(b?.cop) }} ({{ n(b?.in) }} → {{ n(b?.out) }} kWh)</title></rect>
      </g>
    </svg>
    <div class="ctitle">Aanvoer en retour (°C)
      <span class="lg"><i style="background:#ec4647"></i>aanvoer <i style="background:#1b64be"></i>retour</span></div>
    <svg viewBox="0 0 300 70">
      <line class="ax" x1="20" y1="60" x2="300" y2="60"></line>
      <line class="ax" v-for="(g, $index) in (tGrid() || [])" :key="$index" x1="20" :y1="(tY(g))" x2="300" :y2="(tY(g))" stroke-dasharray="2,3"></line>
      <text v-for="(g, $index) in (tGrid() || [])" :key="$index" x="0" :y="(tY(g) + 3)">{{ g }}</text>
      <polyline class="ln" stroke="#ec4647" :points="(tLine('f'))"></polyline>
      <polyline class="ln" stroke="#1b64be" :points="(tLine('r'))"></polyline>
      <rect class="hit" v-for="(b, $index) in (d?.cop?.hist || [])" :key="$index" :x="(cx($index))" y="0" width="5.8" height="70">
        <title>{{ b?.t }}: aanvoer {{ b?.f==null?'–':n(b?.f) }} °C · retour {{ b?.r==null?'–':n(b?.r) }} °C</title></rect>
    </svg>
    <div class="ctitle">Wat draaide er (minuten per half uur)
      <span class="lg"><i style="background:#f47230"></i>verwarmen <i style="background:#6a4ce2"></i>warm water <i style="background:#00b894"></i>ontdooien <i style="background:#d9d9d9"></i>stilstand</span></div>
    <svg viewBox="0 0 300 52">
      <g v-for="(b, $index) in (d?.cop?.hist || [])" :key="$index">
        <rect v-for="(s, si) in (stack(b) || [])" :key="si" :x="(cx($index) + 0.5)" :y="(s?.y)" width="4.8" :height="(s?.h)" :fill="(s?.c)"></rect>
        <rect class="hit" :x="(cx($index))" y="0" width="5.8" height="52">
          <title>{{ b?.t }}: verwarmen {{ b?.heat }} min · warm water {{ b?.dhw }} min · ontdooien {{ b?.df }} min · stilstand {{ b?.idle }} min</title></rect>
        <text v-if="$index % 6 === 0" :x="(cx($index))" y="50">{{ b?.t }}</text>
      </g>
    </svg>
    <div class="dim" style="font-size:11px">Laatste 24 u. COP = warmte ÷ stroom volgens de tellers van de Ecodan (stappen van 0,1 kWh, schatting van de FTC);
      half uren met minder dan 0,3 kWh stroom blijven leeg. Wijs een staafje aan voor de waarden.</div>
  </div>

  <h4>Besparing warm water (prijsverschuiving)</h4>
  <table>
    <tr><th>Periode</th><th>kWh</th><th>kost €</th><th>besparing €</th></tr>
    <tr v-for="(p, $index) in (d?.periods || [])" :key="$index"><td>{{ p?.label }}</td><td>{{ p?.kwh==null?'–':p?.kwh?.toFixed(1) }}</td><td>{{ p?.cost?.toFixed(2) }}</td>
      <td :class="p?.saving<0?'bad':'good'">{{ p?.saving?.toFixed(2) }}</td></tr>
  </table>
  <div class="dim" style="font-size:11px">Warm water vergeleken met dezelfde warmte op de oude manier: stand Normaal (gemeten COP ±1,45) op de oude FTC-tijden (03:00 / 13:00). Schatting.
    Het verschuiven van de verwarming is (nog) niet meetbaar en zit hier niet in. Dit bedrag staat ook in Financieel als "Besparing verschuiving warmtepomp".</div>

  <h4>Instellingen</h4>
  <div class="row">
    <button :class="{on:d?.cfg?.pvBoost}" @click="cmd({action:'cfg', cfg:{pvBoost:!d.cfg.pvBoost}})">PV-overschot tot 55 °C</button>
    <button :class="{on:d?.cfg?.legionella}" @click="cmd({action:'cfg', cfg:{legionella:!d.cfg.legionella}})">Legionella wekelijks</button>
    <span class="dim">opwarmen ±{{ d?.rate }} °C/u</span>
  </div>
  <div v-if="d?.legio" style="font-size:12px;margin:2px 0 6px">
    <b>Legionella</b> <span class="dim">({{ d?.legio?.target }} °C, daarna {{ d?.legio?.holdMin }} min ≥ {{ d?.legio?.holdT }} °C, enkel compressor):</span>
    <span v-if="d?.legio?.hold" class="good">bezig: {{ d?.legio?.hold?.max }} °C sinds {{ d?.legio?.hold?.since }}, nog {{ d?.legio?.hold?.left }} min</span>
    <span v-if="!d?.legio?.hold && d?.legio?.last" :class="d?.legio?.warn ? 'bad' : ''">laatst gelukt {{ d?.legio?.last?.d }} ({{ d?.legio?.ago }} d geleden, {{ d?.legio?.last?.max }} °C)</span>
    <span v-if="!d?.legio?.hold && !d?.legio?.last" :class="d?.legio?.warn ? 'bad' : 'dim'">nog niet gelukt sinds de update ({{ d?.legio?.ago }} d)</span>
    <span v-if="d?.legio?.on && !d?.legio?.hold"> · volgende: {{ d?.legio?.next }}</span>
    <div v-if="d?.legio?.fail" class="bad">laatste poging {{ d?.legio?.fail?.d }}: max {{ d?.legio?.fail?.max }} °C ({{ d?.legio?.fail?.why }})</div>
    <div v-if="d?.legio?.warn" class="bad">Al {{ d?.legio?.ago }} dagen geen geslaagde legionellabeurt.</div>
  </div>

  <!-- v13: Logboek + download -> page Instellingen (card Logboek) -->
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


    scope.f = { dhw: 45, room: 20, hours: 0, until: null, roomInit: false };
    scope.hourOpts = [{ v: 0, l: 'blijvend' }, { v: 1, l: '1 uur' }, { v: 2, l: '2 uur' }, { v: 3, l: '3 uur' }, { v: 4, l: '4 uur' }];
    scope.n = function (x) { return (x === null || x === undefined || isNaN(x)) ? '–' : (Math.round(x * 10) / 10).toString().replace('.', ','); };
    scope.reason = function (r) { return { plan: 'gepland', pv: 'PV-overschot', manual: 'manueel', legio: 'legionella', refill: 'terug opwarmen' }[r] || r; };
    scope.stTxt = function () {
        var d = scope.d; if (!d) return '';
        if (d.defrost === 'on') return 'Ontdooien';
        // the FTC reports stand-by as soon as its flow target is reached, while the compressor still runs a while
        if ((d.st === 'idle' || d.st === 'frost') && d.comp === 'on' && d.hz > 0) return 'Verwarmen (FTC: stand-by)';
        return { dhw: 'Warm water', legionella: 'Legionella', heating: 'Verwarmen', idle: 'Stand-by', frost: 'Stand-by', cooling: 'Koelen' }[d.st] || (d.st || '–');
    };
    scope.cmd = function (p) { scope.send({ topic: 'cmd', payload: p }); };
    // ---- COP / temperature / state charts: 48 half hours over x 20..298 ----
    scope.cx = function (i) { return 20 + i * 5.8; };
    scope.copH = function (c) { return Math.max(0.5, Math.min(4.6, c)) * 12; };   // 12 px per COP unit (0..60)
    scope.tRange = function () {
        var lo = 100, hi = -100, h = (scope.d && scope.d.cop && scope.d.cop.hist) || [];
        h.forEach(function (b) { [b.f, b.r].forEach(function (x) { if (x != null) { lo = Math.min(lo, x); hi = Math.max(hi, x); } }); });
        if (lo > hi) { lo = 20; hi = 50; }
        lo = Math.floor((lo - 1) / 5) * 5; hi = Math.ceil((hi + 1) / 5) * 5; if (hi - lo < 10) hi = lo + 10;
        return [lo, hi];
    };
    scope.tY = function (t) { var r = scope.tRange(); return 60 - (t - r[0]) / (r[1] - r[0]) * 54; };
    scope.tGrid = function () {
        var r = scope.tRange(), step = (r[1] - r[0]) > 20 ? 10 : 5, g = [];
        for (var t = r[0] + step; t <= r[1]; t += step) g.push(t);
        if (!scope._tg || scope._tg.join() !== g.join()) scope._tg = g;   // stable array for ng-repeat
        return scope._tg;
    };
    scope.tLine = function (k) {
        var h = (scope.d && scope.d.cop && scope.d.cop.hist) || [], pts = [];
        h.forEach(function (b, i) { if (b[k] != null) pts.push((scope.cx(i) + 2.9).toFixed(1) + ',' + scope.tY(b[k]).toFixed(1)); });
        return pts.join(' ');
    };
    scope._stk = {};
    scope.stack = function (b) {
        // stacked minutes (max 30) from the bottom (y 40) upwards; cached per bucket to keep ng-repeat stable
        var key = b.t + '|' + b.heat + '|' + b.dhw + '|' + b.df + '|' + b.idle;
        if (scope._stk[b.t] && scope._stk[b.t].key === key) return scope._stk[b.t].s;
        var y = 40, s = [], k = 38 / 30;
        [['heat', '#f47230'], ['dhw', '#6a4ce2'], ['df', '#00b894'], ['idle', '#d9d9d9']].forEach(function (p) {
            var m = Math.min(30, b[p[0]] || 0); if (m <= 0) return;
            var h = m * k; y -= h; s.push({ y: y, h: Math.max(0.5, h - 0.4), c: p[1] });
        });
        scope._stk[b.t] = { key: key, s: s };
        return s;
    };
    scope.sg = function (x) { if (x === null || x === undefined || isNaN(x)) return '–'; var r = Math.round(x * 10) / 10; return (r > 0 ? '+' : '') + r.toString().replace('.', ','); };
    scope.dayNames = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
    scope.phaseTxt = function (p) { return { dag: 'dag', nacht: 'nacht', opwarmen: 'opwarmen naar dag' }[p] || p; };
    scope.loadSched = function () { if (scope.d && scope.d.sched) scope.f.sched = angular.copy(scope.d.sched.days); };
    scope.copyWeekdays = function () { if (!scope.f.sched) return; for (var i = 2; i <= 5; i++) scope.f.sched[i] = angular.copy(scope.f.sched[1]); };
    scope.saveSched = function () {
        if (!scope.f.sched) return;
        var days = scope.f.sched.map(function (x) { return { d: parseFloat(x.d), n: parseFloat(x.n), df: String(x.df).trim(), nf: String(x.nf).trim() }; });
        scope.cmd({ action: 'cfg', cfg: { sched: { days: days } } });
    };
    // ---- v4.6.2 office schedule ----
    scope.loadOffice = function () { if (scope.d && scope.d.heat && scope.d.heat.office && scope.d.heat.office.week) scope.f.office = angular.copy(scope.d.heat.office.week); };
    scope.copyOfficeWeekdays = function () { if (!scope.f.office) return; for (var i = 2; i <= 5; i++) scope.f.office[i] = angular.copy(scope.f.office[1]); };
    scope.saveOffice = function () {
        if (!scope.f.office) return;
        var week = scope.f.office.map(function (x) { return { on: !!x.on, aim: parseFloat(x.aim), from: String(x.from).trim(), to: String(x.to).trim() }; });
        scope.cmd({ action: 'cfg', cfg: { office: { week: week } } });
    };
    scope.officeToday = function () {
        var o = scope.d && scope.d.heat && scope.d.heat.office;
        if (!o || !o.week) return '–';
        var w = o.week[new Date().getDay()];
        if (!o.on) return 'uit';
        return w && w.on ? scope.n(w.aim) + ' °C ' + w.from + '–' + w.to : 'vandaag geen';
    };
    // ---- day plan strip ----
    scope.actCol = function (a) { return ['#e6e6e6', '#f8c4a4', '#f47230', '#a8420f'][a] || '#e6e6e6'; };   // v16: colours of the "toestand" chart
    // v16: planned hot-water runs on the strip (cells = half hours from floor(plan.ts) on)
    scope.dhwMap = function () {
        var d = scope.d, pl = d && d.heat && d.heat.plan, strip = (pl && pl.strip) || [];
        var plans = (d && d.plans) || [];
        var key = (pl && pl.ts) + '|' + strip.length + '|' + JSON.stringify(plans) + '|' + (d && d.run ? d.run.reason : '');
        if (scope._dhw && scope._dhw.k === key) return scope._dhw.v;
        var v = strip.map(function () { return null; });
        var SL = 1800000, DAY = 86400000;
        var t0 = pl && pl.ts ? Math.floor(pl.ts / SL) * SL : null;
        var hmTs = function (base, s) {
            var p = String(s || '').split(':'); if (p.length < 2) return null;
            var x = new Date(base); x.setHours(Number(p[0]), Number(p[1]), 0, 0); return x.getTime();
        };
        if (t0 !== null) {
            plans.forEach(function (p) {
                if (!p || p.status !== 'gepland' || !p.key || !p.start || !p.end || !p.dl) return;
                var k = String(p.key).slice(0, 10).split('-');
                if (k.length !== 3) return;
                var dl = hmTs(new Date(Number(k[0]), Number(k[1]) - 1, Number(k[2])).getTime(), p.dl);
                if (dl === null) return;
                var s = hmTs(dl, p.start), e = hmTs(dl, p.end);
                if (s === null || e === null) return;
                if (s > dl) s -= DAY;
                if (e > dl) e -= DAY;
                if (e <= s) e += DAY;
                var txt = 'warm water ' + p.start + '–' + p.end + (p.legio ? ' (legionella)' : '');
                for (var i = 0; i < v.length; i++) {
                    var cs = t0 + i * SL;
                    if (cs < e && cs + SL > s) v[i] = txt;
                }
            });
            if (d.run && v.length && !v[0]) v[0] = 'warm water bezig';
        }
        scope._dhw = { k: key, v: v };
        return v;
    };
    scope.dhwAt = function (i) { return !!scope.dhwMap()[i]; };
    scope.dhwTxt = function (i) { return scope.dhwMap()[i] || ''; };
    scope.actTxt = function (a) { return ['uit', 'laag (FTC schakelt zelf)', 'minimum vermogen', 'meer warmte'][a] || '–'; };
    scope.pRange = function () {
        var s = (scope.d && scope.d.heat.plan && scope.d.heat.plan.strip) || [], lo = 99, hi = -99;
        s.forEach(function (x) { lo = Math.min(lo, x[2]); hi = Math.max(hi, x[2]); });
        if (lo > hi) { lo = 19; hi = 21; }
        lo = Math.floor(lo * 2 - 0.5) / 2; hi = Math.ceil(hi * 2 + 0.5) / 2;
        if (!scope._pr || scope._pr[0] !== lo || scope._pr[1] !== hi) scope._pr = [lo, hi];
        return scope._pr;
    };
    scope.pT = function (t) { var r = scope.pRange(); return 40 - (t - r[0]) / (r[1] - r[0]) * 36; };
    scope.pLine = function () {
        var s = (scope.d && scope.d.heat.plan && scope.d.heat.plan.strip) || [];
        return s.map(function (x, i) { return (scope.cx(i) + 2.9).toFixed(1) + ',' + scope.pT(x[2]).toFixed(1); }).join(' ');
    };
    scope.fcTxt = function () {
        var b = scope.d && scope.d.heat.learn && scope.d.heat.learn.fcBias; if (!b) return '–';
        var m = (b[0] + b[1] + b[2] + b[3]) / 4;
        return (Math.abs(m) < 0.1 ? 'klopt' : (m > 0 ? scope.n(m) + ' °C te koud' : scope.n(-m) + ' °C te warm')) + ' (nacht/ochtend/middag/avond ' + b.map(scope.sg).join(' / ') + ')';
    };
    scope.hmTxt = function (m) { return { room: 'kamer (FTC regelt)', flow: 'aanvoer (EMS regelt)', curve: 'stooklijn (FTC)' }[m] || (m || '–'); };
    scope.mode = function (m) {
        var p = { action: 'mode', mode: m };
        if (m === 'VAKANTIE' && scope.f.until) {
            var u = scope.f.until; p.until = (u instanceof Date) ? (u.getFullYear() + '-' + ('0' + (u.getMonth() + 1)).slice(-2) + '-' + ('0' + u.getDate()).slice(-2)) : String(u);
        }
        scope.cmd(p);
    };
    scope.$watch('msg', function (m) {
        if (!m || m.topic !== 'wp' || !m.payload) return;
        scope.d = m.payload;
        if (!scope.f.sched && m.payload.sched) scope.f.sched = angular.copy(m.payload.sched.days);
        if (!scope.f.office && m.payload.heat && m.payload.heat.office && m.payload.heat.office.week) scope.f.office = angular.copy(m.payload.heat.office.week);
        if (!scope.f.roomInit && m.payload.roomSet != null) { scope.f.room = (m.payload.roomOverride ? m.payload.roomOverride.temp : m.payload.roomBase) || m.payload.roomSet || 20; scope.f.roomInit = true; }
    });


        };
        if (!false) s.__init();
        ["d"].forEach(k => { if (!(k in s)) s[k] = null; });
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
.t-wp-ui .wp {font-size:12px;line-height:1.35;width:100%}
.t-wp-ui .wp h4 {margin:9px 0 5px;padding-top:7px;border-top:1px solid #eee;font-size:13px;font-weight:bold;color:#0094CE}
.t-wp-ui .wp .cop svg {width:100%;height:auto;display:block}
.t-wp-ui .wp .cop .bar {fill:#257de0}
.t-wp-ui .wp .cop .hit {fill:transparent}
.t-wp-ui .wp .cop .hit:hover {fill:rgba(128,128,128,.12)}
.t-wp-ui .wp .cop .ln {fill:none;stroke-width:1.5;stroke-linejoin:round}
.t-wp-ui .wp .cop .ctitle {font-size:11px;opacity:.8;margin:8px 0 2px}
.t-wp-ui .wp .cop .lg {margin-left:6px;opacity:.9}
.t-wp-ui .wp .cop .lg i {display:inline-block;width:9px;height:9px;border-radius:2px;margin:0 3px 0 6px;vertical-align:-1px}
.t-wp-ui .wp .cop text {font-size:9px;fill:currentColor;opacity:.7}
.t-wp-ui .wp .cop .ax {stroke:rgba(128,128,128,.35);stroke-width:1}
.t-wp-ui .wp .row {display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:3px 0}
.t-wp-ui .wp .grid {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 8px}
.t-wp-ui .wp .k {opacity:.65;font-size:11px}
.t-wp-ui .wp .v {font-weight:600;font-size:15px}
.t-wp-ui .wp button {border:1px solid #0094CE;background:transparent;color:#0094CE;border-radius:3px;padding:4px 9px;cursor:pointer;font-size:12px}
.t-wp-ui .wp button:hover {background:rgba(0,148,206,.08)}
.t-wp-ui .wp button.on {background:#0094CE;color:#fff;border-color:#0094CE}
.t-wp-ui .wp button.warn {border-color:#c62828;color:#c62828}
.t-wp-ui .wp select, .t-wp-ui .wp input {background:transparent;color:inherit;border:1px solid rgba(128,128,128,.5);border-radius:4px;padding:3px;font-size:12px}
.t-wp-ui .wp select option {color:#000}
.t-wp-ui .wp table {width:100%;border-collapse:collapse;font-size:12px}
.t-wp-ui .wp td, .t-wp-ui .wp th {padding:2px 3px;text-align:right}
.t-wp-ui .wp td:first-child, .t-wp-ui .wp th:first-child {text-align:left}
.t-wp-ui .wp th {font-weight:600;opacity:.7}
.t-wp-ui .wp .bad {color:#c62828}
.t-wp-ui .wp .good {color:#2e7d32}
.t-wp-ui .wp .dim {opacity:.6}
.t-wp-ui .wp .set {display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 8px;align-items:center;margin:6px 0}
.t-wp-ui .wp .set .lb {min-width:0}
.t-wp-ui .wp .set .lb small {display:block;font-size:11px;opacity:.6;line-height:1.25}
.t-wp-ui .wp .stp {display:inline-flex;align-items:center;gap:3px;justify-self:end;white-space:nowrap}
.t-wp-ui .wp .stp button {padding:1px 0;width:24px;line-height:18px}
.t-wp-ui .wp .stp b {min-width:48px;text-align:center}
.t-wp-ui .wp .sw {padding:2px 8px;font-size:11px}
.t-wp-ui .wp .need {width:100%;font-size:12px}
.t-wp-ui .wp .need td {padding:1px 3px}
.t-wp-ui .wp .log {font-size:11px;opacity:.75;max-height:110px;overflow:auto}
.t-wp-ui .wp .xpban {background:#d64541;color:#fff;border-radius:4px;padding:6px 8px;margin:2px 0 6px;font-size:12px}
.t-wp-ui .wp .xpban b {font-size:13px}
.t-wp-ui .wp .xpban .xpskip {margin-top:4px;font-weight:bold;background:rgba(0,0,0,.18);border-radius:3px;padding:3px 6px}
</style>
