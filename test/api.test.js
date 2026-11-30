"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmp, fakeSecrets, fakeServer, FAKE } = require("../fixtures/helpers");
const { SteamCore } = require("../src/core");
const { HttpClient } = require("../src/http");
const { Access, requiresModule } = require("../src/access");
const { buildApi, API_VERSION } = require("../src/api");
const { TOOL_SPECS, toolHandlers } = require("../src/tools");

const KEY = "0123456789ABCDEF0123456789ABCDEF";
const NOW = new Date("2026-11-30T12:00:00Z");
const fastHttp = () => new HttpClient({ sleep: async () => {}, backoffMs: 1 });

test("access: requires detection (object, array, missing)", () => {
  assert.equal(requiresModule({ requires: { "steam-core": "^0.1.0" } }, "steam-core"), true);
  assert.equal(requiresModule({ requires: ["steam-core"] }, "steam-core"), true);
  assert.equal(requiresModule({ requires: [{ id: "steam-core", range: "^0.1.0" }] }, "steam-core"), true);
  assert.equal(requiresModule({ requires: { other: "1" } }, "steam-core"), false);
  assert.equal(requiresModule({}, "steam-core"), false);
});

test("access: dependents only once Vice reports requires; allow + warn before that", () => {
  const logs = [];
  let list = [
    { id: "steampipe-uploader", requires: { "steam-core": "^0.1.0" } },
    { id: "random-module", requires: {} },
    { id: "agent-tools" },
  ];
  const a = new Access({ selfId: "steam-core", list: () => list, log: (m) => logs.push(m) });
  a.check("dependent", "steampipe-uploader", "wishlists.range");
  a.check("dependent", "steam-core", "wishlists.range");
  a.check("public", "random-module", "store.reviews");
  assert.throws(() => a.check("dependent", "random-module", "wishlists.range"), { code: "FORBIDDEN" });
  assert.throws(() => a.check("dependent", "unknown", "config"), { code: "FORBIDDEN" });
  a.check("tools", "agent-tools", "tool:games");
  assert.throws(() => a.check("tools", "random-module", "tool:games"), { code: "FORBIDDEN" });
  assert.equal(logs.length, 0);

  // A Vice without `requires` in vice.modules.list(): allowed, warned once per caller.
  list = [{ id: "old-module", uses: [] }, { id: "steam-core" }];
  a.check("dependent", "old-module", "config");
  a.check("dependent", "old-module", "games.list");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /old-module.*requires/);
});

