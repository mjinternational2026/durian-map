#!/usr/bin/env python3
"""Refresh the V4.2 page at the existing V3 URL and preserve the daily snapshot contract."""
import datetime as dt, json, math, time, urllib.parse, urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
PAGE=ROOT/'land-route-weather-v3.html'
SNAP=ROOT/'data/processed/land_route_weather_forecast_v3.json'
def dump(x):
    return json.dumps(x,ensure_ascii=False,separators=(',',':'),allow_nan=False)
def parse(html,key):
    return json.JSONDecoder().raw_decode(html.split('\n'+key+'=',1)[1])[0]
def fetch(url):
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url,timeout=45) as resp:
                return json.load(resp)
        except (OSError,ValueError):
            if attempt==2: raise
            time.sleep(3*2**attempt)
def validate(ok,reason):
    if not ok: raise ValueError(reason)
def run(get=fetch,now=None):
    now=now or dt.datetime.now(dt.timezone.utc)
    html=PAGE.read_text(encoding='utf-8')
    cfg=parse(html,'const config')
    old=parse(html,'let db')
    points=cfg['P']
    fields=cfg['fields']
    cn=cfg['cn']
    today=(now+dt.timedelta(hours=7)).date()
    dates=[(today+dt.timedelta(days=i)).isoformat() for i in range(-14,14)]
    validate(old['asof']<=dates[14],'refusing rollback')
    data={}
    for zone,ids,offset in [('Asia/Bangkok',[i for i in points if i not in cn],7),('Asia/Shanghai',cn,8)]:
        q={'latitude':','.join(str(points[i][1]) for i in ids),'longitude':','.join(str(points[i][2]) for i in ids),'daily':','.join(fields),'timezone':zone,'forecast_days':14,'past_days':14}
        arr=get('https://api.open-meteo.com/v1/forecast?'+urllib.parse.urlencode(q,safe=','))
        validate(len(arr)==len(ids),'point count')
        for i,v in zip(ids,arr):
            name,lat,lon=points[i][:3]
            a=v['daily']
            validate(abs(v['latitude']-lat)<.35 and abs(v['longitude']-lon)<.35 and v['utc_offset_seconds']==offset*3600 and a['time']==dates,i+' location or dates')
            rows=[[a[f][j] for f in fields] for j in range(28)]
            for row in rows:
                validate(all(type(x) in (int,float) and math.isfinite(x) for x in row) and -95<=row[0]<=row[1]<=65 and 0<=row[2]<=99 and row[3]>=0 and 0<=row[4]<=100 and row[5]>=0,i+' invalid weather')
            data[i]=rows
    validate(set(data)==set(points),'incomplete data')
    updated=now.astimezone(dt.timezone(dt.timedelta(hours=7))).isoformat(timespec='seconds')
    db=dict(asof=dates[14],start=dates[0],series=data,updated=updated)
    routes={k:[] for k in points}
    for k in ('r12','r9','r3a','yunnan'):
        for src in ('langsuan','chan','ray'):
            for i in cfg['R'][src+('3' if k=='r3a' else '')]['ids']+cfg['R'][k]['ids']:
                if k not in routes[i]: routes[i].append(k)
    nodes=[]
    for i,p in points.items():
        row=dict(id=i,name=p[0],lat=p[1],lng=p[2],base=p[3] if len(p)>3 else 0,routes=routes[i],sensitive=p[0],timezone='Asia/Shanghai' if i in cn else 'Asia/Bangkok')
        for j,key in enumerate(('tempMin','tempMax','weatherCode','rain','pop','windMax')):
            row[key]=[a[j] for a in data[i][14:]]
        nodes.append(row)
    snapshot=dict(updated_at=updated,timezone='per node',dates=dates[14:],nodes=nodes)
    head,rest=html.split('\nlet db=',1)
    cut=json.JSONDecoder().raw_decode(rest)[1]
    new=head+'\nlet db='+dump(db)+rest[cut:]
    validate(parse(new,'let db')==db,'failed to embed weather')
    SNAP.parent.mkdir(parents=True,exist_ok=True)
    for path,s in [(SNAP,dump(snapshot)+'\n'),(PAGE,new)]:
        tmp=path.with_suffix('.tmp')
        tmp.write_text(s,encoding='utf-8')
        tmp.replace(path)
    print('Checked',len(data),'locations through',dates[-1])
if __name__=='__main__':
    run()
