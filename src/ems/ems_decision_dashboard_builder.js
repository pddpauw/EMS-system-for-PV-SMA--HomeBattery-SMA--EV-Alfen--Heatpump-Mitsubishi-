// Node-RED function node "EMS Decision Dashboard Builder" (id ems_decision_builder_001)
function n(v,d=0){ v=Number(v); return isFinite(v)?v:d; }
function yes(v){ return v ? 'JA' : 'NEE'; }
function fmtKw(v){ return n(v,0).toFixed(1) + ' kW'; }
function fmtW(v){ return Math.round(n(v,0)) + ' W'; }
function fmtPrice(v){ return isFinite(Number(v)) ? Number(v).toFixed(2) + ' c/kWh' : '--'; }
function fmtTime(ts){
    ts = Number(ts);
    if (!isFinite(ts) || ts <= 0) return '--';
    let d = new Date(ts);
    return d.toLocaleTimeString('nl-BE', {hour:'2-digit', minute:'2-digit', second:'2-digit'});
}
function ageText(ts){
    ts = Number(ts);
    if (!isFinite(ts) || ts <= 0) return '--';
    let sec = Math.max(0, Math.round((Date.now() - ts)/1000));
    return sec + ' s geleden';
}

let d = flow.get('ems_decision_dashboard') || {};
let s = flow.get('ems_settings') || {};
// ---- NL-vertaling van Engine-teksten (EMS v3.4.6 fase 4, alleen weergave) ----
// [regex, Nederlands, oudeBatterijlogica]. Teksten van de oude WINTER/forecast-
// batterijlogica sturen in SMART/SMA/HANDMATIG de batterij niet en worden dan weggelaten.
const NL_RE = [
    // specifieke Smart-/Prijstoestanden (zelfde woorden als op de EV-kaart)
    [/SMART EV: charging \(DEADLINE_PASSED\)/g, 'Smart: tijdstip voorbij, doel niet gehaald → laden'],
    [/SMART EV: charging \(FALLBACK_NO_SOC\)/g, 'Smart: geen laadstand van de auto → veilig laden'],
    [/SMART EV: (charging|planned quarter) \((CHARGING|PLANNED)?\)/g, 'Smart: gepland (goedkoop) laadkwartier'],
    [/SMART EV: waiting \(TARGET_REACHED\)/g, 'Smart: doel-laadstand bereikt'],
    [/SMART EV: waiting \(WAIT_FIRST_SOC\)/g, 'Smart: wacht op de laadstand van de auto'],
    [/SMART EV: waiting \((WAITING|PLANNED)?\)/g, 'Smart: wacht op een goedkoper kwartier'],
    [/PRICE EV: (waiting|not charging) \(PRICE_UNKNOWN\)/g, 'Smart·prijs: geen prijs voor dit kwartier'],
    [/PRICE EV: (waiting|not charging) \(NO_PLAN\)/g, 'Smart·prijs: geen actuele planning → niet laden'],
    [/PRICE EV: not charging \(WAITING\)/g, 'Smart·prijs: wacht op een prijs onder de drempel'],
    [/PRICE EV: ([\d.-]+) <= ([\d.-]+) c\/kWh -> charging/g, 'Smart·prijs: $1 ≤ $2 c/kWh → laden'],
    [/PRICE EV: not charging \((\w+)\)/g, 'Smart·prijs: laadt niet ($1)'],
    [/PRICE EV: charging \(([\d.-]+) <= ([\d.-]+) c\/kWh\)/g, 'Smart·prijs: laden ($1 ≤ $2 c/kWh)'],
    [/PRICE EV: waiting \((\w+), ([\d.-]+) > ([\d.-]+) c\/kWh\)/g, 'Smart·prijs: wacht ($2 > $3 c/kWh)'],
    [/PRICE EV: waiting \((\w+)\)/g, 'Smart·prijs: wacht ($1)'],
    [/SMART EV: no fresh plan(,| ->) charging \(safe default\)/g, 'Smart: geen actuele planning → veilig laden'],
    [/SMART EV: planned quarter \((\w*)\)/g, 'Smart: gepland laadkwartier ($1)'],
    [/SMART EV: charging \((\w*)\)/g, 'Smart: laden ($1)'],
    [/SMART EV: waiting \((\w*)\)/g, 'Smart: wacht ($1)'],
    [/WINTER cheap price: minimum ([\d.]+)kW at ([\d.-]+) c\/kWh/g, 'goedkope prijs (winter): min. $1 kW bij $2 c/kWh'],
    [/WINTER EV cheap-price charging: ([\d.]+)kW minimum at ([\d.-]+) c\/kWh/g, 'goedkope prijs (winter): min. $1 kW bij $2 c/kWh'],
    [/Manual EV: ([\d.]+)kW/g, 'Handmatig: $1 kW'],
    [/Timer EV active: ([\d.]+)kW/g, 'Timer: $1 kW'],
    [/Solar EV: surplus\/grace logic active/g, 'PV-overschot: laden'],
    [/Solar EV: waiting for sufficient surplus/g, 'PV-overschot: wacht op voldoende overschot'],
    [/Solar EV started: physical surplus ([\d.-]+)kW/g, 'PV-overschot: gestart ($1 kW overschot)'],
    [/Solar EV waiting: physical surplus ([\d.-]+)kW/g, 'PV-overschot: wacht ($1 kW overschot)'],
    [/Solar probe: PV open, waiting for usable surplus/g, 'PV-test: PV open, wacht op bruikbaar overschot'],
    [/Solar EV target ([\d.-]+)kW from physical surplus ([\d.-]+)kW/g, 'PV-overschot: doel $1 kW uit $2 kW overschot'],
    [/Manual\/Timer minimum ([\d.]+)kW increased to ([\d.]+)kW using solar/g, 'minimum $1 kW verhoogd tot $2 kW met PV'],
    [/Solar EV corrected for grid import: (\d+)W, new target ([\d.]+)kW/g, 'PV-overschot: bijgestuurd voor $1 W afname, nieuw doel $2 kW'],
    [/Solar EV stopped: effective grid import (\d+)W exceeds (\d+)W/g, 'PV-overschot: gestopt, afname $1 W > $2 W'],
    [/Solar EV active: PV forced to max/g, 'PV-overschot actief: PV op maximum'],
    [/EV stopped >38A, cooldown 5 min/g, 'EV gestopt (> 38 A), 5 min pauze'],
    [/EV cooldown active/g, 'EV-pauze actief'],
    [/EV reduced >35A/g, 'EV verlaagd (> 35 A)'],
    [/Negative afname price: EV max charge/g, 'negatieve afnameprijs: EV op maximum'],
    [/EV appears full: charging\/probing stopped until reconnect/g, 'auto lijkt vol: laden gestopt tot opnieuw aansluiten'],
    [/EV master disabled/g, 'laden uitgeschakeld'],
    [/Negative afname: EV max, battery charging (\d+)W with remaining L1 headroom/g, 'negatieve afnameprijs: EV max, batterij laadt $1 W met de resterende L1-ruimte'],
    [/Negative afname: EV max, no L1 headroom for battery/g, 'negatieve afnameprijs: EV max, geen L1-ruimte voor de batterij'],
    [/Negative afname: EV priority, battery limited by L1 headroom/g, 'negatieve afnameprijs: EV eerst, batterij begrensd door L1'],
    [/Negative afname: battery charging/g, 'negatieve afnameprijs: batterij laadt'],
    [/Negative injectie \+ negative (full )?afname: PV stopped, (charge from grid|grid charging preferred)/g, 'negatieve prijzen: PV gestopt, laden van het net'],
    [/Negative injectie, positive (full )?afname: PV limited to ([\d.]+)kW for home \+ battery allowance \+ EV, target import 800W/g, 'negatieve injectieprijs: PV begrensd tot $2 kW (huis + batterij + EV, doel 800 W afname)'],
    [/Negative injectie, positive full afname: PV limited for local use/g, 'negatieve injectieprijs: PV begrensd tot eigen verbruik'],
    [/Negative injectie: temporary import grace active/g, 'negatieve injectieprijs: tijdelijk afname-uitstel'],
    [/Grid data stale: EV stopped, battery AUTO, PV open/g, 'netmeting verouderd: EV gestopt, batterij AUTO, PV open'],
    [/Forecast based: PV open for export\/charging/g, 'PV open'],
    [/Forecast active: PV open/g, 'PV open'],
    [/Battery below 95%: PV (forced to max|open)/g, 'batterij < 95 %: PV open'],
    [/Solar probe active/g, 'PV-test actief'],
    [/Price data OK: afname ([\d.-]+), injectie ([\d.-]+)/g, 'prijzen OK: afname $1, injectie $2 c/kWh'],
    [/Price data invalid/g, 'prijzen ongeldig'],
    [/Safety intervention active/g, 'veiligheidsingreep actief'],
    [/EV not connected/g, 'geen auto aangesloten'],
    [/EV connected/g, 'auto aangesloten'],
    [/EV charging enabled/g, 'laden toegestaan'],
    [/EV charging disabled/g, 'laden niet toegestaan'],
    [/Normal logic/g, 'normale werking'],
    [/Battery AUTO/g, 'batterij AUTO (SMA beslist)'],
    [/Battery hold mode/g, 'batterij stand-by'],
    [/^inactive$/g, 'niet actief'], [/^not allowed now$/g, 'nu niet toegestaan'], [/^not scheduled$/g, 'niet gepland'],
    [/^probe running now$/g, 'test loopt nu'], [/^active, (\d+)s remaining$/g, 'actief, nog $1 s'],
    [/^(\d+)W import, (\d+)s elapsed$/g, '$1 W afname, $2 s bezig'],
    // oude batterijlogica (WINTER / forecast / batterij-EV-steun)
    [/WINTER (\w+) battery charging: (\d+)W at ([\d.-]+) c\/kWh; deficit ([\d.-]+)kWh/g, 'winterlogica: batterij laadt $2 W aan $3 c/kWh (tekort $4 kWh)', true],
    [/WINTER (\w+): charging (\d+)W at ([\d.-]+) c\/kWh; planned deficit ([\d.-]+)kWh/g, 'winterlogica: batterij laadt $2 W aan $3 c/kWh (tekort $4 kWh)', true],
    [/WINTER battery charging required, but insufficient L1\/SoC( charging)? headroom/g, 'winterlogica: laden nodig, maar te weinig L1-/SoC-ruimte', true],
    [/WINTER battery strategy [^|]*/g, 'winterlogica', true],
    [/WINTER battery: [^|]*/g, 'winterlogica', true],
    [/WINTER battery logic inactive/g, 'winterlogica niet actief', true],
    [/Future peak [\d.-]+ c\/kWh at [^|,]*/g, 'winterlogica', true],
    [/(Not charging|Charging now|Holding battery|No grid charge|Negative price) — [^,|]*/g, 'winterlogica', true],
    [/Battery supports Manual EV with (\d+)W; [^|]*?(maximum \d+W|SoC \d+%)/g, 'batterij ondersteunt handmatig EV-laden met $1 W', true],
    [/Battery EV support enabled; no discharge needed, absorbing (\d+)W PV surplus/g, 'batterij-EV-steun: geen ontlading nodig, neemt $1 W PV-overschot op', true],
    [/Battery EV support enabled; (no discharge or PV-surplus charge needed|no battery support currently required)/g, 'batterij-EV-steun: niets nodig', true],
    [/Battery EV support enabled; remaining PV surplus charges battery/g, 'batterij-EV-steun: PV-overschot laadt de batterij', true],
    [/Solar-only EV active: battery held to prevent EV\/battery control cycling/g, 'PV-overschot EV: batterij op stand-by', true],
    [/EV active: battery discharge blocked; absorbing (\d+)W direct PV surplus/g, 'EV laadt: batterij ontlaadt niet; neemt $1 W PV-overschot op', true],
    [/EV active: battery discharge blocked; (no direct PV surplus available|no remaining PV surplus)/g, 'EV laadt: batterij ontlaadt niet; geen PV-overschot', true],
    [/EV active: battery discharge blocked; remaining PV surplus charges battery/g, 'EV laadt: batterij ontlaadt niet; PV-overschot laadt de batterij', true],
    [/EV active: battery discharge prohibited; HOLD unless price\/PV charging is selected/g, 'EV laadt: batterij ontlaadt niet', true],
    [/ \| battery held by existing EV protection/g, ' (EV-bescherming)', true],
    [/Forecast[^,|]*/g, 'voorspellingslogica (oud)', true]
];
const NL_STATE = { CHARGING: 'laden', WAITING: 'wachten', PRICE_UNKNOWN: 'prijs onbekend', NOT_ACTIVE: 'niet actief',
    NO_PLAN: 'geen planning', DEADLINE_PASSED: 'tijdstip voorbij', FALLBACK_NO_SOC: 'geen laadstand, veilig laden',
    TARGET_REACHED: 'doel bereikt', WAIT_FIRST_SOC: 'wacht op laadstand', PLANNED: 'gepland', PRICE_READY: 'klaar',
    FULL: 'vol' };   // v4.13 SMART · prijs
