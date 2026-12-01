"use strict";
// Steam Core's Vice backend: exports for other modules, the settings tab's IPC and (optionally)
// AI tools via Agent Tools. The logic lives in core.js.

const path = require("path");
const { ipcMain, dialog, shell, safeStorage } = require("electron");
const vice = require("vice");
const { SteamCore } = require("./core");
const { Access } = require("./access");
const { buildApi } = require("./api");
const { TOOL_SPECS, toolHandlers } = require("./tools");
const steamcmd = require("./steamcmd");

// ---- core ------------------------------------------------------------------
const secrets = {
  available: () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } },
  encrypt: (text) => safeStorage.encryptString(text).toString("base64"),
  decrypt: (b64) => safeStorage.decryptString(Buffer.from(b64, "base64")),
};

const hints = steamcmd.defaultHintDirs();
const core = new SteamCore({ dataDir: vice.dataDir, secrets, hintDirs: hints, scanDirs: hints });

// Take the Steam username / steamcmd path over from an uploader that had its own settings.
try {
  const parent = path.dirname(vice.dataDir);
  if (core.migrateFrom(["buhar", "steampipe-uploader", "steampipe"].map((id) => path.join(parent, id)))) vice.log("imported steamcmd settings from an uploader module");
} catch (err) { vice.log("migration skipped:", err.message); }

const access = new Access({ selfId: vice.moduleId, list: () => vice.modules.list() });

const notifyIfClosed = (title, body) => {
  if (!vice.ui.isOpen()) vice.notify(title, body).catch(() => {});
};

// ---- exports for other modules ----------------------------------------------
const api = buildApi(core, {
  openTerminal: (cmd) => vice.terminal.run(cmd),
});

for (const [name, entry] of Object.entries(api)) {
  vice.exports.handle(name, async (ctx, ...args) => {
    access.check(entry.access, ctx && ctx.from, name);
    const result = await entry.fn(...args);
    if (name === "sdk.updateSteamcmd") notifyIfClosed("steamcmd updated", `Build ${result.build || "?"}`);
    if (name === "sdk.installZip") notifyIfClosed("Steamworks SDK installed", `v${result.version}`);
    return result;
  });
}

// ---- AI tools (Agent Tools is optional) ----------------------------------------
const handlers = toolHandlers(core);
for (const spec of TOOL_SPECS) {
  vice.exports.handle("tool:" + spec.name, async (ctx, args) => {
    access.check("tools", ctx && ctx.from, "tool:" + spec.name);
    return handlers[spec.name](args && typeof args === "object" ? args : {});
  });
}

let toolsRegistered = false;
async function registerTools() {
  if (!vice.modules.isAvailable("agent-tools")) { toolsRegistered = false; return; }
  try {
    const r = await vice.modules.call("agent-tools", "registerTools", [TOOL_SPECS]);
    toolsRegistered = true;
    if (r && r.rejected && r.rejected.length) vice.log("agent-tools rejected tools:", JSON.stringify(r.rejected));
  } catch (err) {
    toolsRegistered = false;
    vice.log("agent-tools unavailable:", err.code || "", err.message);
  }
  pushState();
}
registerTools();
vice.on("modules-change", registerTools);

// ---- settings tab ---------------------------------------------------------------
function uiState() {
  return { ...core.uiState(), agentTools: { available: vice.modules.isAvailable("agent-tools"), registered: toolsRegistered } };
}
let pushTimer = null;
function pushState() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => { pushTimer = null; if (vice.ui.isOpen()) vice.ui.send("state", uiState()); }, 50);
}
core.on("change", pushState);

async function pickFile(opts) {
  const r = await dialog.showOpenDialog(opts);
  return r.canceled || !r.filePaths.length ? "" : r.filePaths[0];
}

const METHODS = {
  state: () => uiState(),
  saveSettings: (b) => { core.saveSettings(b); return uiState(); },
  browseSteamcmd: async () => {
    const cur = core.steamcmdPath();
    const p = await pickFile({
      title: "Choose steamcmd", defaultPath: cur ? path.dirname(cur) : undefined, properties: ["openFile"],
      filters: [{ name: "steamcmd", extensions: steamcmd.IS_WINDOWS ? ["exe"] : ["sh"] }],
    });
    if (p) core.saveSettings({ steamcmdPath: p });
    return uiState();
  },
  autodetect: () => { core.saveSettings({ steamcmdPath: "" }); return uiState(); },
  login: async () => {
    const cmd = core.loginCommand();
    await vice.terminal.run({ ...cmd, title: "Steam login" });
    return { opened: true };
  },
  forgetLogin: async () => {
    const r = core.forgetLogin();
    const cmd = core.loginCommand();
    await vice.terminal.run({ ...cmd, title: "Steam login" });
    return { ...r, opened: true };
  },
  sdkUpdate: async () => { const r = await core.updateSteamcmd(); return { result: r, state: uiState() }; },
  sdkInstallZip: async () => {
    const p = await pickFile({ title: "Choose the Steamworks SDK zip", properties: ["openFile"], filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (!p) return { canceled: true };
    const r = await core.installSdkZip(p);
    return { result: r, state: uiState() };
  },
  setKey: (b) => { core.setKey(b.kind, b.value); return uiState(); },
  clearKey: (b) => { core.clearKey(b.kind); return uiState(); },
  testKey: (b) => core.testKey(b.kind),
  addGame: async (b) => { const game = await core.addGame(b.appId); return { game, state: uiState() }; },
  removeGame: (b) => { core.removeGame(b.appId); return uiState(); },
  importPartnerApps: async () => { const r = await core.importPartnerApps(); return { ...r, state: uiState() }; },
  gameStats: async (b) => {
    const [reviews, players] = await Promise.allSettled([core.public.reviews(b.appId), core.public.currentPlayers(b.appId)]);
    return {
      reviews: reviews.status === "fulfilled" ? reviews.value : null,
      players: players.status === "fulfilled" ? players.value.playerCount : null,
    };
  },
  clearCache: () => { core.financial.clearCache(); return { ok: true }; },
  openDataDir: () => { shell.openPath(core.dataDir); return { ok: true }; },
  openExternal: (b) => { if (/^https:\/\//.test(String(b.url || ""))) shell.openExternal(b.url); return { ok: true }; },
};

ipcMain.handle("api", async (_e, method, body) => {
  if (!Object.prototype.hasOwnProperty.call(METHODS, method)) return { error: "Unknown action.", code: "INVALID_ARGS" };
  try {
    return { data: await METHODS[method](body || {}) };
  } catch (err) {
    return { error: (err && err.message) || String(err), code: (err && err.code) || "ERROR" };
  }
});

vice.on("ui-open", pushState);
