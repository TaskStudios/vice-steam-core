"use strict";
// Steam Core logic: settings, encrypted Web API keys, "my games", steamcmd/SDK and the API
// clients. No dependency on Vice or Electron (the backend injects `secrets`), so tests use it directly.

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { fail } = require("./errors");
const sdk = require("./sdk");
const steamcmd = require("./steamcmd");
const { FinancialClient, appIdOf } = require("./financial");
const { PublicClient } = require("./public");

const KEY_KINDS = ["publisher", "financial"];
const WEB_API_KEY = /^[0-9A-Fa-f]{32}$/;
const MAX_GAMES = 200;
const DETECT_TTL_MS = 30 * 1000;

const str = (v) => String(v == null ? "" : v).trim();
const unquote = (v) => str(v).replace(/^"+|"+$/g, "");
const headerUrl = (appId) => `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/header.jpg`;

const DEFAULT_CONFIG = { username: "", steamcmdPath: "", sdkHint: "", games: [], keys: {}, migrated: false };

class SteamCore extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir
   * @param {{ available(): boolean, encrypt(text:string): string, decrypt(b64:string): string }} opts.secrets
   * @param {string[]} [opts.hintDirs]  folders (and their parents) to look for an SDK in
   * @param {string[]} [opts.scanDirs]  folders whose SDK-like children are checked
   * @param {object} [opts.financial]   extra FinancialClient options (tests: baseUrl, http, now)
   * @param {object} [opts.public]      extra PublicClient options (tests: storeUrl, apiUrl)
   */
  constructor(opts) {
    super();
    this.dataDir = path.resolve(opts.dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.secrets = opts.secrets;
    this.hintDirs = opts.hintDirs || [];
    this.scanDirs = opts.scanDirs || [];
    this.cfg = { ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)), ...(this._read() || {}) };
    if (!Array.isArray(this.cfg.games)) this.cfg.games = [];
    if (!this.cfg.keys || typeof this.cfg.keys !== "object") this.cfg.keys = {};
    this.sdkBusy = "";
    this._detect = null;
    this.financial = new FinancialClient({ getKey: (k) => this.key(k), cacheDir: path.join(this.dataDir, "cache"), ...(opts.financial || {}) });
    this.public = new PublicClient(opts.public || {});
  }

  // ---- persistence ---------------------------------------------------------
  get file() { return path.join(this.dataDir, "config.json"); }
  _read() { try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return null; } }
  _save() {
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.cfg, null, 2), "utf8");
    fs.renameSync(tmp, this.file);
    this._detect = null;
    this.emit("change");
  }

  /** One-time import of username / steamcmd path from an uploader module's data (e.g. Buhar). */
  migrateFrom(dirs) {
    if (this.cfg.migrated) return false;
    let changed = false;
    for (const dir of dirs) {
      let s;
      try { s = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).settings; } catch { continue; }
      if (!s) continue;
      if (!this.cfg.username && steamcmd.validUsername(s.username)) { this.cfg.username = s.username; changed = true; }
      if (!this.cfg.steamcmdPath && s.steamcmdPath && steamcmd.isFile(s.steamcmdPath)) { this.cfg.steamcmdPath = s.steamcmdPath; changed = true; }
      if (!this.cfg.sdkHint && s.sdkHint) { this.cfg.sdkHint = String(s.sdkHint); changed = true; }
    }
    this.cfg.migrated = true;
    this._save();
    return changed;
  }

  // ---- steamcmd ------------------------------------------------------------
  /** Configured path if it exists, otherwise auto-detected; "" when not found. */
  steamcmdPath() {
    if (this.cfg.steamcmdPath && steamcmd.isFile(this.cfg.steamcmdPath)) return path.resolve(this.cfg.steamcmdPath);
    if (this._detect && Date.now() - this._detect.at < DETECT_TTL_MS) return this._detect.value;
    const value = steamcmd.findSteamcmd(this.cfg.steamcmdPath, [this.cfg.sdkHint, ...this.hintDirs], this.scanDirs);
    this._detect = { at: Date.now(), value };
    return value;
  }

  _requireSteamcmd() {
    const p = this.steamcmdPath();
    if (!p) throw fail("NO_STEAMCMD", "steamcmd was not found. Set its path in Steam Core → steamcmd.");
    return p;
  }

  /** The command that logs in to Steam with steamcmd (the user types password / Steam Guard there). */
  loginCommand() {
    const username = this.cfg.username;
    if (!username) throw fail("NO_USERNAME", "Set your Steam username in Steam Core first.");
    if (!steamcmd.validUsername(username)) throw fail("INVALID_ARGS", "The Steam username contains invalid characters.");
    const cmd = this._requireSteamcmd();
    return { command: cmd, args: ["+login", username, "+quit"], cwd: path.dirname(cmd) };
  }

  /**
   * Forget steamcmd's saved login: steamcmd keeps it in <steamcmd dir>/config/config.vdf and, while
   * that exists, never asks for a password - an expired one just fails with "Access Denied".
   * The file is renamed (never deleted) to config.vdf.bak-<timestamp>; steamcmd creates a new one
   * on the next login. Returns { forgotten, backup }.
   */
  forgetLogin() {
    const cmd = this._requireSteamcmd();
    const file = path.join(path.dirname(cmd), "config", "config.vdf");
    if (!fs.existsSync(file)) return { forgotten: false, backup: "" };
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    let backup = `${file}.bak-${stamp}`;
    for (let i = 2; fs.existsSync(backup); i++) backup = `${file}.bak-${stamp}-${i}`;
    try {
      fs.renameSync(file, backup);
    } catch (err) {
      throw fail("FILE_BUSY", `Could not move ${file} (${err.code || err.message}). Close any running steamcmd and try again.`);
    }
    return { forgotten: true, backup };
  }

  // ---- Steamworks SDK ------------------------------------------------------
  sdkInfo() {
    return { ...sdk.info(this.steamcmdPath()), busy: this.sdkBusy || "" };
  }

  async _sdkTask(kind, fn) {
    if (this.sdkBusy) throw fail("BUSY", "Another steamcmd / SDK operation is running.");
    this.sdkBusy = kind;
    this.emit("change");
    try { return await fn(); } finally { this.sdkBusy = ""; this.emit("change"); }
  }

  async updateSteamcmd() {
    const cmd = this._requireSteamcmd();
    return this._sdkTask("steamcmd", async () => {
      const before = sdk.steamcmdVersion(cmd);
      const r = await sdk.updateSteamcmd(cmd);
      if (!r.ok) throw fail("STEAMCMD_FAILED", r.error || "steamcmd could not be updated.");
      const after = sdk.steamcmdVersion(cmd);
      const build = (after && after.build) || r.build;
      return { build, changed: !!(before && build && before.build !== build), info: sdk.info(cmd) };
    });
  }

  async installSdkZip(zipPath) {
    const root = sdk.sdkRoot(this.steamcmdPath());
    if (!root) throw fail("NO_SDK", "No installed Steamworks SDK found: steamcmd must be inside the SDK folder (tools/ContentBuilder/builder).");
    return this._sdkTask("zip", async () => {
      const r = await sdk.installZip(unquote(zipPath), root);
      return { ...r, info: sdk.info(this.steamcmdPath()) };
    });
  }

  // ---- settings ------------------------------------------------------------
  /** Partial update: { username?, steamcmdPath? } ("" clears). */
  saveSettings(body = {}) {
    if ("username" in body) {
      const u = str(body.username);
      if (u && !steamcmd.validUsername(u)) throw fail("INVALID_ARGS", "The Steam username contains invalid characters.");
      this.cfg.username = u;
    }
    if ("steamcmdPath" in body) {
      const p = unquote(body.steamcmdPath);
      if (p && !steamcmd.isFile(p)) throw fail("INVALID_ARGS", "steamcmd was not found at this path: " + p);
      this.cfg.steamcmdPath = p ? path.resolve(p) : "";
    }
    this._save();
    return this.config();
  }

  // ---- Web API keys ----------------------------------------------------------
  _kind(kind) {
    if (!KEY_KINDS.includes(kind)) throw fail("INVALID_ARGS", `Key kind must be "publisher" or "financial".`);
    return kind;
  }

  /** Decrypted key or null. Internal: never returned to other modules. */
  key(kind) {
    const enc = this.cfg.keys[this._kind(kind)];
    if (!enc) return null;
    try { return this.secrets.decrypt(enc.data); } catch { return null; }
  }

  hasKey(kind) { return !!this.cfg.keys[this._kind(kind)]; }

  setKey(kind, value) {
    this._kind(kind);
    const v = str(value);
    if (!v) return this.clearKey(kind);
    if (!WEB_API_KEY.test(v)) throw fail("INVALID_ARGS", "A Steam Web API key is 32 hexadecimal characters.");
    if (!this.secrets.available()) throw fail("ENCRYPTION_UNAVAILABLE", "Windows data protection (DPAPI) is not available, so the key cannot be stored safely.");
    this.cfg.keys[kind] = { data: this.secrets.encrypt(v.toUpperCase()), last4: v.slice(-4).toUpperCase(), savedAt: new Date().toISOString() };
    this._save();
    return this.keyStatus();
  }

  clearKey(kind) {
    delete this.cfg.keys[this._kind(kind)];
    this._save();
    return this.keyStatus();
  }

  /** For Steam Core's own UI: whether each key is set, and its last 4 characters. */
  keyStatus() {
    const out = {};
    for (const k of KEY_KINDS) {
      const e = this.cfg.keys[k];
      out[k] = e ? { set: true, last4: e.last4 || "", savedAt: e.savedAt || "", readable: this.key(k) != null } : { set: false };
    }
    return out;
  }

  async testKey(kind) {
    this._kind(kind);
    if (kind === "financial") return this.financial.testFinancialKey();
    const apps = await this.financial.partnerApps();
    return { ok: true, apps: apps.length };
  }

  // ---- my games ------------------------------------------------------------
  listGames() { return this.cfg.games.map((g) => ({ ...g })); }

  /** Adds an App ID (name and header image from the public store page when available). */
  async addGame(appIdIn, nameIn) {
    const appId = appIdOf(appIdIn);
    const given = str(nameIn).slice(0, 200);
    const existing = this.cfg.games.find((g) => g.appId === appId);
    if (existing && (existing.name || !given)) return { ...existing };
    if (!existing && this.cfg.games.length >= MAX_GAMES) throw fail("INVALID_ARGS", `At most ${MAX_GAMES} games.`);
    let name = given, headerImage = headerUrl(appId), storeError = "";
    try {
      const d = await this.public.appDetails(appId);
      if (!name) name = str(d.name);
      if (d.header_image) headerImage = String(d.header_image);
    } catch (err) {
      storeError = err.code || "ERROR"; // unreleased / private apps have no public store page
    }
    const game = { appId, name: name || `App ${appId}`, headerImage, addedAt: new Date().toISOString() };
    if (existing) Object.assign(existing, { name: game.name, headerImage });
    else this.cfg.games.push(game);
    this._save();
    return { ...(existing || game), ...(storeError ? { storeError } : {}) };
  }

  removeGame(appIdIn) {
    const appId = appIdOf(appIdIn);
    const before = this.cfg.games.length;
    this.cfg.games = this.cfg.games.filter((g) => g.appId !== appId);
    if (this.cfg.games.length !== before) this._save();
    return { removed: this.cfg.games.length !== before };
  }

  renameGame(appIdIn, nameIn) {
    const appId = appIdOf(appIdIn);
    const g = this.cfg.games.find((x) => x.appId === appId);
    if (!g) throw fail("NOT_FOUND", `App ${appId} is not in your games.`);
    g.name = str(nameIn).slice(0, 200) || g.name;
    this._save();
    return { ...g };
  }

  /** Adds the apps of the publisher key (games only by default) that are not in the list yet. */
  async importPartnerApps(types = ["game"]) {
    const apps = await this.financial.partnerApps();
    let added = 0;
    for (const a of apps) {
      if (types.length && !types.includes(a.type)) continue;
      if (this.cfg.games.some((g) => g.appId === a.appId) || this.cfg.games.length >= MAX_GAMES) continue;
      this.cfg.games.push({ appId: a.appId, name: a.name || `App ${a.appId}`, headerImage: headerUrl(a.appId), addedAt: new Date().toISOString() });
      added++;
    }
    if (added) this._save();
    return { added, total: apps.length };
  }

  // ---- public views ----------------------------------------------------------
  /** Safe summary for other modules (never contains keys). */
  config() {
    const cmd = this.steamcmdPath();
    const info = sdk.info(cmd);
    return {
      username: this.cfg.username,
      steamcmdPath: cmd,
      steamcmdFound: !!cmd,
      sdk: { root: info.root, version: info.version, date: info.date, steamcmdBuild: info.steamcmd ? info.steamcmd.build : "", busy: this.sdkBusy || "" },
      hasPublisherKey: this.hasKey("publisher"),
      hasFinancialKey: this.hasKey("financial"),
      games: this.cfg.games.map((g) => ({ appId: g.appId, name: g.name })),
    };
  }

  /** Everything Steam Core's own tab shows. */
  uiState() {
    return {
      ...this.config(),
      configuredSteamcmdPath: this.cfg.steamcmdPath,
      sdkInfo: this.sdkInfo(),
      keys: this.keyStatus(),
      encryption: this.secrets.available(),
      gamesFull: this.listGames(),
      dataDir: this.dataDir,
    };
  }
}

module.exports = { SteamCore, KEY_KINDS, WEB_API_KEY };
