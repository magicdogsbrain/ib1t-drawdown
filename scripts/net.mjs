// Small network helpers shared by the scripts. Public market data only.

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// GET with retries on rate limits and server errors.
export async function get(url, { tries = 4, as = "json", wait = 1500 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: as === "json" ? "application/json" : "*/*" }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return as === "json" ? await res.json() : await res.text();
    } catch (e) {
      lastErr = e;
      if (/HTTP 4(0[0-4]|1\d)/.test(e.message)) break; // a client error will not fix itself
      await sleep(wait * (i + 1));
    }
  }
  throw lastErr;
}

export const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
