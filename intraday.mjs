
// intraday.mjs – Upstox V3 5-minute candles
// Analysis and paper-testing alerts only. No broker order execution.

import {fin,ISTd,f2,esc,CFG,sleep} from './core.mjs';
import {SELF} from './data.mjs';
import {gunzipSync} from 'node:zlib';

const TOKEN=process.env.UPSTOX_ACCESS_TOKEN||'';
const MASTER_URL='https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';
const API='https://api.upstox.com/v3/historical-candle/';

const ALIASES={
  ZOMATO:{symbol:'ETERNAL',isin:'INE758T01015'},
  PBFINTECH:{symbol:'POLICYBZR',isin:'INE417T01026'},
  ADANIWILMAR:{symbol:'AWL',isin:'INE699H01024'},
  IBULHSGFIN:{symbol:'SAMMAANCAP',isin:'INE148I01020'},
  'MCDOWELL-N':{symbol:'UNITDSPR',isin:'INE854D01024'},
  RAILVIKAS:{symbol:'RVNL',isin:'INE415G01027'}
};

let masterPromise=null;
let lastRequestStart=0;
let requestQueue=Promise.resolve();

const dayStart=d=>Date.parse(d+'T03:45:00Z')/1000;

async function rateLimit(){
  let release;
  const previous=requestQueue;
  requestQueue=new Promise(resolve=>{release=resolve});
  await previous;

  try{
    const wait=Math.max(0,250-(Date.now()-lastRequestStart));
    if(wait)await sleep(wait);
    lastRequestStart=Date.now();
  }finally{
    release();
  }
}

async function getMaster(){
  if(masterPromise)return masterPromise;

  masterPromise=(async()=>{
    const r=await fetch(MASTER_URL,{
      headers:{Accept:'application/json'},
      signal:AbortSignal.timeout(60000)
    });

    if(!r.ok)throw new Error('Upstox master HTTP '+r.status);

    const compressed=Buffer.from(await r.arrayBuffer());
    const rows=JSON.parse(gunzipSync(compressed).toString('utf8'));

    if(!Array.isArray(rows))
      throw new Error('Invalid Upstox instrument master');

    return {
      equities:rows.filter(x=>
        x.segment==='NSE_EQ'&&
        x.instrument_type==='EQ'&&
        x.trading_symbol&&
        x.instrument_key
      ),
      indexes:rows.filter(x=>
        x.segment==='NSE_INDEX'&&x.instrument_key
      )
    };
  })();

  try{return await masterPromise}
  catch(e){
    masterPromise=null;
    throw e;
  }
}

function uniqueMatch(rows,predicate){
  const found=rows.filter(predicate);
  return found.length===1?found[0]:null;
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

  if(!item)
    throw new Error('INSTRUMENT_MAPPING_NOT_UNIQUE: '+original);

  return item;
}

export function synth5(sym,today=ISTd()){
  let seed=[...sym].reduce((s,c)=>s+c.charCodeAt(0),11);
  const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647;

  const out=[];
  let p=100;
  const days=[];

  for(let k=4;k>=1;k--)
    days.push(ISTd(Date.parse(today+'T06:00:00Z')-k*864e5));

  for(const d of days){
    for(let i=0;i<75;i++){
      const o=p;
      p=o*(1+(rnd()-.5)*.002);
      out.push({
        t:dayStart(d)+i*300,
        o,
        h:Math.max(o,p)*1.0005,
        l:Math.min(o,p)*.9995,
        c:p,
        v:1e5*(.8+rnd()*.4)
      });
    }
  }

  const up=sym.charCodeAt(0)%2===0;
  const go=sym.charCodeAt(1)%3!==0;

  for(let i=0;i<12;i++){
    const o=p;
    const jump=go&&i===11?(up?1:-1)*.014:0;
    p=o*(1+(rnd()-.5)*.0006+jump);

    out.push({
      t:dayStart(today)+i*300,
      o,
      h:Math.max(o,p)*1.0003,
      l:Math.min(o,p)*.9997,
      c:p,
      v:(go&&i===11?4e5:1e5)*(.8+rnd()*.4)
    });
  }

  return out;
}

function validateCandles(candles,symbol){
  if(!Array.isArray(candles))
    throw new Error('Upstox intraday candles missing');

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

  if(!out.length)
    throw new Error('zero-valid-intraday-candles: '+symbol);

  return out;
}

async function fetchUpstox5(symbol){
  if(!TOKEN)
    throw new Error('UPSTOX_ACCESS_TOKEN GitHub Secret missing');

  const instrument=await resolveInstrument(symbol);

  const to=new Date().toISOString().slice(0,10);
  const from=new Date(Date.now()-30*86400000)
    .toISOString().slice(0,10);

  const key=encodeURIComponent(instrument.instrument_key);

  // Historical API stops at the previous day; today's candles are separate.
  const history=await candleRequest(API+key+'/minutes/5/'+to+'/'+from);
  const current=await candleRequest(API+'intraday/'+key+'/minutes/5');

  return validateCandles([...current,...history],symbol);
}

