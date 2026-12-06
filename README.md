<p align="center"><img src="icon.svg" width="72" alt=""></p>

# Steam Core

**Steam Core** is a [Vice Terminal](https://github.com/OxygenButBeta/vice) module that holds your
Steam and Steamworks connection in one place, so other Vice modules don't each ask for it again:

- your **Steam username**, **steamcmd** (auto-detected) and the **Steamworks SDK** (version, update
  steamcmd, install a new SDK zip), plus a **Steam login** button that opens steamcmd in a Vice
  terminal;
- your **Steamworks Web API keys**, stored encrypted;
- a list of **your games** (App IDs, names and header images);
- an **API** other modules call for wishlists, sales, reviews, player counts and steamcmd.

Modules built on it: **SteamPipe Uploader** (formerly Buhar) and the planned **Steam Analytics**
(wishlist and sales tracking).

## For users

Install it from Vice → **Modules** (or **Load unpacked** with this folder), then open the
**Steam Core** tab.

1. **Steam account.** Enter your Steam username and press **Steam login**. A Vice terminal runs
   `steamcmd +login <username> +quit`; type your password and Steam Guard code there. Steam Core
   never sees them, and steamcmd remembers the login afterwards. If a login fails with
   `Access Denied` right after "Logging in using cached credentials", the saved login expired:
   **Forget saved login & log in again** moves `config/config.vdf` next to steamcmd aside
   (renamed to `config.vdf.bak-<time>`, never deleted) and opens the login again.
2. **steamcmd.** Steam Core looks for steamcmd in a Steamworks SDK on your Desktop, Documents,
   Downloads, home folder or drive root (for example `Desktop\sdk\tools\ContentBuilder\builder\steamcmd.exe`
   or `Downloads\steamworks_sdk_163\sdk\...`). If it isn't found, use **Browse…**. If you used Buhar,
   its username and steamcmd path are taken over on first start.
3. **Steamworks SDK.** Shows the SDK version and the steamcmd build. **Update steamcmd** runs
   `steamcmd +quit` (steamcmd updates itself). **Install SDK zip…** copies a newer SDK
   ([download](https://partner.steamgames.com/downloads/list)) over the installed one; existing
   files under `tools/ContentBuilder` (steamcmd, its login, build scripts) are kept.
4. **Web API keys** (both optional — they unlock features):
   - **Financial API Group key**, needed for wishlist and sales reports. In Steamworks go to
     **Users & Permissions → Manage Groups**, create a new group of type **Financial API Group**
     and copy the Web API key shown on that group's page. The group has no users or apps; its key
     is not limited to one game. Valve recommends restricting it to your IP addresses
     ("Manage WebAPI Key") and treating it like a password.
   - **Publisher Web API key**, used to list the apps of your Steamworks account
     (**Import from publisher key** under My games). It is created in **Users & Permissions →
     Manage Groups** → your group → **Create WebAPI Key**.

   **Test** checks a key with one request to Steam.
5. **My games.** Add App IDs (or paste a store link). Name and header image come from the public
   store page; unreleased apps without a public page get a placeholder name.

## For module authors

Steam Core exposes its functions with `vice.exports`. Call them with `vice.modules.call`:

```js
const vice = require('vice');

const from = '2026-11-01', to = '2026-11-30';
const r = await vice.modules.call('steam-core', 'wishlists.range', [570, from, to], { timeoutMs: 5 * 60_000 });
console.log(r.totals.net, r.days.length);
```

### Declaring the dependency

Functions that use the user's Steamworks keys or settings are only answered for modules that
declare Steam Core as a **hard dependency** in their `vice-module.json`:

```json
{
  "requires": { "steam-core": "^0.1.0" }
}
```

**Access rule.** Every function below is marked *public* (any module may call it) or
*dependents* (only modules whose manifest `requires` `steam-core`, and Steam Core itself). Other
callers get an error with code `FORBIDDEN`. Steam Core checks the caller's entry in
`vice.modules.list()` (its `requires` list of module ids). Vice only enables a module whose
required modules are installed and enabled, in a matching version.

Keys are **never** returned by any function: Steam Core makes the requests for you.

### Conventions

- Arguments and results are JSON. App IDs are numbers (digit strings are accepted).
- Dates are strings `YYYY-MM-DD` (`YYYY/MM/DD` and `YYYYMMDD` are accepted).
- Wishlist days are **GMT** days. Sales dates are **Pacific Time** days (as Steam reports them).
- `vice.modules.call` times out after 60 s by default. Pass `{ timeoutMs }` for long wishlist ranges
  (each uncached day is one request, about 4 per second) and for `sdk.updateSteamcmd`.
- Check the contract version with `apiVersion()`. It changes only for breaking changes; new
  functions and new result fields can appear at any time.

### General

#### `apiVersion()`
*public* → `1`

#### `config()`
*dependents* → the user's Steam setup (never keys):

```js
{
  username: 'build_bot',                 // '' when not set
  steamcmdPath: 'C:\\...\\steamcmd.exe', // configured or auto-detected; '' when not found
  steamcmdFound: true,
  sdk: { root: 'C:\\...\\sdk', version: '1.63', date: '23th July 2026', steamcmdBuild: '1773188060', busy: '' },
  hasPublisherKey: false,
  hasFinancialKey: true,
  games: [{ appId: 570, name: 'Dota 2' }],
}
```

### steamcmd and SDK

#### `steamcmd.resolve()`
*dependents* → absolute path of steamcmd, or `null`.

#### `steamcmd.loginCommand()`
*dependents* → `{ command, args, cwd }`, e.g.
`{ command: 'C:\\sdk\\tools\\ContentBuilder\\builder\\steamcmd.exe', args: ['+login', 'build_bot', '+quit'], cwd: 'C:\\sdk\\tools\\ContentBuilder\\builder' }`.
Use it to build your own steamcmd command line (replace `+quit` with your commands). Errors:
`NO_USERNAME`, `INVALID_ARGS` (bad characters in the username), `NO_STEAMCMD`.

#### `steamcmd.openLogin()`
*dependents* → `{ opened: true }`. Opens a Vice terminal tab titled "Steam login" running the
login command, so the user can type the password / Steam Guard code. Same errors as above.

#### `sdk.info()`
*dependents* → `{ root, version, date, steamcmd: { build, seenAt } | null, downloadPage, busy }`.
`busy` is `'steamcmd'` or `'zip'` while an SDK operation runs.

#### `sdk.updateSteamcmd()`
*dependents* → `{ build, changed, info }` after running `steamcmd +quit` (up to 5 minutes: use
`timeoutMs`). Errors: `NO_STEAMCMD`, `BUSY`, `STEAMCMD_FAILED`.

#### `sdk.installZip(zipPath)`
*dependents* → `{ version, date, copied, kept, info }`. Copies a Steamworks SDK zip over the
installed SDK, keeping existing `tools/ContentBuilder` files. Errors: `INVALID_ARGS`, `NO_SDK`,
`BUSY`.

### My games

#### `games.list()`
*dependents* → `[{ appId, name, headerImage, addedAt }]`.

#### `games.add(appId, name?)`
*dependents* → the game `{ appId, name, headerImage, addedAt }` (adding an existing App ID returns
it). The name is taken from the store page unless given; without a public store page the result
has `storeError` and the name `App <id>`.

#### `games.remove(appId)`
*dependents* → `{ removed: boolean }`.

### Builds (publisher key)

#### `apps.betas(appId)`
*dependents* → `[{ name, buildId, description, timeUpdated, requiresPassword }]`: every branch of
the app and the BuildID live on it right now, straight from Steam
(`ISteamApps/GetAppBetas/v1`). `public` is the default branch. Unlike `steamcmd +app_info_print`,
this includes password-protected branches. Errors: `NO_PUBLISHER_KEY`, `INVALID_ARGS`,
`STEAM_ERROR`, and the HTTP errors listed below.

### Wishlists (Financial API Group key)

Source: `IPartnerFinancialsService/GetAppWishlistReporting/v001` on `partner.steam-api.com`.
Steam reports one GMT day per request. Closed days (two or more days ago) never change, so Steam
Core stores them in its data folder and never asks again; today and yesterday are re-fetched (at
most every 10 minutes). Days before the app's first wishlist date are answered without a request.

#### `wishlists.day(appId, date)`
*dependents* → Steam's report for one day plus a few helpers:

```js
{
  appid: 570, date: '2026-11-20',
  wishlist_summary: { wishlist_adds, wishlist_deletes, wishlist_purchases, wishlist_gifts,
                      wishlist_adds_windows, wishlist_adds_mac, wishlist_adds_linux },
  country_summary:  [{ country_code, country_name, region, summary_actions: { wishlist_adds, ... } }],
  language_summary: [{ language, language_name, summary_actions: { ... } }],
  app_min_date: '2019-05-01',             // first day Steam has data for
  summary: { adds, deletes, purchases, gifts, addsWindows, addsMac, addsLinux, net },
  final: true,                            // the day has closed (cached permanently)
  cached: false,
}
```

`net = adds - deletes - purchases - gifts`. For a day before `app_min_date` Steam returns no
summary (all numbers are 0). Errors: `NO_FINANCIAL_KEY`, `INVALID_ARGS` (bad App ID or date,
future date), `STEAM_HTTP_<status>`, `NETWORK_ERROR`.

#### `wishlists.range(appId, from, to, options?)`
*dependents* → every day from `from` to `to` (inclusive; `to` defaults to and is capped at today
GMT; at most 1100 days):

```js
{
  appId: 570, from: '2026-11-01', to: '2026-11-30', minDate: '2019-05-01',
  days: [{ date, adds, deletes, purchases, gifts, addsWindows, addsMac, addsLinux, net, final }],
  totals: { adds, deletes, purchases, gifts, net },
  fetched: 2,                             // days that needed a request
}
```

`options.detail: true` adds `country_summary` and `language_summary` to each day. Requests are
sequential with a small gap and retried with backoff on HTTP 429 / 5xx.

### Sales (Financial API Group key)

Source: `IPartnerFinancialsService/GetChangedDatesForPartner/v001` and `GetDetailedSales/v001`.
High watermarks are uint64 values: they are passed and returned as **strings**. Sales data is not
cached by Steam Core: keep your own copy and the watermark.

#### `sales.changedDates(highWatermark, options?)`
*dependents* → `{ dates: ['2026/11/28', ...], highWatermark: '1841518117865' }`. Dates (PT) with
new or changed sales since `highWatermark` (`'0'` the first time). Store the returned
`highWatermark` for the next call; a date that shows up again was revised — replace your copy.
`options.includeViewGrants: true` includes data shared with you through view grants.

#### `sales.detailed(date, highWatermark, options?)`
*dependents* → one page of Steam's detailed sales for a date: `results` (rows with `partnerid`,
`date`, `line_item_type`, `packageid`, `bundleid`, `appid`, `game_item_id`, `package_sale_type`,
`platform`, `country_code`, `base_price`, `sale_price`, `currency`, `gross_units_sold`,
`gross_units_returned`, `net_units_sold`, `gross_sales_usd`, `net_sales_usd`, ...), the lookup lists
`app_info`, `package_info`, `bundle_info`, `discount_info`, `country_info`, ... and `max_id`, plus
`highWatermark` (the `max_id` to pass for the next page) and `done` (no more pages). Start each date
with `'0'`. `options.includeViewGrants` as above.

#### `sales.detailedAll(date, options?)`
*dependents* → all pages of a date merged: `{ date, results, pages, highWatermark, app_info, package_info, ... }`
(lookup lists de-duplicated). Use `timeoutMs` for big days.

### Public data (no key)

Cached for a few minutes (store and reviews 15 minutes, players 5 minutes).

#### `store.appDetails(appId, options?)`
*public* → the `data` object of `store.steampowered.com/api/appdetails` (`name`, `type`,
`header_image`, `short_description`, `price_overview`, `release_date`, `developers`, ...).
`options.cc` (country code, prices) and `options.lang` (e.g. `'english'`). Error `NOT_FOUND` when
the app has no public store page.

#### `store.reviews(appId)`
*public* → `{ appId, reviewScore, reviewScoreDesc, totalPositive, totalNegative, totalReviews, positivePercent, querySummary }`
for all languages and all purchase types, from `api.steampowered.com/IUserReviewsService/GetAppReviews/v1/`
(the older `store.steampowered.com/appreviews/<appId>?json=1` is deprecated by Valve). Error
`NOT_FOUND` when Steam has no review data for the app.

#### `players.current(appId)`
*public* → `{ appId, playerCount, at }` from
`api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/`. `NOT_FOUND` for unknown apps.

### Error codes

Errors reject `vice.modules.call` with an `Error` whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `FORBIDDEN` | The calling module does not `require` steam-core (see the access rule). |
| `INVALID_ARGS` | Bad App ID, date, watermark, options or path. |
| `NO_FINANCIAL_KEY` / `NO_PUBLISHER_KEY` | The user has not set that key in Steam Core. |
| `NO_USERNAME` | No Steam username set. |
| `NO_STEAMCMD` | steamcmd was not found. |
| `NO_SDK` | steamcmd is not inside a Steamworks SDK folder (needed for `sdk.installZip`). |
| `BUSY` | Another steamcmd / SDK operation is running. |
| `STEAMCMD_FAILED` | steamcmd exited with an error. |
| `STEAM_HTTP_<status>` | Steam answered with that HTTP status (e.g. `STEAM_HTTP_403`: wrong key or missing permission, `STEAM_HTTP_429`: rate limited after retries). |
| `NETWORK_ERROR` | Steam could not be reached. |
| `BAD_RESPONSE` | Steam's answer was not JSON. |
| `NOT_FOUND` | No public store data / player count for the app. |
| `TOO_MANY_PAGES` | `sales.detailedAll` stopped after 200 pages (use `sales.detailed`). |
| `ENCRYPTION_UNAVAILABLE` | Windows data protection is not available (keys cannot be saved). |

Vice's own codes (`MODULE_UNAVAILABLE`, `NO_EXPORT`, `TIMEOUT`) can come from `vice.modules.call` too.

## AI tools

When [Agent Tools](https://github.com/OxygenButBeta/vice-agent-tools) is installed, Steam Core
registers these tools for Claude Code, Codex and Antigravity (and again whenever modules change).
Steam Core works the same without Agent Tools.

| Tool | Arguments | Result |
| --- | --- | --- |
| `steam-core_games` | — | your games (App ID, name) |
| `steam-core_wishlist_summary` | `appId`, `days` (1–90, default 7) | totals and per-day adds / deletes / purchases / gifts / net; needs the Financial key (otherwise the agent is told how to add it) |
| `steam-core_reviews` | `appId` | review score, positive %, counts |
| `steam-core_players` | `appId` | current players |

Tools are registered when Steam Core's backend runs (open its tab once after installing Agent
Tools); Agent Tools remembers them and starts Steam Core when one is called.

## Data and privacy

- **Keys** are encrypted with Windows data protection (DPAPI, through Electron `safeStorage`) for
  your Windows user and stored in Steam Core's data folder. Only the last 4 characters are shown in
  the tab. They are sent only to `partner.steam-api.com`.
- Note that every Vice module runs with your Windows user's rights, so DPAPI protects the keys
  from other users and from copies of the file, not from other modules you install. Install only
  modules you trust; the access rule keeps well-behaved modules from using the keys without
  declaring it.
- **Settings, games and cached wishlist days** live in `%APPDATA%\Vice Terminal\module-data\steam-core\`
  (`config.json`, `cache\wishlists\<appId>\<date>.json`). **Clear cached reports** deletes the cache;
  uninstalling the module deletes the folder.
- Steam Core talks only to Valve's servers (`partner.steam-api.com`, `store.steampowered.com`,
  `api.steampowered.com`, Steam's image CDN) and runs your local steamcmd. **No telemetry.**

## Development

Plain Node.js (CommonJS), no npm dependencies. `node --test` runs the unit tests: steamcmd
discovery and login command (with a fake steamcmd in `fixtures/`), SDK zip install, the Financial API client
against a local fake HTTP server (request shape, paging, caching of finished days, 429 / 5xx
retries), the access rule and the AI tool specs. The tests never call Steam.

Layout: `vice-module.json`, `src/backend.js` (Vice glue: exports, tab IPC, AI tools),
`src/core.js` (settings, keys, games; no Vice dependency), `src/financial.js` (partner Web API),
`src/public.js` (store / reviews / players), `src/steamcmd.js`, `src/sdk.js`, `src/access.js`,
`src/api.js` (the exported functions), `src/tools.js`, `ui/` (the tab). When releasing, bump
`version` in `vice-module.json` and `package.json`.

## License and credits

MIT © TaskStudios. steamcmd / SDK handling is ported from Buhar.

Steam logo via [Simple Icons](https://simpleicons.org/) (CC0). Steam, the Steam logo and Steamworks
are trademarks of Valve Corporation; Steam Core is not affiliated with or endorsed by Valve.