// legacyDrop = true: oude batterijteksten weglaten (nieuwe batterijmodi)
function nlText(t, legacyDrop) {
    let s = String(t ?? '');
    for (const [re, to, legacy] of NL_RE) {
        re.lastIndex = 0;
        s = s.replace(re, legacy && legacyDrop ? '\u0001' : to);
    }
    s = s.replace(/\((\w+)\)/g, (m, c) => NL_STATE[c] ? '(' + NL_STATE[c] + ')' : m);
    if (legacyDrop) s = s.replace(/(, |; | \| )?\u0001/g, '').replace(/^(, |; | \| )/, '').replace(/\u0001/g, '');
    return s.trim();
}
// ---- einde NL-vertaling ----

// EMS v3.4.6: in SMART / SMA / HANDMATIG stuurt de batterijroute de batterij.
// De batterijreden komt dan uit die route (niet uit de oude WINTER-logica).
const ROUTE_NL = {"MANUAL_CHARGE": "Handmatig laden actief", "MANUAL_HOLD": "Handmatig stand-by (0 W)", "MANUAL_AUTO": "Handmatig AUTO: de SMA beslist zelf", "MANUAL_NO_L1_HEADROOM": "Gepauzeerd: te weinig stroomruimte op fase L1", "MANUAL_L1_HEADROOM_STABILIZING_HOLD": "Gepauzeerd: L1-ruimte is terug, 15 s stabiel afwachten", "MANUAL_PAUSED_DATA_STALE_EXTERNAL_HOLD": "Gepauzeerd (0 W): metingen tijdelijk niet actueel", "MANUAL_PAUSED_STALE_TELEMETRY_EXTERNAL_HOLD": "Gepauzeerd (0 W): metingen tijdelijk niet actueel", "MANUAL_DATA_STALE_NO_CONFIRMED_802_AUTO": "Metingen niet actueel en geen bevestigde externe regeling: terugval naar SMA AUTO", "MANUAL_RECOVERY_STABILIZING_EXTERNAL_HOLD": "Metingen hersteld: 30 s stabiel afwachten (0 W)", "MANUAL_RECOVERY_STABILIZING_SMA_AUTO": "Metingen hersteld: 30 s stabiel afwachten (SMA AUTO)", "MANUAL_CHARGE_PROTECTIVE_HOLD_WRONG_DIRECTION": "Beveiliging: batterij ontlaadde tijdens laadopdracht, daarom stand-by", "MANUAL_CHARGE_HALTED_UNEXPECTED_DISCHARGE": "Geblokkeerd: batterij bleef ontladen tijdens laadopdracht. Controleer en kies opnieuw LADEN", "MANUAL_DISCHARGE_TEST": "Ontlaadtest actief", "MANUAL_DISCHARGE_TEST_END_AUTO": "Ontlaadtest beëindigd: SMA AUTO", "MANUAL_DISCHARGE_SOC_INVALID_AUTO": "Ontlaadtest gestopt: SoC-meting ongeldig", "MANUAL_DISCHARGE_TELEMETRY_OR_EV_FAILSAFE_AUTO": "Ontlaadtest gestopt: metingen of EV-toestand niet veilig", "MANUAL_DISCHARGE_HOLD_INVALID_SETPOINT": "Ontlaadtest: ongeldig setpoint, stand-by", "MANUAL_PREVIEW_MEASUREMENTS_STALE": "Handmatig: metingen niet actueel", "MANUAL_OWNED": "Handmatig", "MANUAL_OR_TIMER_READY": "Handmatig klaar", "MANUAL_BATTERY_OVERRIDE": "Handmatige batterijsturing", "MODBUS_FAULT_LATCHED_MANUAL_RESET_REQUIRED": "Modbus-schrijffout vergrendeld: wacht op automatisch herstel of reset", "WAIT_PREARM_ZERO_ACK": "Overschakelen naar externe regeling (1/3): 0 W voorbereiden", "WAIT_EXTERNAL_802_ACK": "Overschakelen naar externe regeling (2/3): 802 activeren", "WAIT_POST_ENABLE_ZERO_ACK": "Overschakelen naar externe regeling (3/3): 0 W bevestigen", "WAIT_HOLD_ZERO_ACK": "Wacht op bevestiging 0 W", "WAIT_AUTO_803_ACK_BEFORE_EV_HOLD": "Wacht op bevestiging SMA AUTO (803)", "WAIT_NEUTRAL_BEFORE_DISCHARGE": "Wacht tot de batterij op 0 W staat", "FAILSAFE_AUTO_REQUEST": "Veilige terugval: SMA AUTO gevraagd", "PHYSICAL_DISCHARGE_DURING_CHARGE_REQUEST": "Batterij ontlaadt tijdens laadopdracht", "SMART_WAIT_NEUTRAL_BEFORE_DIRECTION_CHANGE": "SMART: wacht op 0 W vóór richtingswissel", "SMART_WAIT_PHYSICAL_NEUTRAL": "SMART: wacht tot de batterij fysiek op 0 W staat", "SMA_AUTO": "SMA beslist zelf", "SMA_EV_PROTECTION_HOLD_REQUESTED": "EV laadt: batterij op stand-by (niet ontladen naar de auto)", "SMA_EV_HOLD_REQUIRES_EXTERNAL_802": "EV laadt: stand-by vereist eerst externe regeling", "SMA_EV_PROTECTION_UNAVAILABLE_AUTO_FALLBACK": "EV-bescherming niet beschikbaar: SMA AUTO", "SMART_AUTO_CHARGE": "SMART: laden in goedkoop kwartier", "SMART_AUTO_HOLD": "SMART: energie bewaren voor een duurder kwartier", "SMART_AUTO_RELEASE": "SMART: SMA beslist zelf", "SMART_AUTO_DISCHARGE": "SMART: ontladen in duur kwartier", "SMART_AUTO_DISCHARGE_EXPORT": "SMART: ontladen + teruglevering aan het net (hoge injectieprijs)", "SMART_AUTO_DISCHARGE_QUARTER_TAIL": "SMART: ontladen (einde kwartier)", "DISCHARGE_FRACTIONAL_QUARTER_TAIL": "SMART: ontladen (einde kwartier)", "SMART_HOLD_DISCHARGE_SAFETY": "SMART: ontladen veiligheidshalve gestopt, stand-by", "SMART_HOLD_NO_SAFE_NET_HEADROOM": "SMART: geen veilige netruimte om te ontladen, stand-by", "SMART_HOLD_SMALL_CHARGE_REQUEST": "SMART: laadvraag te klein, stand-by", "SMART_SAFETY_FALLBACK_SMA_AUTO": "SMART: metingen of veiligheid niet OK, terugval naar SMA AUTO", "SMART_RECOVERY_STABILIZING_SMA_AUTO": "SMART: metingen hersteld, 30 s stabiel afwachten", "SMART_WAIT_QUARTER_PLAN_SMA_AUTO": "SMART: wacht op gevalideerd plan voor dit kwartier", "SMART_INVALID_ACTION_SMA_AUTO": "SMART: ongeldige planopdracht, SMA AUTO", "SMART_DATA_OR_SAFETY_BLOCK": "SMART: metingen of veiligheid blokkeren", "SMART_PLAN_STALE_OR_INVALID": "SMART: plan verouderd of ongeldig", "SMART_SAFETY_GATE_BLOCKED": "SMART: veiligheidscontrole blokkeert", "SMART_UNSUPPORTED_SETPOINT": "SMART: niet-ondersteunde opdracht", "SMART_READY": "SMART klaar", "LEGACY_NOT_MIGRATED": "Geen batterijmodus gekozen"};
const CTRL_NL = {"AUTO": "AUTO", "HOLD": "STAND-BY", "CHARGE": "LADEN", "DISCHARGE": "ONTLADEN"};
const MODE_NL = {"SMART": "SMART", "SMA": "SMA", "MANUAL": "HANDMATIG", "LEGACY": "geen (oud)"};
const bm = s.battery_operating_mode;
const newMode = ['SMART', 'SMA', 'MANUAL'].includes(bm);
const route = flow.get('ems_unified_battery_route_v3') || {};
const routeFresh = Date.now() - n(route.updatedTs, 0) < 20000;

