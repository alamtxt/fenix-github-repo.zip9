
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

const MASTER_URL =
  'https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';

// Six previously reviewed symbol/ISIN pairs.
// HEG is deliberately excluded until its history and identity are confirmed.
const approved = {
  ZOMATO: {
    symbol: 'ETERNAL',
    isin: 'INE758T01015'
  },
  PBFINTECH: {
    symbol: 'POLICYBZR',
    isin: 'INE417T01026'
  },
  ADANIWILMAR: {
    symbol: 'AWL',
    isin: 'INE699H01024'
  },
  IBULHSGFIN: {
    symbol: 'SAMMAANCAP',
    isin: 'INE148I01020'
  },
  'MCDOWELL-N': {
    symbol: 'UNITDSPR',
    isin: 'INE854D01024'
  },
  RAILVIKAS: {
    symbol: 'RVNL',
    isin: 'INE415G01027'
  }
};

const pending = {
  HEG: {
    expected_symbol: 'HEGRAPHITE',
    expected_isin: 'INE0Y9J01020',
    reason: 'INSUFFICIENT_HISTORY_AND_IDENTITY_REVIEW_REQUIRED'
  }
};

async function main() {
  const response = await fetch(MASTER_URL, {
    signal: AbortSignal.timeout(60000)
  });

  if (!response.ok) {
    throw new Error(`Master HTTP ${response.status}`);
  }

  const compressed = Buffer.from(
    await response.arrayBuffer()
  );

  const master = JSON.parse(
    gunzipSync(compressed).toString('utf8')
  );

  if (!Array.isArray(master)) {
    throw new Error('Invalid instrument master');
  }

  const records = master.filter(x =>
    x.segment === 'NSE_EQ' &&
    x.instrument_type === 'EQ' &&
    x.trading_symbol &&
    x.instrument_key &&
    x.isin
  );

  const bySymbol = new Map();

  for (const item of records) {
    const symbol = String(item.trading_symbol).toUpperCase();

    if (!bySymbol.has(symbol)) {
      bySymbol.set(symbol, item);
    }
  }

  const verified = [];
  const rejected = [];

  for (const [oldSymbol, expected] of Object.entries(approved)) {
    const item = bySymbol.get(expected.symbol);

    if (!item) {
      rejected.push({
        old_symbol: oldSymbol,
        expected_symbol: expected.symbol,
        reason: 'SYMBOL_NOT_FOUND_IN_MASTER'
      });
      continue;
    }

    if (String(item.isin).toUpperCase() !== expected.isin) {
      rejected.push({
        old_symbol: oldSymbol,
        expected_symbol: expected.symbol,
        actual_isin: item.isin,
        expected_isin: expected.isin,
        reason: 'ISIN_MISMATCH'
      });
      continue;
    }

    verified.push({
      old_symbol: oldSymbol,
      trading_symbol: item.trading_symbol,
      instrument_key: item.instrument_key,
      isin: item.isin,
      name: item.name || '',
      status: 'MASTER_SYMBOL_AND_ISIN_VERIFIED',
      use_for_paper_testing_only: true
    });
  }

  const reviewPending = Object.entries(pending).map(
    ([oldSymbol, item]) => ({
      old_symbol: oldSymbol,
      ...item,
      status: 'REVIEW_PENDING',
      production_mapping_allowed: false
    })
  );

  const report = {
    generated_at: new Date().toISOString(),
    source: 'Upstox complete instrument master',
    automatic_live_mapping: false,
    production_mapping_changed: false,
    verified_count: verified.length,
    rejected_count: rejected.length,
    review_pending_count: reviewPending.length,
    verified,
    rejected,
    review_pending: reviewPending
  };

  fs.writeFileSync(
    'upstox-reviewed-symbol-map.json',
    JSON.stringify(report, null, 2)
  );

  console.log('VERIFIED:', verified.length);
  console.log('REJECTED:', rejected.length);
  console.log('REVIEW PENDING:', reviewPending.length);
  console.log(JSON.stringify(report, null, 2));
}

main().catch(error => {
  console.error('REVIEW MAP FAILED:', error.message);
  process.exitCode = 1;
});
