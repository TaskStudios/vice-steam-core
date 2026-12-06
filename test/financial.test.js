"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmp, fakeSecrets, fakeServer } = require("../fixtures/helpers");
const { SteamCore } = require("../src/core");
const { HttpClient } = require("../src/http");

const KEY = "0123456789ABCDEF0123456789ABCDEF";
const NOW = new Date("2026-11-30T12:00:00Z");
const WISHLIST = "/IPartnerFinancialsService/GetAppWishlistReporting/v001/";
const CHANGED = "/IPartnerFinancialsService/GetChangedDatesForPartner/v001/";
const SALES = "/IPartnerFinancialsService/GetDetailedSales/v001/";
const APPS = "/ISteamApps/GetPartnerAppListForWebAPIKey/v2/";

const fastHttp = () => new HttpClient({ sleep: async () => {}, backoffMs: 1 });

// Fake wishlist data: adds = day of month, deletes = 1; no data before 2026-11-01.
function wishlistRoute(q) {
  if (q.key !== KEY) return { status: 403, body: "<html><body>Forbidden</body></html>" };
  if (q.date < "2026-11-01") return { body: { response: { app_min_date: "2026-11-01" } } };
  const day = +q.date.slice(8);
  return {
    body: {
      response: {
        appid: +q.appid, date: q.date,
        wishlist_summary: { wishlist_adds: day, wishlist_deletes: 1, wishlist_purchases: 0, wishlist_gifts: 0, wishlist_adds_windows: day, wishlist_adds_mac: 0, wishlist_adds_linux: 0 },
        country_summary: [{ country_code: "US", country_name: "United States", region: "North America", summary_actions: { wishlist_adds: day } }],
        language_summary: [{ language: 0, language_name: "English", summary_actions: { wishlist_adds: day } }],
        app_min_date: "2026-11-01",
      },
    },
  };
}

function makeCore(url, dataDir = tmp("sc-fin-")) {
  return new SteamCore({ dataDir, secrets: fakeSecrets, financial: { baseUrl: url, http: fastHttp(), now: () => NOW } });
}

test("keys are stored encrypted and never in config()", () => {
  const core = makeCore("http://127.0.0.1:1");
  assert.throws(() => core.setKey("financial", "not-a-key"), { code: "INVALID_ARGS" });
  assert.throws(() => core.setKey("other", KEY), { code: "INVALID_ARGS" });
  core.setKey("financial", KEY.toLowerCase());
  const raw = fs.readFileSync(path.join(core.dataDir, "config.json"), "utf8");
  assert.ok(!raw.toUpperCase().includes(KEY), "plaintext key on disk");
  assert.equal(core.key("financial"), KEY);
  const c = core.config();
  assert.equal(c.hasFinancialKey, true);
  assert.equal(c.hasPublisherKey, false);
  assert.ok(!JSON.stringify(c).toUpperCase().includes(KEY));
  assert.deepEqual(Object.keys(c).sort(), ["games", "hasFinancialKey", "hasPublisherKey", "sdk", "steamcmdFound", "steamcmdPath", "username"]);
  assert.equal(core.keyStatus().financial.last4, "CDEF");
  core.clearKey("financial");
  assert.equal(core.config().hasFinancialKey, false);
  const noDpapi = new SteamCore({ dataDir: tmp(), secrets: { ...fakeSecrets, available: () => false } });
  assert.throws(() => noDpapi.setKey("financial", KEY), { code: "ENCRYPTION_UNAVAILABLE" });
});

test("wishlists: no key -> NO_FINANCIAL_KEY, no request", async () => {
  const srv = await fakeServer({ [WISHLIST]: wishlistRoute });
  try {
    const core = makeCore(srv.url);
    await assert.rejects(core.financial.wishlistDay(570, "2026-11-20"), { code: "NO_FINANCIAL_KEY" });
    assert.equal(srv.requests.length, 0);
  } finally { await srv.close(); }
});

