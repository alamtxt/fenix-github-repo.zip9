
import fs from "node:fs";
import { gunzipSync } from "node:zlib";

const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const MASTER_URL =
  "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestJson(url) {
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt++) {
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
        throw new Error(`HTTP ${response.status}: ${JSON.stringify(body).slice(0, 200)}`);
      }

      return body;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(attempt * 3000);
    }
  }

  throw lastError;
}

function validate(candles) {
  const valid = [];
  let invalid = 0;

  for (const candle of candles) {
    if (!Array.isArray(candle) || candle.length < 6) {
      invalid++;
      continue;
    }

    const [time, open, high, low, close, volume] = candle;
    const values = [open, high, low, close, volume].map(Number);

    if (
      !time ||
      values.some(v => !Number.isFinite(v)) ||
      values.slice(0, 4).some(v => v <= 0) ||
      values[4] < 0 ||
      values[1] < Math.max(values[0], values[2], values[3]) ||
      values[2] > Math.min(values[0], values[1], values[3])
    ) {
      invalid++;
      continue;
    }

    valid.push(candle);
  }

  const timestamps = valid.map(c => String(c[0]));
  const unique = new Set(timestamps);

  return {
    received: candles.length,
    valid: valid.length,
    invalid,
    duplicates: timestamps.length - unique.size,
    newest: timestamps.length ? timestamps[0] : null,
    oldest: timestamps.length ? timestamps[timestamps.length - 1] : null
  };
}

async function main() {
  if (!TOKEN) throw new Error("UPSTOX_ACCESS_TOKEN secret missing");

  console.log("Downloading current Upstox instrument master...");

  const response = await fetch(MASTER_URL, {
    signal: AbortSignal.timeout(60000)
  });

  if (!response.ok) {
    throw new Error(`Master HTTP ${response.status}`);
  }

  const compressed = Buffer.from(await response.arrayBuffer());
  const master = JSON.parse(gunzipSync(compressed).toString("utf8"));

  if (!Array.isArray(master)) {
    throw new Error("Invalid instrument master");
  }

  const candidates = master.filter(x => {
    if (
      x.segment !== "NSE_EQ" ||
      x.instrument_type !== "EQ" ||
      !x.instrument_key
    ) return false;

    const symbol = String(x.trading_symbol || "").toUpperCase();
    const name = String(x.name || x.short_name || "").toUpperCase();
    const isin = String(x.isin || "").toUpperCase();

    return (
      ["HEG", "HEGRAPHITE"].includes(symbol) ||
      name.includes("HEG") ||
      ["INE545A01024", "INE0Y9J01020"].includes(isin)
    );
  });

  const unique = [
    ...new Map(candidates.map(x => [x.instrument_key, x])).values()
  ];

  console.log(`Found ${unique.length} HEG-related instrument records`);

  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 3 * 365 * 86400000)
    .toISOString().slice(0, 10);

  const results = [];

  for (const instrument of unique) {
    const record = {
      tradingSymbol: instrument.trading_symbol || null,
      name: instrument.name || instrument.short_name || null,
      instrumentKey: instrument.instrument_key,
      isin: instrument.isin || null,
      segment: instrument.segment,
      status: "PENDING"
    };

    console.log(`\nTesting ${record.tradingSymbol} | ${record.isin}`);

    try {
      const url =
        "https://api.upstox.com/v3/historical-candle/" +
        `${encodeURIComponent(instrument.instrument_key)}/days/1/${to}/${from}`;

      const body = await requestJson(url);
      const candles = body?.data?.candles;

      if (!Array.isArray(candles)) {
        throw new Error("Candles array missing in API response");
      }

      const stats = validate(candles);

      record.status = stats.valid >= 60 ? "HISTORY_AVAILABLE" : "LIMITED_HISTORY";
      record.candleStats = stats;
    } catch (error) {
      record.status = "API_ERROR";
      record.error = error.message;
    }

    results.push(record);
    console.log(record);

    await sleep(1500);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    source: "Upstox V3 historical daily candles",
    period: { from, to },
    purpose: "HEG_HISTORY_AUDIT_ONLY",
    productionMappingChanged: false,
    candidateCount: unique.length,
    results
  };

  fs.writeFileSync(
    "upstox-heg-history-audit-report.json",
    JSON.stringify(report, null, 2)
  );

  console.log("\n===== HEG HISTORY AUDIT COMPLETE =====");
  console.log(JSON.stringify(report, null, 2));
}

main().catch(error => {
  console.error("HEG AUDIT FAILED:", error.message);
  process.exitCode = 1;
});
