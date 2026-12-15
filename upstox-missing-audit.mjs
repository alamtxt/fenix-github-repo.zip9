
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

const URL =
  'https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';

const targets = {
  TATAMOTORS: ['TATA MOTORS', 'TATA MOTORS PASS VEH'],
  LTIM: ['LTIMINDTREE', 'LTI MINDTREE'],
  ICICIPRULI: ['ICICI PRUDENTIAL LIFE', 'ICICI PRUDENTIAL'],
  ZOMATO: ['ETERNAL'],
  PBFINTECH: ['PB FINTECH', 'POLICYBAZR'],
  ADANIWILMAR: ['AWL AGRI BUSINESS', 'ADANI WILMAR'],
  AKZOINDIA: ['AKZO NOBEL INDIA', 'AKZO NOBEL'],
  GSPL: ['GUJARAT STATE PETRONET'],
  GUJGASLTD: ['GUJARAT GAS'],
  HEG: ['HEG LIMITED', 'HEGRAPHITE'],
  IBULHSGFIN: ['SAMMAAN CAPITAL', 'INDIABULLS HOUSING'],
  IIFLSEC: ['IIFL SECURITIES'],
  INFIBEAM: ['INFIBEAM AVENUES', 'INFIBEAM'],
  ISEC: ['ICICI SECURITIES'],
  JBCHEPHARM: ['JB CHEMICALS', 'JB CHEMICALS PHARMACEUTICALS'],
  LAXMIMACH: ['LAXMI MACHINE WORKS'],
  RAJESHEXPO: ['RAJESH EXPORTS'],
  RAYMOND: ['RAYMOND'],
  STLTECH: ['STERLITE TECHNOLOGIES', 'STL TECH'],
  SUVENPHAR: ['SUVEN PHARMACEUTICALS'],
  SWANENERGY: ['SWAN ENERGY'],
  TV18BRDCST: ['NETWORK18 MEDIA', 'NETWORK 18'],
  'MCDOWELL-N': ['UNITED SPIRITS'],
  KALPATPOWR: ['KALPATARU PROJECTS', 'KALPATARU'],
  RAILVIKAS: ['RAIL VIKAS NIGAM']
};

const norm = s =>
  String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const stop = new Set([
  'LIMITED', 'LTD', 'THE', 'AND', 'OF',
  'COMPANY', 'CO', 'INDIA'
]);

function tokens(s) {
  return norm(s)
    .match(/[A-Z]+|[0-9]+/g) || [];
}

function scoreRecord(record, oldSymbol, hints) {
  const symbol = norm(record.trading_symbol);
  const name = norm(record.name || record.short_name || '');
  let score = 0;
  const reasons = [];

  if (symbol === norm(oldSymbol)) {
    score = Math.max(score, 200);
    reasons.push('EXACT_OLD_SYMBOL');
  }

  for (const hint of hints) {
    const h = norm(hint);

    if (name === h) {
      score = Math.max(score, 180);
      reasons.push(`EXACT_NAME:${hint}`);
    } else if (name.includes(h)) {
      score = Math.max(score, 150);
      reasons.push(`NAME_CONTAINS:${hint}`);
    } else if (symbol.includes(h)) {
      score = Math.max(score, 120);
      reasons.push(`SYMBOL_CONTAINS:${hint}`);
    } else {
      const ht = tokens(hint).filter(t => !stop.has(t));
      const nt = new Set(tokens(record.name || record.short_name || '')
        .filter(t => !stop.has(t)));

      const overlap = ht.filter(t => nt.has(t)).length;
      const ratio = ht.length ? overlap / ht.length : 0;

      if (ht.length >= 2 && ratio >= 0.65) {
        const partialScore = Math.round(70 + ratio * 30);
        score = Math.max(score, partialScore);
        reasons.push(`TOKEN_MATCH:${hint}:${ratio.toFixed(2)}`);
      }
    }
  }

  return { score, reasons };
}

async function main() {
  const response = await fetch(URL, {
    signal: AbortSignal.timeout(60000)
  });

  if (!response.ok) {
    throw new Error(`Master HTTP ${response.status}`);
  }

  const raw = gunzipSync(
    Buffer.from(await response.arrayBuffer())
  ).toString('utf8');

  const master = JSON.parse(raw);

  const records = master.filter(x =>
    x.segment === 'NSE_EQ' &&
    x.instrument_type === 'EQ' &&
    x.trading_symbol &&
    x.instrument_key
  );

  const output = [];

  for (const [oldSymbol, hints] of Object.entries(targets)) {
    const matches = records
      .map(record => {
        const result = scoreRecord(record, oldSymbol, hints);
        return { record, ...result };
      })
      .filter(x => x.score >= 70)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);

    const candidates = [
      ...new Map(matches.map(x => [
        x.record.instrument_key,
        {
          trading_symbol: x.record.trading_symbol,
          name: x.record.name || x.record.short_name || '',
          instrument_key: x.record.instrument_key,
          isin: x.record.isin || null,
          review_score: x.score,
          match_reasons: x.reasons
        }
      ])).values()
    ];

    output.push({
      old_symbol: oldSymbol,
      status: candidates.length
        ? 'CANDIDATES_REVIEW_ONLY'
        : 'NO_CANDIDATE_FOUND',
      candidates
    });

    console.log(`\n${oldSymbol}: ${candidates.length} candidates`);
    console.log(candidates);
  }

  fs.writeFileSync(
    'upstox-missing-candidates.json',
    JSON.stringify(output, null, 2)
  );

  console.log('\nBROAD CANDIDATE AUDIT COMPLETE');
  console.log('No automatic instrument mapping was performed.');
}

main().catch(error => {
  console.error('AUDIT FAILED:', error.message);
  process.exitCode = 1;
});
