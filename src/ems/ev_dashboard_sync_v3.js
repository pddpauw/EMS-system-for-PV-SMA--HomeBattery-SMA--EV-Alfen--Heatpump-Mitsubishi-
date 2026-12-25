// Node-RED function node "EV-dashboard sync v4" (id ems344_sync)
// EV-dashboard sync v5 (elke 2 s, alleen weergave). EMS v4.13.1: bron 'Tesla laadt elders',
// controle achteraf (laadstand stijgt / gewisseld / onzeker).
// EV-dashboard sync v4 (elke 2 s, alleen weergave). EMS v4.13
// v4: knoppen SMART DOEL / SMART PRIJS (sleutels ev_smart / ev_price); keuzelijsten in plaats van
//     sliders (vaste stappen); keuzelijst 'Wagen' (Automatisch / Tesla / Mercedes) en de wagen op de kaart.
// Knoppen Handmatig / PV-overschot / Smart doel / Smart prijs (één modus tegelijk) en
// de instellingen per modus: die van een niet-gekozen modus worden grijs.
// Stuurt alleen bij een wijziging; knoppen, keuzelijst en kaart elke 60 s opnieuw.
// Uitgangen: 1 Handmatig, 2 PV-overschot, 3 Smart, 4 Prijs (knoppen),
//            5 vermogen handmatig, 6 doel-laadstand, 7 klaar tegen,
//            8 prijsdrempel, 9 EV-planningskaart, 10 wagen.
const now = Date.now();
const s = flow.get('ems_settings') || {};
const p = flow.get('ev_smart_plan_v1') || {};
const home = flow.get('ev_soc_home_v1') || {};
const reimb = Number(flow.get('ev_reimbursement_c_kwh'));
const last = context.get('last') || {};
const out = [null, null, null, null, null, null, null, null, null, null];
const pad = n => String(n).padStart(2, '0');
const nl = x => String(x).replace('.', ',');
const dayStart = ms => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const DAY = ['vandaag', 'morgen', 'overmorgen'];
function dayLabel(ms) {
    const k = Math.round((dayStart(ms) - dayStart(now)) / 86400000);
    return DAY[k] || new Date(ms).toLocaleDateString('nl-BE', { weekday: 'short', day: '2-digit', month: '2-digit' });
}
const hhmm = ms => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const when = ms => dayLabel(ms) + ' ' + hhmm(ms);
const periodic = now - (last.periodicTs || 0) >= 60000;
if (periodic) last.periodicTs = now;

// ---- gekozen modus (zelfde volgorde als de settings-node) -----------------
const KEYS = [['MANUAL', 'ev_manual'], ['SMART', 'ev_smart'], ['PRICE', 'ev_price'], ['SOLAR', 'ev_solar']];
let mode = 'NONE';
for (const [m, k] of KEYS) if (s[k + '_pre_disconnect'] === true || s[k] === true) { mode = m; break; }
const connected = flow.get('EV_Connected') === true;
const userOff = flow.get('EV_user_disabled_this_connection') === true;
// Vooraf kiezen mag; alleen grijs als laden uitgeschakeld is terwijl de auto aangesloten is.
const canChoose = !(connected && (s.ev_enabled !== true || userOff));
const BTN = [['MANUAL', 'HANDMATIG'], ['SOLAR', 'PV-OVERSCHOT'], ['SMART', 'SMART DOEL'], ['PRICE', 'SMART PRIJS']];
const btnKey = mode + '|' + canChoose;
if (last.btnKey !== btnKey || periodic) {
    BTN.forEach(([m, label], i) => {
        out[i] = { label, enabled: canChoose, background: mode === m ? (canChoose ? 'green' : '#7a9a7a') : 'grey', color: 'white' };
    });
    last.btnKey = btnKey;
}

// ---- 5-8 instellingen per modus ------------------------------------------
// v4: keuzelijsten met vaste stappen (de huidige waarde staat er altijd tussen)
function list(values, cur, fmt) {
    const v = values.slice();
    if (Number.isFinite(cur) && !v.some(x => Math.abs(x - cur) < 1e-9)) v.push(cur);
    return v.sort((a, b) => a - b).map(x => ({ [fmt(x)]: x }));
}
function ctl(i, key, value, enabled, options) {
    const k = key + '|' + value + '|' + enabled + '|' + (options ? options.length : '');
    if (last[key] !== k || periodic) { out[i] = { payload: value, enabled }; if (options) out[i].options = options; last[key] = k; }
}
const range = (a, b, st) => { const r = []; for (let x = a; x <= b + 1e-9; x += st) r.push(Math.round(x * 10) / 10); return r; };
const mkw = Number(s.ev_manual_kw) || 4.2;
ctl(4, 'mkw', mkw, mode === 'MANUAL' && canChoose, list([4.2].concat(range(5, 11, 1)), mkw, x => nl(x) + ' kW'));
const tgt = Number(s.ev_smart_target_soc) || 80;
ctl(5, 'tgt', tgt, mode === 'SMART' && canChoose, list(range(20, 100, 5), tgt, x => x + ' %'));
const thr = Number.isFinite(Number(s.ev_price_threshold_c)) ? Number(s.ev_price_threshold_c) : 15;
ctl(7, 'thr', thr, mode === 'PRICE' && canChoose, list(range(5, 40, 1), thr, x => nl(x) + ' c/kWh'));
// 10 wagen
const carSel = ['T', 'M'].includes(s.ev_car_select) ? s.ev_car_select : 'AUTO';
const CAR_OPT = [{ 'Automatisch herkennen': 'AUTO' }, { 'Tesla': 'T' }, { 'Mercedes': 'M' }];
const ck = 'car|' + carSel;
if (last.car !== ck || periodic) { out[9] = { payload: carSel, options: CAR_OPT, enabled: true }; last.car = ck; }

