"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { FAKE, tmp, fakeSecrets, fakeSdk } = require("../fixtures/helpers");
const { findSteamcmd } = require("../src/steamcmd");
const { SteamCore } = require("../src/core");
const sdk = require("../src/sdk");

const newCore = (extra = {}) => new SteamCore({ dataDir: tmp("sc-data-"), secrets: fakeSecrets, ...extra });

test("findSteamcmd: configured path wins, then hint dirs and their parents", () => {
  const base = tmp("sc-find-");
  const cmd = fakeSdk(path.join(base, "sdk"), "1.65", process.platform === "win32" ? "steamcmd.exe" : "steamcmd.sh");
  assert.equal(findSteamcmd(FAKE, [base]), path.resolve(FAKE));
  // <hint>/sdk/tools/ContentBuilder/builder/steamcmd.exe
  assert.equal(findSteamcmd("", [base]), cmd);
  // a hint deep inside the SDK walks up
  assert.equal(findSteamcmd("", [path.join(base, "sdk", "public", "steam")]), cmd);
  // a configured path that does not exist falls back to detection
  assert.equal(findSteamcmd(path.join(base, "nope.exe"), [base]), cmd);
  assert.equal(findSteamcmd("", [tmp("sc-empty-")]), "");
});

test("findSteamcmd: scan dirs find SDK-like child folders", () => {
  const desktop = tmp("sc-desk-");
  fs.mkdirSync(path.join(desktop, "unrelated"));
  const cmd = fakeSdk(path.join(desktop, "steamworks_sdk_163", "sdk"), "1.63", process.platform === "win32" ? "steamcmd.exe" : "steamcmd.sh");
  assert.equal(findSteamcmd("", [], [desktop]), cmd);
  assert.equal(findSteamcmd("", [], [path.join(desktop, "unrelated")]), "");
});

test("findSteamcmd: STEAM_CORE_STEAMCMD overrides everything", () => {
  process.env.STEAM_CORE_STEAMCMD = FAKE;
  try { assert.equal(findSteamcmd("", []), path.resolve(FAKE)); }
  finally { delete process.env.STEAM_CORE_STEAMCMD; }
});

test("login command is validated like Buhar did", () => {
  const core = newCore();
  assert.throws(() => core.loginCommand(), { code: "NO_USERNAME" });
  core.saveSettings({ username: "build_bot" });
  assert.throws(() => core.loginCommand(), { code: "NO_STEAMCMD" });
  core.saveSettings({ steamcmdPath: `"${FAKE}"` }); // quotes from "Copy as path" are stripped
  assert.deepEqual(core.loginCommand(), { command: path.resolve(FAKE), args: ["+login", "build_bot", "+quit"], cwd: path.dirname(path.resolve(FAKE)) });
  assert.throws(() => core.saveSettings({ username: "bad name; rm" }), { code: "INVALID_ARGS" });
  assert.throws(() => core.saveSettings({ steamcmdPath: path.join(tmp(), "missing.exe") }), { code: "INVALID_ARGS" });
  const c = core.config();
  assert.equal(c.username, "build_bot");
  assert.equal(c.steamcmdFound, true);
  assert.equal(c.steamcmdPath, path.resolve(FAKE));
});

test("settings are taken over once from an uploader's data folder (Buhar)", () => {
  const buhar = tmp("sc-buhar-");
  fs.writeFileSync(path.join(buhar, "config.json"), JSON.stringify({ settings: { username: "olduser", steamcmdPath: FAKE, theme: "x" }, projects: [] }));
  const core = newCore();
  assert.equal(core.migrateFrom([path.join(tmp(), "missing"), buhar]), true);
  assert.equal(core.config().username, "olduser");
  assert.equal(core.config().steamcmdPath, path.resolve(FAKE));
  core.saveSettings({ username: "" });
  assert.equal(core.migrateFrom([buhar]), false); // only once
  assert.equal(core.config().username, "");
});

test("sdk: version and steamcmd build are read", () => {
  const root = tmp("sc-sdk-");
  const cmd = fakeSdk(root, "1.65");
  fs.writeFileSync(path.join(path.dirname(cmd), "logs", "console_log.txt"),
    "[2026-11-29 10:00:00] Client version: 111\n[2026-11-30 01:44:24] Client version: 222\n");
  const i = sdk.info(cmd);
  assert.equal(i.root, root);
  assert.equal(i.version, "1.65");
  assert.equal(i.date, "23th July 2026");
  assert.deepEqual(i.steamcmd, { build: "222", seenAt: "2026-11-30 01:44:24" });
  const core = newCore();
  core.saveSettings({ steamcmdPath: cmd });
  assert.equal(core.config().sdk.version, "1.65");
  assert.equal(core.config().sdk.steamcmdBuild, "222");
});