function batteryReasonNl() {
    if (!newMode) return nlText(d.batteryReason, false) || '--';
    if (!routeFresh) return 'batterijsturing: geen actuele status';
    let t = ROUTE_NL[route.status] || String(route.status || '--');
    const c = route.smartDischargeCaps;
    if (/^SMART_AUTO_DISCHARGE/.test(String(route.status)) && c && Number.isFinite(Number(c.wanted))) {
        // Welke grens bepaalt het ontlaadvermogen?
        const lim = [
            [n(c.futureW, Infinity), 'het plan'],
            [n(c.netDischargeCapW, Infinity), 'de netmarge (min. 250 W afname)'],
            [n(c.phaseDischargeCapW, Infinity), 'de L1-stroomlimiet'],
            [n(c.l1WorstCaseCapW, Infinity), 'de L1-stroomlimiet']
        ].sort((a, b) => a[0] - b[0])[0];
        t += ' · ' + Math.round(n(c.wanted, 0)) + ' W, begrensd door ' + lim[1];
    }
    return t;
}
const batteryReason = batteryReasonNl();

function buildTrace() {
    const out = [];
    if (newMode) out.push('batterijmodus ' + (MODE_NL[bm] || bm));
    for (const t of (Array.isArray(d.trace) ? d.trace : [])) {
        const x = String(t ?? '');
        if (/^\w+ mode$/.test(x)) { if (!newMode) out.push('modus ' + x.replace(/ mode$/, '')); continue; }
        if (x === String(d.batteryReason ?? '')) { out.push(batteryReason); continue; }
        const y = nlText(x, newMode);
        if (y) out.push(y);
    }
    return out.filter((v, i, a) => a.indexOf(v) === i);
}

