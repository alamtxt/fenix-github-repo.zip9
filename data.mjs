
// data.mjs – Yahoo chart fetch, validation, retry and diagnostics
import {fin,ISTd,sleep,CFG,IND} from './core.mjs';

export const SELF=process.argv.includes('--selftest');

const UA={
  'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  'Accept':'application/json,text/plain,*/*'
};

const PX=(process.env.YAHOO_PROXY||'').replace(/\/$/,'');
const PK=process.env.YAHOO_PROXY_KEY||'';

export const yurl=(host,path)=>PX?PX+path:'https://'+host+path;
export const yhead=()=>PK?{...UA,'x-key':PK}:UA;
export const viaProxy=!!PX;

export const stats={
  primary:0,
  backup:0,
  fail:0,
  retry429:0,
  codes:{},
  errors:[]
};

const code=k=>{
  stats.codes[k]=(stats.codes[k]||0)+1;
};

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

      code(String(r.status));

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

      let j;
      try{
        j=await r.json();
      }catch(e){
        throw new Error('invalid-json: '+e.message);
      }

      const {q,z}=validYahooPayload(j);
      const timestamps=q.timestamp;
      const out=[];

      for(let i=0;i<timestamps.length;i++){
        const t=timestamps[i];
        const c=z.close?.[i];
        const o=z.open?.[i];
        const h=z.high?.[i];
        const l=z.low?.[i];
        const v=z.volume?.[i];

        if(!fin(t)||!fin(c)||c<=0)continue;

        out.push({
          t,
          o:fin(o)?o:c,
          h:fin(h)?h:c,
          l:fin(l)?l:c,
          c,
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

export async function getBars(sym,range='5y'){
  if(SELF)return synth(sym);
  if(pastDeadline())return null;

  try{
    const b=await one('query1.finance.yahoo.com',sym,range);
    stats.primary++;
    b.src='primary';
    return b;
  }catch(e){
    errorLog('query1',sym,e.message||e);
  }

  if(CFG.useBackupHost!==false&&!pastDeadline()){
    try{
      const b=await one('query2.finance.yahoo.com',sym,range);
      stats.backup++;
      b.src='backup';
      return b;
    }catch(e){
      errorLog('query2',sym,e.message||e);
    }
  }

  stats.fail++;
  return null;
}

/* Data validation */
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
  const c=R.c[n];
  const e50=R.e50[n];
  const e200=R.e200[n];
  const adx=R.adx[n];

  if(![c,e50,e200,adx].every(fin))return null;

  return c>e50&&e50>e200&&adx>=20
    ?'🟢 Nifty UPTREND'
    :c<e50&&e50<e200&&adx>=20
      ?'🔴 Nifty DOWNTREND'
      :'🟡 Nifty SIDEWAYS';
}

export async function enrich(names){
  const out={};

  if(!names.length||PX)return out;

  if(SELF){
    names.forEach((n,i)=>{
      out[n]={
        sector:i%2?'Financials':'IT',
        earn:i===1?4:null
      };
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
      r0.headers.getSetCookie
        ?r0.headers.getSetCookie()
        :[]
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

        const ed=(
          q.calendarEvents?.earnings?.earningsDate||[]
        )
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
