"use strict";
// Finding steamcmd (configured path, or a Steamworks SDK near well-known folders).
// Ported from Buhar's runner.findSteamcmd, plus a shallow scan of common folders.

const fs = require("fs");
const os = require("os");
const path = require("path");

const IS_WINDOWS = process.platform === "win32";
const USERNAME = /^[A-Za-z0-9_.@-]{1,64}$/;

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// steamcmd inside an SDK: <sdk>/tools/ContentBuilder/<builder>/steamcmd(.exe|.sh)
const BUILDER_REL = IS_WINDOWS ? path.join("builder", "steamcmd.exe")
  : process.platform === "darwin" ? path.join("builder_osx", "steamcmd.sh") : path.join("builder_linux", "steamcmd.sh");
const SDK_NAME = /steamworks|sdk|steamcmd/i;

function inSdk(dir) {
  for (const prefix of ["", "sdk"]) {
    const p = path.join(dir, prefix, "tools", "ContentBuilder", BUILDER_REL);
    if (isFile(p)) return p;
  }
  // A standalone steamcmd folder (e.g. C:\steamcmd\steamcmd.exe).
  const standalone = path.join(dir, IS_WINDOWS ? "steamcmd.exe" : "steamcmd.sh");
  return isFile(standalone) && /steamcmd/i.test(path.basename(dir)) ? standalone : "";
}

// Folders that commonly hold an unpacked Steamworks SDK.
function defaultHintDirs() {
  const home = os.homedir();
  const dirs = [path.join(home, "Desktop"), path.join(home, "Documents"), path.join(home, "Downloads"), home];
  if (process.env.OneDrive) dirs.unshift(path.join(process.env.OneDrive, "Desktop"), path.join(process.env.OneDrive, "Documents"));
  if (IS_WINDOWS) dirs.push(path.join((process.env.SystemDrive || "C:") + path.sep));
  return [...new Set(dirs)];
}

/**
 * Returns the absolute path of steamcmd or "".
 *  1. env STEAM_CORE_STEAMCMD, then the configured path (if the file exists)
 *  2. each hint dir and up to 3 parents: <dir>/[sdk/]tools/ContentBuilder/builder/steamcmd.exe
 *  3. scanDirs: their direct children whose name looks like an SDK ("steamworks_sdk_163", "sdk", "steamcmd")
 */
function findSteamcmd(configured, hintDirs = [], scanDirs = []) {
  for (const c of [process.env.STEAM_CORE_STEAMCMD, configured]) if (c && isFile(c)) return path.resolve(c);
  for (const start of hintDirs.filter(Boolean)) {
    let here = path.resolve(start);
    for (let i = 0; i < 4; i++) {
      const p = inSdk(here);
      if (p) return p;
      const up = path.dirname(here);
      if (up === here) break;
      here = up;
    }
  }
  for (const base of scanDirs.filter(Boolean)) {
    let entries;
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory() || !SDK_NAME.test(ent.name)) continue;
      const p = inSdk(path.join(base, ent.name));
      if (p) return p;
    }
  }
  return "";
}

const validUsername = (u) => USERNAME.test(String(u || ""));

module.exports = { IS_WINDOWS, USERNAME, findSteamcmd, defaultHintDirs, validUsername, isFile, isDir };
