"use strict";
// Steamworks SDK and steamcmd version info, steamcmd self-update and installing an SDK zip.
// Ported from Buhar (TaskStudios).

const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const { fail } = require("./errors");

const SDK_PAGE = "https://partner.steamgames.com/downloads/list";

// SDK root: steamcmd usually lives at <sdk>/tools/ContentBuilder/builder/steamcmd.exe.
// Walk up to the first folder with the Steamworks SDK Readme.txt.
function sdkRoot(steamcmd) {
  if (!steamcmd) return "";
  let dir = path.dirname(steamcmd);
  for (let i = 0; i < 5; i++) {
    if (readSdkVersion(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return "";
}

// The first "v1.65 23th July 2026" line of Readme.txt.
function readSdkVersion(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, "Readme.txt"), "latin1"); } catch { return null; }
  if (!/Steamworks SDK/i.test(text)) return null;
  const m = /^v(\d+\.\d+)\s+(.*)$/m.exec(text);
  return m ? { version: m[1], date: m[2].trim() } : { version: "", date: "" };
}

// The last "Client version" line (and its time) of steamcmd's own console log.
function steamcmdVersion(steamcmd) {
  if (!steamcmd) return null;
  const log = path.join(path.dirname(steamcmd), "logs", "console_log.txt");
  let text;
  try {
    const size = fs.statSync(log).size;
    const fd = fs.openSync(log, "r");
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    text = buf.toString("utf8");
  } catch { return null; }
  let m, last = null;
  const re = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\] Client version: (\d+)/gm;
  while ((m = re.exec(text))) last = { build: m[2], seenAt: m[1] };
  return last;
}

function info(steamcmd) {
  const root = sdkRoot(steamcmd);
  const sdk = root ? readSdkVersion(root) : null;
  return {
    root,
    version: sdk ? sdk.version : "",
    date: sdk ? sdk.date : "",
    steamcmd: steamcmdVersion(steamcmd),
    downloadPage: SDK_PAGE,
  };
}

// steamcmd updates itself on every start; "+quit" makes it do only that.
function updateSteamcmd(steamcmd, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve) => {
    let out = "";
    let cmd = steamcmd, args = ["+quit"];
    if (cmd.endsWith(".js")) { args = [cmd, ...args]; cmd = process.execPath; } // tests (fake steamcmd)
    let proc;
    try { proc = spawn(cmd, args, { cwd: path.dirname(steamcmd), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (err) { return resolve({ ok: false, error: err.message }); }
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, timeoutMs);
    proc.stdout.on("data", (c) => { out += c; });
    proc.stderr.on("data", (c) => { out += c; });
    proc.on("error", (err) => { clearTimeout(timer); resolve({ ok: false, error: err.message }); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const m = /version (\d+)/i.exec(out);
      resolve({ ok: code === 0, code, build: m ? m[1] : "", error: code === 0 ? "" : `steamcmd exited with code ${code}.` });
    });
  });
}

// Extracts an SDK zip and copies it over the installed SDK folder.
// Existing files under tools/ContentBuilder are never touched: steamcmd's login data, the files
// it updated itself, build scripts and outputs live there.
async function installZip(zipPath, root) {
  if (!/\.zip$/i.test(zipPath) || !fs.existsSync(zipPath)) throw fail("INVALID_ARGS", "Choose a Steamworks SDK .zip file.");
  if (!root || !fs.existsSync(root)) throw fail("NO_SDK", "The installed Steamworks SDK folder was not found.");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "steam-core-sdk-"));
  try {
    await expand(zipPath, tmp);
    const src = findSdkDir(tmp);
    if (!src) throw fail("INVALID_ARGS", "This zip is not a Steamworks SDK (no Readme.txt found).");
    const ver = readSdkVersion(src);
    let copied = 0, kept = 0;
    const walk = (rel) => {
      for (const ent of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
        const r = path.join(rel, ent.name);
        if (ent.isDirectory()) { walk(r); continue; }
        const target = path.join(root, r);
        const protectedPath = /^tools[\\/]ContentBuilder[\\/]/i.test(r);
        if (protectedPath && fs.existsSync(target)) { kept++; continue; }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(src, r), target);
        copied++;
      }
    };
    walk("");
    return { version: ver ? ver.version : "", date: ver ? ver.date : "", copied, kept };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// In the zip the SDK is usually under "sdk/". Breadth-first search for the topmost folder with
// a Steamworks Readme.txt (so readmes in nested folders are not picked by mistake).
function findSdkDir(dir) {
  let level = [dir];
  for (let depth = 0; depth < 12 && level.length; depth++) {
    const next = [];
    for (const d of level) {
      if (readSdkVersion(d)) return d;
      try {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) if (ent.isDirectory()) next.push(path.join(d, ent.name));
      } catch { /* unreadable folder */ }
    }
    level = next;
  }
  return "";
}

// Unzips without PowerShell (Expand-Archive is restricted or behaves differently on some
// machines). Only "stored" and "deflate" entries; SDK zips use just these two.
async function expand(zipPath, dest) {
  const buf = await fs.promises.readFile(zipPath);
  // End of central directory record: search the signature backwards from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Could not open the zip: the file is damaged or not a zip.");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error("Could not open the zip: very large (zip64) archives are not supported.");
  const root = path.resolve(dest);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Could not open the zip: damaged central directory.");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen).replace(/\\/g, "/");
    p += 46 + nameLen + extraLen + commentLen;
    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error("Could not open the zip: unsafe file path: " + name);
    if (name.endsWith("/")) { fs.mkdirSync(target, { recursive: true }); continue; }
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error("Could not open the zip: damaged entry: " + name);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`Could not open the zip: unsupported compression (${method}): ${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}

module.exports = { expand, info, sdkRoot, readSdkVersion, steamcmdVersion, updateSteamcmd, installZip, findSdkDir, SDK_PAGE };
