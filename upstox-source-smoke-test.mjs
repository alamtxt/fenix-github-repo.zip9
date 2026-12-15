
import fs from "node:fs";
import { gunzipSync } from "node:zlib";

const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const MASTER_URL =
  "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";

const STOCKS = [
  { symbol: "RELIANCE", isin: "INE002A01018" },
  { symbol: "TCS", isin: "INE467B01029" },
  { symbol: "HDFCBANK", isin: "INE040A01034" }
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestJson(url, attempts = 3) {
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

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status}: ${JSON.stringify(body).slice(0, 250)}`
        );
      }

      return body;
    } catch (error) {
      lastError = error;
      if (i < attempts) await sleep(i * 2500);
    }
  }

  throw lastError;
}

function candleStats(candles) {
  if (!Array.isArray(candles)) {
    return {
      received: 0,
      valid: 0,
      invalid: 0,
      duplicates: 0,
      latest: null,
      oldest: null
    };
  }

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

  const times = valid.map(c => String(c[0]));
  const unique = new Set(times);

  return {
    received: candles.length,
    valid: valid.length,
    invalid,
    duplicates: times.length - unique.size,
    latest: valid[0]?.[0] || null,
    oldest: valid[valid.length - 1]?.[0] || null
  };
}

function findUnique(records, predicate) {
  const matches = records.filter(predicate);
  return matches.length === 1 ? matches[0] : null;
}

async function testInterval(instrumentKey, interval, from, to) {
  const url =
    "https://api.upstox.com/v3/historical-candle/" +
    `${encodeURIComponent(instrumentKey)}/` +
    `${interval === "1day" ? "days/1" : "minutes/5"}/` +
    `${to}/${from}`;

  const body = await requestJson(url);
  const candles = body?.data?.candles;

  if (!Array.isArray(candles)) {
    throw new Error("Candles missing in API response");
  }

  return candleStats(candles);
}

async function main() {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN GitHub Secret missing");
  }

  console.log("Downloading Upstox instrument master...");

  const response = await fetch(MASTER_URL, {
    signal: AbortSignal.timeout(60000)
  });

  if (!response.ok) {
    throw new Error(`Instrument master HTTP ${response.status}`);
  }

  const compressed = Buffer.from(await response.arrayBuffer());
  const master = JSON.parse(gunzipSync(compressed).toString("utf8"));

  if (!Array.isArray(master)) {
    throw new Error("Invalid instrument master");
  }

  const equities = master.filter(x =>
    x.segment === "NSE_EQ" &&
    x.instrument_type === "EQ" &&
    x.instrument_key &&
    x.trading_symbol &&
    x.isin
  );

  const indexes = master.filter(x =>
    x.segment === "NSE_INDEX" &&
    x.instrument_key
  );

  const nifty = findUnique(indexes, x => {
    const symbol = String(x.trading_symbol || "").toUpperCase();
    const name = String(x.name || "").toUpperCase();

    return symbol === "NIFTY 50" || name === "NIFTY 50";
  });

  const now = new Date();
  const to = now.toISOString().slice(0, 10);

  // Three-year daily history test
  const dailyFrom = new Date(
    now.getTime() - 3 * 365 * 86400000
  ).toISOString().slice(0, 10);

  // Keep the existing 30-day five-minute test
  const minuteFrom = new Date(
    now.getTime() - 30 * 86400000
  ).toISOString().slice(0, 10);

  const instruments = [];

  for (const stock of STOCKS) {
    const instrument = findUnique(equities, x =>
      String(x.trading_symbol).toUpperCase() === stock.symbol &&
      String(x.isin).toUpperCase() === stock.isin
    );

    instruments.push({
      symbol: stock.symbol,
      type: "EQUITY",
      instrument
    });
  }

  instruments.push({
    symbol: "NIFTY 50",
    type: "INDEX",
    instrument: nifty
  });

  const results = [];

  for (const item of instruments) {
    console.log(`\nTesting ${item.symbol}...`);

    if (!item.instrument) {
      results.push({
        symbol: item.symbol,
        type: item.type,
        status: item.type === "INDEX"
          ? "INDEX_KEY_NOT_FOUND_OR_AMBIGUOUS"
          : "EQUITY_MAPPING_NOT_FOUND"
      });
      continue;
    }

    const record = item.instrument;

    const result = {
      symbol: item.symbol,
      type: item.type,
      instrumentKey: record.instrument_key,
      isin: record.isin || null,
      daily: null,
      fiveMinute: null
    };

    try {
      result.daily = await testInterval(
        record.instrument_key,
        "1day",
        dailyFrom,
        to
      );

      result.daily.historyCheck =
        result.daily.valid >= 420
          ? "MINIMUM_HISTORY_AVAILABLE"
          : "INSUFFICIENT_FOR_PRODUCTION_VALIDATION";
    } catch (error) {
      result.dailyError = error.message;
    }

    await sleep(1200);

    try {
      result.fiveMinute = await testInterval(
        record.instrument_key,
        "5minute",
        minuteFrom,
        to
      );
    } catch (error) {
      result.fiveMinuteError = error.message;
    }

    const dailyOK = result.daily?.valid >= 420;
    const minuteOK = result.fiveMinute?.valid > 0;

    result.status =
      dailyOK && minuteOK ? "BOTH_DATA_AVAILABLE" :
      dailyOK ? "DAILY_HISTORY_ONLY" :
      minuteOK ? "FIVE_MINUTE_ONLY" :
      result.daily?.valid > 0 ? "DAILY_HISTORY_INSUFFICIENT" :
      "NO_VALID_DATA";

    results.push(result);
    await sleep(1500);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    source: "Upstox V3 Historical Candle API",
    purpose: "ISOLATED_READ_ONLY_PAPER_TEST",
    productionMappingChanged: false,
    productionScannerChanged: false,
    validationReference: {
      minimumDailyCandles: 420,
      dailyTestPeriod: "3 years",
      fiveMinuteTestPeriod: "30 days"
    },
    periods: {
      dailyFrom,
      fiveMinuteFrom: minuteFrom,
      to
    },
    masterCounts: {
      nseEquities: equities.length,
      nseIndexes: indexes.length
    },
    summary: {
      total: results.length,
      bothAvailable: results.filter(
        x => x.status === "BOTH_DATA_AVAILABLE"
      ).length,
      dailyHistoryOnly: results.filter(
        x => x.status === "DAILY_HISTORY_ONLY"
      ).length,
      fiveMinuteOnly: results.filter(
        x => x.status === "FIVE_MINUTE_ONLY"
      ).length,
      insufficientDailyHistory: results.filter(
        x => x.status === "DAILY_HISTORY_INSUFFICIENT"
      ).length,
      noValidData: results.filter(
        x => x.status === "NO_VALID_DATA"
      ).length,
      mappingIssues: results.filter(
        x => x.status?.includes("NOT_FOUND")
      ).length
    },
    results
  };

  fs.writeFileSync(
    "upstox-source-smoke-report.json",
    JSON.stringify(report, null, 2)
  );

  console.log("\n===== UPSTOX SOURCE TEST =====");
  console.log(JSON.stringify(report, null, 2));
  console.log("\nReport saved: upstox-source-smoke-report.json");
}

main().catch(error => {
  console.error("SOURCE TEST FAILED:", error.message);
  process.exitCode = 1;
});
