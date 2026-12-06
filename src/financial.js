"use strict";
// Steamworks partner Web API: IPartnerFinancialsService (wishlists, sales) and the publisher key
// app list. Docs: https://partner.steamgames.com/doc/webapi/IPartnerFinancialsService
//
//   GET https://partner.steam-api.com/IPartnerFinancialsService/GetAppWishlistReporting/v001/
//       key, appid (uint32), date (YYYY-MM-DD | YYYY/MM/DD | YYYYMMDD, GMT day)
//   GET .../GetChangedDatesForPartner/v001/   key, highwatermark (uint64), include_view_grants (bool)
//   GET .../GetDetailedSales/v001/            key, date (PT day), highwatermark_id (uint64), include_view_grants
//   GET https://partner.steam-api.com/ISteamApps/GetPartnerAppListForWebAPIKey/v2/  key (publisher key)
//
// Every body is wrapped in { "response": { ... } } (the app list in { "applist": ... }).

const fs = require("fs");
const path = require("path");
const { fail } = require("./errors");
const { HttpClient } = require("./http");
const { normDate, addDays, utcToday, daysBetween } = require("./dates");

const PARTNER_URL = "https://partner.steam-api.com";
const MAX_RANGE_DAYS = 1100;
const RECENT_TTL_MS = 10 * 60 * 1000; // today / yesterday: kept in memory only, this long
const MAX_SALES_PAGES = 200;
const UINT64 = /^\d{1,20}$/;

function appIdOf(v) {
  const s = String(v == null ? "" : v).trim();
  if (!/^\d{1,10}$/.test(s) || +s <= 0 || +s > 4294967295) throw fail("INVALID_ARGS", `appId must be a positive number (got ${JSON.stringify(v)}).`);
  return +s;
}

function watermark(v, what) {
  const s = String(v == null || v === "" ? "0" : v).trim();
  if (!UINT64.test(s)) throw fail("INVALID_ARGS", `${what} must be a non-negative integer (a string for big values).`);
  return s.replace(/^0+(?=\d)/, "");
}

const n = (v) => (Number.isFinite(+v) ? +v : 0);

/** Wishlist summary of one day as plain numbers, plus net = adds - deletes - purchases - gifts. */
function summaryOf(r) {
  const s = (r && r.wishlist_summary) || {};
  const out = {
    adds: n(s.wishlist_adds), deletes: n(s.wishlist_deletes), purchases: n(s.wishlist_purchases), gifts: n(s.wishlist_gifts),
    addsWindows: n(s.wishlist_adds_windows), addsMac: n(s.wishlist_adds_mac), addsLinux: n(s.wishlist_adds_linux),
  };
  out.net = out.adds - out.deletes - out.purchases - out.gifts;
  return out;
}

class FinancialClient {
  /**
   * @param {object} opts
   * @param {(kind:'financial'|'publisher') => string|null} opts.getKey
   * @param {string} opts.cacheDir  finished wishlist days are stored under <cacheDir>/wishlists/<appId>/
   * @param {HttpClient} [opts.http]
   * @param {string} [opts.baseUrl]
   * @param {() => Date} [opts.now]
   */
  constructor(opts) {
    this.getKey = opts.getKey;
    this.cacheDir = opts.cacheDir;
    this.baseUrl = (opts.baseUrl || PARTNER_URL).replace(/\/+$/, "");
    this.http = opts.http || new HttpClient({ minIntervalMs: 250 });
    this.now = opts.now || (() => new Date());
    this.recent = new Map();   // "app:date" -> { at, data }
    this.inflight = new Map(); // "app:date" -> Promise
  }

  _key(kind) {
    const key = this.getKey(kind);
    if (!key) {
      throw kind === "financial"
        ? fail("NO_FINANCIAL_KEY", "No Financial API Group Web API key is set. Add it in Steam Core → Web API keys.")
        : fail("NO_PUBLISHER_KEY", "No publisher Web API key is set. Add it in Steam Core → Web API keys.");
    }
    return key;
  }

  async _call(iface, method, version, query, kind = "financial") {
    const key = this._key(kind);
    const body = await this.http.getJson(`${this.baseUrl}/${iface}/${method}/${version}/`, { key, ...query });
    return body;
  }

  _fin(method, query) {
    return this._call("IPartnerFinancialsService", method, "v001", query).then((b) => (b && b.response) || {});
  }

  // ---- wishlists ---------------------------------------------------------
  _dir(appId) { return path.join(this.cacheDir, "wishlists", String(appId)); }

