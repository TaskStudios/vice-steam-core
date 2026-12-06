"use strict";
// The public contract other modules code against (vice.modules.call('steam-core', <name>, [args])).
// Bump API_VERSION on breaking changes; adding functions or result fields is not breaking.

const { fail } = require("./errors");

const API_VERSION = 1;

const optsOf = (v) => {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw fail("INVALID_ARGS", "options must be an object.");
  return v;
};

/**
 * @param {import('./core').SteamCore} core
 * @param {{ openTerminal: (cmd: {command:string,args:string[],cwd:string,title:string}) => Promise<void> }} deps
 * @returns {Record<string, { access: 'public'|'dependent', fn: (...args:any[]) => any }>}
 */
function buildApi(core, deps) {
  const dep = (fn) => ({ access: "dependent", fn });
  const pub = (fn) => ({ access: "public", fn });
  return {
    apiVersion: pub(() => API_VERSION),
    config: dep(() => core.config()),

    "steamcmd.resolve": dep(() => core.steamcmdPath() || null),
    "steamcmd.loginCommand": dep(() => core.loginCommand()),
    "steamcmd.openLogin": dep(async () => {
      const cmd = core.loginCommand();
      await deps.openTerminal({ ...cmd, title: "Steam login" });
      return { opened: true };
    }),

    "sdk.info": dep(() => core.sdkInfo()),
    "sdk.updateSteamcmd": dep(() => core.updateSteamcmd()),
    "sdk.installZip": dep((zipPath) => {
      if (typeof zipPath !== "string" || !zipPath) throw fail("INVALID_ARGS", "sdk.installZip(path): path must be a string.");
      return core.installSdkZip(zipPath);
    }),

    "games.list": dep(() => core.listGames()),
    "games.add": dep((appId, name) => core.addGame(appId, name)),
    "games.remove": dep((appId) => core.removeGame(appId)),

    "apps.betas": dep((appId) => core.financial.appBetas(appId)),

    "wishlists.day": dep((appId, date) => core.financial.wishlistDay(appId, date)),
    "wishlists.range": dep((appId, from, to, opts) => core.financial.wishlistRange(appId, from, to, optsOf(opts))),

    "sales.changedDates": dep((highWatermark, opts) => core.financial.changedDates(highWatermark, optsOf(opts))),
    "sales.detailed": dep((date, highWatermark, opts) => core.financial.detailedSales(date, highWatermark, optsOf(opts))),
    "sales.detailedAll": dep((date, opts) => core.financial.detailedSalesAll(date, optsOf(opts))),

    "store.appDetails": pub((appId, opts) => core.public.appDetails(appId, optsOf(opts))),
    "store.reviews": pub((appId) => core.public.reviews(appId)),
    "players.current": pub((appId) => core.public.currentPlayers(appId)),
  };
}

module.exports = { buildApi, API_VERSION };
