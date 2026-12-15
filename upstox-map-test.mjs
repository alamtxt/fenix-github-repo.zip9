
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

const MASTER_URL =
  'https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';

async function main() {
  const symbols = fs.readFileSync('./symbols.txt', 'utf8')
    .split(/\r?\n/)
    .map(x => x.trim().toUpperCase())
    .filter(Boolean);

  console.log('Requested symbols:', symbols.length);

  const response = await fetch(MASTER_URL, {
    signal: AbortSignal.timeout(60000)
  });

  if (!response.ok) {
    throw new Error(`Instrument master HTTP ${response.status}`);
  }

  const compressed = Buffer.from(await response.arrayBuffer());
  const raw = gunzipSync(compressed).toString('utf8');
  const master = JSON.parse(raw);

  if (!Array.isArray(master)) {
    throw new Error('Instrument master format invalid');
  }

  const records = master.filter(x =>
    x.segment === 'NSE_EQ' &&
    x.instrument_type === 'EQ' &&
    x.trading_symbol &&
    x.instrument_key
  );

  const bySymbol = new Map();

  for (const item of records) {
    const symbol = String(item.trading_symbol).toUpperCase();
    if (!bySymbol.has(symbol)) {
      bySymbol.set(symbol, item.instrument_key);
    }
  }

  const matched = [];
  const missing = [];

  for (const symbol of symbols) {
    const key = bySymbol.get(symbol);
    if (key) matched.push({ symbol, instrument_key: key });
    else missing.push(symbol);
  }

  console.log('NSE EQ master records:', records.length);
  console.log('Matched:', matched.length);
  console.log('Missing:', missing.length);
  console.log('Missing symbols:', missing.join(', ') || 'None');

  fs.writeFileSync(
    'upstox-symbol-map.json',
    JSON.stringify(matched, null, 2)
  );

  console.log('Mapping file created: upstox-symbol-map.json');
}

main().catch(error => {
  console.error('MAPPING TEST FAILED:', error.message);
  process.exitCode = 1;
});