async function candleRequest(url){
  let lastError=null;

  for(let attempt=0;attempt<3;attempt++){
    try{
      await rateLimit();

      const r=await fetch(url,{
        headers:{
          Accept:'application/json',
          Authorization:'Bearer '+TOKEN
        },
        signal:AbortSignal.timeout(25000)
      });

      if(r.status===429){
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

      if(!r.ok)
        throw new Error(
          'Upstox HTTP '+r.status+': '+
          JSON.stringify(body).slice(0,180)
        );

      if(body?.status&&body.status!=='success')
        throw new Error('Upstox API status: '+body.status);

      const candles=body?.data?.candles;
      if(!Array.isArray(candles))
        throw new Error('Upstox intraday candles missing');
      return candles;
    }catch(e){
      lastError=e;
      if(attempt<2)await sleep(1000*(attempt+1));
    }
  }

  throw lastError||new Error('Upstox intraday request failed');
}

export async function fetch5(sym,now=Date.now()){
  if(SELF)return synth5(sym);

  try{
    let bars=await fetchUpstox5(sym);

    // Remove the still-forming 5-minute candle.
    if(bars.length&&bars[bars.length-1].t*1000+300000>now)
      bars=bars.slice(0,-1);

    return bars.length?bars:null;
  }catch(e){
    console.error('Intraday data error:',sym,e.message||e);
    return null;
  }
}

export function indexChg(bars,today=ISTd()){
  const T=(bars||[]).filter(b=>ISTd(b.t*1000)===today);
  return T.length>1?(T[T.length-1].c/T[0].o-1)*100:null;
}

export function analyze(bars,cfg=CFG,today=ISTd()){
  if(!bars||bars.length<30)return null;

  const by={};
  bars.forEach(b=>{
    const d=ISTd(b.t*1000);
    (by[d]=by[d]||[]).push(b);
  });

  const T=by[today];
  const pd=Object.keys(by).filter(d=>d<today).sort();

  if(!T||T.length<4||!pd.length)return null;

  const P=by[pd[pd.length-1]];
  const pdh=Math.max(...P.map(b=>b.h));
  const pdl=Math.min(...P.map(b=>b.l));

  const older=pd.flatMap(d=>by[d]);
  const h5=Math.max(...older.map(b=>b.h));
  const l5=Math.min(...older.map(b=>b.l));

  const pv=older.map(b=>b.v).filter(v=>v>0);
  const avgV=pv.reduce((a,b)=>a+b,0)/(pv.length||1);

  const L=T[T.length-1];
  const orh=Math.max(...T.slice(0,3).map(b=>b.h));
  const orl=Math.min(...T.slice(0,3).map(b=>b.l));

  let a1=0,a2=0;
  T.forEach(b=>{
    a1+=(b.h+b.l+b.c)/3*b.v;
    a2+=b.v;
  });

  const vwap=a2?a1/a2:L.c;

  const A=bars.slice(-15),tr=[];
  for(let i=1;i<A.length;i++){
    tr.push(Math.max(
      A[i].h-A[i].l,
      Math.abs(A[i].h-A[i-1].c),
      Math.abs(A[i].l-A[i-1].c)
    ));
  }

  const atr=tr.reduce((a,b)=>a+b,0)/(tr.length||1);
  if(!(atr>0)||!(avgV>0))return null;

  const volx=((L.v+T[T.length-2].v)/2)/avgV;
  const minV=cfg.intradayVol||1.5;
  const out=[];

  for(const d of [1,-1]){
    const lv=[];

    const chk=(lvl,txt)=>{
      if(
        (d>0?L.c>lvl:L.c<lvl)&&
        Math.abs(L.c-lvl)/atr<=3
      )lv.push(txt);
    };

    chk(
      d>0?orh:orl,
      `pehle 15 min ki range ka ${d>0?'high '+f2(orh)+' ke upar':'low '+f2(orl)+' ke neeche'} 5m close`
    );

    chk(
      d>0?pdh:pdl,
      `kal ka ${d>0?'high '+f2(pdh):'low '+f2(pdl)} ${d>0?'tod diya':'toot gaya'}`
    );

    chk(
      d>0?h5:l5,
      `5-din ka ${d>0?'high':'low'} ${f2(d>0?h5:l5)} ${d>0?'paar':'toota'}`
    );

    if(
      !lv.length||
      volx<minV||
      !(d>0?L.c>vwap:L.c<vwap)
    )continue;

    const risk=Math.max(1.5*atr,L.c*0.003);

    out.push({
      dir:d,
      price:L.c,
      t:L.t,
      why:[
        ...lv,
        `volume ${volx.toFixed(1)}x normal`,
        `vwap ${f2(vwap)} ke ${d>0?'upar':'neeche'}`
      ],
      pts:lv.length+1+(volx>=2.5?1:0),
      volx,
      vwap,
      stop:L.c-d*risk,
      t1:L.c+d*1.5*risk,
      risk
    });
  }

  return out.length?out.sort((a,b)=>b.pts-a.pts)[0]:null;
}

export function alertMsg(n,a,idx,sz){
  const hm=new Date(a.t*1000+19800000+300000)
    .toISOString().slice(11,16);

  const buy=a.dir>0;
  const weak=idx!=null&&(buy?idx<-0.6:idx>0.6);

  return `🧪 <b>PAPER ${buy?'🟢 BUY':'🔴 SELL'} – ${esc(n)}</b> ₹${f2(a.price)} · ${hm} IST\n`+
    `<i>kyu: ${a.why.map(esc).join(' · ')}</i>\n`+
    `Paper SL ${f2(a.stop)} · Paper T1 ${f2(a.t1)} · strength ${'●'.repeat(Math.min(a.pts,5))}${'○'.repeat(Math.max(0,5-a.pts))}`+
    `${idx!=null?`\nnifty aaj ${idx>=0?'+':''}${idx.toFixed(2)}%`:''}`+
    `${weak?' ⚠ index ulta chal raha – risk zyada':''}\n`+
    `⚠ Educational paper signal only. Real-money order ke liye nahi. Data delay ya API failure ho sakta hai.`;
}