test("api: every export is documented in the README, and vice versa", () => {
  const core = new SteamCore({ dataDir: tmp(), secrets: fakeSecrets });
  const api = buildApi(core, { openTerminal: async () => {} });
  const readme = fs.readFileSync(path.join(__dirname, "..", "README.md"), "utf8");
  const documented = new Set([...readme.matchAll(/^#### `([a-zA-Z.]+)\(/gm)].map((m) => m[1]));
  assert.deepEqual([...documented].sort(), Object.keys(api).sort());
  assert.equal(api.apiVersion.fn(), API_VERSION);
  for (const [name, e] of Object.entries(api)) {
    const isPublic = ["apiVersion", "store.appDetails", "store.reviews", "players.current"].includes(name);
    assert.equal(e.access, isPublic ? "public" : "dependent", name);
  }
});

test("api: steamcmd.openLogin opens the Vice terminal with the login command", async () => {
  const opened = [];
  const core = new SteamCore({ dataDir: tmp(), secrets: fakeSecrets });
  const api = buildApi(core, { openTerminal: async (c) => { opened.push(c); } });
  await assert.rejects(api["steamcmd.openLogin"].fn(), { code: "NO_USERNAME" });
  core.saveSettings({ username: "me", steamcmdPath: FAKE });
  assert.deepEqual(await api["steamcmd.openLogin"].fn(), { opened: true });
  assert.deepEqual(opened, [{ command: path.resolve(FAKE), args: ["+login", "me", "+quit"], cwd: path.dirname(path.resolve(FAKE)), title: "Steam login" }]);
  assert.equal(api["steamcmd.resolve"].fn(), path.resolve(FAKE));
  assert.throws(() => api["sdk.installZip"].fn(42), { code: "INVALID_ARGS" });
  assert.throws(() => api["wishlists.range"].fn(570, "2026-11-01", "2026-11-02", "detail"), { code: "INVALID_ARGS" });
});

async function publicServer() {
  return fakeServer({
    "/api/appdetails": (q) => (q.appids === "570"
      ? { body: { 570: { success: true, data: { name: "Dota 2", steam_appid: 570, header_image: "https://example.com/570.jpg" } } } }
      : { body: { [q.appids]: { success: false } } }),
    "/IUserReviewsService/GetAppReviews/v1/": (q) => (JSON.parse(q.input_json).appid === 570
      ? { body: { response: { query_summary: { num_reviews: 1, review_score: 8, review_score_desc: "Very Positive", total_positive: 800, total_negative: 200, total_reviews: 1000 }, reviews: [{}], cursor: "x" } } }
      : { body: { response: {} } }),
    "/ISteamUserStats/GetNumberOfCurrentPlayers/v1/": (q) => (q.appid === "570" ? { body: { response: { player_count: 12345, result: 1 } } } : { status: 404, body: { response: { result: 42 } } }),
  });
}

test("public data: request shape, results and short caching; games use the store name", async () => {
  const srv = await publicServer();
  try {
    const core = new SteamCore({ dataDir: tmp(), secrets: fakeSecrets, public: { storeUrl: srv.url, apiUrl: srv.url, http: fastHttp() } });
    const d = await core.public.appDetails(570);
    assert.equal(d.name, "Dota 2");
    await core.public.appDetails("570");
    assert.equal(srv.requests.filter((r) => r.path === "/api/appdetails").length, 1); // cached
    const rv = await core.public.reviews(570);
    assert.deepEqual(JSON.parse(srv.requests.find((r) => r.path.startsWith("/IUserReviewsService")).query.input_json),
      { appid: 570, filter: 1, languages: ["all"], purchase_type: 1, num_per_page: 1 });
    assert.equal(rv.querySummary.num_reviews, undefined);
    await assert.rejects(core.public.reviews(999), { code: "NOT_FOUND" });
    assert.equal(rv.positivePercent, 80);
    assert.equal(rv.reviewScoreDesc, "Very Positive");
    assert.equal((await core.public.currentPlayers(570)).playerCount, 12345);
    assert.deepEqual(srv.requests.find((r) => r.path.startsWith("/ISteamUserStats")).query, { appid: "570" });
    await assert.rejects(core.public.currentPlayers(999), { code: "NOT_FOUND" });
    await assert.rejects(core.public.appDetails(999), { code: "NOT_FOUND" });

    const g = await core.addGame(570);
    assert.equal(g.name, "Dota 2");
    assert.equal(g.headerImage, "https://example.com/570.jpg");
    const unreleased = await core.addGame("999");
    assert.equal(unreleased.name, "App 999");
    assert.equal(unreleased.storeError, "NOT_FOUND");
    await core.addGame(570); // no duplicate
    assert.deepEqual(core.config().games, [{ appId: 570, name: "Dota 2" }, { appId: 999, name: "App 999" }]);
    assert.deepEqual(core.removeGame(999), { removed: true });
    assert.deepEqual(core.removeGame(999), { removed: false });
    await assert.rejects(core.addGame("x1"), { code: "INVALID_ARGS" });
  } finally { await srv.close(); }
});

test("tools: specs fit Agent Tools' rules; handlers work with and without the financial key", async () => {
  for (const s of TOOL_SPECS) {
    const full = `steam-core_${s.name}`;
    assert.match(full, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(s.description && s.description.length <= 120, s.name + ": short description");
    assert.equal(s.inputSchema.type, "object");
  }
  assert.deepEqual(TOOL_SPECS.map((s) => s.name), ["games", "wishlist_summary", "reviews", "players"]);

  const srv = await publicServer();
  const fin = await fakeServer({
    "/IPartnerFinancialsService/GetAppWishlistReporting/v001/": (q) => ({ body: { response: { appid: +q.appid, date: q.date, wishlist_summary: { wishlist_adds: 3, wishlist_deletes: 1, wishlist_purchases: 1, wishlist_gifts: 0 } } } }),
  });
  try {
    const core = new SteamCore({
      dataDir: tmp(), secrets: fakeSecrets,
      public: { storeUrl: srv.url, apiUrl: srv.url, http: fastHttp() },
      financial: { baseUrl: fin.url, http: fastHttp(), now: () => NOW },
    });
    const h = toolHandlers(core);
    await core.addGame(570);
    assert.deepEqual(await h.games(), [{ appId: 570, name: "Dota 2" }]);
    const noKey = await h.wishlist_summary({ appId: 570 });
    assert.equal(noKey.isError, true);
    assert.match(noKey.content[0].text, /Financial API/);
    core.setKey("financial", KEY);
    const w = await h.wishlist_summary({ appId: 570, days: 3 });
    assert.equal(w.from, "2026-11-28");
    assert.equal(w.to, "2026-11-30");
    assert.equal(w.name, "Dota 2");
    assert.deepEqual(w.totals, { adds: 9, deletes: 3, purchases: 3, gifts: 0, net: 3 });
    assert.equal(w.perDay.length, 3);
    assert.equal((await h.wishlist_summary({ appId: 570, days: 500 })).perDay.length, 90);
    assert.deepEqual(await h.players({ appId: 570 }), { appId: 570, name: "Dota 2", players: 12345 });
    const rv = await h.reviews({ appId: "570" });
    assert.equal(rv.positivePercent, 80);
    assert.equal(rv.score, "Very Positive");
  } finally { await srv.close(); await fin.close(); }
});