test("wishlists.day: request shape and response", async () => {
  const srv = await fakeServer({ [WISHLIST]: wishlistRoute });
  try {
    const core = makeCore(srv.url);
    core.setKey("financial", KEY);
    const r = await core.financial.wishlistDay("570", "2026/11/20");
    assert.deepEqual(srv.requests[0], { path: WISHLIST, query: { key: KEY, appid: "570", date: "2026-11-20" } });
    assert.equal(r.appid, 570);
    assert.equal(r.wishlist_summary.wishlist_adds, 20);
    assert.equal(r.country_summary[0].country_code, "US");
    assert.equal(r.language_summary[0].language_name, "English");
    assert.deepEqual(r.summary, { adds: 20, deletes: 1, purchases: 0, gifts: 0, addsWindows: 20, addsMac: 0, addsLinux: 0, net: 19 });
    assert.equal(r.final, true);
    assert.equal(r.cached, false);
    // a closed day comes from disk afterwards
    const again = await core.financial.wishlistDay(570, "20261120");
    assert.equal(again.cached, true);
    assert.equal(srv.requests.length, 1);
    await assert.rejects(core.financial.wishlistDay(570, "2026-12-01"), { code: "INVALID_ARGS" });
    await assert.rejects(core.financial.wishlistDay(570, "2026-02-30"), { code: "INVALID_ARGS" });
    await assert.rejects(core.financial.wishlistDay("abc", "2026-11-20"), { code: "INVALID_ARGS" });
  } finally { await srv.close(); }
});

test("wishlists.range: closed days cached permanently, today/yesterday re-fetched, days before app_min_date skipped", async () => {
  const srv = await fakeServer({ [WISHLIST]: wishlistRoute });
  try {
    const dataDir = tmp("sc-fin-");
    const core = makeCore(srv.url, dataDir);
    core.setKey("financial", KEY);
    const r = await core.financial.wishlistRange(570, "2026-11-21", "2026-11-30");
    assert.equal(r.days.length, 10);
    assert.equal(r.fetched, 10);
    assert.equal(srv.requests.length, 10);
    assert.deepEqual(r.days.map((d) => d.date).slice(0, 2), ["2026-11-21", "2026-11-22"]);
    assert.equal(r.days[0].country_summary, undefined); // only with { detail: true }
    assert.deepEqual(r.days.map((d) => d.final).slice(-3), [true, false, false]);
    assert.equal(r.totals.adds, 21 + 22 + 23 + 24 + 25 + 26 + 27 + 28 + 29 + 30);
    assert.equal(r.totals.net, r.totals.adds - 10);
    // 8 closed days are on disk
    assert.equal(fs.readdirSync(path.join(dataDir, "cache", "wishlists", "570")).filter((f) => /^\d{4}-/.test(f)).length, 8);

    // A new process (fresh memory): only today and yesterday hit the network.
    const core2 = makeCore(srv.url, dataDir);
    const r2 = await core2.financial.wishlistRange(570, "2026-11-21", "2026-12-05", { detail: true });
    assert.equal(r2.to, "2026-11-30"); // capped at today
    assert.equal(r2.fetched, 2);
    assert.deepEqual(srv.requests.slice(10).map((q) => q.query.date), ["2026-11-29", "2026-11-30"]);
    assert.equal(r2.days[0].country_summary[0].country_code, "US");
    assert.deepEqual(r2.totals, r.totals);

    // Before app_min_date (already learned from the responses above): no requests.
    const before = srv.requests.length;
    const r3 = await core2.financial.wishlistRange(570, "2026-10-20", "2026-10-31");
    assert.equal(srv.requests.length - before, 0);
    assert.equal(r3.minDate, "2026-11-01");
    assert.equal(r3.totals.adds, 0);
    // Fresh cache: the first empty answer (only app_min_date) teaches the min date.
    const core3 = makeCore(srv.url);
    core3.setKey("financial", KEY);
    const b3 = srv.requests.length;
    const r4 = await core3.financial.wishlistRange(570, "2026-10-20", "2026-10-31");
    assert.equal(srv.requests.length - b3, 1);
    assert.equal(r4.minDate, "2026-11-01");
    assert.equal(r4.days.length, 12);

    await assert.rejects(core2.financial.wishlistRange(570, "2026-11-10", "2026-11-01"), { code: "INVALID_ARGS" });
    await assert.rejects(core2.financial.wishlistRange(570, "2020-01-01", "2026-11-01"), { code: "INVALID_ARGS" });
  } finally { await srv.close(); }
});

