// Node-RED function node "SMART unified battery optimiser v3.3 — SHADOW" (id af33c8e01b400003)
/* SMART UNIFIED v3.3 — SHADOW ONLY  (v3.4: new demand model, see DEMAND MODEL below)
 * Independent read-only economic battery optimisation for all seasons.
 * It never writes existing EMS settings or equipment target keys.
 * One 15-minute global dynamic-programming horizon: prices (buy/sell),
 * learned home load, PV forecast and short-term EV constraints.
 * Option B: add the user-configurable c/kWh-delivered margin ONLY to grid
 * charging, not to discharge of already-stored/PV-charged energy.
 * No artificial SoC reserve; actual SMA BMS handles discharge cutoff.
 * Only use this as a shadow recommendation; future PV/EV, battery
 * response and conductor headroom are not yet validated for live use.
 */
// v3.6 (= v3.5 + LIVE battery export to grid, switchable). v3.5 (= v3.4 + battery-export SHADOW, phase A). v3.4 (= v3.3.11 + demand forecast from recent measured quarters). v3.3.11 (= v3.3.10 + local built-ins). v3.3.10 (= v3.3.9 + section timing). v3.3.9 PERFORMANCE: identical results; archive indexed once per run,
// medians memoised, schedule text built only for the final solution,
// run time reported in node status and flow 'smart_optimiser_timing_v1'.
// v3.3.11 PERFORMANCE: Node-RED runs function nodes inside a vm sandbox, where
// every lookup of a global built-in (Math, Number, Infinity, ...) is slow.
// The DP inner loop does this hundreds of thousands of times per run
// (measured: ~12x slower than plain Node.js; ~5.8 s per run on a Pi 3B).
// Binding the built-ins once as local constants removes that overhead.
// Pure performance change: same objects, same functions, same results.
// The whole node body runs inside one function so the editor's type checker
// accepts the local built-in bindings below (no conflict with lib.es5.d.ts).
// v4.14.2: the optimiser yields to the event loop between DP passes (results identical, Node-RED
// no longer blocked 1-2 s per run). A run that arrives while one is busy is not run in parallel:
// it is remembered and the optimiser runs once more right after (fresh inputs, fresh 'now').
const __busyTs=Number(context.get('smart_busy_v1'))||0;
if(__busyTs&&globalThis.Date.now()-__busyTs<120000){context.set('smart_pending_v1',true);return null;}
context.set('smart_busy_v1',globalThis.Date.now());
const __yield=()=>new Promise(r=>setTimeout(r,0));
const __runOnce=async function(){
const __G=globalThis;
const Math=__G.Math, Number=__G.Number, Array=__G.Array, Map=__G.Map, Set=__G.Set,
    WeakMap=__G.WeakMap, String=__G.String, Object=__G.Object,
    Float64Array=__G.Float64Array, Int16Array=__G.Int16Array,
    isFinite=__G.isFinite, Infinity=__G.Infinity, NaN=__G.NaN, Date=__G.Date;
const __smartT0=Date.now();
// v3.3.10: per-section timing (diagnostic only) to locate slow parts on the Pi.
const __sections={};let __lastMark=__smartT0;
function __mark(label){const t=Date.now();__sections[label]=(__sections[label]||0)+(t-__lastMark);__lastMark=t;}
const QMS=900000, BATTERY_KWH=16, STEP=0.1;
const MAX_E=Math.round(BATTERY_KWH/STEP), MAX_SLOTS=220;
const MIN_HORIZON_MS=24*3600000;
const ETA_C=0.93, ETA_D=0.93, BAT_CHARGE_KW=5, BAT_DISCHARGE_KW=5;
const L1_LIMIT_A=34, EV_PERSIST_MS=3600000;
const PLAN_KEY='smart_unified_v3_plan';
const SCHEDULE_KEY='smart_unified_v3_schedule';
const now=Date.now();
const cfg=flow.get('ems_settings')||{};
// Dedicated persisted SMART slider; existing WINTER setting is fallback only.
const marginInput=flow.get('smart_min_net_saving_c');
const defaultMargin=Number.isFinite(Number(cfg.winter_battery_delta)) ? Number(cfg.winter_battery_delta) : 9;
const requiredMarginC=Math.max(0,Math.min(20,
    (marginInput!==null&&marginInput!==undefined&&Number.isFinite(Number(marginInput)))?
        Number(marginInput):defaultMargin));
const r2=n=>Math.round(n*100)/100;
const r3=n=>Math.round(n*1000)/1000;
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const finite=n=>typeof n==='number'&&Number.isFinite(n);
function localKey(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
function midnight(offset){let d=new Date(now);return new Date(d.getFullYear(),d.getMonth(),d.getDate()+offset);}
function fail(reason){
    flow.set(PLAN_KEY,{valid:false,shadowOnly:true,version:'3.3',updatedTs:now,reason,
        status:'SMART-planning v3.3: '+reason});
    flow.set(SCHEDULE_KEY,[]);
    const __ms=Date.now()-__smartT0;
    __mark('untilFail');
    flow.set('smart_optimiser_timing_v1',{ts:Date.now(),ms:__ms,result:'FAIL',reason,sections:__sections});
    node.status({fill:'yellow',shape:'ring',text:'SMART shadow: '+reason+' · '+__ms+' ms'});
    return null;
}
function median(a){
    if(!Array.isArray(a))return null;
    const v=a.filter(finite).slice().sort((a,b)=>a-b);
    if(!v.length)return null;
    const m=v.length>>1;return v.length%2?v[m]:(v[m-1]+v[m])/2;
}
// v3.4 DEMAND MODEL — forecast from recently MEASURED quarters.
// Problem found in the 1-10 Nov data: the old model (median of the learned
// profile x1.15 x cold uplift x median-of-ratios calibration) forecast 233 kWh
// where 348 kWh was really used (-33%). The heat pump runs in heavy 6-13 kW
// blocks (around 00:30-03:30 and 12:00-15:00). A median ignores such blocks,
// and the median-of-ratios calibration even pushed the forecast DOWN (x0.86).
// New model (backtest 4-10 Nov: total 0%, middag -15%, avond +1%):
//  1. Base = recency-weighted MEAN of the measured home load (excl. EV) in the
//     same quarter of the day on the previous days (half-life 3 days, max 20
//     days, at least 2 values). Source: the measured quarters that the learner
//     stores in ems_learning_profile.smartForecastCalibrationV1.samples.
//  2. Temperature scale per band (<0, <5, <10, >=10 C): energy-weighted
//     sum(actual)/sum(base) over the previous 7 days in the same band, using
//     the same base calculated with only the data known before that day.
//     Needs >5 kWh of base energy; bounded 0.7-1.6; 1.0 without temperature.
//  3. Fallback: recency-weighted mean of the learned weekday/weekend profile,
//     then the fixed fallback. Minimum 0.25 kWh/quarter, maximum 6 kWh/quarter.
// No fixed +15% buffer and no assumed % per degree any more.
// Profitability thresholds, PV forecast and inverter safety are unchanged.
const DEMAND_MIN_KWH_PER_QUARTER=0.25;
const DEMAND_MAX_KWH_PER_QUARTER=6;
const DEMAND_HALF_LIFE_DAYS=3, DEMAND_MAX_DAYS=20, DEMAND_MIN_VALUES=2;
const TEMP_SCALE_WINDOW_DAYS=7, TEMP_SCALE_MIN_BASE_KWH=5;
const TEMP_SCALE_MIN=0.7, TEMP_SCALE_MAX=1.6;
const HEATING_REFERENCE_C=10; // diagnostics only (cold-quarter count)
const WEATHER_MAX_AGE_MS=12*3600000;
const storedLearn=flow.get('ems_learning_profile') || {};
const smartCal=(storedLearn.smartForecastCalibrationV1 &&
    storedLearn.smartForecastCalibrationV1.version===1)
    ? storedLearn.smartForecastCalibrationV1 : {};
const smartCalMode=cfg.ems_learning_holiday===true?'holiday':'normal';
function weatherBand(t){
    return t<0?'VERY_COLD':t<5?'COLD':t<10?'COOL':'MILD';
}
const forecastWeather=flow.get('ems_temperature_forecast_v1') || {};
const weatherAgeMs=now-Number(forecastWeather.lastSuccessTs);
const weatherValid=Array.isArray(forecastWeather.hourly) &&
    forecastWeather.hourly.length>=24 &&
    Number.isFinite(weatherAgeMs) && weatherAgeMs>=0 &&
    weatherAgeMs<WEATHER_MAX_AGE_MS;
const weatherByHour=new Map();
if(weatherValid){
    for(const row of forecastWeather.hourly){
        if(row && finite(row.ts) && finite(row.c))
            weatherByHour.set(row.ts,row.c);
    }
}
function forecastTempAtMs(ms){
    if(!weatherValid)return null;
    const hourMs=Math.floor(ms/3600000)*3600000;
    const t=weatherByHour.get(hourMs);
    return finite(t)?t:null;
}
// Local calendar day number (noon based, so DST changes do not shift days).
function dayNoOf(date){
    return Math.round(new Date(date.getFullYear(),date.getMonth(),date.getDate(),12).getTime()/86400000);
}
const todayNo=dayNoOf(new Date(now));
// Index of measured quarters: per quarter-of-day, chronological [dayNo, kWh].
const measuredByQ=[];for(let i=0;i<96;i++)measuredByQ.push([]);
const measuredRows=[]; // {day,q,kwh,band}
{
    const seen=new Set();
    const rows=Array.isArray(smartCal.samples)?smartCal.samples:[];
    const oldestDay=todayNo-(DEMAND_MAX_DAYS+TEMP_SCALE_WINDOW_DAYS+2);
    for(const r of rows){
        if(!Array.isArray(r)||r[4]!==smartCalMode)continue;
        const startMs=Number(r[0]),kwh=Number(r[2]);
        if(!Number.isFinite(startMs)||!Number.isFinite(kwh)||kwh<0||kwh>DEMAND_MAX_KWH_PER_QUARTER)continue;
        if(startMs+QMS>now)continue;
        const at=new Date(startMs),day=dayNoOf(at);
        if(day<oldestDay)continue;
        const q=at.getHours()*4+Math.floor(at.getMinutes()/15),key=day*96+q;
        if(q<0||q>95||seen.has(key))continue;
        seen.add(key);
        const t=r[3]===null||r[3]===undefined||r[3]===''?NaN:Number(r[3]);
        measuredByQ[q].push([day,kwh]);
        measuredRows.push({day,q,kwh,band:Number.isFinite(t)?weatherBand(t):null});
    }
    for(const list of measuredByQ)list.sort((a,b)=>a[0]-b[0]);
}
const measuredDayCount=new Set(measuredRows.map(x=>x.day)).size;
// Recency-weighted mean of measured load in quarter q on days BEFORE 'day'.
const recentBaseCache=new Map();
function recentMeasuredBase(day,q){
    const key=day*96+q;
    if(recentBaseCache.has(key))return recentBaseCache.get(key);
    const list=measuredByQ[q];
    let end=list.length;while(end>0&&list[end-1][0]>=day)end--;
    const start=Math.max(0,end-DEMAND_MAX_DAYS);
    let sw=0,sx=0,n=0;
    for(let i=start;i<end;i++){
        const w=Math.pow(0.5,(day-list[i][0])/DEMAND_HALF_LIFE_DAYS);
        sw+=w;sx+=w*list[i][1];n++;
    }
    const v=n>=DEMAND_MIN_VALUES&&sw>0?sx/sw:null;
    recentBaseCache.set(key,v);
    return v;
}
// Energy-weighted temperature scale for one band, using only days before 'day'.
const tempScaleCache=new Map();
function temperatureScale(day,band){
    const key=day+'|'+band;
    if(tempScaleCache.has(key))return tempScaleCache.get(key);
    let num=0,den=0,n=0;
    for(const r of measuredRows){
        if(r.band!==band||r.day>=day||day-r.day>TEMP_SCALE_WINDOW_DAYS)continue;
        const b=recentMeasuredBase(r.day,r.q);
        if(b===null)continue;
        num+=r.kwh;den+=b;n++;
    }
    const ready=den>TEMP_SCALE_MIN_BASE_KWH;
    const res={factor:ready?clamp(num/den,TEMP_SCALE_MIN,TEMP_SCALE_MAX):1,ready,
        quarters:n,actualKwh:num,baseKwh:den,rawRatio:den>0?num/den:null};
    tempScaleCache.set(key,res);
    return res;
}
const homeBaseCache=new Map(),homeAdjustedCache=new Map();
const demandBandsUsed={};
function homeFallback(q){let h=Math.floor(q/4);return h<6||h>=22?0.25:0.5;}
function profileRecencyMean(samples){
    if(!Array.isArray(samples))return null;
    const v=samples.filter(x=>finite(x)&&x>=0&&x<=DEMAND_MAX_KWH_PER_QUARTER);
    if(v.length<DEMAND_MIN_VALUES)return null;
    let sw=0,sx=0;
    for(let i=0;i<v.length;i++){ // chronological: last element is newest
        const w=Math.pow(0.5,(v.length-1-i)/DEMAND_HALF_LIFE_DAYS);
        sw+=w;sx+=w*v[i];
    }
    return sx/sw;
}
// Base forecast (before temperature scale) for day offset 0/1/2.
function homeForecastRaw(offset){
    if(homeBaseCache.has(offset))return homeBaseCache.get(offset);
    const result=new Array(96),source=new Array(96);
    const day=dayNoOf(midnight(offset));
    const profiles=flow.get('ems_learning_profile')||{};
    const profile=(profiles.normal||profiles.holiday)?
        ((cfg.ems_learning_holiday===true?profiles.holiday:profiles.normal)||{}):profiles;
    const d=midnight(offset).getDay();
    const key=(d===0||d===6)?'home_weekend_samples':'home_weekday_samples';
    for(let i=0;i<96;i++){
        const m=recentMeasuredBase(day,i);
        if(m!==null){result[i]=m;source[i]='measured_recent';continue;}
        const p=profileRecencyMean(Array.isArray(profile[key])?profile[key][i]:null);
        if(p!==null){result[i]=p;source[i]='learned_profile';continue;}
        result[i]=homeFallback(i);source[i]='fixed_fallback';
    }
    result.source=source;
    homeBaseCache.set(offset,result);
    return result;
}
function homeForecast(offset){
    if(homeAdjustedCache.has(offset))return homeAdjustedCache.get(offset);
    const raw=homeForecastRaw(offset);
    const calendarDay=midnight(offset);
    const day=dayNoOf(calendarDay);
    const result=raw.map((v,q)=>{
        // Local calendar hour, while weather timestamps are absolute UTC epochs.
        const slotDate=new Date(calendarDay.getFullYear(),calendarDay.getMonth(),calendarDay.getDate(),
            Math.floor(q/4), (q%4)*15, 0, 0);
        const temp=forecastTempAtMs(slotDate.getTime());
        let factor=1;
        if(temp!==null){
            const band=weatherBand(temp),ts=temperatureScale(day,band);
            factor=ts.factor;
            demandBandsUsed[band]=ts;
        }
        const base=finite(v)&&v>=0?v:homeFallback(q);
        return Math.min(DEMAND_MAX_KWH_PER_QUARTER,Math.max(DEMAND_MIN_KWH_PER_QUARTER,base*factor));
    });
    homeAdjustedCache.set(offset,result);
    return result;
}
// v4.11.0 HEAT PUMP IN THE DEMAND FORECAST (user 4/12).
// The heat pump is ~65 % of the home load (25/11-4/12) and runs in blocks that the
// warmtepomp-planner itself schedules (heating day plan + hot-water runs). The history
// mean smears those blocks. Backtest 27/11-4/12: quarter |error| 426 kWh -> 223 kWh
// with a perfect heat-pump schedule. New, per quarter, when both are available:
//   forecast = recency-weighted mean of (measured home - measured heat pump) for that
//              quarter of the day (learned from now on, >= 2 days)
//            + k x planned heat-pump kWh from global wp_forecast (heating plan per half
//              hour + planned hot-water runs), k = measured / planned over the last 7 days
//              (energy weighted, 0.6-1.6, 1.0 until 10 kWh planned).
// Otherwise (no split data yet, plan older than 2 h, beyond the 24 h plan, heating plan
// off e.g. fireplace/manual) the v3.4 model below is used unchanged.
// Samples: [start, predicted, measured, tempC, bucket, heatPumpKwh|null, plannedHpKwh|null,
// plannedDhwKwh|null] (index 5-7 added by the learner from v4.11.0). Separate factors for
// heating (planner model) and hot water (peak-guard power): 4/12 hot water measured
// 2.3-2.8 kWh/quarter vs 3.1 planned. A quarter where the Ecodan counter exceeds the
// measured home load (+0.15 kWh) is ignored: the FTC also counts a booster that drew
// nothing (4/12 04:15: counter 1.5 kWh, home 0.25 kWh).
const WP_SPLIT_MIN_VALUES=2, WP_PLAN_MAX_AGE_MS=2*3600000, WP_K_MIN=0.6, WP_K_MAX=1.6, WP_K_MIN_PLANNED_KWH=10;
const nonWpByQ=[];for(let i=0;i<96;i++)nonWpByQ.push([]);
let wpKA=0,wpKP=0,wpKN=0,wpDA=0,wpDP=0,wpDN=0;
{
    const seen=new Set(), rows=Array.isArray(smartCal.samples)?smartCal.samples:[];
    for(const r of rows){
        if(!Array.isArray(r)||r[4]!==smartCalMode||r.length<6)continue;
        const startMs=Number(r[0]),kwh=Number(r[2]),wp=r[5]===null||r[5]===undefined?NaN:Number(r[5]);
        if(!Number.isFinite(startMs)||!Number.isFinite(kwh)||!Number.isFinite(wp)||wp<0||kwh<0||kwh>DEMAND_MAX_KWH_PER_QUARTER)continue;
        if(wp>kwh+0.15)continue;   // FTC counter not plausible (booster counted, nothing drawn)
        if(startMs+QMS>now)continue;
        const at=new Date(startMs),day=dayNoOf(at),q=at.getHours()*4+Math.floor(at.getMinutes()/15),key=day*96+q;
        if(q<0||q>95||seen.has(key)||day<todayNo-DEMAND_MAX_DAYS)continue;
        seen.add(key);
        nonWpByQ[q].push([day,Math.max(0,kwh-wp)]);
        const pl=r[6]===null||r[6]===undefined?NaN:Number(r[6]);
        const pd=r[7]===null||r[7]===undefined?0:Number(r[7]);
        if(Number.isFinite(pl)&&pl>=0&&day>=todayNo-7){
            if(Number.isFinite(pd)&&pd>=0.3){wpDA+=wp;wpDP+=pl;wpDN++;}   // hot-water quarter
            else if(!(pd>0)){wpKA+=wp;wpKP+=pl;wpKN++;}                    // heating only
        }
    }
    for(const list of nonWpByQ)list.sort((a,b)=>a[0]-b[0]);
}
const wpKReady=wpKP>=WP_K_MIN_PLANNED_KWH;
const wpK=wpKReady?clamp(wpKA/wpKP,WP_K_MIN,WP_K_MAX):1;
const wpDReady=wpDP>=WP_K_MIN_PLANNED_KWH/2;
const wpKD=wpDReady?clamp(wpDA/wpDP,WP_K_MIN,WP_K_MAX):0.8;   // 4/12: 2.3-2.8 measured vs 3.1 planned
const nonWpCache=new Map();
function nonWpBase(day,q){
    const key=day*96+q;
    if(nonWpCache.has(key))return nonWpCache.get(key);
    const list=nonWpByQ[q];
    let end=list.length;while(end>0&&list[end-1][0]>=day)end--;
    const start=Math.max(0,end-DEMAND_MAX_DAYS);
    let sw=0,sx=0,n=0;
    for(let i=start;i<end;i++){const w=Math.pow(0.5,(day-list[i][0])/DEMAND_HALF_LIFE_DAYS);sw+=w;sx+=w*list[i][1];n++;}
    const v=n>=WP_SPLIT_MIN_VALUES&&sw>0?sx/sw:null;
    nonWpCache.set(key,v);
    return v;
}
const wpFc=global.get('wp_forecast')||{};
const wpFcAgeMs=now-Number(wpFc.ts);
const wpPlanSteps=Array.isArray(wpFc.plan)?wpFc.plan.filter(x=>Array.isArray(x)&&finite(Number(x[0]))&&finite(Number(x[1]))&&Number(x[1])>=0):[];
const wpPlanFresh=Number.isFinite(wpFcAgeMs)&&wpFcAgeMs>=0&&wpFcAgeMs<=WP_PLAN_MAX_AGE_MS&&wpPlanSteps.length>=4;
const wpPlanEndMs=wpPlanFresh?Math.max(...wpPlanSteps.map(x=>Number(x[0])+1800000)):0;
const wpDhw=Array.isArray(wpFc.dhw)?wpFc.dhw.filter(x=>Array.isArray(x)&&finite(Number(x[0]))&&finite(Number(x[1]))&&Number(x[1])>Number(x[0])):[];
// Planned heat-pump kWh {heat, dhw} in the quarter starting at startMs (uncorrected), or null.
function wpPlanKwh(startMs){
    if(!wpPlanFresh||startMs+QMS>wpPlanEndMs)return null;
    let heat=0,found=false;
    for(const st of wpPlanSteps){
        const a=Number(st[0]),b=a+1800000,ov=Math.max(0,Math.min(b,startMs+QMS)-Math.max(a,startMs));
        if(ov>0){heat+=Number(st[1])*ov/1800000;found=true;}
    }
    if(!found)return null;
    let dhw=0;
    for(const r of wpDhw){
        const ov=Math.max(0,Math.min(Number(r[1]),startMs+QMS)-Math.max(Number(r[0]),startMs));
        const w=finite(Number(r[2]))&&Number(r[2])>0?Number(r[2]):12500;
        dhw+=w/1000*ov/3600000;
    }
    return {heat,dhw,total:Math.min(DEMAND_MAX_KWH_PER_QUARTER,heat+dhw)};
}
const wpSplitUsed={quarters:0,plannedKwh:0,heatPumpKwh:0};
// Home kWh for one quarter: split model when possible, else the v3.4 model.
function homeQuarter(dayOffset,q,startMs){
    const plan=wpPlanKwh(startMs),base=nonWpBase(dayNoOf(midnight(dayOffset)),q);
    if(plan!==null&&base!==null){
        const wp=Math.min(DEMAND_MAX_KWH_PER_QUARTER,wpK*plan.heat+wpKD*plan.dhw);
        return {kwh:Math.min(DEMAND_MAX_KWH_PER_QUARTER,Math.max(DEMAND_MIN_KWH_PER_QUARTER,base+wp)),wp,plan:plan.total,planDhw:plan.dhw,src:'wp_plan'};
    }
    return {kwh:(home[dayOffset]||homeForecast(dayOffset))[q],wp:null,plan:plan===null?null:plan.total,planDhw:plan===null?null:plan.dhw,src:null};
}
function datedPriceSlots(offset){
    const name=offset===0?'day_price_slots':'day_ahead_price_slots';
    const start=midnight(offset).getTime(),end=midnight(offset+1).getTime();
    const expected=(end-start)/QMS,rows=flow.get(name);
    if(![92,96,100].includes(expected)||!Array.isArray(rows)||rows.length!==expected||
       flow.get(name+'_date')!==localKey(new Date(start)))return null;
    for(let i=0;i<rows.length;i++){
        const s=rows[i];
        if(!s||s.start_ms!==start+i*QMS||!finite(s.afname_c_kwh)||!finite(s.injectie_c_kwh))return null;
    }
    return rows;
}
if(flow.get('price_data_valid')!==true)return fail('Prices not validated');
const today=datedPriceSlots(0);
if(!today)return fail('Dated today prices missing/incomplete');
const tomorrow=flow.get('day_ahead_price_available')===true?datedPriceSlots(1):null;
const soc=flow.get('Battery_Soc');
if(!finite(soc)||soc<0||soc>100||flow.get('battery_modbus_soc_stale')===true)
    return fail('Battery SoC invalid or stale');
const home=[homeForecast(0),homeForecast(1),homeForecast(2)];
__mark('1_inputs_home');await __yield();
// SMART-only dated PV forecast from the existing Forecast.Solar HTTP tap.
// Do NOT use the older corrected array here: its upstream parser carries
// the last nonzero daytime PV value through to 21:45 on sparse responses.
// Both dates use the same short-gap interpolation and learned PV factor.
function smartRawPv(offset){
    const key=offset===0?'today':'tomorrow';
    const raw=flow.get('smart_pv_'+key+'_w');
    const stamp=Number(flow.get('smart_pv_'+key+'_ts'));
    const valid=flow.get('smart_pv_'+key+'_valid')===true&&
        flow.get('smart_pv_'+key+'_date')===localKey(midnight(offset))&&
        finite(stamp)&&stamp>0&&now>=stamp&&now-stamp<3*3600000&&
        Array.isArray(raw)&&raw.length===96&&raw.every(v=>finite(v)&&v>=0);
    return valid?raw:null;
}
const rawTodayPv=smartRawPv(0),rawTomorrowPv=smartRawPv(1);
const todayPvValid=rawTodayPv!==null;
const tomorrowPvValid=rawTomorrowPv!==null;
const p=flow.get('ems_learning_profile')||{};
const pvProfile=(p.normal||p.holiday)?
    ((cfg.ems_learning_holiday===true?p.holiday:p.normal)||{}):p;
const correction=Array.from({length:96},(_,i)=>{
    const v=Array.isArray(pvProfile.pv_factor)?pvProfile.pv_factor[i]:null;
    return finite(v)?clamp(v,0.5,1.3):1;
});
const pv=[rawTodayPv?rawTodayPv.map((w,i)=>w*correction[i]):null,
    rawTomorrowPv?rawTomorrowPv.map((w,i)=>w*correction[i]):null];
// v4.12.0 PV forecast correction, learned from own measurements (user 12/12: no extra account).
// 1. Cautious margin: daily ratio measured PV / planned PV (the corrected forecast of the evening before);
//    from 7 days on, the 25th percentile of the last 30 ratios (the yield reached on 3 out of 4 days,
//    never above 1) scales tomorrow and the not-yet-measured part of today.
// 2. Intraday: today's measured PV so far vs the forecast so far, weighed by the expected energy so far
//    (full weight from 3 kWh), scales the rest of today. Curtailed minutes (PV limit < 10 kW) are skipped.
const PVC_KEY = 'smart_pv_correction_v1', PVC_STORE = 'file';
const pvc = flow.get(PVC_KEY, PVC_STORE) || { version: 1, ratios: [], planned: {}, learnedDay: null };
const pvcQNow = Math.floor((now - midnight(0).getTime()) / QMS);
const pvcToday = localKey(midnight(0)), pvcTomorrow = localKey(midnight(1));
const pvcHist = (flow.get('ems_history_24h') || []).filter(r => r && finite(r.ts) && r.ts >= midnight(0).getTime() && r.ts <= now);
const pvcCurtailed = pvcHist.some(r => finite(r.solar_limit_kw) && r.solar_limit_kw < 9.9 && finite(r.pv_kw) && r.pv_kw > 0.2);
const pvcActualKwh = pvcHist.reduce((a, r) => a + Math.max(0, Number(r.pv_kw) || 0) / 60, 0);
// remember the corrected forecast for tomorrow (last value before midnight = what the night plan used)
if (pv[1] && new Date(now).getHours() >= 18) pvc.planned[pvcTomorrow] = Math.round(pv[1].reduce((a, w) => a + w * 0.25 / 1000, 0) * 100) / 100;
// learn today's ratio once, after 21:00 (PV done), when the planned value exists and nothing was curtailed
if (new Date(now).getHours() >= 21 && pvc.learnedDay !== pvcToday && finite(pvc.planned[pvcToday]) && pvc.planned[pvcToday] >= 1 &&
    pvcHist.length >= 600 && !pvcCurtailed) {
    pvc.ratios.push({ d: pvcToday, r: Math.round(pvcActualKwh / pvc.planned[pvcToday] * 1000) / 1000, fc: pvc.planned[pvcToday], act: Math.round(pvcActualKwh * 100) / 100 });
    pvc.ratios = pvc.ratios.slice(-30); pvc.learnedDay = pvcToday;
}
for (const k of Object.keys(pvc.planned)) if (k < localKey(midnight(-3))) delete pvc.planned[k];
const pvcR = pvc.ratios.map(x => x.r).filter(finite).sort((a, b) => a - b);
const pvcPess = pvcR.length >= 7 ? Math.max(0.3, Math.min(1, pvcR[Math.floor(0.25 * (pvcR.length - 1))])) : 1;
let pvcFcSoFar = 0;
if (pv[0]) for (let q = 0; q < Math.min(96, pvcQNow); q++) pvcFcSoFar += pv[0][q] * 0.25 / 1000;
const pvcW = !pvcCurtailed && pvcFcSoFar >= 0.5 && pvcHist.length >= 30 ? Math.min(1, pvcFcSoFar / 3) : 0;
const pvcIntra = pvcW > 0 ? Math.max(0.2, Math.min(1.5, pvcActualKwh / pvcFcSoFar)) : null;
const pvcFToday = pvcW > 0 ? (1 - pvcW) * pvcPess + pvcW * pvcIntra : pvcPess;
if (pv[0]) pv[0] = pv[0].map((w, q) => q >= pvcQNow ? w * pvcFToday : w);
if (pv[1]) pv[1] = pv[1].map(w => w * pvcPess);
pvc.last = { ts: now, pess: Math.round(pvcPess * 100) / 100, intra: pvcIntra === null ? null : Math.round(pvcIntra * 100) / 100,
    weight: Math.round(pvcW * 100) / 100, today: Math.round(pvcFToday * 100) / 100, days: pvcR.length,
    actualTodayKwh: Math.round(pvcActualKwh * 100) / 100, forecastSoFarKwh: Math.round(pvcFcSoFar * 100) / 100, curtailed: pvcCurtailed };
flow.set(PVC_KEY, pvc, PVC_STORE);

const connected=flow.get('EV_Connected')===true;
const evPtime=Number(flow.get('alfen_actual_power_last_good'));
const evItime=Number(flow.get('alfen_actual_current_last_good'));
const evPFresh=finite(evPtime)&&evPtime>0&&now>=evPtime&&now-evPtime<20000;
const evIFresh=finite(evItime)&&evItime>0&&now>=evItime&&now-evItime<20000;
const evW=connected&&evPFresh?Math.max(0,Number(flow.get('Actual_P_EV'))||0):0;
const evReqKW=connected?Math.max(0,Number(flow.get('ems_ev_kw_target'))||0):0;
const evActive=connected&&(evW>100||evReqKW>0);
const evI1=connected&&evIFresh?Math.max(0,Number(flow.get('Actual_I1_EV'))||0):0;
// v4.12.0: on 1 phase (Alfen register 1215 = 1) the whole EV current is on L1
const evPhSt=flow.get('alfen_phases_v1')||{};
const evOnePhase=evPhSt.reg===1&&Number(evPhSt.ts)>0&&now-Number(evPhSt.ts)<90000;
const assumeEvI1=evActive?Math.max(evI1,evReqKW*1000/(evOnePhase?230:Math.sqrt(3)*400)):0;
const v1raw=Number(flow.get('U1'));
const voltageL1=finite(v1raw)&&v1raw>0?clamp(v1raw,210,250):230;
const homeTs=Number(flow.get('home_calculation_last_ts'));
const gridTs=Number(flow.get('diag_grid_read_ts'));
const homeI1=flow.get('I1_Home_Consumption');
const measuredHomeI1Fresh=finite(homeTs)&&now>=homeTs&&now-homeTs<15000&&
    finite(gridTs)&&now>=gridTs&&now-gridTs<15000&&finite(homeI1)&&
    flow.get('home_consumption_battery_data_stale')!==true;
// -------------------------------------------------------------
// Historic rolling price model. Never treats forecast future prices
// as factual or trains on dates that are not already complete.
// -------------------------------------------------------------
const archive=flow.get('smart_price_history_v32');
const archivedDays=(archive&&Array.isArray(archive.days)?archive.days:[])
    .filter(d=>d&&typeof d.date==='string'&&d.date<localKey(new Date(now))&&
       Array.isArray(d.slots)&&d.slots.length>=90)
    .sort((a,b)=>a.date.localeCompare(b.date));
function mean(arr){return arr.length?arr.reduce((a,b)=>a+b,0)/arr.length:null;}
function variance(arr,avg){return arr.reduce((a,b)=>a+(b-avg)**2,0)/arr.length;}
// Medians of the same (unchanged) history array are computed only once.
const __medCache=new WeakMap();
function med(arr){
    if(!Array.isArray(arr))return median(arr);
    let c=__medCache.get(arr);
    if(c===undefined){c=median(arr);__medCache.set(arr,c);}
    return c;
}
function dayType(date){const d=new Date(date+'T12:00:00').getDay();return d===0||d===6?'WEEKEND':'WEEKDAY';}
function slotQ(r){if(Number.isInteger(r.q))return r.q;return new Date(r.start_ms).getHours()*4+Math.floor(new Date(r.start_ms).getMinutes()/15);}
// Index the archive ONCE per run (same day order and same slot order as the
// previous full scans, so every list and median is identical). Previously
// each call re-scanned all ~45 days x 96 quarters: thousands of calls/run.
const __histTyped=new Map(),__histAll=new Map();
function __histPush(map,key,v){let a=map.get(key);if(!a){a=[];map.set(key,a);}a.push(v);}
for(const d of archivedDays){
    for(const r of (d.slots||[])){
        const q=slotQ(r);
        for(const field of ['buyC','sellC']){
            const v=Number(r[field]);
            if(!Number.isFinite(v))continue;
            __histPush(__histTyped,d.dayType+'|'+q+'|'+field,v);
            __histPush(__histAll,q+'|'+field,v);
        }
    }
}
const __EMPTY=[];
function historicalPrices(type,q,field){
    const typed=__histTyped.get(type+'|'+q+'|'+field)||__EMPTY;
    if(typed.length>=3)return typed;
    return __histAll.get(q+'|'+field)||__EMPTY;
}
const historyStats={weekdayDays:archivedDays.filter(d=>d.dayType==='WEEKDAY').length,
    weekendDays:archivedDays.filter(d=>d.dayType==='WEEKEND').length,
    solarPairedWeekdays:0,solarPairedWeekends:0};
// Correlate the residual daytime purchase tariff (vs its own weekday/weekend
// quarter profile) with daily predicted PV energy. Fit separate slopes for
// weekdays and weekends; do not impose a negative sign by assumption.
function solarRegression(type){
    const days=archivedDays.filter(d=>d.dayType===type&&
       typeof d.pvForecastKwh==='number'&&Number.isFinite(d.pvForecastKwh)&&d.pvForecastKwh>=0);
    const observations=[];
    for(const d of days){
        const residuals=(d.slots||[]).filter(r=>slotQ(r)>=36&&slotQ(r)<72&&
            Number.isFinite(r.buyC)).map(r=>{
            const hist=historicalPrices(type,slotQ(r),'buyC');
            const baseline=med(hist);
            return baseline===null?null:r.buyC-baseline;
        }).filter(Number.isFinite);
        if(residuals.length>=25)observations.push({x:d.pvForecastKwh,y:mean(residuals)});
    }
    const count=observations.length;
    const group=type==='WEEKEND'?'solarPairedWeekends':'solarPairedWeekdays';
    historyStats[group]=count;
    const result={days:count,pearsonR:null,rawSlopeCPerPvKwh:null,meanSolarKwh:null,
        appliedSlopeCPerPvKwh:0,confidence:'INSUFFICIENT'};
    if(count<12)return result;
    const xm=mean(observations.map(z=>z.x)),ym=mean(observations.map(z=>z.y));
    let cov=0,vx=0,vy=0;
    for(const a of observations){cov+=(a.x-xm)*(a.y-ym);vx+=(a.x-xm)**2;vy+=(a.y-ym)**2;}
    if(vx<25||vy<1e-5)return result;
    const raw=cov/vx,pearson=cov/Math.sqrt(vx*vy);
    result.pearsonR=Math.round(pearson*1000)/1000;
    result.rawSlopeCPerPvKwh=Math.round(raw*1000)/1000;
    result.meanSolarKwh=Math.round(xm*100)/100;
    result.confidence=count>=25?'MEDIUM':'LOW';
    // Shrink noisy correlations toward zero (even when positive).
    // Apply only after meaningful sample size, reported without sign assumptions.
    if(Math.abs(pearson)>=0.2){
        const shrink=count/(count+20);
        result.appliedSlopeCPerPvKwh=Math.round(clamp(raw*shrink,-0.5,0.5)*1000)/1000;
    }
    return result;
}
__mark('2_pv_archiveIndex');await __yield();
const correlation={WEEKDAY:solarRegression('WEEKDAY'),WEEKEND:solarRegression('WEEKEND')};
__mark('3_solarRegression');await __yield();
function pvDailyForecast(offset){
    const key=offset===0?'today':offset===1?'tomorrow':null;
    if(!key)return null;
    const raw=flow.get('smart_pv_'+key+'_w');
    const date=localKey(midnight(offset));
    const ts=Number(flow.get('smart_pv_'+key+'_ts'));
    if(flow.get('smart_pv_'+key+'_valid')!==true||
       flow.get('smart_pv_'+key+'_date')!==date||!Array.isArray(raw)||
       raw.length!==96||!Number.isFinite(ts)||now-ts>3*3600000||now<ts)return null;
    return raw.reduce((a,v)=>a+Math.max(0,Number(v)||0)*.25/1000,0);
}
function predictedPrice(atMs){
    const at=new Date(atMs),date=localKey(at),type=dayType(date);
    const q=at.getHours()*4+Math.floor(at.getMinutes()/15);
    const buyList=historicalPrices(type,q,'buyC'),sellList=historicalPrices(type,q,'sellC');
    const last=tomorrow?tomorrow[tomorrow.length-1]:today[today.length-1];
    let buy=med(buyList),sell=med(sellList);
    const groupDays=type==='WEEKEND'?historyStats.weekendDays:historyStats.weekdayDays;
    const confidence=groupDays>=12?'MEDIUM':groupDays>=4?'LOW':'VERY_LOW';
    if(buy===null)buy=last.afname_c_kwh;
    if(sell===null)sell=last.injectie_c_kwh;
    const actualOffset=Math.round((new Date(date+'T12:00:00').getTime()-
        new Date(midnight(0).getFullYear(),midnight(0).getMonth(),midnight(0).getDate(),12).getTime())/(24*3600000));
    const solar=pvDailyForecast(actualOffset),reg=correlation[type];
    let adjustment=0;
    // Apply the PV adjustment only with complete numerical regression data.
    // Prevent invalid historical values from producing NaN prices.
    if (Number.isFinite(solar) && reg &&
        Number.isFinite(reg.meanSolarKwh) &&
        Number.isFinite(reg.appliedSlopeCPerPvKwh) &&
        reg.appliedSlopeCPerPvKwh !== 0) {
        const hour = at.getHours();
        const factor = (hour >= 9 && hour < 18) ? 1 : 0.3;
        const pvDeltaKwh = solar - reg.meanSolarKwh;
        const rawAdjustment = pvDeltaKwh * reg.appliedSlopeCPerPvKwh * factor;
        adjustment = clamp(rawAdjustment, -10, 10);
    }
    buy=clamp(buy+adjustment,-50,200);
    // Injection-price relationship is learned via its own hourly historic median,
    // not assumed to equal the purchase-price shift.
    return {start_ms:atMs,afname_c_kwh:buy,injectie_c_kwh:clamp(sell,-50,150),
        smart_estimated:true,smart_confidence:confidence,smart_type:type,
        smart_price_model_days:groupDays,smart_solar_adjustment_c:adjustment};
}
// Include ALL verified quarters; extend only if less than 24h remain.
const knownEndMs=(tomorrow?midnight(2):midnight(1)).getTime();
const horizonEndMs=Math.max(knownEndMs,Math.ceil((now+MIN_HORIZON_MS)/QMS)*QMS);
const plannedPriceRows=[];
for(const part of [{day:0,rows:today},{day:1,rows:tomorrow}]){
    if(part.rows)for(const row of part.rows){
        if(row.start_ms+QMS>now)plannedPriceRows.push({day:part.day,price:row});
    }
}
let estimatedQuarters=0;
for(let ms=knownEndMs;ms<horizonEndMs;ms+=QMS){
    if(estimatedQuarters>MAX_SLOTS)return fail('Price extrapolation exceeded capacity');
    const p=predictedPrice(ms);
    const at=new Date(ms);
    const day=Math.round((new Date(at.getFullYear(),at.getMonth(),at.getDate(),12).getTime()-
        new Date(midnight(0).getFullYear(),midnight(0).getMonth(),midnight(0).getDate(),12).getTime()) / (24*3600000));
    plannedPriceRows.push({day,price:p});estimatedQuarters++;
}
// Horizon salvage value: learned expected price just AFTER the horizon,
// not a fixed SoC floor. Cap by forecast demand during the next 8h.
// Strong discount when history is thin; NEVER a verified future price.
let terminalBuySamples=[],terminalFutureHomeKwh=0;
for(let ms=horizonEndMs;ms<horizonEndMs+8*3600000;ms+=QMS){
    terminalBuySamples.push(predictedPrice(ms).afname_c_kwh);
    const d=new Date(ms);
    const dayOffset=Math.round((new Date(d.getFullYear(),d.getMonth(),d.getDate(),12).getTime()-
       new Date(midnight(0).getFullYear(),midnight(0).getMonth(),midnight(0).getDate(),12).getTime())/(24*3600000));
    const quarter=d.getHours()*4+Math.floor(d.getMinutes()/15);
    const demand=(home[dayOffset]||homeForecast(dayOffset))[quarter];
    const pvW=dayOffset<2&&pv[dayOffset]!==null?pv[dayOffset][quarter]:0;
    terminalFutureHomeKwh+=Math.max(0,demand-pvW*0.25/1000);
}
const terminalStoredEnergyCapKwh=Math.min(BATTERY_KWH,terminalFutureHomeKwh/ETA_D);
const terminalReferenceBuyC=med(terminalBuySamples)||0;
const completedDays=archivedDays.length;
// Conservative uncertainty discount. This is a terminal OPTION value,
// not guaranteed realised savings. No grid-origin energy may earn it:
// the separate lot audit rejects all unmatched paid grid energy.
const terminalConfidence=completedDays>=20?0.65:completedDays>=8?0.45:0.25;
const terminalStoredValueC=Math.max(0,terminalReferenceBuyC)*ETA_D*terminalConfidence;

__mark('4_priceForecast_terminal');await __yield();
const slots=[];
for(const item of plannedPriceRows){
    const price=item.price;
        if(price.start_ms+QMS<=now)continue;
        const at=new Date(price.start_ms),q=at.getHours()*4+Math.floor(at.getMinutes()/15);
        const fraction=clamp((price.start_ms+QMS-now)/QMS,0,1);
        const hqx=homeQuarter(item.day,q,price.start_ms);   // v4.11.0
        const homeKwh=hqx.kwh*fraction;
        if(hqx.src){wpSplitUsed.quarters++;wpSplitUsed.plannedKwh+=hqx.plan*fraction;wpSplitUsed.heatPumpKwh+=hqx.wp*fraction;}
        // V3.3.1 DIAGNOSTIC ONLY: baseline from the SAME quarter and the SAME
        // 1-kW floor as the adjusted forecast; do not re-run the optimizer.
        // This makes the dashboard's 'before -> after' calculation meaningful.
        const rawQuarter=homeForecastRaw(item.day)[q];
        const homeBaselineKwh=Math.max(DEMAND_MIN_KWH_PER_QUARTER,
            finite(rawQuarter)&&rawQuarter>=0?rawQuarter:homeFallback(q));
        const unadjustedHomeKwh=homeBaselineKwh*fraction;
        const temperatureC=forecastTempAtMs(price.start_ms);
        const pp=(item.day<2 ? pv[item.day] : null);
        const pvKwh=pp===null?0:pp[q]*0.25/1000*fraction;
        const assumeEV=evActive&&price.start_ms<now+EV_PERSIST_MS;
        // For EV load within 60min use measured load, or requested target.
        const EVpowerKw=assumeEV?Math.max(evW/1000,evReqKW):0;
        const evKwh=EVpowerKw*0.25*fraction;
        // PV first supplies total home + active EV demand.
        const grossDemandKwh=homeKwh+evKwh;
        const gridLoadKwh=Math.max(0,grossDemandKwh-pvKwh);
        const surplusPvKwh=Math.max(0,pvKwh-grossDemandKwh);
        const isNow=price.start_ms<=now&&now<price.start_ms+QMS;
        const homeI1A=isNow&&measuredHomeI1Fresh?Math.max(0,homeI1):
            Math.max(0,(homeKwh-(hqx.wp!==null?hqx.wp*fraction*2/3:0))*1000/(0.25*Math.max(0.00001,fraction)*voltageL1));   // v4.11.0: heat pump 3-phase
        const L1HeadroomKw=clamp((L1_LIMIT_A-homeI1A-(assumeEV?assumeEvI1:0))*voltageL1/1000,0,BAT_CHARGE_KW);
        if(!finite(grossDemandKwh)||!finite(pvKwh)||!finite(gridLoadKwh))return fail('Non-finite load/PV forecast');
        slots.push({startMs:price.start_ms,day:item.day,quarter:q,buyC:price.afname_c_kwh,
            sellC:price.injectie_c_kwh,fraction,homeKwh,evKwh,pvKwh,gridLoadKwh,
            surplusPvKwh,evAssumed:assumeEV,l1GridHeadroomKw:L1HeadroomKw,
            unadjustedHomeKwh,temperatureC,homeSource:hqx.src||'v34',heatPumpKwh:hqx.wp===null?null:hqx.wp*fraction,
            l1ExportHeadroomKw:clamp((L1_LIMIT_A-1)*voltageL1/1000-
                surplusPvKwh/(0.25*Math.max(0.00001,fraction))/3,0,BAT_DISCHARGE_KW),
            priceEstimated:price.smart_estimated===true,
            priceConfidence:price.smart_confidence||'VERIFIED',
            priceModelDayType:price.smart_type||null,
            maxChargeStoredKw:BAT_CHARGE_KW});
}
if(!slots.length||slots.length>MAX_SLOTS)return fail('Unexpected horizon length');
// Dynamic programming: cost of serving net household/EV demand and value
// of exported PV (when export is profitable). If injection is negative,
// the model assumes surplus PV can be curtailed instead of sold at a loss.
// Grid charge gets an extra opportunity-cost penalty equal to the
// user-requested required net benefit per delivered home kWh. PV charge
// does NOT get that penalty; its opportunity cost is lost injection revenue.
// Existing stored battery energy likewise does not get the grid-charge penalty.
// Battery discharge is never allocated to EV: it is disabled while EV load
// is currently/persistently predicted and never exceeds home-only net load.
// ================================================================
// SMART v3.3: conservative paid-grid provenance audit
// ================================================================
// Model choices are still computed by the v3.2 price/PV/home DP.
// DIFFERENCE: a proposed paid-grid charging lot must be fully paired
// with a LATER VERIFIED home-discharge quarter whose net benefit is
// >= the *current dashboard* margin after 93% charge/discharge loss.
// Grid energy remaining at the horizon cannot earn speculative salvage.
// If a proposed path breaks these requirements, disallow the culprit
// charging QUARTER, optimise again, then audit the new path. This is a
// deliberately conservative feasible solution, NOT a mathematical proof
// of globally optimal energy-source allocation in mixed cases.
// ================================================================
__mark('5_slots');
const count=slots.length;
const initialState=clamp(Math.round(soc*BATTERY_KWH/100/STEP),0,MAX_E);
function socLimitKw(storedKwh){
    const x=100*storedKwh/BATTERY_KWH;
    return x<=95?5:x<=96?4:x<=97?3:x<=98?2:x<100?1:0;
}
// Pre-calculate necessary economic eligibility using ONLY verified slots.
// No estimated price is allowed to certify the margin of paid grid energy.
const gridPreEligible=slots.map((s,t)=>{
    if(s.priceEstimated)return false;
    for(let u=t+1;u<count;u++){
        const f=slots[u];
        if(!f.priceEstimated&&!f.evAssumed&&f.gridLoadKwh>0.001&&
           f.buyC-s.buyC/(ETA_C*ETA_D)>=requiredMarginC-1e-8)return true;
    }
    return false;
});
// v3.5 EXPORT (phase A = shadow only): paid grid energy may also be eligible
// when a LATER verified injection price beats purchase/losses + user margin.
const EXPORT_MIN_KWH=0.1;
// v3.6 LIVE EXPORT: dashboard switch 'SMART export naar net' (flow
// smart_export_enabled). Not set = ON. When ON, the plan the Engine executes
// may export battery energy; the Engine re-checks EV, live injection price
// and the L1 limit every 5 s.
const exportEnabled=flow.get('smart_export_enabled')!==false;
const gridPreEligibleExport=slots.map((s,t)=>{
    if(gridPreEligible[t])return true;
    if(s.priceEstimated)return false;
    for(let u=t+1;u<count;u++){
        const f=slots[u];
        if(!f.priceEstimated&&!f.evAssumed&&f.l1ExportHeadroomKw>0.05&&
           f.sellC>=ETA_D*terminalReferenceBuyC&&
           f.sellC-s.buyC/(ETA_C*ETA_D)>=requiredMarginC-1e-8)return true;
    }
    return false;
});
// v3.4.9: the audited passes call solve() several times with only a few quarters
// changed (grid charging disabled / discharge forbidden). The DP runs backwards,
// so every quarter AFTER the last changed one has exactly the same value function
// as in the previous pass: reuse those (same arithmetic, identical result).
const __solveCache=[null,null];
// v4.14.2 (27-30/12: 10-25 passes, 1,1-1,8 s per run on the Pi -> Node-RED LAG): strategy B and
// the export plan often call solve() again with EXACTLY the same configuration as an earlier pass
// (same allowed grid quarters, same no-discharge quarters, same export flag and forced first input).
// solve() is deterministic for one run, so the earlier result is reused (identical object, result
// and audit). Only within this run; nothing is kept between runs.
const __solveMemo=new Map();
let __solveMemoHits=0,__solveRuns=0;
function solve(disabledGrid, forcedFirstGridInputKwh=0, opt){
    const allowExport=!!(opt&&opt.allowExport);
    const preEligible=allowExport?gridPreEligibleExport:gridPreEligible;
    // v3.4.7: quarters (estimated price) where discharge is not allowed in this pass.
    const noDis=(opt&&opt.noDischarge)||null;
    const cfgGrid=new Uint8Array(count),cfgNoDis=new Uint8Array(count);
    for(let t=0;t<count;t++){cfgGrid[t]=preEligible[t]&&!disabledGrid.has(t)?1:0;cfgNoDis[t]=noDis&&noDis.has(t)?1:0;}
    const __key=(allowExport?'X':'N')+String(forcedFirstGridInputKwh)+'|'+cfgGrid.join('')+'|'+cfgNoDis.join('');
    const __hit=__solveMemo.get(__key);
    if(__hit){__solveMemoHits++;return __hit;}
    __solveRuns++;
    const __res=__solveCore(cfgGrid,cfgNoDis,allowExport,forcedFirstGridInputKwh);
    __solveMemo.set(__key,__res);
    return __res;
}
function __solveCore(cfgGrid,cfgNoDis,allowExport,forcedFirstGridInputKwh){
    const moves=new Array(count);
    const V=new Array(count);
    const cache=__solveCache[allowExport?1:0];
    let startT=count-1;
    // Marginal value (cents per stored kWh) of keeping energy for *later*.
    // Capture the already-computed future value function before solving the
    // current partial quarter; this costs O(1), not a finer full DP grid.
    let futureMarginalStoredCperKwh=null,valueAfterFirst=null;
    let next=new Float64Array(MAX_E+1);
    for(let e=0;e<=MAX_E;e++)next[e]=
        -terminalStoredValueC*Math.min(e*STEP,terminalStoredEnergyCapKwh);
    if(cache){
        let d=count-1;
        while(d>=1&&cache.grid[d]===cfgGrid[d]&&cache.noDis[d]===cfgNoDis[d])d--;
        for(let t=count-1;t>d;t--){V[t]=cache.V[t];moves[t]=cache.moves[t];}
        if(d<count-1){next=cache.V[d+1];startT=d;}
    }
    for(let t=startT;t>=0;t--){
        moves[t]=new Int16Array(MAX_E+1);
        if(t===0)valueAfterFirst=next;
        if(t===0 && initialState>=1){
            const delta=next[initialState-1]-next[initialState];
            futureMarginalStoredCperKwh=Number.isFinite(delta)?delta/STEP:null;
        }
        const s=slots[t],current=new Float64Array(MAX_E+1);
        const exportRate=Math.max(0,s.sellC);
        const base=s.gridLoadKwh*s.buyC-s.surplusPvKwh*exportRate;
        const gridOK=cfgGrid[t]===1;
        const gridCapKwh=s.l1GridHeadroomKw*0.25*s.fraction+1e-8;
        // Battery export only at a positive injection price, never with EV.
        // Also: verified price only, and not below what that kWh is expected to
        // save at home after the horizon (prevents dumping at the horizon end).
        const exportCapStored=allowExport&&s.sellC>0&&!s.evAssumed&&!s.priceEstimated&&
            s.sellC>=ETA_D*terminalReferenceBuyC?
            s.l1ExportHeadroomKw*0.25*s.fraction/ETA_D:0;
        const sSurplus=s.surplusPvKwh,sBuy=s.buyC,sSell=s.sellC,sLoad=s.gridLoadKwh,sFrac=s.fraction;
        const canDis=!s.evAssumed && cfgNoDis[t]!==1;
        const disCapStored=Math.min(BAT_DISCHARGE_KW*0.25*sFrac/ETA_D,sLoad/ETA_D+exportCapStored);
        const exportMinKwh=EXPORT_MIN_KWH*sFrac;
        for(let e=0;e<=MAX_E;e++){
            const stored=e*STEP;
            const forceNow=t===0 && e===initialState && forcedFirstGridInputKwh>0;
            let best=forceNow?Infinity:base+next[e],bestMove=0;
            const maxStoredUp=Math.min(BAT_CHARGE_KW,socLimitKw(stored))*
                0.25*sFrac*ETA_C;
            const up=Math.max(0,Math.min(MAX_E-e,
                Math.floor((maxStoredUp+1e-9)/STEP)));
            for(let k=1;k<=up;k++){
                const inputKwh=k*STEP/ETA_C;
                const fromPv=Math.min(sSurplus,inputKwh);
                const fromGrid=Math.max(0,inputKwh-fromPv);
                // v3.4.9: fromGrid never decreases with k, so once a step is not
                // allowed (no grid charging / beyond L1 headroom) no larger step is
                // either: stop instead of testing the rest (identical result, faster).
                if(fromGrid>1e-8&&!gridOK)break;
                if(fromGrid>gridCapKwh)break;
                if(forceNow && fromGrid+1e-8<forcedFirstGridInputKwh)continue;
                const premium=requiredMarginC*fromGrid*ETA_C*ETA_D;
                const cost=base+fromPv*exportRate+fromGrid*sBuy+premium+next[e+k];
                if(cost<best-1e-8){best=cost;bestMove=k;}
            }
            if(canDis && !forceNow){
                const maxStoredDown=Math.min(disCapStored,stored);
                const down=Math.max(0,Math.min(e,
                    Math.floor((maxStoredDown+1e-9)/STEP)));
                for(let k=1;k<=down;k++){
                    const delivered=k*STEP*ETA_D;
                    const toHome=Math.min(delivered,sLoad);
                    // No rounding-sized exports: an export part must be >=0.4 kW.
                    if(delivered-toHome>1e-9&&delivered-toHome<exportMinKwh)continue;
                    const cost=base-toHome*sBuy-(delivered-toHome)*sSell+next[e-k];
                    if(cost<best-1e-8){best=cost;bestMove=-k;}
                }
            }
            current[e]=best;moves[t][e]=bestMove;
        }
        V[t]=current;
        next=current;
    }
    __solveCache[allowExport?1:0]={grid:cfgGrid,noDis:cfgNoDis,V,moves};
    let state=initialState;
    const schedule=[],trace=[];
    let baseCents=0,netCents=0,penaltyCents=0;
    let chargeGrid=0,chargePv=0,discharge=0,exportPv=0,curtailPv=0,exportBattery=0;
    let firstGridCharge=null,firstPvCharge=null,firstDischarge=null;
    let marginChargeSlots=0;
    for(let i=0;i<count;i++){
        const s=slots[i],move=moves[i][state],socBefore=r2(state*STEP/BATTERY_KWH*100);
        const inKwh=move>0?move*STEP/ETA_C:0;
        const fromPv=Math.min(s.surplusPvKwh,inKwh),fromGrid=Math.max(0,inKwh-fromPv);
        const deliveredAll=move<0?-move*STEP*ETA_D:0;
        const delivered=Math.min(deliveredAll,s.gridLoadKwh);
        const batteryExport=deliveredAll-delivered;
        const exported=Math.max(0,s.surplusPvKwh-fromPv)*(s.sellC>0?1:0);
        const curtailed=s.sellC<=0?Math.max(0,s.surplusPvKwh-fromPv):0;
        const slotPenalty=fromGrid*ETA_C*ETA_D*requiredMarginC;
        const original=s.gridLoadKwh*s.buyC-s.surplusPvKwh*Math.max(0,s.sellC);
        const changed=(s.gridLoadKwh+fromGrid-delivered)*s.buyC-(exported+batteryExport)*s.sellC;
        baseCents+=original;netCents+=changed;penaltyCents+=slotPenalty;
        chargeGrid+=fromGrid;chargePv+=fromPv;discharge+=delivered;exportBattery+=batteryExport;
        exportPv+=exported;curtailPv+=curtailed;
        if(fromGrid>1e-9){if(firstGridCharge===null)firstGridCharge=s.startMs;marginChargeSlots++;}
        if(fromPv>1e-9&&firstPvCharge===null)firstPvCharge=s.startMs;
        if(deliveredAll>1e-9&&firstDischarge===null)firstDischarge=s.startMs;
        state+=move;
        const action=batteryExport>1e-9?'DISCHARGE_EXPORT':delivered>0?'DISCHARGE':fromPv>0&&fromGrid>0?'CHARGE_MIXED':
            fromGrid>0?'CHARGE_GRID':fromPv>0?'CHARGE_PV':'HOLD';
        // Schedule rows are only materialised for the FINAL solution (see
        // __buildSchedule); identical content, built once instead of per pass.
        const stateAfter=state;
        schedule.push(()=>({start_ms:s.startMs,local:new Date(s.startMs).toLocaleString('nl-BE'),
            action,buy_c:r2(s.buyC),injectie_c:r2(s.sellC),home_kwh:r3(s.homeKwh),
            ev_estimated_kwh:r3(s.evKwh),pv_forecast_kwh:r3(s.pvKwh),
            net_load_without_battery_kwh:r3(s.gridLoadKwh),
            battery_charge_pv_kwh:r3(fromPv),battery_charge_grid_kwh:r3(fromGrid),
            battery_discharge_to_home_kwh:r3(delivered),
            battery_discharge_export_kwh:r3(batteryExport),
            price_estimated:s.priceEstimated,price_confidence:s.priceConfidence,
            price_model_day_type:s.priceModelDayType,
            pv_export_kwh:r3(exported),pv_curtail_kwh:r3(curtailed),
            soc_before:socBefore,expected_soc:r2(stateAfter*STEP/BATTERY_KWH*100),
            grid_charge_headroom_kw:r2(s.l1GridHeadroomKw),ev_assumed_active:s.evAssumed}));
        // Preserve FULL PRECISION for provenance; rounded schedule is display only.
        trace.push({index:i,pvInputKwh:fromPv,gridInputKwh:fromGrid,
            deliveredKwh:deliveredAll,deliveredExportKwh:batteryExport,storedRemovedKwh:move<0?-move*STEP:0});
    }
    return {schedule,trace,state,baseCents,netCents,penaltyCents,
        chargeGrid,chargePv,discharge,exportPv,curtailPv,exportBattery,
        firstGridCharge,firstPvCharge,firstDischarge,marginChargeSlots,
        futureMarginalStoredCperKwh,valueAfterFirst};
}
function auditPaidGrid(trace){
    // Accounting convention is intentionally conservative:
    // consume initial and PV-origin stored energy FIRST. Only residual
    // discharge may be credited against paid grid energy.
    let freeStored=initialState*STEP;
    const lots=[];
    let minMargin=Infinity,matchedStored=0,matchedDelivered=0;
    let invalidDelivered=0,invalidRemaining=0;
    const violators=new Set();
    // v3.4.7: discharge quarters that could not certify paid grid energy only
    // because their own price is an ESTIMATE (tomorrow not yet published).
    const sinkViolators=new Set();
    const matches=[];
    for(const tr of trace){
        const s=slots[tr.index];
        freeStored+=tr.pvInputKwh*ETA_C;
        if(tr.gridInputKwh>1e-9){
            lots.push({index:tr.index,price:s.buyC,
                originalStored:tr.gridInputKwh*ETA_C,
                remainingStored:tr.gridInputKwh*ETA_C});
        }
        let take=Math.min(freeStored,tr.storedRemovedKwh);
        freeStored-=take;
        let needsGrid=tr.storedRemovedKwh-take;
        for(const lot of lots){
            if(needsGrid<1e-8)break;
            const used=Math.min(lot.remainingStored,needsGrid);
            if(used<=1e-9)continue;
            lot.remainingStored-=used;needsGrid-=used;
            const valueC=tr.deliveredExportKwh>1e-9?Math.min(s.buyC,s.sellC):s.buyC;
            const netSaving=valueC-lot.price/(ETA_C*ETA_D);
            const eligible=tr.index>lot.index&&!s.priceEstimated&&!slots[lot.index].priceEstimated&&
                !s.evAssumed&&netSaving+1e-8>=requiredMarginC;
            if(!eligible){
                invalidDelivered+=used*ETA_D;
                violators.add(lot.index);
                if(s.priceEstimated&&tr.index>lot.index&&!slots[lot.index].priceEstimated&&!s.evAssumed)
                    sinkViolators.add(tr.index);
            }else{
                matchedStored+=used;
                matchedDelivered+=used*ETA_D;
                minMargin=Math.min(minMargin,netSaving);
                matches.push({chargedAtMs:slots[lot.index].startMs,
                    dischargedAtMs:s.startMs,deliveredKwh:r3(used*ETA_D),
                    actualNetSavingC:r2(netSaving)});
            }
        }
        if(needsGrid>1e-6){
            // Source ledger inconsistency: fail closed on paid grid charging.
            for(const lot of lots)violators.add(lot.index);
            invalidDelivered+=needsGrid*ETA_D;
        }
    }
    let remainingGridStored=0;
    for(const lot of lots){
        if(lot.remainingStored>1e-7){
            remainingGridStored+=lot.remainingStored;
            invalidRemaining+=lot.remainingStored;
            violators.add(lot.index);
        }
    }
    return {passed:violators.size===0&&invalidDelivered<1e-7&&invalidRemaining<1e-7,
        violators,sinkViolators,paidGridLots:lots.length,
        matchedGridDeliveredKwh:matchedDelivered,
        matchedGridStoredKwh:matchedStored,remainingGridStoredKwh:remainingGridStored,
        invalidDeliveredKwh:invalidDelivered,
        minVerifiedNetSavingC:matches.length?minMargin:null,
        matchedPairsSample:matches.slice(0,8)};
}
// Deterministic bounded refinement. If no audited path is found quickly,
// disallow ALL paid grid charging rather than publish an unaudited claim.
async function solveAudited(opt,maxAttempts){
    // Strategy A (v3.3): disallow the culprit CHARGING quarters.
    const A=await solveAuditedA(opt,maxAttempts);
    A.strategy='A';A.noDis=null;
    // v3.4.7 Strategy B: if A had to block charging quarters, also try keeping
    // them and instead forbid discharge in the ESTIMATED-price quarters that
    // the paid grid energy was routed to. Both plans pass the same audit; the
    // better audited objective wins (B must gain > 0.5 c). Never weaker than A.
    if(A.dis.size===0)return A;
    const dis=new Set(),noDis=new Set();let sv=null,au=null,ps=0;
    for(let attempt=0;attempt<maxAttempts;attempt++){
        ps++;
        await __yield();
        sv=solve(dis,0,Object.assign({},opt,{noDischarge:noDis}));
        au=auditPaidGrid(sv.trace);
        if(au.passed)break;
        const b1=noDis.size,b2=dis.size;
        for(const i of au.sinkViolators)noDis.add(i);
        if(noDis.size===b1)for(const i of au.violators)dis.add(i);
        if(noDis.size===b1&&dis.size===b2)break;
    }
    A.ps+=ps;
    if(au.passed&&planObjectiveC(sv)>planObjectiveC(A.sv)+0.5){
        return {sv,au,dis,noDis,ps:A.ps,fb:false,strategy:'B',
            strategyGainC:planObjectiveC(sv)-planObjectiveC(A.sv)};
    }
    return A;
}
async function solveAuditedA(opt,maxAttempts){
    const dis=new Set();let sv=null,au=null,ps=0,fb=false;
    for(let attempt=0;attempt<maxAttempts;attempt++){
        ps++;
        await __yield();
        sv=solve(dis,0,opt);
        au=auditPaidGrid(sv.trace);
        if(au.passed)break;
        const before=dis.size;
        for(const i of au.violators)dis.add(i);
        if(dis.size===before)break;
    }
    if(!au.passed){
        fb=true;
        for(let i=0;i<count;i++)dis.add(i);
        ps++;
        await __yield();
        sv=solve(dis,0,opt);
        au=auditPaidGrid(sv.trace);
    }
    return {sv,au,dis,ps,fb};
}
function planObjectiveC(sv){
    return -sv.netCents-sv.penaltyCents+
        terminalStoredValueC*Math.min(sv.state*STEP,terminalStoredEnergyCapKwh);
}
// The plan WITHOUT export is always solved (same as v3.5). With export ON and
// at least one quarter where export is allowed, the export plan is solved too
// and used ONLY if its audited objective is better: never worse than before.
let chosen=await solveAudited({allowExport:false},12);
let exportPlanEvaluated=false,exportPlanChosen=false,exportPlanGainEur=null;
const anyExportSlot=exportEnabled&&slots.some(s=>s.sellC>0&&!s.evAssumed&&!s.priceEstimated&&
    s.sellC>=ETA_D*terminalReferenceBuyC&&s.l1ExportHeadroomKw>0.05);
if(anyExportSlot){
    exportPlanEvaluated=true;
    const withExport=await solveAudited({allowExport:true},20);
    if(withExport.au.passed){
        const gainC=planObjectiveC(withExport.sv)-(chosen.au.passed?planObjectiveC(chosen.sv):-Infinity);
        exportPlanGainEur=Number.isFinite(gainC)?r3(gainC/100):null;
        if(gainC>0.5&&(withExport.sv.exportBattery||0)>0.05){
            withExport.ps+=chosen.ps;chosen=withExport;exportPlanChosen=true;
        }else chosen.ps+=withExport.ps;
    }
}
const MAIN_OPT_CHOSEN={allowExport:exportPlanChosen,noDischarge:chosen.noDis||null};
const disabledGrid=chosen.dis;
let solved=chosen.sv,audit=chosen.au,passes=chosen.ps,fallbackNoGrid=chosen.fb;
__mark('6_dp_audit');await __yield();
if(!audit.passed)return fail('Grid-origin matching audit failed; no safe recommendation');
const schedule=solved.schedule.map(f=>f());
__mark('7_schedule');await __yield();
const {state,baseCents,netCents,penaltyCents,
    chargeGrid,chargePv,discharge,exportPv,curtailPv,
    firstGridCharge,firstPvCharge,firstDischarge,marginChargeSlots}=solved;
const endStoredKwh=state*STEP;
// Compare final energy with SAME initial-energy salvage baseline.
// Terminal value is an ESTIMATE, not realised cash. Audit above guarantees
// no paid-grid energy may remain in the terminal store.
const terminalValueBaselineC=terminalStoredValueC*
    Math.min(initialState*STEP,terminalStoredEnergyCapKwh);
const terminalValuePlanC=terminalStoredValueC*
    Math.min(endStoredKwh,terminalStoredEnergyCapKwh);
const horizonSavingsC=baseCents-netCents;
const terminalIncrementC=terminalValuePlanC-terminalValueBaselineC;
const adjustedBenefitC=horizonSavingsC+terminalIncrementC;
const objectiveBenefitC=adjustedBenefitC-penaltyCents;
// ================================================================
// REAL-TIME PV FEASIBILITY (read-only; no equipment commands)
// ================================================================
// A forecast PV-charge decision is NOT a claim of available surplus.
// Compare it with fresh observed PV, genuine Home/EV load, actual
// L1 headroom; never silently replace missing solar by paid grid power.
const pvReadTs=Number(flow.get('diag_pv_read_ts'));
const observedPv=flow.get('P_PV');
const observedHome=flow.get('P_Home_Consumption');
const observedEv=flow.get('Actual_P_EV');
const livePvFresh=finite(pvReadTs)&&pvReadTs>0&&now>=pvReadTs&&
    now-pvReadTs<15000&&finite(observedPv)&&observedPv>=0;
const liveHomeFresh=finite(homeTs)&&homeTs>0&&now>=homeTs&&
    now-homeTs<15000&&finite(observedHome)&&observedHome>=0&&
    flow.get('home_consumption_battery_data_stale')!==true;
// The existing Smart Alfen poll router intentionally stops power/current
// polling while a connected EV is idle. A stale power timestamp is then
// expected, and the router explicitly writes Actual_P_EV=0.
// Only accept that zero when the router explicitly says polling is inactive,
// the decoded charge state is explicitly false, and EMS requests no EV power.
// A connected car with an active request or unknown state still needs a fresh
// Alfen power measurement. This is only a SHADOW feasibility estimate.
const evChargeState=flow.get('EV_Charging');
const alfenPollActive=flow.get('alfen_smart_read_active');
const evTargetW=Math.max(0,Number(flow.get('ems_ev_kw_target'))||0)*1000;
const evTargetA=Math.max(0,Number(flow.get('ems_ev_a_target'))||0);
const evPowerMeasuredFresh=evPFresh&&finite(observedEv)&&observedEv>=0;
const evIdleInferredZero=connected&&alfenPollActive===false&&
    evChargeState===false&&evTargetW<=100&&evTargetA<=0.1;
const evKnownZero=!connected||evIdleInferredZero;
const liveEvKnown=evKnownZero||evPowerMeasuredFresh;
const effectiveObservedEvW=evKnownZero?0:
    (evPowerMeasuredFresh?observedEv:null);
const evPowerSource=!connected?'DISCONNECTED_ZERO':
    evIdleInferredZero?'CONNECTED_IDLE_ZERO_FROM_POLL_ROUTER':
    evPowerMeasuredFresh?'FRESH_ALFEN_POWER':'UNKNOWN_STALE';
const liveSolarDataFresh=livePvFresh&&liveHomeFresh&&liveEvKnown&&measuredHomeI1Fresh;
const actualSurplusKw=liveSolarDataFresh?
    Math.max(0,(observedPv-observedHome-effectiveObservedEvW)/1000):null;
const first=schedule[0],f=slots[0];
const firstInput=first.battery_charge_grid_kwh+first.battery_charge_pv_kwh;
const firstRemainingHours=Math.max(0.00001,0.25*f.fraction);
// ---------------------------------------------------------------
// FIRST-QUARTER FRACTIONAL DISCHARGE (read-only economic advice)
// ---------------------------------------------------------------
// The long-horizon DP deliberately remains at 0.1 kWh per stored-energy
// step. At the end of a quarter, the remaining household energy can be
// LESS than one 0.1 kWh step; this would force HOLD even if discharging a
// smaller fraction has positive marginal value. Use the already-calculated
// FUTURE marginal energy value (DP continuation curve) to evaluate only
// this fractional FIRST-slot action. The full DP is not rerun at 0.01 kWh.
//
// This overlay is deliberately separate from the audited DP schedule:
// it buys NO extra grid electricity and never reclassifies grid energy.
// The existing 5-second shadow + physical router still must validate all
// data/EV/safety gates and cap discharge against actual measured demand.
// It does NOT execute a previous command merely because it was previously
// active. An economically unfavourable marginal tail remains HOLD.
let quarterTailDischarge={
    eligible:false,requestedW:0,quarterStartMs:f.startMs,
    planUpdatedTs:now,remainingSec:Math.round(firstRemainingHours*3600),
    marginalStoredValueCperKwh:finite(solved.futureMarginalStoredCperKwh)?
        r2(solved.futureMarginalStoredCperKwh):null,
    immediateStoredValueCperKwh:r2(f.buyC*ETA_D),
    reason:'NOT_NEEDED_OR_NOT_ECONOMIC'
};
if(first.action==='HOLD' && !f.evAssumed && !f.priceEstimated &&
   initialState>0 && f.gridLoadKwh>0.001 &&
   finite(solved.futureMarginalStoredCperKwh)) {
    const maxStoredThisQuarter=Math.min(
        BAT_DISCHARGE_KW*firstRemainingHours/ETA_D,
        f.gridLoadKwh/ETA_D,initialState*STEP);
    // Only address the precisely identified DP granularity dead zone.
    const discretisationBlocks=maxStoredThisQuarter>0 &&
        maxStoredThisQuarter<STEP-1e-8;
    const marginalBenefitCperStoredKwh=
        f.buyC*ETA_D-solved.futureMarginalStoredCperKwh;
    // 0.25 c per stored kWh guards against floating-point/noise and
    // rapidly reversing economic decisions near an equality.
    const profitable=marginalBenefitCperStoredKwh>0.25;
    const rawTailW=Math.min(BAT_DISCHARGE_KW*1000,
        f.gridLoadKwh/firstRemainingHours*1000,
        initialState*STEP*ETA_D/firstRemainingHours*1000);
    const tailW=Math.floor(Math.max(0,rawTailW)/100)*100;
    if(discretisationBlocks && profitable && tailW>=200){
        quarterTailDischarge.eligible=true;
        quarterTailDischarge.requestedW=tailW;
        quarterTailDischarge.reason='FRACTIONAL_DISCHARGE_PROFITABLE';
    } else {
        quarterTailDischarge.reason=!discretisationBlocks ?
            'NOT_A_DP_STEP_LIMIT' : !profitable ?
            'FUTURE_STORED_ENERGY_MORE_VALUABLE' :
            'DISCHARGE_BELOW_MIN_200W';
    }
}

// v3.6 LOAD FOLLOWING in a DISCHARGE quarter. The DP never discharges more
// than the FORECAST home load. When the real load is higher (heat pump), extra
// discharge NOW is still right as long as one stored kWh is worth more now
// (buy price x discharge efficiency) than kept for later. 'later' = the exact
// DP value function after this quarter, averaged over the extra energy (the
// value function is convex, so the average is the conservative test).
// The Engine uses at most plannedKw + extraKw, and never more than measured load.
let loadFollow={allowed:false,reason:'NOT_A_DISCHARGE_QUARTER',extraKw:0,
    quarterStartMs:f.startMs,planUpdatedTs:now};
if((first.action==='DISCHARGE'||first.action==='DISCHARGE_EXPORT')&&
   !f.evAssumed&&!f.priceEstimated&&solved.valueAfterFirst&&solved.trace[0]){
    const V=solved.valueAfterFirst;
    const removed=Math.round(solved.trace[0].storedRemovedKwh/STEP);
    const sA=Math.max(0,initialState-removed);
    const valueNowC=f.buyC*ETA_D;
    const maxSteps=Math.max(0,Math.min(sA,
        Math.floor((BAT_DISCHARGE_KW*firstRemainingHours/ETA_D-removed*STEP)/STEP+1e-9)));
    let m=0;
    for(let k=1;k<=maxSteps;k++){
        const avg=(V[sA-k]-V[sA])/(k*STEP);
        if(Number.isFinite(avg)&&valueNowC-avg>0.25)m=k;else break;
    }
    loadFollow={allowed:m>0,
        reason:m>0?'EXTRA_DISCHARGE_WORTH_MORE_NOW':maxSteps<1?'NO_ENERGY_OR_POWER_LEFT':'STORED_ENERGY_WORTH_MORE_LATER',
        extraStoredKwh:r2(m*STEP),extraKw:r2(m*STEP*ETA_D/firstRemainingHours),
        valueNowCperStoredKwh:r2(valueNowC),
        futureMarginalCperStoredKwh:sA>=1?r2((V[sA-1]-V[sA])/STEP):null,
        quarterStartMs:f.startMs,planUpdatedTs:now};
}
const scheduledPvChargeKw=first.battery_charge_pv_kwh/firstRemainingHours;
const scheduledGridChargeKw=first.battery_charge_grid_kwh/firstRemainingHours;
const liveAllowedPvKw=liveSolarDataFresh?
    Math.min(scheduledPvChargeKw,actualSurplusKw,Math.max(0,f.l1GridHeadroomKw)):
    null;
const liveAllowedTotalKw=liveSolarDataFresh?
    Math.min(BAT_CHARGE_KW,scheduledGridChargeKw+liveAllowedPvKw,
        Math.max(0,f.l1GridHeadroomKw)):
    null;

const forecastMissing=(todayPvValid?[]:['TODAY_PV_MISSING']).concat(horizonEndMs>midnight(1).getTime()&&!tomorrowPvValid?['TOMORROW_PV_MISSING']:[]).concat(horizonEndMs>midnight(2).getTime()?['PV_AFTER_TOMORROW_UNKNOWN']:[]).concat(!tomorrow?['TOMORROW_PRICES_ESTIMATED']:[]).concat(estimatedQuarters?['HISTORICAL_PRICE_EXTRAPOLATION']:[]).concat(estimatedQuarters&&historyStats.weekdayDays+historyStats.weekendDays<14?['PRICE_HISTORY_LOW_CONFIDENCE']:[]);
// SMART economic decision explanation (READ-ONLY metadata).
// This DOES NOT change the DP plan or the command route. It distinguishes
// the price-margin test from the eventual global optimisation outcome.
const gridBuyNowC = f.buyC;
const requiredVerifiedLaterBuyC = gridBuyNowC/(ETA_C*ETA_D) + requiredMarginC;
let bestLaterVerifiedNetC = null;
let bestLaterVerifiedTimeMs = null;
for(let j=1;j<slots.length;j++){
    const later=slots[j];
    // Only later VERIFIED prices with actual predicted grid demand and
    // without predicted EV draw are relevant to the grid-margin precheck.
    if(later.priceEstimated||later.evAssumed||later.gridLoadKwh<=0.001)continue;
    const netC=later.buyC-gridBuyNowC/(ETA_C*ETA_D);
    if(bestLaterVerifiedNetC===null||netC>bestLaterVerifiedNetC){
        bestLaterVerifiedNetC=netC;
        bestLaterVerifiedTimeMs=later.startMs;
    }
}
const gridChargeNowKwh=first.battery_charge_grid_kwh;
const nextPlannedGrid=schedule.find(q=>q.battery_charge_grid_kwh>0.001)||null;
let gridChargeExplanation='';
let gridChargeReasonCode='';
if(gridChargeNowKwh>0.001){
    gridChargeReasonCode='CHARGE_GRID_NOW';
    gridChargeExplanation='Laden van het net gekozen door de planning (24 u+) en de winstcontrole.';
}else if(!gridPreEligible[0]){
    gridChargeReasonCode='MARGIN_NOT_VERIFIED';
    gridChargeExplanation='Geen later kwartier met bevestigde prijs waarin ontladen naar huis de vereiste nettobesparing na batterijverliezen haalt voor stroom die nu gekocht wordt.';
}else if(disabledGrid.has(0)){
    gridChargeReasonCode='GRID_AUDIT_REJECTED';
    gridChargeExplanation='De prijstoets slaagt, maar de voorzichtige winstcontrole keurt laden van het net in dit kwartier af.';
}else if(f.l1GridHeadroomKw<0.1){
    gridChargeReasonCode='L1_CHARGING_LIMIT';
    gridChargeExplanation='De prijstoets slaagt, maar er is te weinig ruimte op fase L1 om te laden.';
}else{
    gridChargeReasonCode='OPTIMISER_PREFERS_OTHER_PLAN';
    gridChargeExplanation='De prijstoets slaagt, maar het totale plan kiest iets anders (bv. verwachte PV, al opgeslagen energie of later kopen). Een prijsverschil alleen garandeert geen laden van het net.';
}
// V3.3.1 READ-ONLY: summarize the already-audited schedule into windows.
// No new optimization run, no new setpoint, no additional Modbus traffic.
const plannedActionWindows=[];
for(const item of schedule){
    const gridKwh=Number(item.battery_charge_grid_kwh)||0;
    const pvKwh=Number(item.battery_charge_pv_kwh)||0;
    const exportKwh=Number(item.battery_discharge_export_kwh)||0;
    const dischargeKwh=(Number(item.battery_discharge_to_home_kwh)||0)+exportKwh;
    const kind=gridKwh>0.001?'GRID_CHARGE':
        pvKwh>0.001?'PV_CHARGE':
        exportKwh>0.001?'DISCHARGE_EXPORT':
        dischargeKwh>0.001?'DISCHARGE':null;
    if(!kind)continue;
    const prev=plannedActionWindows[plannedActionWindows.length-1];
    if(prev&&prev.kind===kind&&prev.endMs===item.start_ms){
        prev.endMs+=QMS;
        prev.gridKwh+=gridKwh;
        prev.pvKwh+=pvKwh;
        prev.dischargeKwh+=dischargeKwh;
        prev.quarters++;
        prev.estimatedPrice=prev.estimatedPrice||item.price_estimated;
    }else{
        plannedActionWindows.push({kind,startMs:item.start_ms,endMs:item.start_ms+QMS,
            gridKwh,pvKwh,dischargeKwh,quarters:1,
            estimatedPrice:item.price_estimated});
    }
}
// v3.5 EXPORT SHADOW (phase A). The plan above is what the Engine executes:
// battery discharge stays limited to the home load. Here the SAME optimiser
// is solved once per quarter with battery export to the grid allowed
// (positive injection price, no EV, L1 headroom, paid grid energy only when a
// later injection price beats purchase/losses + the user margin). Display and
// logging only; nothing here is sent to the Engine.
let exportShadow={evaluated:false,reason:'NOT_EVALUATED',readOnly:true};
{
    const cached=context.get('smart_export_shadow_cache_v1');
    if(exportEnabled){
        let revenueC=0;const windows=[];
        for(const tr of solved.trace){
            const x=tr.deliveredExportKwh;if(!(x>1e-9))continue;
            const sl=slots[tr.index];revenueC+=x*sl.sellC;
            const last=windows[windows.length-1];
            if(last&&last.endMs===sl.startMs){last.endMs=sl.startMs+QMS;last.kwh+=x;last.valueC+=x*sl.sellC;}
            else windows.push({startMs:sl.startMs,endMs:sl.startMs+QMS,kwh:x,valueC:x*sl.sellC});
        }
        const xk=solved.exportBattery||0;
        exportShadow={evaluated:true,live:true,readOnly:false,
            reason:xk>0.05?'EXPORT_PLANNED_LIVE':'NO_PROFITABLE_EXPORT',
            batteryExportKwh:r2(xk),exportRevenueEur:r3(revenueC/100),
            averageExportPriceC:xk>0.01?r2(revenueC/xk):null,
            currentQuarterExportKwh:r3(solved.trace[0]?solved.trace[0].deliveredExportKwh:0),
            windows:windows.slice(0,6).map(w=>({
                from:new Date(w.startMs).toLocaleString('nl-BE',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}),
                to:new Date(w.endMs).toLocaleTimeString('nl-BE',{hour:'2-digit',minute:'2-digit'}),
                kwh:r2(w.kwh),avgPriceC:r2(w.valueC/w.kwh)})),
            note:'Export is part of the executed plan. Engine re-checks EV, live injection price > 0 and L1 every 5 s.'};
        if(f.startMs<=now){
            const log=flow.get('smart_export_shadow_log_v1');
            const rows=Array.isArray(log)?log.filter(r=>Array.isArray(r)&&r[0]!==f.startMs):[];
            rows.push([f.startMs,exportShadow.currentQuarterExportKwh,r2(f.sellC),null,exportShadow.batteryExportKwh]);
            flow.set('smart_export_shadow_log_v1',rows.slice(-2000));
        }
    }else if(cached&&cached.quarterStartMs===f.startMs&&cached.result){
        exportShadow=Object.assign({},cached.result,{cached:true,evaluatedAtMs:cached.evaluatedAtMs});
    }else if(f.startMs<=now&&now-f.startMs<60000){
        // Keep the quarter-start run (that the Engine waits for) as short as
        // before: the shadow is evaluated on the next run of this quarter.
        exportShadow=cached&&cached.result?Object.assign({},cached.result,{cached:true,
            previousQuarter:true,evaluatedAtMs:cached.evaluatedAtMs}):
            {evaluated:false,reason:'WAITING_FOR_NEXT_RUN',readOnly:true};
    }else{
        const dis=new Set();let sx=null,ax=null,px=0,fb=false;
        for(let attempt=0;attempt<20;attempt++){
            px++;await __yield();sx=solve(dis,0,{allowExport:true});ax=auditPaidGrid(sx.trace);
            if(ax.passed)break;
            const before=dis.size;for(const i of ax.violators)dis.add(i);
            if(dis.size===before)break;
        }
        if(!ax.passed){fb=true;for(let i=0;i<count;i++)dis.add(i);px++;
            await __yield();sx=solve(dis,0,{allowExport:true});ax=auditPaidGrid(sx.trace);}
        if(!ax.passed){
            exportShadow={evaluated:true,reason:'AUDIT_FAILED',readOnly:true};
        }else{
            const baseObjective=-netCents-penaltyCents+terminalValuePlanC;
            const termX=terminalStoredValueC*Math.min(sx.state*STEP,terminalStoredEnergyCapKwh);
            const objX=-sx.netCents-sx.penaltyCents+termX;
            const windows=[];let revenueC=0;
            for(const tr of sx.trace){
                const x=tr.deliveredExportKwh;if(!(x>1e-9))continue;
                const sl=slots[tr.index];revenueC+=x*sl.sellC;
                const last=windows[windows.length-1];
                if(last&&last.endMs===sl.startMs){last.endMs=sl.startMs+QMS;last.kwh+=x;last.valueC+=x*sl.sellC;}
                else windows.push({startMs:sl.startMs,endMs:sl.startMs+QMS,kwh:x,valueC:x*sl.sellC,
                    estimatedPrice:sl.priceEstimated===true});
            }
            const t0=sx.trace[0]||{deliveredExportKwh:0,gridInputKwh:0};
            // Allowing an extra option can never be worse; if the audit fallback
            // made it worse, report 'no advantage' instead of a misleading plan.
            const noAdvantage=objX<baseObjective+1;
            exportShadow={evaluated:true,readOnly:true,
                reason:noAdvantage?(sx.exportBattery>0.05?'NO_AUDITED_EXPORT_ADVANTAGE':'NO_PROFITABLE_EXPORT'):
                    sx.exportBattery>0.05?'EXPORT_WOULD_BE_PLANNED':'NO_PROFITABLE_EXPORT',
                batteryExportKwh:r2(sx.exportBattery),
                exportRevenueEur:r3(revenueC/100),
                averageExportPriceC:sx.exportBattery>0.01?r2(revenueC/sx.exportBattery):null,
                gridChargeKwh:r2(sx.chargeGrid),extraGridChargeKwh:r2(sx.chargeGrid-chargeGrid),
                dischargeToHomeKwh:r2(sx.discharge),
                extraObjectiveEur:r3((objX-baseObjective)/100),
                cashDifferenceEur:r3((netCents-sx.netCents)/100),
                expectedEndSoc:r2(sx.state*STEP/BATTERY_KWH*100),
                currentQuarterExportKwh:noAdvantage?0:r3(t0.deliveredExportKwh),
                minVerifiedNetSavingC:ax.minVerifiedNetSavingC===null?null:r2(ax.minVerifiedNetSavingC),
                windows:windows.slice(0,6).map(w=>({
                    from:new Date(w.startMs).toLocaleString('nl-BE',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}),
                    to:new Date(w.endMs).toLocaleTimeString('nl-BE',{hour:'2-digit',minute:'2-digit'}),
                    kwh:r2(w.kwh),avgPriceC:r2(w.valueC/w.kwh),estimatedPrice:w.estimatedPrice})),
                passes:px,fallbackNoGrid:fb,
                note:'Shadow only: what SMART would do if battery export were allowed. Not sent to the Engine.'};
        }
        context.set('smart_export_shadow_cache_v1',{quarterStartMs:f.startMs,evaluatedAtMs:Date.now(),
            result:JSON.parse(JSON.stringify(exportShadow))});
        // One row per quarter, for the phase-B decision: [quarterStartMs,
        // export planned in THIS quarter kWh, injection c, extra objective EUR, horizon export kWh].
        if(exportShadow.evaluated&&exportShadow.reason!=='AUDIT_FAILED'&&f.startMs<=now){
            const log=flow.get('smart_export_shadow_log_v1');
            const rows=Array.isArray(log)?log.filter(r=>Array.isArray(r)&&r[0]!==f.startMs):[];
            rows.push([f.startMs,exportShadow.currentQuarterExportKwh,r2(f.sellC),
                exportShadow.extraObjectiveEur,exportShadow.batteryExportKwh]);
            flow.set('smart_export_shadow_log_v1',rows.slice(-2000));
        }
    }
}
// READ-ONLY economic counterfactual: what if we BUY an extra 0.5 or
// 1.0 kWh from the grid in the CURRENT quarter, and re-optimise later?
// These are not implemented as setpoints and NEVER change the audited plan.
// Optimiser benchmark uses identical battery/price/load/EV constraints,
// including the chronological paid-grid audit and user margin.
let chargeCounterfactual={
    evaluated:false, baseAction:first.action, best:null,
    candidates:[],reason:'NOT_EVALUATED',readOnly:true
};
if(first.battery_charge_grid_kwh>0.001){
    chargeCounterfactual.reason='ALREADY_GRID_CHARGING';
}else if(!gridPreEligible[0]){
    chargeCounterfactual.reason='NO_VERIFIED_PROFITABLE_LATER_DISCHARGE';
}else if(f.l1GridHeadroomKw<0.25){
    chargeCounterfactual.reason='L1_HEADROOM_TOO_SMALL';
}else if(f.priceEstimated){
    chargeCounterfactual.reason='CURRENT_PRICE_NOT_VERIFIED';
}else if((()=>{const c=context.get('smart_cf_cache_v1');
        return c&&c.quarterStartMs===f.startMs&&c.result;})()){
    // v3.3.11: the counterfactual is DISPLAY-ONLY (not used by the Engine or
    // the audited plan) and costs as much as the plan itself. Re-use the
    // result computed earlier in this same quarter; recompute next quarter.
    const c=context.get('smart_cf_cache_v1');
    chargeCounterfactual=Object.assign({},c.result,{cached:true,evaluatedAtMs:c.evaluatedAtMs});
}else{
    chargeCounterfactual.evaluated=true;
    chargeCounterfactual.reason='EVALUATED_READ_ONLY';
    // Compare the optimiser objective, NOT falsely reported cash savings.
    const baseObjective=-netCents-penaltyCents+terminalValuePlanC;
    for(const minExtraKwh of [0.5,1.0]){
        await __yield();
        const trial=solve(disabledGrid,minExtraKwh,MAIN_OPT_CHOSEN);
        const extra=trial.trace.length ? trial.trace[0].gridInputKwh : 0;
        const feasible=extra>=minExtraKwh-1e-6;
        const verify=feasible?auditPaidGrid(trial.trace):null;
        const trialTerminal=terminalStoredValueC*Math.min(
            trial.state*STEP,terminalStoredEnergyCapKwh);
        const trialObjective=-trial.netCents-trial.penaltyCents+trialTerminal;
        const advantageC=(trialObjective-baseObjective);
        const item={forcedExtraGridKwh:minExtraKwh,
            feasible,provenanceAuditPassed:verify?verify.passed:false,
            gridBoughtNowKwh:r3(extra),
            changeObjectiveEur:feasible&&verify&&verify.passed?r3(advantageC/100):null,
            result:!feasible?'NO_PHYSICAL_OR_ECONOMIC_FEASIBILITY':
                !verify.passed?'PAID_GRID_AUDIT_REJECTS':'AUDITED_COMPARISON',
            note:'Hypothetical full-horizon re-optimisation; no live authorisation.'};
        chargeCounterfactual.candidates.push(item);
    }
    const accepted=chargeCounterfactual.candidates.filter(x=>
        x.result==='AUDITED_COMPARISON' && x.changeObjectiveEur!==null);
    accepted.sort((a,b)=>b.changeObjectiveEur-a.changeObjectiveEur);
    chargeCounterfactual.best=accepted[0]||null;
    chargeCounterfactual.reason=accepted.length?
        (accepted[0].changeObjectiveEur>0.02?'HYPOTHETICAL_GAIN':
            'NO_MATERIAL_ADVANTAGE'):
        'NO_AUDITED_FORCED_CHARGE';
    context.set('smart_cf_cache_v1',{quarterStartMs:f.startMs,evaluatedAtMs:Date.now(),
        result:JSON.parse(JSON.stringify(chargeCounterfactual))});
}
// Identify whether multiple adjacent cheap quarters are needed for volume.
// This is a capacity check, not a new SoC reserve or guaranteed EV demand.
const verifiedChargeSlots=slots.filter(s=>!s.priceEstimated &&
    s.buyC<=f.buyC+2 && s.l1GridHeadroomKw>0.1);