// 7 'Klaar tegen': volgende hele uren (min. 30 min vooruit) t/m 36 u, 24-uursnotatie
const rts = Number(s.ev_smart_ready_ts) || 0;
let first = Math.ceil(now / 3600000) * 3600000;
if (first - now < 30 * 60000) first += 3600000;
const options = [];
for (let t = first; t <= now + 36 * 3600000; t += 3600000) options.push({ [when(t)]: t });
const sel = rts >= first && rts <= now + 36 * 3600000 ? rts : null;
const readyEnabled = mode === 'SMART' && canChoose;
const optKey = String(first) + '|' + dayStart(now) + '|' + sel + '|' + readyEnabled;
if (last.optKey !== optKey || periodic) {
    out[6] = { options, payload: sel, enabled: readyEnabled };
    last.optKey = optKey;
}

// ---- 9 kaart -----------------------------------------------------------------
const fresh = Number.isFinite(p.updatedTs) && now - p.updatedTs < 30000;
const socTxt = p.socEst === null || p.socEst === undefined ? null : nl(p.socEst) + ' %' +
    (p.readAgeMin !== null && p.readAgeMin !== undefined ? ' (gelezen ' + p.readAgeMin + ' min geleden' +
        (p.socSource === 'READ+ALFEN' ? ' + geladen via laadpunt' : '') + ')' : '');
