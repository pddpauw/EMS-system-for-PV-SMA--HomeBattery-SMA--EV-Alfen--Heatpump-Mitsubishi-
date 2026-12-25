// Node-RED function node "Meetstatus + EV-status presenter v2 (display only)" (id dash2_fn_v1)
// =====================================================================
// Meetstatus + EV-status presenter v1.3 — DISPLAY ONLY (v1.3: Prijs-laden, Timer EV weg; v1.2: SMART EV; v1.1: geen vals alarm laadpuntvermogen bij aangesloten, niet-ladende auto)
// Output 1: freshness of every measurement the EMS depends on, using the
//           SAME sources and limits as the Engine's safety checks.
// Output 2: EV charging in plain language: chosen mode, EMS command,
//           what the car actually does.
// Reads flow context every 2 s. Writes nothing except its own context and
// flow 'ems_ev_ui_state_v1'. Never sends anything to Modbus.
// =====================================================================
const now = Date.now();
const g = (k) => flow.get(k);
const n = (v) => { v = Number(v); return Number.isFinite(v) ? v : null; };
const ageSec = (ts) => { ts = n(ts); return ts && ts > 0 && ts <= now + 5000 ? Math.max(0, (now - ts) / 1000) : null; };
const kw = (w) => (Math.abs(w) / 1000).toFixed(1).replace('.', ',') + ' kW';
const fmtAge = (a) => a === null ? 'geen' : a < 90 ? Math.round(a) + ' s' : a < 5400 ? Math.round(a / 60) + ' min' : Math.round(a / 3600) + ' u';

const s = g('ems_settings') || {};
const evConnected = g('EV_Connected') === true;

// ---------------------------------------------------------------------
// 1. MEETSTATUS
// level: ok (< 60 % of limit) | warn (<= limit) | bad (> limit) | na
// ---------------------------------------------------------------------
// intervalSec = normal polling interval: yellow only when clearly slower than
// normal (never just because the next poll is due).
function row(name, ts, limitSec, extraBad, naText, intervalSec) {
    const a = ageSec(ts);
    if (naText) return { name, level: 'na', text: naText };
    const warnAt = Math.min(limitSec, Math.max(0.6 * limitSec, 1.3 * (intervalSec || 0)));
    let level = a === null ? 'bad' : a > limitSec ? 'bad' : a > warnAt ? 'warn' : 'ok';
    if (extraBad && level !== 'bad') level = 'bad';
    return { name, level, text: (a === null ? 'geen meting' : fmtAge(a) + ' oud') + (extraBad ? ' · ' + extraBad : '') + ' (max ' + limitSec + ' s)' };
}
const rows = [];
rows.push(row('Net (Home Manager)', g('diag_grid_read_ts'), 15, null, null, 5));
rows.push(row('PV (Tripower)', g('diag_pv_read_ts'), 15, null, null, 10));
rows.push(row('Batterij vermogen', g('diag_battery_power_read_ts'), 45,
    g('battery_modbus_power_stale') === true ? 'gemarkeerd als verouderd' : null, null, 15));
rows.push(row('Batterij SoC', g('diag_battery_soc_read_ts'), 180,
    g('battery_modbus_soc_stale') === true ? 'gemarkeerd als verouderd' : null, null, 120));