const nearCheapChargeCapacityKwh=verifiedChargeSlots.reduce((sum,s)=>
    sum+Math.min(BAT_CHARGE_KW,s.l1GridHeadroomKw)*0.25*s.fraction,0);
const cheapWindowCoverage={
    qualifyingQuarters:verifiedChargeSlots.length,
    theoreticalGridInputCapacityKwh:r2(nearCheapChargeCapacityKwh),
    plannedGridInputKwh:r2(chargeGrid),
    additionalAvailableBatteryRoomKwh:r2(Math.max(0,BATTERY_KWH-soc*BATTERY_KWH/100)),
    priceBandC:2,
    note:'Known-price charging opportunities within 2 c/kWh of the CURRENT buy price. This is a capacity diagnostic, not an economic or physical guarantee.'
};
const nextActionWindows=plannedActionWindows.slice(0,8).map(w=>({
    kind:w.kind,
    from:new Date(w.startMs).toLocaleString('nl-BE',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}),
    to:new Date(w.endMs).toLocaleTimeString('nl-BE',{hour:'2-digit',minute:'2-digit'}),
    gridKwh:r2(w.gridKwh),pvKwh:r2(w.pvKwh),dischargeKwh:r2(w.dischargeKwh),
    quarters:w.quarters,estimatedPrice:w.estimatedPrice
}));
const temperatureCoverageQuarters=slots.filter(x=>finite(x.temperatureC)).length;
const coldHorizonTemperatures=slots.filter(x=>finite(x.temperatureC)&&x.temperatureC<HEATING_REFERENCE_C)
    .map(x=>x.temperatureC);

