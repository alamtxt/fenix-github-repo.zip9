
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

const URL =
  'https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';

const targets = {
  TATAMOTORS: ['tata motors'],
  LTIM: ['ltimindtree', 'lti mindtree'],
  ICICIPRULI: ['icici prudential life'],
  ZOMATO: ['eternal', 'zomato'],
  PBFINTECH: ['pb fintech', 'policybazaar'],
  ADANIWILMAR: ['awl agri', 'adani wilmar'],
  AKZOINDIA: ['akzo nobel'],
  GSPL: ['gujarat state petronet'],
  GUJGASLTD: ['gujarat gas'],
  HEG: ['heg'],
  IBULHSGFIN: ['sammaan capital', 'indiabulls housing'],
  IIFLSEC: ['iifl securities'],
  INFIBEAM: ['infibeam avenues'],
  ISEC: ['icici securities'],
  JBCHEPHARM: ['jb chemicals'],
  LAXMIMACH: ['laxmi machine works'],
  RAJESHEXPO: ['rajesh exports'],
  RAYMOND: ['raymond'],
  STLTECH: ['sterlite technologies', 'stl'],
  SUVENPHAR: ['suven pharmaceuticals', 'suven pharma'],
  SWANENERGY: ['swan energy'],
  TV18BRDCST: ['network18', 'tv18'],
  'MCDOWELL-N': ['united spirits', 'mcdowell'],
  KALPATPOWR: ['kalpataru projects'],
  RAILVIKAS: ['rail vikas nigam']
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

  for (const [oldSymbol, names] of Object.entries(targets)) {
    const terms = names.map(norm);

    const candidates = records.filter(x => {
      const symbol = norm(x.trading_symbol);
      const name = norm(x.name || x.short_name || '');
      return terms.some(term =>
        symbol === term ||
        symbol.includes(term) ||
        name.includes(term) ||
        term.includes(name) && name.length > 5
      );
    }).map(x => ({
      trading_symbol: x.trading_symbol,
      name: x.name || x.short_name || '',
      instrument_key: x.instrument_key,
      isin: x.isin || null
    }));

    output.push({ old_symbol: oldSymbol, candidates });
    console.log(
      `\n${oldSymbol}:`,
      candidates.length ? candidates : 'No candidate found'
    );
  }

  fs.writeFileSync(
    'upstox-missing-candidates.json',
    JSON.stringify(output, null, 2)
  );

  console.log('\nAudit file created.');
}

main().catch(e => {
  console.error('AUDIT FAILED:', e.message);
  process.exitCode = 1;
});
