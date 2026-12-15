
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const INSTRUMENT = "NSE_EQ|INE002A01018"; // RELIANCE

async function main() {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN Secret missing");
  }

  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 3 * 365 * 86400000)
    .toISOString().slice(0, 10);

  const url =
    `https://api.upstox.com/v3/historical-candle/` +
    `${encodeURIComponent(INSTRUMENT)}/days/1/${to}/${from}`;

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
      `Upstox HTTP ${response.status}: ` +
      JSON.stringify(body).slice(0, 500)
    );
  }

  const candles = body?.data?.candles;

  if (!Array.isArray(candles)) {
    throw new Error("Daily candles response format invalid");
  }

  const valid = candles.filter(c =>
    Array.isArray(c) &&
    c.length >= 6 &&
    Number.isFinite(Number(c[1])) &&
    Number.isFinite(Number(c[2])) &&
    Number.isFinite(Number(c[3])) &&
    Number.isFinite(Number(c[4])) &&
    Number(c[4]) > 0
  );

  console.log("UPSTOX DAILY TEST");
  console.log("Instrument: RELIANCE");
  console.log("Received:", candles.length);
  console.log("Valid candles:", valid.length);

  if (valid.length < 420) {
    throw new Error(
      `Daily history insufficient: ${valid.length}/420 candles`
    );
  }

  console.log("DAILY DATA TEST: SUCCESS");
  console.log("Latest candle:", JSON.stringify(valid[0]));
}

main().catch(error => {
  console.error("DAILY DATA TEST FAILED:", error.message);
  process.exitCode = 1;
});
