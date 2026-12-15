
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

const INSTRUMENT = "NSE_EQ|INE002A01018"; // RELIANCE
const UNIT = "minutes";
const INTERVAL = "5";

async function main() {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN GitHub Secret missing");
  }

  const to = new Date().toISOString().slice(0, 10);
  const fromDate = new Date(Date.now() - 7 * 86400000)
    .toISOString().slice(0, 10);

  const url =
    `https://api.upstox.com/v3/historical-candle/` +
    `${encodeURIComponent(INSTRUMENT)}/${UNIT}/${INTERVAL}/${to}/${fromDate}`;

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${TOKEN}`
    }
  });

  const body = await response.json();

  if (!response.ok) {
    throw new Error(
      `Upstox API error ${response.status}: ` +
      JSON.stringify(body).slice(0, 500)
    );
  }

  const candles = body?.data?.candles;

  if (!Array.isArray(candles) || candles.length === 0) {
    throw new Error("API connected, but no candle data returned");
  }

  console.log("UPSTOX CONNECTION: SUCCESS");
  console.log("Instrument: RELIANCE");
  console.log("Candles received:", candles.length);
  console.log("Latest candle:", JSON.stringify(candles[0]));
}

main().catch(error => {
  console.error("UPSTOX TEST FAILED:", error.message);
  process.exitCode = 1;
});