test("http: 429 and 5xx are retried with backoff (Retry-After honored); 403 is not; key never in errors", async () => {
  let calls = 0;
  const srv = await fakeServer({
    [WISHLIST]: (q) => {
      calls++;
      if (calls === 1) return { status: 429, headers: { "Retry-After": "2" }, body: "" };
      if (calls === 2) return { status: 503, body: "" };
      return wishlistRoute(q);
    },
    [CHANGED]: () => ({ status: 403, body: "<html>Forbidden</html>" }),
    [SALES]: () => ({ status: 500, body: "" }),
  });
  try {
    const sleeps = [];
    const http = new HttpClient({ sleep: async (ms) => { sleeps.push(ms); }, backoffMs: 1000, retries: 3 });
    const core = new SteamCore({ dataDir: tmp(), secrets: fakeSecrets, financial: { baseUrl: srv.url, http, now: () => NOW } });
    core.setKey("financial", KEY);
    const r = await core.financial.wishlistDay(570, "2026-11-20");
    assert.equal(r.summary.adds, 20);
    assert.equal(calls, 3);
    assert.deepEqual(sleeps.filter((ms) => ms >= 1000), [2000, 2000]); // Retry-After 2 s, then 1 s * 2^1

    const before = srv.requests.length;
    const err = await core.financial.changedDates("0").catch((e) => e);
    assert.equal(err.code, "STEAM_HTTP_403");
    assert.equal(srv.requests.length - before, 1);
    assert.ok(!err.message.includes(KEY));

    const e500 = await core.financial.detailedSales("2026-11-20", "0").catch((e) => e);
    assert.equal(e500.code, "STEAM_HTTP_500");
    assert.equal(srv.requests.filter((q) => q.path === SALES).length, 4); // 1 + 3 retries
    assert.ok(!e500.message.includes(KEY));

    const dead = new SteamCore({ dataDir: tmp(), secrets: fakeSecrets, financial: { baseUrl: "http://127.0.0.1:1", http: fastHttp(), now: () => NOW } });
    dead.setKey("financial", KEY);
    await assert.rejects(dead.financial.changedDates("0"), { code: "NETWORK_ERROR" });
  } finally { await srv.close(); }
});

test("http: requests are sequential with a minimum gap", async () => {
  const srv = await fakeServer({ "/x": () => ({ body: { ok: 1 } }) });
  try {
    const http = new HttpClient({ minIntervalMs: 40 });
    const t0 = Date.now();
    await Promise.all([1, 2, 3, 4].map(() => http.getJson(srv.url + "/x")));
    assert.ok(Date.now() - t0 >= 110, "4 requests 40 ms apart");
  } finally { await srv.close(); }
});

test("sales: changed dates and detailed sales paging by highwatermark", async () => {
  // Page 1: max_id 200, page 2: max_id 300, page 3: max_id unchanged (300) = done.
  const pages = { 0: { max: "200", rows: [1, 2] }, 200: { max: "300", rows: [3] }, 300: { max: "300", rows: [] } };
  const srv = await fakeServer({
    [CHANGED]: (q) => ({ body: { response: { dates: q.highwatermark === "0" ? ["2026/11/28", "2026/11/29"] : [], result_highwatermark: "1841518117865" } } }),
    [SALES]: (q) => {
      const p = pages[q.highwatermark_id];
      return {
        body: {
          response: {
            results: p.rows.map((i) => ({ partnerid: 10500, date: q.date, appid: 570, net_units_sold: i, net_sales_usd: "1.0000" })),
            app_info: p.rows.length ? [{ appid: 570, app_name: "Game" }] : [],
            max_id: p.max,
          },
        },
      };
    },
  });
  try {
    const core = makeCore(srv.url);
    await assert.rejects(core.financial.changedDates("0"), { code: "NO_FINANCIAL_KEY" });
    core.setKey("financial", KEY);
    const c = await core.financial.changedDates(0, { includeViewGrants: true });
    assert.deepEqual(c, { dates: ["2026/11/28", "2026/11/29"], highWatermark: "1841518117865" });
    assert.deepEqual(srv.requests[0].query, { key: KEY, highwatermark: "0", include_view_grants: "true" });
    assert.deepEqual((await core.financial.changedDates("1841518117865")).dates, []);

    const p1 = await core.financial.detailedSales("2026-11-28", "0");
    assert.deepEqual(srv.requests.at(-1).query, { key: KEY, date: "2026/11/28", highwatermark_id: "0" });
    assert.equal(p1.results.length, 2);
    assert.equal(p1.highWatermark, "200");
    assert.equal(p1.done, false);
    const p3 = await core.financial.detailedSales("2026/11/28", "300");
    assert.equal(p3.done, true);

    const all = await core.financial.detailedSalesAll("20261128");
    assert.equal(all.pages, 3);
    assert.equal(all.results.length, 3);
    assert.deepEqual(all.app_info, [{ appid: 570, app_name: "Game" }]); // de-duplicated
    assert.equal(all.highWatermark, "300");
    await assert.rejects(core.financial.detailedSales("2026-11-28", "-1"), { code: "INVALID_ARGS" });
  } finally { await srv.close(); }
});

