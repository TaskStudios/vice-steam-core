"use strict";
// AI tools for Agent Tools (optional). Agents see them as steam-core_<name>.
// Descriptions are short on purpose: they cost tokens in every agent session.

const { addDays, utcToday } = require("./dates");

const APP = { type: "integer", description: "Steam App ID" };

const TOOL_SPECS = [
  { name: "games", description: "List my Steam games (App IDs and names).", inputSchema: { type: "object", properties: {} } },
  {
    name: "wishlist_summary",
    description: "Wishlist adds/deletes/purchases/gifts for a game: totals and per-day net (GMT days).",
    inputSchema: { type: "object", properties: { appId: APP, days: { type: "integer", minimum: 1, maximum: 90, description: "Days back incl. today (default 7)" } }, required: ["appId"] },
    timeoutMs: 5 * 60_000,
  },
  { name: "reviews", description: "Steam review summary of a game.", inputSchema: { type: "object", properties: { appId: APP }, required: ["appId"] } },
  { name: "players", description: "Current number of players in a Steam game.", inputSchema: { type: "object", properties: { appId: APP }, required: ["appId"] } },
];

const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });

/** Tool handlers: name -> async (core, args) => result. */
function toolHandlers(core) {
  const gameName = (appId) => {
    const g = core.listGames().find((x) => x.appId === +appId);
    return g ? g.name : undefined;
  };
  return {
    games: async () => core.listGames().map((g) => ({ appId: g.appId, name: g.name })),
    wishlist_summary: async (args = {}) => {
      if (!core.hasKey("financial")) {
        return errorResult("No Steamworks Financial API key is set. Ask the user to add one in Vice → Steam Core → Web API keys (Steamworks → Users & Permissions → Manage Groups → Financial API Group).");
      }
      const days = Math.min(90, Math.max(1, Math.round(+args.days || 7)));
      const to = utcToday(core.financial.now());
      const r = await core.financial.wishlistRange(args.appId, addDays(to, -(days - 1)), to);
      return {
        appId: r.appId, name: gameName(r.appId), from: r.from, to: r.to, totals: r.totals,
        perDay: r.days.map((d) => ({ date: d.date, net: d.net, adds: d.adds, deletes: d.deletes, purchases: d.purchases, gifts: d.gifts })),
        note: "net = adds - deletes - purchases - gifts. Today and yesterday may still change.",
      };
    },
    reviews: async (args = {}) => {
      const r = await core.public.reviews(args.appId);
      return { appId: r.appId, name: gameName(r.appId), score: r.reviewScoreDesc, positivePercent: r.positivePercent, positive: r.totalPositive, negative: r.totalNegative, total: r.totalReviews };
    },
    players: async (args = {}) => {
      const r = await core.public.currentPlayers(args.appId);
      return { appId: r.appId, name: gameName(r.appId), players: r.playerCount };
    },
  };
}

module.exports = { TOOL_SPECS, toolHandlers, errorResult };