  _readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }

  _writeJson(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  }

  /** Earliest date Steam has wishlist data for (learned from responses), or "". */
  minDate(appId) {
    const m = this._readJson(path.join(this._dir(appId), "meta.json"));
    return (m && m.appMinDate) || "";
  }

  /**
   * One GMT day of wishlist reporting. Returns Steam's response fields (appid, date,
   * wishlist_summary, country_summary, language_summary, app_min_date) plus `summary`
   * (numbers incl. net), `final` (the day has closed and is cached permanently) and `cached`.
   */
  async wishlistDay(appIdIn, dateIn) {
    const appId = appIdOf(appIdIn);
    const date = normDate(dateIn);
    const today = utcToday(this.now());
    if (date > today) throw fail("INVALID_ARGS", `${date} is in the future (Steam reports wishlists per GMT day; today is ${today}).`);
    const final = daysBetween(date, today) >= 2; // today and yesterday can still change
    const file = path.join(this._dir(appId), date + ".json");
    const id = `${appId}:${date}`;

    if (final) {
      const hit = this._readJson(file);
      if (hit) return { ...hit, summary: summaryOf(hit), final: true, cached: true };
      const min = this.minDate(appId);
      if (min && date < min) {
        const empty = { appid: appId, date, app_min_date: min };
        return { ...empty, summary: summaryOf(empty), final: true, cached: true };
      }
    } else {
      const r = this.recent.get(id);
      if (r && Date.now() - r.at < RECENT_TTL_MS) return { ...r.data, summary: summaryOf(r.data), final: false, cached: true };
    }

    if (!this.inflight.has(id)) {
      const p = this._fin("GetAppWishlistReporting", { appid: appId, date })
        .then((resp) => {
          const data = { ...resp, appid: resp.appid != null ? n(resp.appid) : appId, date: resp.date || date };
          let min = "";
          try { if (resp.app_min_date) min = normDate(resp.app_min_date); } catch { /* unexpected format: ignore */ }
          if (min && min !== this.minDate(appId)) this._writeJson(path.join(this._dir(appId), "meta.json"), { appMinDate: min });
          // Cache a closed day only when the response is meaningful: it has a summary, or the
          // day is before the app's first date (Steam then answers with app_min_date only).
          const meaningful = !!resp.wishlist_summary || (min && date < min);
          if (final && meaningful) this._writeJson(file, data);
          else if (!final) this.recent.set(id, { at: Date.now(), data });
          return data;
        })
        .finally(() => this.inflight.delete(id));
      this.inflight.set(id, p);
    }
    const data = await this.inflight.get(id);
    return { ...data, summary: summaryOf(data), final, cached: false };
  }

  /**
   * Days `from`..`to` (inclusive, GMT; `to` is capped at today). Sequential requests; closed days
   * come from the cache. opts.detail: also return country_summary / language_summary per day.
   */
  async wishlistRange(appIdIn, fromIn, toIn, opts = {}) {
    const appId = appIdOf(appIdIn);
    const from = normDate(fromIn, "from");
    const today = utcToday(this.now());
    let to = normDate(toIn == null || toIn === "" ? today : toIn, "to");
    if (to > today) to = today;
    if (from > to) throw fail("INVALID_ARGS", `from (${from}) is after to (${to}).`);
    const count = daysBetween(from, to) + 1;
    if (count > MAX_RANGE_DAYS) throw fail("INVALID_ARGS", `At most ${MAX_RANGE_DAYS} days per call (asked for ${count}).`);
    const detail = !!(opts && opts.detail);
    const days = [];
    const totals = { adds: 0, deletes: 0, purchases: 0, gifts: 0, net: 0 };
    let fetched = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const r = await this.wishlistDay(appId, d);
      if (!r.cached) fetched++;
      const day = { date: d, ...r.summary, final: r.final };
      if (detail) { day.country_summary = r.country_summary || []; day.language_summary = r.language_summary || []; }
      days.push(day);
      for (const k of Object.keys(totals)) totals[k] += r.summary[k];
    }
    return { appId, from, to, minDate: this.minDate(appId), days, totals, fetched };
  }

  clearCache() {
    fs.rmSync(path.join(this.cacheDir, "wishlists"), { recursive: true, force: true });
    this.recent.clear();
  }

  // ---- sales ---------------------------------------------------------------
  /** Dates (PT, "YYYY/MM/DD") with new or changed sales data since `highWatermark` ("0" = all). */
  async changedDates(highWatermark, opts = {}) {
    const hw = watermark(highWatermark, "highWatermark");
    const r = await this._fin("GetChangedDatesForPartner", { highwatermark: hw, include_view_grants: opts.includeViewGrants ? "true" : undefined });
    return { dates: Array.isArray(r.dates) ? r.dates : [], highWatermark: String(r.result_highwatermark ?? hw) };
  }

  /**
   * One page of detailed sales for a PT date. Returns Steam's fields (results, app_info,
   * package_info, ..., max_id) plus `highWatermark` (pass it to get the next page) and `done`.
   */
  async detailedSales(dateIn, highWatermark, opts = {}) {
    const date = normDate(dateIn).replace(/-/g, "/");
    const hw = watermark(highWatermark, "highWatermark");
    const r = await this._fin("GetDetailedSales", { date, highwatermark_id: hw, include_view_grants: opts.includeViewGrants ? "true" : undefined });
    const next = String(r.max_id ?? hw);
    return { ...r, results: Array.isArray(r.results) ? r.results : [], highWatermark: next, done: next === hw };
  }

  /** All pages of one date merged (results concatenated, *_info lists de-duplicated). */
  async detailedSalesAll(dateIn, opts = {}) {
    let hw = "0";
    const out = { date: normDate(dateIn).replace(/-/g, "/"), results: [], pages: 0 };
    const seen = {};
    for (let i = 0; i < MAX_SALES_PAGES; i++) {
      const page = await this.detailedSales(dateIn, hw, opts);
      out.pages++;
      out.results.push(...page.results);
      for (const [k, v] of Object.entries(page)) {
        if (!k.endsWith("_info") || !Array.isArray(v)) continue;
        out[k] = out[k] || [];
        seen[k] = seen[k] || new Set();
        for (const item of v) {
          const s = JSON.stringify(item);
          if (!seen[k].has(s)) { seen[k].add(s); out[k].push(item); }
        }
      }
      if (page.done || !page.results.length) { out.highWatermark = page.highWatermark; return out; }
      hw = page.highWatermark;
    }
    throw fail("TOO_MANY_PAGES", `More than ${MAX_SALES_PAGES} pages of sales for ${out.date}; use sales.detailed() paging instead.`);
  }

  // ---- key checks ----------------------------------------------------------
  /** Financial key check: one GetChangedDatesForPartner call. */
  async testFinancialKey() {
    const r = await this.changedDates("0");
    return { ok: true, dates: r.dates.length };
  }

  /**
   * Branches of an app and the build live on each (ISteamApps/GetAppBetas v1, publisher key):
   * [{ name, buildId, description, timeUpdated, requiresPassword }]. "public" is the default branch.
   * Steam's "betas" may come as a list or as an object keyed by branch name, with Valve's field
   * casing; both are accepted.
   */
  async appBetas(appIdIn) {
    const appId = appIdOf(appIdIn);
    const body = await this._call("ISteamApps", "GetAppBetas", "v1", { appid: appId }, "publisher");
    const r = (body && body.response) || body || {};
    if (r.result != null && n(r.result) !== 1) throw fail("STEAM_ERROR", `Steam refused GetAppBetas for app ${appId} (result ${r.result}). Is the app in the publisher key's group?`);
    const raw = r.betas;
    const list = Array.isArray(raw) ? raw
      : raw && typeof raw === "object" ? Object.entries(raw).map(([name, b]) => ({ name, ...(b || {}) })) : [];
    const pick = (o, ...keys) => {
      for (const k of Object.keys(o || {})) if (keys.includes(k.toLowerCase())) return o[k];
      return undefined;
    };
    const truthy = (v) => v === true || v === 1 || v === "1" || v === "true";
    return list.map((b) => ({
      name: String(pick(b, "name", "betaname", "branch") || ""),
      buildId: String(pick(b, "buildid", "build_id") || ""),
      description: String(pick(b, "description") || ""),
      timeUpdated: n(pick(b, "timeupdated", "time_updated", "lastupdated")),
      requiresPassword: truthy(pick(b, "reqpassword", "requirespassword", "pwdrequired")),
    })).filter((b) => b.name);
  }

  /** Apps of the publisher key (GetPartnerAppListForWebAPIKey v2): [{ appId, name, type }]. */
  async partnerApps() {
    const body = await this._call("ISteamApps", "GetPartnerAppListForWebAPIKey", "v2", {}, "publisher");
    const list = (body && body.applist && body.applist.apps && body.applist.apps.app) || [];
    return list.map((a) => ({ appId: n(a.appid), name: String(a.app_name || ""), type: String(a.app_type || "") })).filter((a) => a.appId > 0);
  }
}

module.exports = { FinancialClient, summaryOf, appIdOf, PARTNER_URL, MAX_RANGE_DAYS };