const gridChargeDecision={
    reasonCode:gridChargeReasonCode,
    explanation:gridChargeExplanation,
    chargeNowKw:r2(scheduledGridChargeKw),
    chargePlannedHorizonKwh:r2(chargeGrid),
    currentBuyC:r2(gridBuyNowC),
    minimumFutureVerifiedBuyC:r2(requiredVerifiedLaterBuyC),
    bestLaterVerifiedNetSavingC:bestLaterVerifiedNetC===null?null:r2(bestLaterVerifiedNetC),
    bestLaterVerifiedTimeMs,
    precheckAllowsGridNow:gridPreEligible[0],
    auditDisallowedGridNow:disabledGrid.has(0),
    currentL1HeadroomKw:r2(f.l1GridHeadroomKw),
    nextGridChargeTimeMs:nextPlannedGrid?nextPlannedGrid.start_ms:null,
    note:'Diagnostic only. Later home demand, PV, SoC, feasibility and audit can prevent grid charging even when the simple price test passes.'
};
const diagnostic={
    valid:true,shadowOnly:true,version:'3.3',updatedTs:now,mode:cfg.ems_mode||'?',
    nextRecommendedMode:'SMART',currentQuarterAction:first.action,
    currentQuarterChargeKw:r2(firstInput/firstRemainingHours),
    currentQuarterChargePvKw:r2(first.battery_charge_pv_kwh/firstRemainingHours),
    currentQuarterChargeGridKw:r2(first.battery_charge_grid_kwh/firstRemainingHours),
    currentQuarterDischargeToHomeKw:r2(first.battery_discharge_to_home_kwh/firstRemainingHours),
    currentQuarterExportKw:r2(first.battery_discharge_export_kwh/firstRemainingHours),
    exportEnabled,plannedBatteryExportKwh:r2(solved.exportBattery||0),
    exportPlanEvaluated,exportPlanChosen,exportPlanGainEur,
    horizonQuarters:count,horizonEndMs:f&&slots[count-1].startMs+QMS,
    batterySoc:soc,capacityKwh:BATTERY_KWH,
    artificialReserveSoc:0,physicalMinimumDelegatedTo:'SMA BMS',
    requiredNetSavingAfterLossesC:requiredMarginC,etaCharge:ETA_C,etaDischarge:ETA_D,
    roundTripEfficiencyPercent:r2(100*ETA_C*ETA_D),
    gridChargeDecision,
    chargeCounterfactual,
    exportShadow,
    cheapWindowCoverage,
    nextActionWindows,
    // Optional FIRST-slot fractional discharge advice. It is independent
    // of and never rewrites the audited 0.1 kWh DP schedule.
    quarterTailDischarge,
    loadFollow,
    forecastPvTodayValid:todayPvValid,forecastPvTomorrowValid:tomorrowPvValid,
    tomorrowPricesKnown:!!tomorrow,forecastCautions:forecastMissing,
    priceForecast:{knownQuarters:count-estimatedQuarters,estimatedQuarters,
        minHorizonHours:24,horizonHours:r2((horizonEndMs-now)/3600000),
        historyDays:historyStats,correlation,
        expectedTerminalPriceC:r2(terminalReferenceBuyC),
        terminalStoredValueC:r2(terminalStoredValueC),
        terminalStoredEnergyCapKwh:r2(terminalStoredEnergyCapKwh),
        terminalDiscount:terminalConfidence,
        estimatedPriceFirstMs:estimatedQuarters?knownEndMs:null,
        method:'Historical weekday/weekend quarter medians; optional PV-residual regression after >=12 paired days. No assumed correlation sign.'},
    requiredNetSavingInputSource:marginInput===null||marginInput===undefined?'legacy winter slider (fallback)':'SMART dashboard slider',
    safeForLive:false,
    gridProfitabilityAudit:{
        // v3.4.7: A = charging quarters blocked; B = discharge in estimated-price quarters blocked
        strategy:chosen.strategy||'A',
        noDischargeEstimatedQuarters:chosen.noDis?chosen.noDis.size:0,
        strategyGainEur:chosen.strategyGainC!==undefined?r3(chosen.strategyGainC/100):null,
        passed:audit.passed,method:'conservative chronological lots; initial+PV used first',
        optimiserPasses:passes,blockedGridChargeQuarters:disabledGrid.size,
        fallbackNoGrid,paidGridLots:audit.paidGridLots,
        paidGridInputKwh:r3(chargeGrid),matchedGridDischargeKwh:r3(audit.matchedGridDeliveredKwh),
        unmatchedGridStoredKwh:r3(audit.remainingGridStoredKwh),
        invalidGridDeliveredKwh:r3(audit.invalidDeliveredKwh),
        minVerifiedNetSavingC:audit.minVerifiedNetSavingC===null?null:r2(audit.minVerifiedNetSavingC),
        matchesSample:audit.matchedPairsSample,
        note:'Conservative feasible provenance audit, not a global optimum or certified realised savings.'
    },
    demandForecastModel:{
        revision:'RECENT_MEASURED_V34',   // unchanged: dashboards test this value; v4.11.0 adds heatPumpPlan
        method:'Recency-weighted mean of measured home load (excl. EV) in the same quarter on previous days (half-life '+DEMAND_HALF_LIFE_DAYS+' d, max '+DEMAND_MAX_DAYS+' d), x energy-weighted temperature-band scale over the previous '+TEMP_SCALE_WINDOW_DAYS+' d (bounded '+TEMP_SCALE_MIN+'-'+TEMP_SCALE_MAX+').',
        measuredQuarterCount:measuredRows.length,
        measuredDayCount,
        horizonQuarterSources:(()=>{const c={measured_recent:0,learned_profile:0,fixed_fallback:0,wp_plan:0};
            for(const x of slots){const src=x.homeSource==='wp_plan'?'wp_plan':homeForecastRaw(x.day).source[x.quarter];c[src]=(c[src]||0)+1;}
            return c;})(),
        heatPumpPlan:{   // v4.11.0
            planFresh:wpPlanFresh, planAgeMin:Number.isFinite(wpFcAgeMs)?Math.round(wpFcAgeMs/60000):null,
            planEndMs:wpPlanFresh?wpPlanEndMs:null, splitQuarters:wpSplitUsed.quarters,
            plannedKwh:r2(wpSplitUsed.plannedKwh), forecastHeatPumpKwh:r2(wpSplitUsed.heatPumpKwh),
            factor:r3(wpK), factorReady:wpKReady, factorQuarters:wpKN, factorMeasuredKwh:r2(wpKA), factorPlannedKwh:r2(wpKP),
            dhwFactor:r3(wpKD), dhwFactorReady:wpDReady, dhwFactorQuarters:wpDN,
            splitLearnedQuarterSlots:nonWpByQ.filter(l=>l.length>=WP_SPLIT_MIN_VALUES).length
        },
        halfLifeDays:DEMAND_HALF_LIFE_DAYS,
        temperatureScale:Object.keys(demandBandsUsed).sort().reduce((o,k)=>{const t=demandBandsUsed[k];
            o[k]={factor:r3(t.factor),ready:t.ready,quarters:t.quarters,
                actualKwh:r2(t.actualKwh),baseKwh:r2(t.baseKwh),rawRatio:t.rawRatio===null?null:r3(t.rawRatio)};
            return o;},{}),
        temperatureScaleBounds:[TEMP_SCALE_MIN,TEMP_SCALE_MAX],
        calibrationSampleCount:smartCal.metrics?.sampleCount||0,
        forecastErrorBiasPct:smartCal.metrics?.biasPercent??null,
        forecastErrorMAEKwh:smartCal.metrics?.meanAbsoluteErrorKwh??null,
        lastObservedQuarterStartMs:smartCal.metrics?.lastCompletedQuarterStartMs??null,
        standbyMinimumKw:1,
        standbyMinimumKwhPerQuarter:DEMAND_MIN_KWH_PER_QUARTER,
        forecastUncertaintyUpliftPct:0,
        outdoorTemperatureSource:'Open-Meteo hourly temperature_2m',
        temperatureDataValid:weatherValid,
        temperatureDataAgeHours:weatherValid?r2(weatherAgeMs/3600000):null,
        heatingReferenceC:HEATING_REFERENCE_C,
        coldQuarterCount:coldHorizonTemperatures.length,
        minimumForecastTemperatureC:coldHorizonTemperatures.length?
            Math.min(...coldHorizonTemperatures):null,
        temperatureHorizonCoveragePct:r2(100*temperatureCoverageQuarters/slots.length),
        unadjustedHomeModelKwh:r2(slots.reduce((a,x)=>a+x.unadjustedHomeKwh,0)),
        adjustedHomeModelKwh:r2(slots.reduce((a,x)=>a+x.homeKwh,0)),
        note:'No fixed uplift. Base from recent measured quarters; temperature scale learned from real energy per temperature band. Minimum 0.25 kWh per quarter. Stale weather disables the temperature scale.'
    },
    forecastHomeKwh:r2(slots.reduce((a,x)=>a+x.homeKwh,0)),
    forecastEvKwh:r2(slots.reduce((a,x)=>a+x.evKwh,0)),
    forecastPvKwh:r2(slots.reduce((a,x)=>a+x.pvKwh,0)),
    pvCorrection:pvc.last,
    plannedGridChargeKwh:r2(chargeGrid),plannedPvChargeKwh:r2(chargePv),
    plannedDischargeToHomeKwh:r2(discharge),plannedPvExportKwh:r2(exportPv),
    plannedPvCurtailKwh:r2(curtailPv),expectedEndSoc:r2(state*STEP/BATTERY_KWH*100),
    firstGridChargeMs:firstGridCharge,firstPvChargeMs:firstPvCharge,
    firstDischargeMs:firstDischarge,gridChargeSlots:marginChargeSlots,
    baselineCostEur:r2(baseCents/100),estimatedCostEur:r2(netCents/100),
    estimatedSavingsEur:r2(horizonSavingsC/100),
    terminalValueBaselineEur:r2(terminalValueBaselineC/100),
    terminalValuePlanEur:r2(terminalValuePlanC/100),
    incrementalTerminalValueEur:r2(terminalIncrementC/100),
    estimatedTotalBenefitIncludingTerminalEur:r2(adjustedBenefitC/100),
    estimatedObjectiveBenefitAfterGridMarginEur:r2(objectiveBenefitC/100),
    forecastOnlyProfitNotRealised:true,
    liveFeasibilityRevision:'EV_IDLE_POLLING_FIX_1',
    currentLiveFeasibility:{
        valid:liveSolarDataFresh,
        pvMeasuredFresh:livePvFresh,homeMeasuredFresh:liveHomeFresh,
        evMeasuredFresh:evPowerMeasuredFresh,evPowerKnown:liveEvKnown,
        evPowerSource,evIdleInferredZero,evConnected:connected,
        evChargingReported:evChargeState===true,alfenSmartReadActive:alfenPollActive,
        homeL1CurrentFresh:measuredHomeI1Fresh,
        observedPvKw:livePvFresh?r2(observedPv/1000):null,
        observedHomeKw:liveHomeFresh?r2(observedHome/1000):null,
        observedEvKw:liveEvKnown?r2(effectiveObservedEvW/1000):null,
        observedSolarSurplusKw:actualSurplusKw===null?null:r2(actualSurplusKw),
        scheduledPvChargeKw:r2(scheduledPvChargeKw),
        feasiblePvChargeKw:liveAllowedPvKw===null?null:r2(liveAllowedPvKw),
        scheduledGridChargeKw:r2(scheduledGridChargeKw),
        cappedTotalChargeKw:liveAllowedTotalKw===null?null:r2(liveAllowedTotalKw),
        recommendationOnly:true,
        note:liveSolarDataFresh?
            (evIdleInferredZero?
                'SHADOW ONLY: EV=0 inferred from intentional idle polling; EV state freshness must be verified before live control':
                'SHADOW ONLY: measured solar-surplus estimate; EMS live action still separate'):
            'Measurements stale/unknown: do not assume solar charging is feasible'
    },
    evL1:{evActiveNow:evActive,evAssumptionMinutes:EV_PERSIST_MS/60000,
        futureEvScheduleKnown:false,evDischargeBlockedNow:f.evAssumed,
        currentGridChargeHeadroomKw:r2(f.l1GridHeadroomKw),
        measuredHomeL1CurrentFresh:measuredHomeI1Fresh,
        estimatedEvL1A:r2(assumeEvI1),voltageL1:r2(voltageL1)},
    // Display-only snapshot of the REAL EMS router, sampled when the plan updates.
    // This does not authorise, reset or send any SMA/Alfen command.
    currentLive:(() => {
        const route = flow.get('ems_unified_battery_route_v3') || {};
        const cw = flow.get('ems_writer_40151') || {};
        const pw = flow.get('ems_writer_40149') || {};
        const age = now - Number(route.updatedTs);
        return {
            batteryControl:flow.get('ems_battery_control') || null,
            targetW:flow.get('ems_battery_target_w') ?? null,
            actualBatteryW:flow.get('P_Batt') ?? null,
            selectedMode:flow.get('ems_active_battery_mode') || null,
            routerStatus:route.status || 'NO_ROUTER_STATUS',
            routerControl:route.actualControl || null,
            routerTargetW:route.actualPowerW ?? null,
            routerAgeSec:Number.isFinite(age) && age >= 0 ? Math.round(age / 1000) : null,
            writerFaultLatched:flow.get('ems_writer_fault_latched') === true,
            write40151Pending:!!cw.pending,
            write40149Pending:!!pw.pending,
            last40151TransportAck:cw.confirmed?.value ?? null,
            sampleTs:now,
            note:'Software/transport status only; no independent SMA physical readback.'
        };
    })(),
    assumptions:'Advisory only, PV tomorrow depends on optional HTTP tap; missing PV assumed zero (NOT verified). ' +
        'No battery export, no simultaneous battery charge/discharge, PV feeds loads first. ' +
        'Battery 16kWh, efficiency 93% each leg, charge/discharge 5kW and L1 34A estimates. ' +
        'Current EV active extrapolated 60 minutes, later EV unknown. ' +
        'No arbitrary SoC reserve; actual SMA BMS may stop earlier. ' +
        'Paid grid charging is allowed only after conservative verified-price chronological-lot audit; unmatched paid grid energy is forbidden from terminal value. '+
        'Negative injection: model assumes PV curtailment is possible. ' +
        'Forecast.Solar has 96 local-clock positions so repeated DST hours share a forecast. ' +
        'Horizon at least 24h: missing quarter prices marked HISTORICAL ESTIMATE (not facts). '+
        'Terminal energy has uncertainty-discounted future value (not fixed SoC reserve); reported separately from within-horizon cash flow. '+
        'Historical PV-price correlation is learned from paired completed days; until enough records, no PV price shift is applied. '+
        'Only verified future prices qualify grid-origin discharge; price extrapolation informs planning and estimated terminal value, not certified grid-arbitrage profit. '+
        'Raw PV HTTP tap used to avoid ghost solar after sunset. ' +
        'Demand v3.4: recency-weighted mean of recent measured quarters x learned temperature-band scale (0.7-1.6); minimum 1 kWh/h.',
    status:'Planning v3.3 — '+(forecastMissing.length?'let op ('+forecastMissing.join(', ')+')':
        'PV-voorspellingen actueel')+'; deze node stuurt zelf niets aan'
};
// Freeze a START-OF-QUARTER forecast for later measured-versus-predicted
// evaluation. Never overwrite this frozen prediction during the quarter.
// Existing completed-quarter learner will look it up after the quarter ends.
if(slots[0] && slots[0].startMs<=now && now-slots[0].startMs<=180000){
    const startMs=slots[0].startMs;
    const prior=flow.get('smart_demand_forecast_snapshots_v1');
    const snapshots=Array.isArray(prior)?prior.filter(x=>x &&
        finite(x.startMs) && x.startMs>=now-4*3600000):[];
    if(!snapshots.some(x=>x.startMs===startMs)){
        const q=slots[0].quarter;
        const hq0=homeQuarter(0,q,startMs);   // v4.11.0: the forecast actually used
        snapshots.push({startMs,capturedTs:now,
            expectedKwh:r3(hq0.kwh),
            wpPlannedKwh:hq0.plan===null?null:r3(hq0.plan),
            wpPlannedDhwKwh:hq0.planDhw===null?null:r3(hq0.planDhw),
            homeSource:hq0.src||'v34',
            baselineKwh:r3(Math.max(DEMAND_MIN_KWH_PER_QUARTER,homeForecastRaw(0)[q])),
            temperatureC:slots[0].temperatureC,
            holidayMode:cfg.ems_learning_holiday===true,
            source:'FIRST_3_MINUTES_NO_LOOKAHEAD'});
    }
    flow.set('smart_demand_forecast_snapshots_v1',snapshots.slice(-20));
}
__mark('8_counterfactual_diagnostics');
flow.set(PLAN_KEY,diagnostic);
flow.set(SCHEDULE_KEY,schedule);
__mark('9_flowSet');
const __ms=Date.now()-__smartT0;
flow.set('smart_optimiser_timing_v1',{ts:Date.now(),ms:__ms,result:'OK',passes,slots:count,sections:__sections,solves:__solveRuns,solvesReused:__solveMemoHits});
node.status({fill:forecastMissing.length?'yellow':'green',shape:'dot',
    text:'SMART v3.3 '+first.action+' / PV '+r2(chargePv)+' / grid '+r2(chargeGrid)+' kWh · '+__ms+' ms · '+passes+' pass'});
msg.payload=diagnostic;
return msg;
};
return (async function(){
    let __out=null;
    try{
        let __n=0;
        do{context.set('smart_pending_v1',false);__out=await __runOnce();__n++;}
        while(context.get('smart_pending_v1')===true&&__n<3);
    }finally{context.set('smart_busy_v1',0);}
    // Sent with node.send (works whether or not the runtime awaits a returned promise).
    if(__out)node.send(__out);
    return null;
})();
