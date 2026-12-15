
import fs from "node:fs";
import { gunzipSync } from "node:zlib";

const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const MASTER_URL =
  "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";

const approved = {
  ZOMATO: ["ETERNAL", "INE758T01015"],
  PBFINTECH: ["POLICYBZR", "INE417T01026"],
  ADANIWILMAR: ["AWL", "INE699H01024"],
  HEG: ["HEGRAPHITE", "INE0Y9J01020"],
  IBULHSGFIN: ["SAMMAANCAP", "INE148I01020"],
  "MCDOWELL-N": ["UNITDSPR", "INE854D01024"],
  RAILVIKAS: ["RVNL", "INE415G01027"]
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getJson(url, attempts = 3) {
  let lastError;

  for (let i = 1; i <= attempts; i++) {
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${TOKEN}`
        },
        signal: AbortSignal.timeout(30000)
      });

      const body = await response.json();

      if (response.status === 429 || response.status >= 500) {
        throw new Error(`HTTP ${response.status}`);
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${JSON.stringify(body).slice(0, 250)}`);
      }

      return body;
    } catch (error) {
      lastError = error;
      if (i < attempts) await sleep(i * 3000);
    }
  }

  throw lastError;
}

function validateCandles(candles) {
  const valid = [];
  let invalid = 0;

  for (const c of candles) {
    if (!Array.isArray(c) || c.length < 6) {
      invalid++;
      continue;
    }

    const [time, open, high, low, close, volume] = c;
    const values = [open, high, low, close, volume].map(Number);

    if (
      !time ||
      values.some(v => !Number.isFinite(v)) ||
      values[0] <= 0 ||
      values[1] <= 0 ||
      values[2] <= 0 ||
      values[3] <= 0 ||
      values[4] < 0 ||
      values[1] < Math.max(values[0], values[2], values[3]) ||
      values[2] > Math.min(values[0], values[1], values[3])
    ) {
      invalid++;
      continue;
    }

    valid.push(c);
  }

  const timestamps = valid.map(c => String(c[0]));
  const unique = new Set(timestamps);

  return {
    received: candles.length,
    valid: valid.length,
    invalid,
    duplicateCandles: timestamps.length - unique.size,
    latestCandle: valid[0]?.[0] || null,
    oldestCandle: valid[valid.length - 1]?.[0] || null
  };
}

async function main() {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN GitHub Secret missing");
  }

  console.log("Downloading Upstox instrument master...");

  const masterResponse = await fetch(MASTER_URL, {
    signal: AbortSignal.timeout(60000)
  });

  if (!masterResponse.ok) {
    throw new Error(`Instrument master HTTP ${masterResponse.status}`);
  }

  const compressed = Buffer.from(await masterResponse.arrayBuffer());
  const master = JSON.parse(gunzipSync(compressed).toString("utf8"));

  if (!Array.isArray(master)) {
    throw new Error("Invalid Upstox instrument master");
  }

  const records = master.filter(x =>
    x.segment === "NSE_EQ" &&
    x.instrument_type === "EQ" &&
    x.trading_symbol &&
    x.instrument_key &&
    x.isin
  );

  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 3 * 365 * 86400000)
    .toISOString().slice(0, 10);

  const results = [];

  for (const [legacy, [symbol, expectedIsin]] of Object.entries(approved)) {
    console.log(`\nTesting ${legacy} -> ${symbol}`);

    const matches = records.filter(x =>
      String(x.trading_symbol).toUpperCase() === symbol &&
      String(x.isin).toUpperCase() === expectedIsin
    );

    if (matches.length !== 1) {
      results.push({
        legacy,
        symbol,
        status: "MAP_REVIEW_REQUIRED",
        matchingRecords: matches.length
      });
      continue;
    }

    const instrument = matches[0];

    try {
      const url =
        "https://api.upstox.com/v3/historical-candle/" +
        `${encodeURIComponent(instrument.instrument_key)}/days/1/${to}/${from}`;

      const body = await getJson(url);
      const candles = body?.data?.candles;

      if (!Array.isArray(candles)) {
        throw new Error("Invalid candles response");
      }

      const stats = validateCandles(candles);

      let status = "PASS";
      if (stats.valid < 60) status = "INSUFFICIENT_HISTORY";
      else if (stats.valid < 180) status = "LIMITED_HISTORY";
      else if (stats.invalid > 0 || stats.duplicateCandles > 0) {
        status = "DATA_REVIEW";
      }

      results.push({
        legacy,
        symbol,
        instrumentKey: instrument.instrument_key,
        isin: instrument.isin,
        status,
        ...stats
      });
    } catch (error) {
      results.push({
        legacy,
        symbol,
        instrumentKey: instrument.instrument_key,
        status: "API_ERROR",
        error: error.message
      });
    }

    await sleep(1200);
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    source: "Upstox V3 historical daily candles",
    period: { from, to },
    purpose: "PAPER_TEST_ONLY",
    productionMappingChanged: false,
    total: results.length,
    pass: results.filter(x => x.status === "PASS").length,
    limited: results.filter(x => x.status === "LIMITED_HISTORY").length,
    review: results.filter(x =>
      ["DATA_REVIEW", "MAP_REVIEW_REQUIRED"].includes(x.status)
    ).length,
    failed: results.filter(x =>
      ["API_ERROR", "INSUFFICIENT_HISTORY"].includes(x.status)
    ).length,
    results
  };

  fs.writeFileSync(
    "upstox-paper-test-report.json",
    JSON.stringify(summary, null, 2)
  );

  console.log("\n===== PAPER TEST SUMMARY =====");
  console.log(JSON.stringify(summary, null, 2));
  console.log("\nReport saved: upstox-paper-test-report.json");
}

main().catch(error => {
  console.error("PAPER TEST FAILED:", error.message);
  process.exitCode = 1;
});
