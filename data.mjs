
// data.mjs – Upstox V3 daily data, strict mapping, validation and diagnostics
import fs from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {fin,ISTd,sleep,CFG,IND} from './core.mjs';

export const SELF=process.argv.includes('--selftest');

const UA={
  'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  'Accept':'application/json,text/plain,*/*'
};

// Yahoo helpers retained for diagnostics and existing imports.
// Production daily candles now use Upstox only.
const PX=(process.env.YAHOO_PROXY||'').replace(/\/$/,'');
const PK=process.env.YAHOO_PROXY_KEY||'';
export const yurl=(host,path)=>PX?PX+path:'https://'+host+path;
export const yhead=()=>PK?{...UA,'x-key':PK}:UA;
export const viaProxy=!!PX;

const TOKEN=process.env.UPSTOX_ACCESS_TOKEN||'';
const MASTER_URL='https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';
const API='https://api.upstox.com/v3/historical-candle/';

export const stats={
  primary:0,
  backup:0,
  fail:0,
  retry429:0,
  upstox:0,
  mappingFail:0,
  codes:{},
  errors:[]
};

const code=k=>{stats.codes[k]=(stats.codes[k]||0)+1};
const errorLog=(host,sym,msg)=>{
  stats.errors.push({
    host,
    symbol:sym,
    error:String(msg).slice(0,180),
    time:new Date().toISOString()
  });
  if(stats.errors.length>40)stats.errors.shift();
};

let DEADLINE=Infinity;
export const setDeadline=ms=>{DEADLINE=ms};
export const pastDeadline=()=>Date.now()>DEADLINE;

// Existing synthetic helper is retained for tests only.
export function synth(sym,n=1250){
  let seed=[...sym].reduce((s,c)=>s+c.charCodeAt(0),7);
  const rnd=()=>((seed=(seed*16807)%2147483647)/2147483647);
  const out=[];
  let p=100;
  const drift=(sym.charCodeAt(0)%3-1)*.0012;

  for(let k=0;k<n;k++){
    const o=p*(1+(rnd()-.5)*.004);
    p=o*(1+.0004+drift+(rnd()-.5)*.025);
    out.push({
      t:Math.floor((Date.now()-(n-k)*864e5)/1000),
      o,
      h:Math.max(o,p)*1.004,
      l:Math.min(o,p)*.996,
      c:p,
      v:1e6*(1+rnd())
    });
  }
  return out;
}

// Old Yahoo request helper retained for diagnostics only.
function validYahooPayload(j){
  if(!j||typeof j!=='object')throw new Error('invalid-json-object');
  if(j.chart?.error)throw new Error(
    'Yahoo chart error: '+JSON.stringify(j.chart.error).slice(0,160)
  );
  const q=j.chart?.result?.[0];
  if(!q)throw new Error('empty-chart-result');
  const z=q.indicators?.quote?.[0];
  if(!z)throw new Error('missing-quote-data');
  if(!Array.isArray(q.timestamp)||!q.timestamp.length)
    throw new Error('missing-timestamps');
  if(!Array.isArray(z.close))
    throw new Error('missing-close-array');
  return {q,z};
}

export async function one(host,sym,range='5y'){
  const u=yurl(
    host,
    '/v8/finance/chart/'+encodeURIComponent(sym)+
    '?interval=1d&range='+encodeURIComponent(range)
  );
  let lastError=null;

  for(let attempt=0;attempt<3;attempt++){
    if(pastDeadline())throw new Error('time-budget');
    try{
      const r=await fetch(u,{
        headers:yhead(),
        signal:AbortSignal.timeout(15000)
      });
      code('YAHOO_'+r.status);
      if(r.status===429){
        stats.retry429++;
        lastError=new Error('HTTP 429 rate-limited');
        if(attempt<2)await sleep(1500*(attempt+1));
        continue;
      }
      if(r.status>=500){
        lastError=new Error('HTTP '+r.status);
        if(attempt<2)await sleep(1000*(attempt+1));
        continue;
      }
      if(!r.ok)throw new Error('HTTP '+r.status);
      const j=await r.json();
      const {q,z}=validYahooPayload(j);
      const out=[];
      for(let i=0;i<q.timestamp.length;i++){
        const t=q.timestamp[i],c=z.close?.[i],o=z.open?.[i];
        const h=z.high?.[i],l=z.low?.[i],v=z.volume?.[i];
        if(!fin(t)||!fin(c)||c<=0)continue;
        out.push({
          t,o:fin(o)?o:c,h:fin(h)?h:c,l:fin(l)?l:c,c,
          v:fin(v)&&v>0?v:0
        });
      }
      if(!out.length)throw new Error('zero-valid-candles');
      return out;
    }catch(e){
      lastError=e;
      errorLog(host,sym,e.message||e);
      if(pastDeadline())throw new Error('time-budget');
      if(attempt<2)await sleep(700*(attempt+1));
    }
  }
  throw lastError||new Error('Yahoo fetch failed');
}

// Previously verified legacy-name changes.
// HEG is deliberately excluded: its replacement mapping is not approved.
const ALIASES={
  ZOMATO:{symbol:'ETERNAL',isin:'INE758T01015'},
  PBFINTECH:{symbol:'POLICYBZR',isin:'INE417T01026'},
  ADANIWILMAR:{symbol:'AWL',isin:'INE699H01024'},
  IBULHSGFIN:{symbol:'SAMMAANCAP',isin:'INE148I01020'},
  'MCDOWELL-N':{symbol:'UNITDSPR',isin:'INE854D01024'},
  RAILVIKAS:{symbol:'RVNL',isin:'INE415G01027'}
};

let masterPromise=null;
let mapCache=null;
const barsCache=new Map();

async function getMaster(){
  if(mapCache)return mapCache;
  if(masterPromise)return masterPromise;

  masterPromise=(async()=>{
    const r=await fetch(MASTER_URL,{
      headers:{Accept:'application/json'},
      signal:AbortSignal.timeout(60000)
    });
    if(!r.ok)throw new Error('Upstox instrument master HTTP '+r.status);

    const compressed=Buffer.from(await r.arrayBuffer());
    const master=JSON.parse(gunzipSync(compressed).toString('utf8'));
    if(!Array.isArray(master))throw new Error('Invalid Upstox instrument master');

    const equities=master.filter(x=>
      x.segment==='NSE_EQ'&&
      x.instrument_type==='EQ'&&
      x.trading_symbol&&
      x.instrument_key
    );
    const indexes=master.filter(x=>
      x.segment==='NSE_INDEX'&&x.instrument_key
    );

    mapCache={equities,indexes,generatedAt:Date.now()};
    console.log(
      `Upstox master loaded: ${equities.length} NSE_EQ, ${indexes.length} NSE_INDEX`
    );
    return mapCache;
  })();

  try{return await masterPromise}
  catch(e){masterPromise=null;throw e}
}

// Count distinct instrument keys, not repeated rows.
// If multiple different instrument keys match, reject the mapping.
export function uniqueMatch(records,predicate){
  if(!Array.isArray(records))return null;

  const found=records.filter(predicate);
  const unique=new Map();

  for(const item of found){
    const key=item?.instrument_key||item;
    if(!unique.has(key))unique.set(key,item);
  }

  return unique.size===1
    ?unique.values().next().value
    :null;
}

async function resolveInstrument(symbol){
  const {equities,indexes}=await getMaster();

  const raw=String(symbol).toUpperCase();
  const original=(raw==='^NSEI'||raw==='NIFTY 50')
    ?raw
    :raw.replace(/\.NS$/,'');

  if(original==='^NSEI'||original==='NIFTY 50'){
    const item=uniqueMatch(indexes,x=>
      String(x.trading_symbol||'').toUpperCase()==='NIFTY 50'||
      String(x.name||'').toUpperCase()==='NIFTY 50'
    );
    if(!item)throw new Error('NIFTY_50_INDEX_MAPPING_NOT_UNIQUE');
    return item;
  }

  if(original==='HEG')
    throw new Error('HEG_MAPPING_REVIEW_PENDING');

  const alias=ALIASES[original];
  const target=alias?alias.symbol:original;

  const item=uniqueMatch(equities,x=>
    String(x.trading_symbol).toUpperCase()===target&&
    (!alias||String(x.isin||'').toUpperCase()===alias.isin)
  );

  if(!item){
    stats.mappingFail++;
    throw new Error('INSTRUMENT_MAPPING_NOT_UNIQUE: '+original+' -> '+target);
  }
  return item;
}

function validateUpstoxCandles(candles,symbol){
  if(!Array.isArray(candles))throw new Error('Upstox candles missing');

  const out=[];
  const seen=new Set();

  for(const c of candles){
    if(!Array.isArray(c)||c.length<6)continue;

    const [time,open,high,low,close,volume]=c;
    const values=[open,high,low,close,volume].map(Number);
    const t=Date.parse(time);

    if(
      !Number.isFinite(t)||
      values.some(v=>!Number.isFinite(v))||
      values.slice(0,4).some(v=>v<=0)||
      values[4]<0||
      values[1]<Math.max(values[0],values[2],values[3])||
      values[2]>Math.min(values[0],values[1],values[3])
    )continue;

    const sec=Math.floor(t/1000);
    if(seen.has(sec))continue;
    seen.add(sec);

    out.push({
      t:sec,
      o:values[0],
      h:values[1],
      l:values[2],
      c:values[3],
      v:values[4]
    });
  }

  out.sort((a,b)=>a.t-b.t);
  if(!out.length)throw new Error('zero-valid-Upstox-candles: '+symbol);
  return out;
}

// Shared request-start limiter: spaces all Upstox requests by 250 ms.
let lastUpstoxStart=0;
let requestQueue=Promise.resolve();

async function rateLimitUpstox(){
  let release;
  const previous=requestQueue;
  requestQueue=new Promise(resolve=>{release=resolve});

  await previous;
  try{
    const wait=Math.max(0,250-(Date.now()-lastUpstoxStart));
    if(wait)await sleep(wait);
    lastUpstoxStart=Date.now();
  }finally{
    release();
  }
}

async function upstoxJson(url,symbol){
  let lastError=null;

  for(let attempt=0;attempt<3;attempt++){
    if(pastDeadline())throw new Error('time-budget');

    try{
      await rateLimitUpstox();

      const r=await fetch(url,{
        headers:{
          Accept:'application/json',
          Authorization:'Bearer '+TOKEN
        },
        signal:AbortSignal.timeout(30000)
      });

      code('UPSTOX_'+r.status);

      if(r.status===429){
        stats.retry429++;
        lastError=new Error('Upstox HTTP 429 rate-limited');
        if(attempt<2)await sleep(2500*(attempt+1));
        continue;
      }

      if(r.status>=500){
        lastError=new Error('Upstox HTTP '+r.status);
        if(attempt<2)await sleep(1500*(attempt+1));
        continue;
      }

      const body=await r.json().catch(()=>null);
      if(!r.ok)throw new Error(
        'Upstox HTTP '+r.status+': '+JSON.stringify(body).slice(0,220)
      );
      if(body?.status&&body.status!=='success')
        throw new Error('Upstox API status: '+body.status);

      return body;
    }catch(e){
      lastError=e;
      errorLog('upstox',symbol,e.message||e);
      if(pastDeadline())throw new Error('time-budget');
      if(attempt<2)await sleep(1000*(attempt+1));
    }
  }

  throw lastError||new Error('Upstox request failed');
}

async function getUpstoxBars(symbol){
  if(!TOKEN)throw new Error('UPSTOX_ACCESS_TOKEN GitHub Secret missing');
  if(pastDeadline())throw new Error('time-budget');

  const raw=String(symbol).toUpperCase();
  const key=(raw==='^NSEI'||raw==='NIFTY 50')
    ?raw
    :raw.replace(/\.NS$/,'');

  const cached=barsCache.get(key);
  if(cached&&Date.now()-cached.at<5*60*1000)return cached.bars;

  const instrument=await resolveInstrument(key);
  const to=new Date().toISOString().slice(0,10);
  const from=new Date(Date.now()-3*365*86400000).toISOString().slice(0,10);

  const url=API+
    encodeURIComponent(instrument.instrument_key)+
    '/days/1/'+to+'/'+from;

  const body=await upstoxJson(url,key);
  const history=body?.data?.candles;
  if(!Array.isArray(history))throw new Error('Upstox candles missing');

  // Historical API stops at the previous day; today's candle is separate.
  let current=[];
  try{
    const day=await upstoxJson(
      API+'intraday/'+encodeURIComponent(instrument.instrument_key)+'/days/1',
      key
    );
    current=day?.data?.candles||[];
  }catch(e){
    errorLog('upstox-today',key,e.message||e);
  }
  const bars=validateUpstoxCandles([...current,...history],key);

  barsCache.set(key,{at:Date.now(),bars});
  stats.upstox++;
  stats.primary++;
  return bars;
}

export async function getBars(sym,range='5y'){
  if(SELF)return synth(sym);
  if(pastDeadline())return null;

  try{
    // range retained for compatibility; Upstox production fetch uses 3y.
    return await getUpstoxBars(sym);
  }catch(e){
    stats.fail++;
    errorLog('upstox',sym,e.message||e);
    return null;
  }
}

/* Data validation – same rules used by the existing scanner and tests. */
export function validate(bars,cfg=CFG,now=Date.now()){
  if(!Array.isArray(bars)||!bars.length)
    return {ok:false,reason:'no-data'};

  let b=bars
    .filter(x=>x&&typeof x==='object')
    .map(x=>({...x,o:fin(x.o)?x.o:x.c}))
    .filter(x=>
      [x.o,x.h,x.l,x.c].every(fin)&&
      x.c>0&&
      x.h>=x.l&&
      fin(x.t)
    );

  if(!b.length)return {ok:false,reason:'invalid-candles'};

  b.sort((a,c)=>a.t-c.t);

  const seen=new Map();
  for(const x of b)seen.set(ISTd(x.t*1000),x);
  b=[...seen.values()];

  if(b.length<420)
    return {ok:false,reason:'short-history',bars:b};

  const last=b.slice(-500);
  for(let i=1;i<last.length;i++){
    const jump=Math.abs(last[i].c/last[i-1].c-1)*100;
    if(jump>(cfg.maxJumpPct||25))
      return {ok:false,reason:'jump-or-split',bars:b};
  }

  const zeroVolume=b.slice(-60).filter(x=>!(x.v>0)).length;
  if(zeroVolume>12)
    return {ok:false,reason:'zero-volume',bars:b};

  const maxStale=cfg.maxStaleDays||5;
  const age=(now-b[b.length-1].t*1000)/864e5;
  if(age>maxStale)
    return {ok:false,reason:'stale',bars:b};

  return {ok:true,bars:b};
}

export function trimPartial(bars,istMin,today){
  if(
    bars.length&&
    ISTd(bars[bars.length-1].t*1000)===today&&
    istMin<940
  ){
    return bars.slice(0,-1);
  }
  return bars;
}

export async function regime(nifty){
  const b=nifty||await getBars('^NSEI','2y');
  if(!b||b.length<220)return null;

  const R=IND(b);
  const n=R.n-1;
  const c=R.c[n],e50=R.e50[n],e200=R.e200[n],adx=R.adx[n];
  if(![c,e50,e200,adx].every(fin))return null;

  return c>e50&&e50>e200&&adx>=20
    ?'🟢 Nifty UPTREND'
    :c<e50&&e50<e200&&adx>=20
      ?'🔴 Nifty DOWNTREND'
      :'🟡 Nifty SIDEWAYS';
}

// Fundamentals enrichment remains optional and separate from price data.
export async function enrich(names){
  const out={};
  if(!names.length||PX)return out;

  if(SELF){
    names.forEach((n,i)=>{
      out[n]={sector:i%2?'Financials':'IT',earn:i===1?4:null};
    });
    return out;
  }

  try{
    const r0=await fetch('https://fc.yahoo.com',{
      redirect:'manual',
      headers:UA,
      signal:AbortSignal.timeout(12000)
    });

    const ck=(
      r0.headers.getSetCookie?r0.headers.getSetCookie():[]
    ).map(x=>x.split(';')[0]).join('; ');

    const cr=await(
      await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb',{
        headers:{...UA,Cookie:ck},
        signal:AbortSignal.timeout(12000)
      })
    ).text();

    if(!cr||cr.length>40||/<|Too Many/.test(cr))
      throw new Error('crumb nahi mila');

    for(const n of [...new Set(names)]){
      if(pastDeadline())break;
      try{
        const u=
          'https://query2.finance.yahoo.com/v10/finance/quoteSummary/'+
          encodeURIComponent(n+'.NS')+
          '?modules=assetProfile,calendarEvents&crumb='+
          encodeURIComponent(cr);

        const r=await fetch(u,{
          headers:{...UA,Cookie:ck},
          signal:AbortSignal.timeout(10000)
        });
        if(!r.ok)throw new Error('HTTP '+r.status);

        const j=await r.json();
        const q=j.quoteSummary?.result?.[0];
        if(!q)throw new Error('empty quoteSummary');

        const ed=(q.calendarEvents?.earnings?.earningsDate||[])
          .map(x=>x.raw*1000)
          .filter(x=>x>Date.now()-864e5)
          .sort()[0];

        out[n]={
          sector:q.assetProfile?.sector||null,
          earn:ed?Math.ceil((ed-Date.now())/864e5):null
        };
      }catch(e){
        errorLog('enrich',n,e.message||e);
      }
      await sleep(150);
    }
  }catch(e){
    console.log('enrich skip:',e.message);
  }
  return out;
}
