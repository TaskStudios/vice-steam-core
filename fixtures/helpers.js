"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const FAKE = path.join(__dirname, "fake-steamcmd.js");
const made = [];
const tmp = (p = "sc-") => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
process.on("exit", () => { for (const d of made) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* in use */ } });

// Reversible stand-in for DPAPI; ciphertext never contains the plaintext.
const fakeSecrets = {
  available: () => true,
  encrypt: (t) => Buffer.from("enc:" + Buffer.from(t).toString("hex").split("").reverse().join("")).toString("base64"),
  decrypt: (b) => Buffer.from(Buffer.from(b, "base64").toString().slice(4).split("").reverse().join(""), "hex").toString(),
};

// An SDK folder: <root>/Readme.txt, <root>/tools/ContentBuilder/builder/steamcmd.js (fake)
function fakeSdk(root, version, exe = "steamcmd.js") {
  const builder = path.join(root, "tools", "ContentBuilder", "builder");
  fs.mkdirSync(path.join(builder, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "public", "steam"), { recursive: true });
  fs.writeFileSync(path.join(root, "Readme.txt"), `Welcome to the Steamworks SDK.\n\n----\nv${version} 23th July 2026\n----\n`);
  fs.writeFileSync(path.join(root, "public", "steam", "steam_api.h"), "// " + version);
  fs.copyFileSync(FAKE, path.join(builder, exe));
  return path.join(builder, exe);
}

/**
 * Local HTTP server. routes: { "/path/": (query, req) => ({ status?, body?, headers? }) }.
 * Every request is recorded in server.requests as { path, query }.
 */
async function fakeServer(routes) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const query = Object.fromEntries(u.searchParams);
    requests.push({ path: u.pathname, query });
    const route = routes[u.pathname];
    const r = route ? route(query, req, requests) : { status: 404, body: "<html>Not Found</html>" };
    res.writeHead(r.status || 200, { "Content-Type": "application/json", ...(r.headers || {}) });
    res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
}

module.exports = { FAKE, tmp, fakeSecrets, fakeSdk, fakeServer };
