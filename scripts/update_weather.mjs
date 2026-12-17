import fs from "node:fs";

const indexPath = "index.html";
const outputPath = "weather-forecast.json";
const dailyLogPath = "weather-daily-log.json";

function extractArrayLiteral(source, variableName) {
  const marker = `const ${variableName} = `;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Cannot find ${variableName}`);
  const arrayStart = source.indexOf("[", start);
  let depth = 0;
  let inString = false;
  let stringQuote = "";
  let escape = false;
  for (let i = arrayStart; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === stringQuote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inString = true;
      stringQuote = ch;
    }
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return source.slice(arrayStart, i + 1);
    }
  }
  throw new Error(`Cannot parse ${variableName}`);
}

function extractJsonArray(source, variableName) {
  return JSON.parse(extractArrayLiteral(source, variableName));
}

function extractJsArray(source, variableName) {
  return Function(`"use strict"; return (${extractArrayLiteral(source, variableName)});`)();
}

function areaId(area) {
  return [area.country_en, area.province_en, area.district_en]
    .join("|")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function riskFromForecast(days) {
  const rain3d = days.slice(0, 3).reduce((sum, day) => sum + day.rain_mm, 0);
  const maxTemp = Math.max(...days.slice(0, 3).map((day) => day.tmax_c));
  const wetDays = days.slice(0, 3).filter((day) => day.rain_mm >= 5).length;
  let risk = "低";
  if (rain3d >= 80 || maxTemp >= 38 || wetDays >= 3) risk = "高";
  else if (rain3d >= 40 || maxTemp >= 36 || wetDays >= 2) risk = "中高";
  else if (rain3d >= 15 || maxTemp >= 34 || wetDays >= 1) risk = "中";
  const reasons = [];
  if (rain3d >= 15) reasons.push(`未来3天累计降雨 ${rain3d.toFixed(1)}mm`);
  if (wetDays >= 1) reasons.push(`未来3天有 ${wetDays} 天明显降雨`);
  if (maxTemp >= 34) reasons.push(`最高温 ${maxTemp.toFixed(1)}C`);
  if (!reasons.length) reasons.push("未来3天天气风险低");
  return { risk, rain3d_mm: Number(rain3d.toFixed(1)), max_temp_3d_c: Number(maxTemp.toFixed(1)), wet_days_3d: wetDays, reason: reasons.join("；") };
}

function riskFromObserved(day) {
  let risk = "低";
  if (day.rain_mm >= 80 || day.tmax_c >= 38) risk = "高";
  else if (day.rain_mm >= 40 || day.tmax_c >= 36) risk = "中高";
  else if (day.rain_mm >= 5 || day.tmax_c >= 34) risk = "中";
  return risk;
}

const source=fs.readFileSync(indexPath,'utf8');
const areas=extractJsonArray(source,'areas');
const weatherPoints=areas.concat(extractJsArray(source,'chinaMarkets'),extractJsArray(source,'portPoints'));
const log=JSON.parse(fs.readFileSync(dailyLogPath,'utf8'));
const old=JSON.parse(fs.readFileSync(outputPath,'utf8'));
const now=new Date(), stamp=now.toISOString(),points={},errors=[];
const shift=(date,i)=>new Date(Date.parse(date)+86400000*i).toISOString().slice(0,10);
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const ok=(v,why)=>{if(!v)throw Error(why)};
const valid=(v,min,max)=>Number.isFinite(v)&&v>=min&&v<=max;
const complete=r=>r&&valid(r.rain_mm,0,2500)&&valid(r.tmin_c,-95,65)&&valid(r.tmax_c,r.tmin_c,65);
ok(areas.length>=198&&weatherPoints.length>=236&&new Set(weatherPoints.map(areaId)).size===weatherPoints.length,'Point inventory changed or duplicate key');
ok(log.points&&Object.keys(log.points).length>0&&old.points,'Missing baseline');
const daily='temperature_2m_max,temperature_2m_min,precipitation_sum';
async function request(group,range){
  const past=!!range;
  const args=new URLSearchParams({latitude:group.map(p=>p.lat).join(','),longitude:group.map(p=>p.lon).join(','),timezone:'auto',...(past?{daily,start_date:range[0],end_date:range[1],models:'era5'}:{daily:daily+',precipitation_probability_max',hourly:'relative_humidity_2m',past_days:'14',forecast_days:'14'})});
  for(let attempt=0;attempt<3;attempt++){
    try{
      const res=await fetch((past?'https://archive-api.open-meteo.com/v1/archive':'https://api.open-meteo.com/v1/forecast')+'?'+args,{signal:AbortSignal.timeout(60000)});
      ok(res.ok,'Open-Meteo HTTP '+res.status);
      const raw=await res.json(),items=Array.isArray(raw)?raw:[raw];
      ok(items.length===group.length,'Incomplete batch');
      return items.map((f,i)=>{
        const a=group[i],id=areaId(a),d=f.daily;
        ok(Math.abs(f.latitude-a.lat)<0.45&&Math.abs(f.longitude-a.lon)<0.45,'Coordinate mismatch '+id);
        const today=new Date(now.getTime()+f.utc_offset_seconds*1000).toISOString().slice(0,10);
        const begin=past?range[0]:shift(today,-14),end=past?range[1]:shift(today,13);
        ok(d.time.length===(Date.parse(end)-Date.parse(begin))/86400000+1&&d.time.every((x,j)=>x===shift(begin,j)),'Unexpected dates '+id);
        const rh={};
        if(!past)f.hourly?.time?.forEach((t,k)=>{const v=f.hourly.relative_humidity_2m?.[k];if(valid(v,0,100))(rh[t.slice(0,10)]??=new Map()).set(t,v)});
        return d.time.map((date,j)=>{
          const values=[...(rh[date]?.values()||[])],humidity_pct=values.length===24?Math.round(values.reduce((s,n)=>s+n,0)/24):null;
          const prob=d.precipitation_probability_max?.[j];
          const row={date,rain_mm:d.precipitation_sum[j],tmax_c:d.temperature_2m_max[j],tmin_c:d.temperature_2m_min[j],rain_probability_pct:valid(prob,0,100)?prob:null,humidity_pct};
          if(!past&&j>=13)ok(complete(row)&&(j===13||row.rain_probability_pct!==null),'Missing forecast '+id+' '+date);
          return row;
        });
      });
    }catch(e){if(attempt===2)throw e;console.warn('Retry',attempt+1,e.message);await pause(e.message.includes('429')?65000:7000*(attempt+1))}
  }
}
let filled=0,humid=0,missing=0;
const pending=new Map(),index=new Map();
function append(id,row,src){
  if(!complete(row))return;
  const records=index.get(id),prior=records.get(row.date);
  if(complete(prior)){
    if(prior.humidity_pct==null&&row.humidity_pct!=null){prior.humidity_pct=row.humidity_pct;prior.humidity_source=src;prior.humidity_added_at=stamp;humid++}
    return;
  }
  const risk=riskFromObserved(row);
  records.set(row.date,{...row,risk,risk_level:risk,source:src,recorded_at:stamp,...(prior?{previous:prior}:{})});
  if(src.includes('补录'))filled++;
}
for(let b=0;b<weatherPoints.length;b+=24){
  const group=weatherPoints.slice(b,b+24),batch=await request(group);
  group.forEach((a,i)=>{
    const id=areaId(a),{country_en,province_en,district_en,lat,lon}=a,meta={country_en,province_en,district_en,lat,lon};
    const rows=batch[i],days=rows.slice(14),yesterday=rows[13];
    ok(!old.points[id]||old.points[id].days[0].date<=days[0].date,'Stale forecast '+id);
    points[id]={...meta,...riskFromForecast(days),days,yesterday};
    const entry=log.points[id]??={...meta,records:[]},records=new Map(entry.records.map(r=>[r.date,r]));
    ok(records.size===entry.records.length,'Duplicate records '+id);
    index.set(id,records);
    rows.slice(0,14).forEach((r,j)=>append(id,r,j===13?'Open-Meteo past_days=14':'Open-Meteo past_days=14 补录'));
    const first=[...records.keys()].sort()[0],start=[first,shift(yesterday.date,-729)].sort().at(-1);
    for(let t=start;t<rows[0].date;t=shift(t,1)){
      if(complete(records.get(t)))continue;
      const month=t.slice(0,7);
      if(!pending.has(month))pending.set(month,new Map());
      const group=pending.get(month);
      if(!group.has(id))group.set(id,{a,dates:[]});
      group.get(id).dates.push(t);
    }
  });
  await pause(800);
}
ok(Object.keys(points).length===weatherPoints.length,'Incomplete forecast');
for(const [month,group] of pending){
  const list=[...group.values()];
  for(let i=0;i<list.length;i+=32){
    const slice=list.slice(i,i+32),dates=slice.flatMap(x=>x.dates).sort();
    try{
      const batch=await request(slice.map(x=>x.a),[dates[0],dates.at(-1)]);
      slice.forEach(({a,dates},j)=>batch[j].filter(r=>dates.includes(r.date)).forEach(r=>append(areaId(a),r,'Open-Meteo ERA5 补录')));
    }catch(e){errors.push({month,first:areaId(slice[0].a),message:e.message});console.warn('::warning::History unavailable '+month+' '+e.message)}
    await pause(1000);
  }
}
for(const [id,records] of index){
  const entry=log.points[id];entry.records=[...records.values()].sort((a,b)=>a.date.localeCompare(b.date)).slice(-730);
  const gaps=[];for(let t=entry.records[0].date;t<=points[id].yesterday.date;t=shift(t,1))if(!complete(records.get(t)))gaps.push(t);
  entry.gaps=gaps;missing+=gaps.length;
}
const missingRH=Object.values(points).flatMap(p=>p.days).filter(d=>d.humidity_pct==null).length;
log.generated_at=stamp;
const audit={filled,humid,missing,missingRH,history_errors:errors};
const payload={generated_at:stamp,source:'Open-Meteo Forecast',coverage_note:'14天格点预报。历史补录采用 Open-Meteo 近期模型或 ERA5 再分析，非果园实测。',points,errors:[],audit};
for(const [file,data] of [[outputPath,payload],[dailyLogPath,log]])fs.writeFileSync(file+'.tmp',JSON.stringify(data,null,2)+'\n');
for(const file of [outputPath,dailyLogPath])fs.renameSync(file+'.tmp',file);
console.log('Validated',Object.keys(points).length,'locations',JSON.stringify(audit));
if(missing||missingRH)console.warn('::warning::History gaps '+missing+' / missing humidity forecasts '+missingRH);
