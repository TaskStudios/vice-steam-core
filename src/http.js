"use strict";
// Small JSON-over-HTTP client: sequential requests with a minimum gap, retries with backoff on
// 429 / 5xx / network errors, and errors with stable codes. Query values named in `secret`
// (the Web API key) never appear in error messages or logs.

const { fail } = require("./errors");

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HINTS = {
  400: "Steam rejected the request (bad parameters).",
  401: "Steam rejected the Web API key.",
  403: "Steam refused access: check that the key is right and has the needed permissions (and, if you restricted it, that this IP is allowed).",
  404: "Steam does not know this API method.",
  429: "Steam is rate limiting requests. Try again later.",
};

class HttpClient {
  /**
   * @param {object} [opts]
   * @param {typeof fetch} [opts.fetch]
   * @param {number} [opts.minIntervalMs] minimum gap between two request starts (requests are sequential)
   * @param {number} [opts.retries] retries after the first attempt for 429 / 5xx / network errors
   * @param {number} [opts.backoffMs] first backoff, doubled each retry
   * @param {number} [opts.maxBackoffMs]
   * @param {number} [opts.timeoutMs] per attempt
   * @param {(ms:number)=>Promise<void>} [opts.sleep]
   * @param {string} [opts.userAgent]
   */
  constructor(opts = {}) {
    this.fetch = opts.fetch || ((...a) => globalThis.fetch(...a));
    this.minIntervalMs = opts.minIntervalMs ?? 0;
    this.retries = opts.retries ?? 4;
    this.backoffMs = opts.backoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30000;
    this.timeoutMs = opts.timeoutMs ?? 30000;
    this.sleep = opts.sleep || defaultSleep;
    this.userAgent = opts.userAgent || "vice-steam-core";
    this._chain = Promise.resolve();
    this._lastStart = 0;
    this.requestCount = 0;
  }

  /** GET `base` with `query`; resolves with the parsed JSON body. */
  getJson(base, query = {}, opts = {}) {
    const run = () => this._attempts(base, query, opts);
    const p = this._chain.then(run, run);
    this._chain = p.catch(() => {});
    return p;
  }

  async _attempts(base, query, opts) {
    const url = new URL(base);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const label = url.origin + url.pathname; // safe to show: no query (no key)
    let lastErr = null;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await this.sleep(lastErr.retryAfterMs ?? Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (attempt - 1)));
      const wait = this._lastStart + this.minIntervalMs - Date.now();
      if (wait > 0) await this.sleep(wait);
      this._lastStart = Date.now();
      this.requestCount++;
      let res;
      try {
        res = await this.fetch(url.toString(), {
          headers: { Accept: "application/json", "User-Agent": this.userAgent },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        lastErr = fail("NETWORK_ERROR", `Could not reach ${url.host}: ${(err && (err.cause && err.cause.code)) || (err && err.name === "TimeoutError" ? "timed out" : err && err.message) || "network error"}.`);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = fail(`STEAM_HTTP_${res.status}`, `${HINTS[res.status] || `Steam returned HTTP ${res.status}.`} (${label})`, { status: res.status });
        const ra = Number(res.headers && res.headers.get && res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) lastErr.retryAfterMs = Math.min(this.maxBackoffMs, ra * 1000);
        try { await res.arrayBuffer(); } catch { /* drain */ }
        continue;
      }
      if (!res.ok) {
        try { await res.arrayBuffer(); } catch { /* drain */ }
        throw fail(`STEAM_HTTP_${res.status}`, `${HINTS[res.status] || `Steam returned HTTP ${res.status}.`} (${label})`, { status: res.status });
      }
      const text = await res.text();
      try { return text ? JSON.parse(text) : {}; }
      catch { throw fail("BAD_RESPONSE", `Steam returned something that is not JSON (${label}).`); }
    }
    delete lastErr.retryAfterMs;
    throw lastErr;
  }
}

module.exports = { HttpClient };