test("sdk: steamcmd update runs and is exclusive", async () => {
  const r = await sdk.updateSteamcmd(FAKE);
  assert.equal(r.ok, true);
  assert.equal(r.build, "1773188060");
  const core = newCore();
  await assert.rejects(core.updateSteamcmd(), { code: "NO_STEAMCMD" });
  core.saveSettings({ steamcmdPath: FAKE });
  const first = core.updateSteamcmd();
  await assert.rejects(core.updateSteamcmd(), { code: "BUSY" });
  assert.equal((await first).build, "1773188060");
  process.env.FAKE_EXIT = "7";
  try { await assert.rejects(core.updateSteamcmd(), { code: "STEAMCMD_FAILED" }); }
  finally { delete process.env.FAKE_EXIT; }
});

// Minimal zip writer (deflate) for the tests: puts dir's content under prefix/.
function writeZip(zipPath, dir, prefix) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = [], centrals = [];
  let offset = 0;
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? rel + "/" + ent.name : ent.name;
      if (ent.isDirectory()) { walk(r); continue; }
      const data = fs.readFileSync(path.join(dir, r));
      const comp = zlib.deflateRawSync(data);
      const name = Buffer.from(prefix + "/" + r, "utf8");
      const crc = crc32(data);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(name.length, 26);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
      ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
      ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
      locals.push(lh, name, comp);
      centrals.push(ch, name);
      offset += 30 + name.length + comp.length;
    }
  };
  walk("");
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...locals, cd, end]));
}

test("sdk: installing a zip keeps existing ContentBuilder files", async () => {
  const base = tmp("sc-sdkzip-");
  const root = path.join(base, "installed");
  const cmd = fakeSdk(root, "1.65");
  const cfg = path.join(path.dirname(cmd), "config", "config.vdf");
  fs.mkdirSync(path.dirname(cfg));
  fs.writeFileSync(cfg, "login data");
  const fresh = path.join(base, "new", "sdk");
  const freshCmd = fakeSdk(fresh, "1.66");
  fs.writeFileSync(freshCmd, "old bootstrap");
  fs.writeFileSync(path.join(fresh, "tools", "ContentBuilder", "readme.txt"), "new file");
  const zip = path.join(base, "steamworks_sdk_166.zip");
  writeZip(zip, fresh, "sdk");

  const core = newCore();
  await assert.rejects(core.installSdkZip(zip), { code: "NO_SDK" });
  core.saveSettings({ steamcmdPath: cmd });
  const r = await core.installSdkZip(zip);
  assert.equal(r.version, "1.66");
  assert.equal(r.info.version, "1.66");
  assert.equal(fs.readFileSync(path.join(root, "public", "steam", "steam_api.h"), "utf8"), "// 1.66");
  assert.notEqual(fs.readFileSync(cmd, "utf8"), "old bootstrap");   // existing steamcmd kept
  assert.equal(fs.readFileSync(cfg, "utf8"), "login data");         // login kept
  assert.equal(fs.readFileSync(path.join(root, "tools", "ContentBuilder", "readme.txt"), "utf8"), "new file");
  assert.ok(r.kept >= 1 && r.copied >= 2);
  await assert.rejects(core.installSdkZip(path.join(base, "missing.zip")), { code: "INVALID_ARGS" });

  const evil = path.join(base, "evil");
  fs.mkdirSync(evil);
  fs.writeFileSync(path.join(evil, "x.txt"), "x");
  const evilZip = path.join(base, "evil.zip");
  writeZip(evilZip, evil, "..");
  await assert.rejects(sdk.expand(evilZip, path.join(base, "out")), /unsafe file path/);
  assert.ok(!fs.existsSync(path.join(base, "x.txt")));
});

test("forgetLogin: moves config/config.vdf aside (never deletes), keeps earlier backups", () => {
  const base = tmp("sc-forget-");
  const cmd = fakeSdk(path.join(base, "sdk"), "1.65", process.platform === "win32" ? "steamcmd.exe" : "steamcmd.sh");
  const core = newCore();
  core.saveSettings({ steamcmdPath: cmd });
  const cfgDir = path.join(path.dirname(cmd), "config");
  fs.mkdirSync(cfgDir, { recursive: true });
  assert.deepEqual(core.forgetLogin(), { forgotten: false, backup: "" });
  fs.writeFileSync(path.join(cfgDir, "config.vdf"), "ConnectCache");
  fs.writeFileSync(path.join(cfgDir, "config.vdf.bak"), "older");
  const r = core.forgetLogin();
  assert.equal(r.forgotten, true);
  assert.equal(fs.existsSync(path.join(cfgDir, "config.vdf")), false);
  assert.equal(fs.readFileSync(r.backup, "utf8"), "ConnectCache");
  assert.equal(fs.readFileSync(path.join(cfgDir, "config.vdf.bak"), "utf8"), "older");
  fs.writeFileSync(path.join(cfgDir, "config.vdf"), "again");
  const r2 = core.forgetLogin();
  assert.notEqual(r2.backup, r.backup);
  assert.equal(fs.readFileSync(r2.backup, "utf8"), "again");
});
