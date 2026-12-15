
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

const URL =
  'https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';

const targets = {
  TATAMOTORS: ['TATA MOTORS LIMITED', 'TATA MOTORS PASS VEH LTD'],
  LTIM: ['LTIMINDTREE LIMITED', 'LTI MINDTREE LIMITED'],
  ICICIPRULI: ['ICICI PRUDENTIAL LIFE INSURANCE COMPANY LIMITED'],
  ZOMATO: ['ETERNAL LIMITED'],
  PBFINTECH: ['PB FINTECH LIMITED'],
  ADANIWILMAR: ['AWL AGRI BUSINESS LIMITED'],
  AKZOINDIA: ['AKZO NOBEL INDIA LIMITED'],
  GSPL: ['GUJARAT STATE PETRONET LIMITED'],
  GUJGASLTD: ['GUJARAT GAS LIMITED'],
  HEG: ['HEG LIMITED'],
  IBULHSGFIN: ['SAMMAAN CAPITAL LIMITED'],
  IIFLSEC: ['IIFL SECURITIES LIMITED'],
  INFIBEAM: ['INFIBEAM AVENUES LIMITED'],
  ISEC: ['ICICI SECURITIES LIMITED'],
  JBCHEPHARM: ['JB CHEMICALS AND PHARMACEUTICALS LIMITED'],
  LAXMIMACH: ['LAXMI MACHINE WORKS LIMITED'],
  RAJESHEXPO: ['RAJESH EXPORTS LIMITED'],
  RAYMOND: ['RAYMOND LIMITED'],
  STLTECH: ['STERLITE TECHNOLOGIES LIMITED'],
  SUVENPHAR: ['SUVEN PHARMACEUTICALS LIMITED'],
  SWANENERGY: ['SWAN ENERGY LIMITED'],
  TV18BRDCST: ['NETWORK18 MEDIA & INVESTMENTS LIMITED'],
  'MCDOWELL-N': ['UNITED SPIRITS LIMITED'],
  KALPATPOWR: ['KALPATARU PROJECTS INTERNATIONAL LIMITED'],
  RAILVIKAS: ['RAIL VIKAS NIGAM LIMITED']
};

const norm = s => String(s || '')
  .toUpperCase()
  .replace(/[^A-Z0-9]/g, '');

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

  for (const [oldSymbol, aliases] of Object.entries(targets)) {
    const exactSymbols = new Set([norm(oldSymbol)]);
    const exactNames = new Set(aliases.map(norm));

    const candidates = records.filter(x => {
      const symbol = norm(x.trading_symbol);
      const name = norm(x.name || x.short_name || '');

      return exactSymbols.has(symbol) || exactNames.has(name);
    }).map(x => ({
      trading_symbol: x.trading_symbol,
      name: x.name || x.short_name || '',
      instrument_key: x.instrument_key,
      isin: x.isin || null
    }));

    const unique = [
      ...new Map(
        candidates.map(x => [x.instrument_key, x])
      ).values()
    ];

    const status =
      unique.length === 0 ? 'NOT_FOUND' :
      unique.length === 1 ? 'REVIEW_ONE_MATCH' :
      'AMBIGUOUS_REVIEW';

    output.push({
      old_symbol: oldSymbol,
      status,
      candidates: unique
    });

    console.log(`\n${oldSymbol}: ${status}`);
    console.log(unique.length ? unique : 'No exact match');
  }

  fs.writeFileSync(
    'upstox-missing-candidates.json',
    JSON.stringify(output, null, 2)
  );

  console.log('\nSTRICT AUDIT COMPLETE');
}

main().catch(error => {
  console.error('AUDIT FAILED:', error.message);
  process.exitCode = 1;
});