test("apps.betas: live build per branch (list or object form)", async () => {
  const BETAS = "/ISteamApps/GetAppBetas/v1/";
  let shape = "list";
  const srv = await fakeServer({
    [BETAS]: (q) => {
      if (q.key !== "B".repeat(32)) return { status: 403, body: "" };
      if (q.appid === "7") return { body: { response: { result: 15 } } };
      return shape === "list"
        ? { body: { response: { result: 1, betas: [
          { BetaName: "public", BuildID: 19034052, Description: "", ReqPassword: false, TimeUpdated: 1751078256 },
          { BetaName: "develop", BuildID: 27174796, Description: "dev", ReqPassword: true },
        ] } } }
        : { body: { response: { betas: { public: { BuildID: "1", ReqPassword: 0 }, develop: { buildid: "2", reqpassword: 1 } } } } };
    },
  });
  try {
    const core = makeCore(srv.url);
    await assert.rejects(core.financial.appBetas(3060170), { code: "NO_PUBLISHER_KEY" });
    core.setKey("publisher", "b".repeat(32));
    assert.deepEqual(await core.financial.appBetas("3060170"), [
      { name: "public", buildId: "19034052", description: "", timeUpdated: 1751078256, requiresPassword: false },
      { name: "develop", buildId: "27174796", description: "dev", timeUpdated: 0, requiresPassword: true },
    ]);
    shape = "object";
    assert.deepEqual((await core.financial.appBetas(3060170)).map((b) => [b.name, b.buildId, b.requiresPassword]), [["public", "1", false], ["develop", "2", true]]);
    await assert.rejects(core.financial.appBetas(7), { code: "STEAM_ERROR" });
    await assert.rejects(core.financial.appBetas("abc"), { code: "INVALID_ARGS" });
  } finally { await srv.close(); }
});

test("key test buttons and publisher app import", async () => {
  const srv = await fakeServer({
    [CHANGED]: () => ({ body: { response: { dates: ["2026/11/28"], result_highwatermark: "5" } } }),
    [APPS]: (q) => (q.key === "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
      ? { body: { applist: { apps: { app: [{ appid: 500, app_type: "game", app_name: "Left 4 Dead" }, { appid: 222840, app_type: "tool", app_name: "L4D Server" }] } } } }
      : { status: 403, body: "" }),
  });
  try {
    const core = makeCore(srv.url);
    await assert.rejects(core.testKey("publisher"), { code: "NO_PUBLISHER_KEY" });
    core.setKey("financial", KEY);
    assert.deepEqual(await core.testKey("financial"), { ok: true, dates: 1 });
    core.setKey("publisher", "a".repeat(32));
    assert.deepEqual(await core.testKey("publisher"), { ok: true, apps: 2 });
    const r = await core.importPartnerApps();
    assert.deepEqual(r, { added: 1, total: 2 });
    assert.deepEqual(core.config().games, [{ appId: 500, name: "Left 4 Dead" }]);
    assert.deepEqual(await core.importPartnerApps(), { added: 0, total: 2 });
  } finally { await srv.close(); }
});
