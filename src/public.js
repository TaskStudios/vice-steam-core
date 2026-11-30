"use strict";
// Public Steam data (no key): store app details, review summary, current players.
// Results are cached in memory for a short time.
//
//   GET https://store.steampowered.com/api/appdetails?appids=<id>[&cc=][&l=]   -> { "<id>": { success, data } }
//   GET https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/?input_json={"appid":<id>,"filter":1,
//       "languages":["all"],"purchase_type":1,"num_per_page":1}   (filter 1 = Recent, purchase_type 1 = All)
//       -> { response: { query_summary: { review_score, review_score_desc, total_positive, total_negative, total_reviews } } }
//   (store.steampowered.com/appreviews/<id>?json=1 is deprecated by Valve and now redirects to the store home.)
//   GET https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=<id>
//       -> { response: { player_count, result } }

const { fail } = require("./errors");
const { HttpClient } = require("./http");
const { appIdOf } = require("./financial");

const STORE_URL = "https://store.steampowered.com";
const API_URL = "https://api.steampowered.com";
const TTL = { details: 15 * 60 * 1000, reviews: 15 * 60 * 1000, players: 5 * 60 * 1000 };
const MAX_CACHE = 500;

class PublicClient {
  constructor(opts = {}) {
    this.storeUrl = (opts.storeUrl || STORE_URL).replace(/\/+$/, "");
    this.apiUrl = (opts.apiUrl || API_URL).replace(/\/+$/, "");
    this.http = opts.http || new HttpClient({ minIntervalMs: 100, retries: 2 });
    this.cache = new Map(); // key -> { at, ttl, value | promise }
  }

  async _cached(key, ttl, fn) {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = fn();
    this.cache.set(key, { at: Date.now(), value });
    if (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value);
    try { return await value; } catch (err) { this.cache.delete(key); throw err; }
  }

  /** Store page data (name, header_image, price_overview, release_date, ...). opts: { cc, lang }. */
  appDetails(appIdIn, opts = {}) {
    const appId = appIdOf(appIdIn);
    const cc = /^[a-zA-Z]{2}$/.test(opts.cc || "") ? opts.cc.toLowerCase() : "";
    const l = /^[a-z_]{2,20}$/.test(opts.lang || "") ? opts.lang : "";
    return this._cached(`details:${appId}:${cc}:${l}`, TTL.details, async () => {
      const body = await this.http.getJson(`${this.storeUrl}/api/appdetails`, { appids: appId, cc, l });
      const entry = body && body[String(appId)];
      if (!entry || !entry.success || !entry.data) throw fail("NOT_FOUND", `The Steam store has no public page for app ${appId}.`);
      return entry.data;
    });
  }

  /** Review summary for all languages and purchase types. */
  reviews(appIdIn) {
    const appId = appIdOf(appIdIn);
    return this._cached(`reviews:${appId}`, TTL.reviews, async () => {
      const input = { appid: appId, filter: 1, languages: ["all"], purchase_type: 1, num_per_page: 1 };
      const body = await this.http.getJson(`${this.apiUrl}/IUserReviewsService/GetAppReviews/v1/`, { input_json: JSON.stringify(input) });
      const q = body && body.response && body.response.query_summary;
      if (!q || q.total_reviews == null) throw fail("NOT_FOUND", `No review data for app ${appId}.`);
      const total = +q.total_reviews || 0;
      const { num_reviews, ...summary } = q; // num_reviews = reviews on this page, not useful here
      return {
        appId,
        reviewScore: +q.review_score || 0,
        reviewScoreDesc: String(q.review_score_desc || ""),
        totalPositive: +q.total_positive || 0,
        totalNegative: +q.total_negative || 0,
        totalReviews: total,
        positivePercent: total ? Math.round(((+q.total_positive || 0) / total) * 1000) / 10 : null,
        querySummary: summary,
      };
    });
  }

  /** Players in game right now. */
  currentPlayers(appIdIn) {
    const appId = appIdOf(appIdIn);
    return this._cached(`players:${appId}`, TTL.players, async () => {
      // Unknown apps answer HTTP 404 with { response: { result: 42 } }.
      const body = await this.http.getJson(`${this.apiUrl}/ISteamUserStats/GetNumberOfCurrentPlayers/v1/`, { appid: appId })
        .catch((err) => { if (err.code === "STEAM_HTTP_404") return {}; throw err; });
      const r = (body && body.response) || {};
      if (r.result !== 1 || r.player_count == null) throw fail("NOT_FOUND", `Steam has no player count for app ${appId}.`);
      return { appId, playerCount: +r.player_count, at: new Date().toISOString() };
    });
  }
}

module.exports = { PublicClient, STORE_URL, API_URL, TTL };