msg.payload = {
    context: {
        mode: MODE_NL[bm] || bm || '--',
        priceValid: d.priceValid === true,
        buy: fmtPrice(d.buy),
        sell: fmtPrice(d.sell),
        quarter: d.quarter ?? '--',
        evConnected: yes(d.evConnected),
        evEnabled: yes(d.evEnabled),
        evMode: s.ev_manual || s.ev_manual_pre_disconnect ? 'Handmatig ' + fmtKw(s.ev_manual_kw) :
            s.ev_smart || s.ev_smart_pre_disconnect ? 'Smart' :
            s.ev_price || s.ev_price_pre_disconnect ? 'Prijs' :
            s.ev_solar || s.ev_solar_pre_disconnect ? 'PV-overschot' : 'geen',
        batteryMode: CTRL_NL[d.batteryControl] || d.batteryControl || '--',
        soc: Math.round(n(d.soc,0)) + '%',
        solarMode: ({ AUTO: 'PV AUTO', MANUAL: 'PV HANDMATIG' })[d.solarMode] || d.solarMode || '--'
    },
    decisions: {
        ev: {
            target: fmtKw(d.evTargetKw),
            amps: n(d.evTargetA,0).toFixed(1) + ' A',
            actual: fmtKw(n(d.evActualW,0)/1000),
            reason: nlText(d.evReason, false) || '--',
            status: d.evTargetKw > 0 ? 'ACTIVE' : 'IDLE'
        },
        battery: {
            target: d.batteryControl === 'AUTO' ? 'SMA beslist' : fmtW(d.batteryTargetW),
            mode: CTRL_NL[d.batteryControl] || d.batteryControl || '--',
            reason: batteryReason,
            status: (d.batteryControl === 'AUTO' || n(d.batteryTargetW, 0) < -50) ? 'CHARGE' : (n(d.batteryTargetW, 0) > 50 ? 'DISCHARGE' : 'HOLD/AUTO')
        },
        solar: {
            target: fmtKw(d.solarTargetKw),
            actual: fmtW(d.pvActualW),
            reason: nlText(d.solarReason, false) || '--',
            status: n(d.solarTargetKw,10) < 0.1 ? 'STOPPED' : 'OPEN/LIMITED'
        }
    },
    timing: {
        lastDecision: fmtTime(d.lastDecisionTs),
        lastDecisionAge: ageText(d.lastDecisionTs),
        nextDecision: fmtTime(d.nextDecisionTs),
        probeStatus: nlText(d.probeStatus, false) || '--',
        nextProbe: nlText(d.nextProbeText, false) || '--',
        importGrace: nlText(d.importGraceText, false) || '--'
    },
    trace: buildTrace(),
    safety: d.safety === true
};

return msg;