const win = w => when(w.startMs) + '–' + hhmm(w.endMs) + ' (≤ ' + nl(w.maxPrice) + ' c' + (w.est ? ', geschat' : '') + ')';
const MODE_TXT = { NONE: 'geen modus gekozen', MANUAL: 'Handmatig', SOLAR: 'PV-overschot', SMART: 'Smart doel', PRICE: 'Smart prijs' };
let level = 'info', headline = '', lines = [], windows = [], notes = [];
if (mode === 'NONE') {
    headline = 'Geen laadmodus gekozen';
    notes.push('Laadt alleen automatisch bij een negatieve afnameprijs.');
} else if (mode === 'MANUAL') {
    headline = 'Handmatig: ' + nl(mkw) + ' kW';
    lines.push(['Regel', 'laden op een vast vermogen (max. 33 A op L1)']);
} else if (mode === 'SOLAR') {
    headline = 'PV-overschot';
    lines.push(['Regel', 'laden met het overschot van de zonnepanelen (min. 4,2 kW)']);
} else if (mode === 'SMART') {
    const ST = {
        NOT_ACTIVE: ['info', 'Actief zodra de auto aangesloten is'], WAIT_FIRST_SOC: ['transit', 'Wacht op de laadstand van de auto'],
        FALLBACK_NO_SOC: ['warn', 'Geen laadstand van de auto: veilig laden'], TARGET_REACHED: ['ok', 'Doel-laadstand bereikt'],
        DEADLINE_PASSED: ['warn', 'Tijdstip voorbij, doel nog niet gehaald: laden'], PLANNED: ['ok', 'Gepland: wacht op de goedkoopste kwartieren'],
        CHARGING: ['ok', 'Laden in een gepland (goedkoop) kwartier']
    };
    const st = !fresh ? ['stale', 'Planning niet actueel'] : (ST[p.state] || ['info', p.state || 'onbekend']);
    level = st[0]; headline = 'Smart doel: ' + st[1];
    lines.push(['Doel', tgt + ' %' + (rts ? ' tegen ' + when(rts) : ' (kies "Klaar tegen")')]);
    if (connected && Number.isFinite(p.needKwh)) lines.push(['Nodig', nl(p.needKwh) + ' kWh van het net']);
    windows = (p.windows || []).map(win);
    if (Number.isFinite(p.estCostEur) && Number.isFinite(p.needKwh))
        lines.push(['Kost', '± € ' + nl(p.estCostEur.toFixed(2)) +
            (Number.isFinite(reimb) ? ' · terugbetaling ± € ' + nl((p.needKwh * reimb / 100).toFixed(2)) : '')]);
    if (p.note) notes.push(p.note);
    if (p.estimatedPrices) notes.push('Prijzen van morgen nog niet bekend: geschat, de planning past zich aan zodra ze er zijn.');
} else if (mode === 'PRICE') {
    const pr = p.price || {};
    const ST = {
        CHARGING: ['ok', pr.noSoc ? 'laden: prijs nu ' + nl(pr.priceNowC) + ' c ≤ ' + nl(thr) + ' c' : 'laden in een gepland (goedkoopste) kwartier'],
        PLANNED: ['ok', 'gepland: wacht op de goedkoopste kwartieren onder ' + nl(thr) + ' c'],
        WAITING: ['info', pr.noSoc ? 'wacht: prijs nu ' + nl(pr.priceNowC) + ' c > ' + nl(thr) + ' c' : 'wacht op kwartieren onder ' + nl(thr) + ' c'],
        FULL: ['ok', 'wagen vol (' + (pr.fillToSoc || 100) + ' %)'],
        WAIT_FIRST_SOC: ['transit', 'wacht op de laadstand van de wagen'],
        PRICE_UNKNOWN: ['warn', 'geen prijs voor dit kwartier: niet laden'],
        NOT_ACTIVE: ['info', 'actief zodra de auto aangesloten is']
    };
    const st = !fresh ? ['stale', 'planning niet actueel'] : (ST[pr.state] || ['info', pr.state || 'onbekend']);
    level = st[0]; headline = 'Smart prijs: ' + st[1];
    lines.push(['Regel', 'vol laden in de goedkoopste kwartieren, alleen ≤ ' + nl(thr) + ' c/kWh (all-in)']);
    if (connected && Number.isFinite(pr.needKwh)) lines.push(['Nodig', nl(pr.needKwh) + ' kWh van het net tot ' + (pr.fillToSoc || 100) + ' %']);
    if (Number.isFinite(pr.estCostEur) && Number.isFinite(pr.needKwh) && pr.needKwh > 0)
        lines.push(['Kost', '± € ' + nl(pr.estCostEur.toFixed(2)) +
            (Number.isFinite(reimb) ? ' · terugbetaling ± € ' + nl((pr.needKwh * reimb / 100).toFixed(2)) : '')]);
    windows = (pr.windows || []).map(win);
    if (!windows.length && pr.state !== 'FULL') notes.push('Geen kwartieren onder de grens in de gekende prijzen.');
    if (pr.note) notes.push(pr.note);
    if (pr.estimatedPrices) notes.push('Prijzen van morgen nog niet bekend: geschat, de planning past zich aan zodra ze er zijn.');
}
if (connected && socTxt) lines.unshift(['Laadstand', socTxt]);
// v4.13.3: EV paused because the battery is in SMA AUTO fallback
const bfb = flow.get('ev_batt_fallback_pause_v1') || {};
if (connected && bfb.active === true && Number(bfb.ts) > now - 30000) {
    level = 'warn';
    headline = 'Gepauzeerd: batterij in noodstand';
    notes.unshift('De batterij staat even in SMA AUTO (' + String(bfb.route || '').replace(/_/g, ' ').toLowerCase() + '). Dan zou ze de wagen laden, dus de EMS pauzeert het laden tot de batterijsturing weer normaal is.');
}
// v4: welke wagen
if (connected) {
    const SRC = { MANUAL: 'gekozen', TESLA_PLUGGED: 'herkend: Tesla meldt de stekker', TESLA_NOT_PLUGGED: 'herkend: Tesla is niet ingeplugd',
        MERCEDES_PLUGGED: 'herkend: Mercedes meldt de stekker', MERCEDES_NOT_PLUGGED: 'herkend: Mercedes is niet ingeplugd',
        TESLA_ASLEEP: 'herkend: Tesla slaapt (dus niet ingeplugd)', TESLA_ELSEWHERE: 'herkend: Tesla laadt elders (niet thuis)',
        SWITCHED: 'gewisseld: de laadstand van deze wagen stijgt' };
    const CHK = { OK: ' · bevestigd (laadstand stijgt)', UNCERTAIN: ' · ONZEKER: laadstand stijgt niet, kies de wagen bij "Wagen"' };
    const carTxt = home.car ? (home.carName || home.car) + ' · ' + (home.capacityKwh ? nl(home.capacityKwh) + ' kWh · ' : '') + (SRC[home.carSource] || 'herkend') + (CHK[home.carCheck] || '')
        : home.identifyFailed ? 'niet herkend: kies de wagen bij "Wagen"' : 'wordt herkend…';
    lines.unshift(['Wagen', carTxt]);
    if ((!home.car && home.identifyFailed) || home.carCheck === 'UNCERTAIN') level = level === 'ok' ? 'warn' : level;
}
if (!connected && mode !== 'NONE') notes.push('Gekozen: ' + MODE_TXT[mode] + '. Start zodra de auto aangesloten is.');
const card = { level, headline, lines, windowsLabel: mode === 'PRICE' && (p.price || {}).noSoc ? 'Goedkoop' : 'Laadt', windows, notes,
    updated: new Date(now).toLocaleTimeString('nl-BE') };
const key = JSON.stringify(card).replace(/"updated":"[^"]*"/, '');
if (last.card !== key || periodic) { out[8] = { payload: card }; last.card = key; }
context.set('last', last);
node.status({ fill: mode === 'NONE' ? 'grey' : 'green', shape: 'dot', text: MODE_TXT[mode] + (canChoose ? '' : ' (laden uit)') });
return out;