rows.push(row('Laadpunt status', g('smart_ev_state_last_good_ts'), 20, null, null, 5));
{
    const pTs = Math.max(n(g('alfen_actual_power_last_good')) || 0, n(g('alfen_actual_current_last_good')) || 0);
    const stale = ageSec(pTs) === null || ageSec(pTs) > 20;
    // Same rule as the Engine (inferredIdle): car connected, not charging, no
    // EV target and power polling paused -> power is known to be ~0 W, so an
    // old power timestamp is NOT a problem.
    const dbx = g('ems_decision_dashboard') || {};
    const tgt = Math.max(n(g('ems_ev_kw_target')) || 0, n(dbx.evTargetKw) || 0);
    const inferredIdle = evConnected && g('alfen_smart_read_active') === false &&
        g('EV_Charging') !== true && tgt <= 0.1 && (n(g('ems_ev_a_target')) || 0) <= 0.1;
    rows.push(row('Laadpunt vermogen', pTs, 20, null,
        !evConnected && stale ? 'n.v.t. (geen auto aangesloten)' :
            inferredIdle && stale ? 'n.v.t. (auto laadt niet; vermogen wordt dan niet gelezen)' : null, 5));
}
{
    const today = new Date(now);
    const key = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const ok = g('price_data_valid') === true && g('day_price_slots_date') === key;
    const tomorrow = g('day_ahead_price_available') === true;
    rows.push({
        name: 'Prijzen', level: ok ? 'ok' : 'bad',
        text: ok ? 'vandaag geldig' + (tomorrow ? ' · morgen beschikbaar' : ' · morgen nog niet') : 'prijzen van vandaag ontbreken'
    });
}
{
    const p = g('smart_unified_v3_plan') || {};
    const a = ageSec(p.updatedTs);
    const timing = g('smart_optimiser_timing_v1') || {};
    const used = s.battery_operating_mode === 'SMART';
    let level = p.valid !== true || a === null ? 'bad' : a > 90 ? 'bad' : a > 75 ? 'warn' : 'ok';
    if (!used && level !== 'ok') level = 'na';
    rows.push({
        name: 'SMART-plan', level,
        text: (p.valid === true ? 'geldig' : 'ongeldig') + ' · ' + fmtAge(a) + ' oud (max 90 s)' +
            (n(timing.ms) !== null ? ' · rekentijd ' + (timing.ms / 1000).toFixed(1).replace('.', ',') + ' s' : '') +
            (used ? '' : ' · niet in gebruik')
    });
}
{
    const lag = g('ems_eventloop_lag_v1');
    if (lag && n(lag.max10minMs) !== null && ageSec(lag.updatedTs) !== null && ageSec(lag.updatedTs) < 30) {
        const m = lag.max10minMs;
        rows.push({
            name: 'Node-RED reactietijd', level: m > 2000 ? 'bad' : m > 500 ? 'warn' : 'ok',
            text: 'max blokkade 10 min: ' + (m / 1000).toFixed(1).replace('.', ',') + ' s'
        });
    }
}
const worst = rows.some(r => r.level === 'bad') ? 'bad' : rows.some(r => r.level === 'warn') ? 'warn' : 'ok';
const meet = {
    level: worst,
    headline: worst === 'ok' ? 'Alle metingen actueel' :
        worst === 'warn' ? 'Sommige metingen trager dan normaal' : 'Niet alle metingen zijn actueel',
    rows, updated: new Date(now).toLocaleTimeString('nl-BE')
};

// ---------------------------------------------------------------------
// 2. EV-STATUS
// ---------------------------------------------------------------------
const db = g('ems_decision_dashboard') || {};
const dbFresh = ageSec(db.lastDecisionTs) !== null && ageSec(db.lastDecisionTs) < 20;
const targetKw = dbFresh ? (n(db.evTargetKw) ?? 0) : (n(g('ems_ev_kw_target')) ?? 0);
const targetA = dbFresh ? n(db.evTargetA) : n(g('ems_ev_a_target'));
const pEv = n(g('Actual_P_EV'));
const evCharging = g('EV_Charging') === true;
const stateCode = String(g('EV_State') || '').trim();
const stateAge = ageSec(g('smart_ev_state_last_good_ts'));
const evFull = g('EV_full_this_connection') === true;

const STATE_TXT = {
    A: 'geen auto', B1: 'aangesloten', B2: 'aangesloten, wacht', C1: 'klaar om te laden',
    C2: 'laden', D1: 'laden (ventilatie)', D2: 'laden (ventilatie)', E: 'fout/onderbroken', F: 'storing'
};
const stateText = stateCode ? stateCode + (STATE_TXT[stateCode] ? ' (' + STATE_TXT[stateCode] + ')' : '') : 'onbekend';

function reasonNl(r) {
    r = String(r || '');
    const kwTxt = (m) => m ? ' ' + m[0].replace('kW', ' kW').replace('.', ',') : '';
    if (/^SMART EV: charging \(DEADLINE_PASSED/.test(r)) return 'Smart: tijdstip voorbij, doel niet gehaald → laden';
    if (/^SMART EV: charging \(FALLBACK_NO_SOC/.test(r)) return 'Smart: geen laadstand van de wagen → veilig laden';
    if (/^SMART EV: charging/.test(r)) return 'Smart: gepland (goedkoop) laadkwartier';
    if (/^SMART EV: waiting \(TARGET_REACHED/.test(r)) return 'Smart: doel-laadstand bereikt';
    if (/^SMART EV: waiting \(WAIT_FIRST_SOC/.test(r)) return 'Smart: wacht op de laadstand van de wagen';
    if (/^SMART EV: waiting/.test(r)) return 'Smart: wacht op een goedkoper kwartier';
    if (/^SMART EV: no fresh plan/.test(r)) return 'Smart: geen actuele planning → veilig laden';
    if (/^EV paused: battery in SMA AUTO fallback/.test(r)) return 'Gepauzeerd: batterij in noodstand (SMA AUTO), anders zou ze de wagen laden';
    if (/^PRICE EV: charging/.test(r)) return 'Smart·prijs: goedkoopste kwartier onder de grens → laden';
    if (/^PRICE EV: waiting \(PRICE_UNKNOWN/.test(r)) return 'Smart·prijs: geen prijs voor dit kwartier';
    if (/^PRICE EV: waiting \(NO_PLAN/.test(r)) return 'Smart·prijs: geen actuele planning → niet laden';
    if (/^PRICE EV: waiting \(FULL/.test(r)) return 'Smart·prijs: wagen vol';
    if (/^PRICE EV: waiting \(PLANNED/.test(r)) return 'Smart·prijs: gepland in de goedkoopste kwartieren';
    if (/^PRICE EV: waiting \(WAIT_FIRST_SOC/.test(r)) return 'Smart·prijs: wacht op de laadstand van de wagen';
    if (/^PRICE EV: waiting/.test(r)) return 'Smart·prijs: wacht op een prijs onder de grens';
    if (/^Manual EV/.test(r)) return 'Handmatig' + kwTxt(r.match(/[\d.]+kW/));
    if (/^Timer EV/.test(r)) return 'Timer EV' + kwTxt(r.match(/[\d.]+kW/));
    if (/^Solar EV: waiting/.test(r)) return 'PV-overschot: wacht op voldoende overschot';
    if (/^Solar EV/.test(r)) return 'PV-overschot: laden';
    if (/^WINTER cheap price/.test(r)) return 'Goedkope prijs (winter)';
    if (/^Negative afname price/.test(r)) return 'Negatieve prijs: maximaal laden';
    if (/appears full/.test(r)) return 'Auto lijkt vol: gestopt tot loskoppelen';
    if (/master disabled/.test(r)) return 'Laden uitgeschakeld (Laden toestaan staat uit)';
    if (/not connected/.test(r)) return 'Geen auto aangesloten';
    if (/^Normal logic/.test(r)) return 'Geen laadmodus actief';
    return r;
}
const reason = reasonNl(db.evReason);

function chosenText() {
    if (!s.ev_enabled && evConnected) return 'laden uitgeschakeld';
    const on = k => s[k] === true || s[k + '_pre_disconnect'] === true;
    if (on('ev_manual')) return 'Handmatig ' + String(s.ev_manual_kw ?? '?').replace('.', ',') + ' kW';
    if (on('ev_smart')) return 'Smart·doel ' + (s.ev_smart_target_soc ?? '?') + ' %' +
        (Number(s.ev_smart_ready_ts) > 0 ? ' tegen ' + new Date(Number(s.ev_smart_ready_ts)).toLocaleString('nl-BE', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '');
    if (on('ev_price')) return 'Smart·prijs ≤ ' + String(s.ev_price_threshold_c ?? '?').replace('.', ',') + ' c';
    if (on('ev_solar')) return 'PV-overschot';
    return 'geen modus (alleen automatisch bij negatieve prijs)';
}

// How long has the current command (charge / no charge) been in place?
const cmdKey = targetKw > 0.05 ? 'ON' : 'OFF';
let since = context.get('evCmdSince') || {};
if (since.key !== cmdKey) since = { key: cmdKey, ts: now };
context.set('evCmdSince', since);
const cmdAge = (now - since.ts) / 1000;
const SETTLE = 45;

let level = 'info', headline = '', sub = '';
if (stateAge === null || stateAge > 20) {
    level = 'stale';
    headline = stateAge === null ? 'Geen laadpunt-gegevens' : 'Laadpunt-gegevens niet actueel (' + fmtAge(stateAge) + ' oud)';
    sub = 'Status, aansluiting en vermogen kunnen achterlopen.';
} else if (!evConnected) {
    level = 'info';
    headline = 'Geen auto aangesloten';
    sub = s.ev_enabled ? 'Bij aansluiten: ' + chosenText() : 'Laden staat uit (Laden toestaan).';
} else if (!s.ev_enabled) {
    level = evCharging && pEv > 500 ? 'warn' : 'info';
    headline = level === 'warn' ? 'Laden staat uit, maar auto laadt ' + kw(pEv) : 'Auto aangesloten, laden uitgeschakeld';
} else if (evFull) {
    level = 'info';
    headline = 'Auto lijkt vol: laden gestopt tot loskoppelen';
} else if (targetKw > 0.05) {
    const wantW = targetKw * 1000;
    if (evCharging && pEv !== null && pEv >= 500) {
        level = pEv >= 0.5 * wantW || cmdAge < SETTLE ? 'ok' : 'warn';
        headline = 'Laadt ' + kw(pEv) + (pEv < 0.85 * wantW ? ' (gevraagd ' + kw(wantW) + ')' : '');
        sub = reason + (level === 'warn' ? ' · auto neemt minder dan gevraagd (auto/laadpunt begrenst)' : '');
    } else if (cmdAge < SETTLE) {
        level = 'transit';
        headline = 'Laadopdracht ' + kw(wantW) + ' verstuurd: wacht op de auto';
        sub = reason + ' · ' + Math.round(cmdAge) + ' s geleden';
    } else {
        level = 'warn';
        headline = 'Laadopdracht ' + kw(wantW) + ', maar de auto laadt niet';
        sub = 'Al ' + fmtAge(cmdAge) + '. ' + (/^B/.test(stateCode) ? 'Auto wacht of weigert (vol, laadtimer in de auto, of laadlimiet bereikt).' : 'Laadpuntstatus: ' + stateText + '.');
    }
} else {
    if (evCharging && pEv !== null && pEv >= 500 && cmdAge >= SETTLE) {
        level = 'warn';
        headline = 'Auto laadt ' + kw(pEv) + ' zonder EMS-opdracht';
        sub = 'Controleer het laadpunt (stroominstelling 0 A niet overgenomen?).';
    } else {
        level = /wacht op voldoende/.test(reason) ? 'pause' : 'info';
        headline = level === 'pause' ? 'Gepauzeerd: wacht op voldoende zonne-overschot' : 'Geen laadopdracht';
        sub = level === 'pause' ? '' : reason;
    }
}
const ev = {
    level, headline, sub,
    chosen: chosenText(),
    command: targetKw > 0.05 ? 'laden ' + kw(targetKw * 1000) + (targetA !== null ? ' (' + Math.round(targetA) + ' A)' : '') : 'niet laden (0 A)',
    measured: (pEv !== null ? (pEv >= 100 ? 'laadt ' + kw(pEv) : 'laadt niet (' + Math.round(pEv) + ' W)') : 'geen meting') +
        ' · laadpunt ' + stateText,
    updated: new Date(now).toLocaleTimeString('nl-BE')
};
flow.set('ems_ev_ui_state_v1', { level, headline, ts: now });

// Only push when something visible changed, or every 10 s.
function gate(name, obj) {
    const key = JSON.stringify(obj, (k, v) => k === 'updated' ? undefined : v);
    const last = context.get('last_' + name) || {};
    if (last.key === key && now - (last.ts || 0) < 10000) return null;
    context.set('last_' + name, { key, ts: now });
    return { payload: obj };
}
return [gate('meet', meet), gate('ev', ev)];
