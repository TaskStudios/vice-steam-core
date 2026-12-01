"use strict";
// Steam Core settings tab. Talks to src/backend.js through window.vice.invoke('api', method, body).

const $ = (id) => document.getElementById(id);
let state = null;
const stats = new Map(); // appId -> { reviews, players } | "loading"

async function api(method, body) {
  const r = await window.vice.invoke("api", method, body || {});
  if (r && r.error) { const e = new Error(r.error); e.code = r.code; throw e; }
  return r ? r.data : undefined;
}

let toastTimer = null;
function toast(text, bad) {
  const t = $("toast");
  t.textContent = text;
  t.className = "toast show" + (bad ? " bad" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = "toast" + (bad ? " bad" : ""); }, bad ? 6000 : 3000);
}

// Runs an action with a spinner on its button; shows errors as a toast.
async function busy(btn, fn) {
  if (btn) { btn.disabled = true; btn.classList.add("busy"); }
  try { return await fn(); }
  catch (err) { toast(err.message, true); return undefined; }
  finally { if (btn) { btn.disabled = false; btn.classList.remove("busy"); } }
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
}

function render(s) {
  state = s;
  // chips
  const chips = $("chips");
  chips.replaceChildren(
    el("span", { class: "chip " + (s.steamcmdFound ? "ok" : "warn") }, s.steamcmdFound ? "steamcmd ✓" : "steamcmd missing"),
    el("span", { class: "chip " + (s.hasFinancialKey ? "ok" : "warn") }, s.hasFinancialKey ? "Financial key ✓" : "No financial key"),
    el("span", { class: "chip " + (s.games.length ? "ok" : "warn") }, `${s.games.length} game${s.games.length === 1 ? "" : "s"}`),
  );

  // account
  if (document.activeElement !== $("username")) $("username").value = s.username || "";

  // steamcmd
  $("steamcmdPath").textContent = s.steamcmdPath || "Not found";
  const mode = $("steamcmdMode");
  if (!s.steamcmdFound) { mode.textContent = "not found"; mode.className = "tag bad"; }
  else if (s.configuredSteamcmdPath) { mode.textContent = "set by you"; mode.className = "tag"; }
  else { mode.textContent = "auto-detected"; mode.className = "tag ok"; }

  // sdk
  const i = s.sdkInfo || {};
  $("sdkVersion").textContent = i.version ? `v${i.version}${i.date ? " · " + i.date : ""}` : (i.root ? "unknown" : "No SDK found around steamcmd");
  $("sdkRoot").textContent = i.root || "—";
  $("steamcmdBuild").textContent = i.steamcmd ? `${i.steamcmd.build} (seen ${i.steamcmd.seenAt})` : "unknown (run Update steamcmd)";
  $("sdkUpdate").disabled = !s.steamcmdFound || !!i.busy;
  $("sdkZip").disabled = !i.root || !!i.busy;
  if (i.busy) $(i.busy === "zip" ? "sdkZip" : "sdkUpdate").classList.add("busy");

  // keys
  for (const box of document.querySelectorAll(".key")) {
    const k = s.keys[box.dataset.kind];
    const tag = box.querySelector("[data-status]");
    if (k.set && k.readable === false) { tag.textContent = "cannot decrypt — save it again"; tag.className = "tag bad"; }
    else if (k.set) { tag.textContent = `saved ••••${k.last4}`; tag.className = "tag ok"; }
    else { tag.textContent = "not set"; tag.className = "tag"; }
    box.querySelector("[data-test]").disabled = !k.set;
    box.querySelector("[data-clear]").disabled = !k.set;
    box.querySelector("[data-save]").disabled = !s.encryption;
  }
  $("importApps").disabled = !s.hasPublisherKey;
  $("importApps").title = s.hasPublisherKey ? "Add the games of your publisher key" : "Needs the publisher Web API key";

  renderGames();

  // more
  const at = s.agentTools || {};
  $("aiTools").textContent = !at.available ? "Install Agent Tools to give Claude Code / Codex Steam tools (games, wishlists, reviews, players)."
    : at.registered ? "Registered with Agent Tools: steam-core_games, steam-core_wishlist_summary, steam-core_reviews, steam-core_players"
      : "Agent Tools is installed; registering…";
  $("dataDir").textContent = s.dataDir;
}

function renderGames() {
  const list = state.gamesFull || [];
  $("gamesEmpty").style.display = list.length ? "none" : "";
  $("games").replaceChildren(...list.map((g) => {
    const st = stats.get(g.appId);
    const meta = el("div", { class: "meta" }, el("span", {}, "App " + g.appId));
    if (st && st !== "loading") {
      if (st.players != null) meta.append(el("span", {}, `${st.players.toLocaleString()} playing`));
      if (st.reviews && st.reviews.totalReviews) meta.append(el("span", { title: st.reviews.reviewScoreDesc }, `${st.reviews.positivePercent}% of ${st.reviews.totalReviews.toLocaleString()} reviews`));
    }
    const img = el("img", { src: g.headerImage, alt: "", loading: "lazy" });
    img.addEventListener("error", () => { img.style.visibility = "hidden"; });
    return el("div", { class: "game" },
      img,
      el("div", { class: "body" }, el("div", { class: "name", title: g.name }, g.name), meta),
      el("div", { class: "foot" },
        el("a", { onclick: (e) => { e.preventDefault(); api("openExternal", { url: `https://store.steampowered.com/app/${g.appId}/` }); } }, "Store page"),
        el("button", { class: "danger", onclick: (e) => busy(e.currentTarget, async () => { render(await api("removeGame", { appId: g.appId })); }) }, "Remove")));
  }));
  for (const g of list) {
    if (stats.has(g.appId)) continue;
    stats.set(g.appId, "loading");
    api("gameStats", { appId: g.appId }).then((r) => { stats.set(g.appId, r); renderGames(); }).catch(() => stats.set(g.appId, { reviews: null, players: null }));
  }
}

// ---- events ------------------------------------------------------------------
async function saveUsername() {
  const v = $("username").value.trim();
  if (state && v === (state.username || "")) return;
  try { render(await api("saveSettings", { username: v })); toast(v ? "Username saved." : "Username cleared."); }
  catch (err) { toast(err.message, true); }
}
$("username").addEventListener("blur", saveUsername);
$("username").addEventListener("keydown", (e) => { if (e.key === "Enter") e.currentTarget.blur(); });

$("login").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  await saveUsername();
  await api("login");
  toast("Steam login opened in a Vice terminal. Type your password and Steam Guard code there.");
}));
$("forgetLogin").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  await saveUsername();
  const r = await api("forgetLogin");
  toast(r.forgotten
    ? "Saved login moved to " + r.backup.split(/[\\/]/).pop() + ". Type your password and Steam Guard code in the Steam login terminal."
    : "There was no saved login. Type your password and Steam Guard code in the Steam login terminal.");
}));
$("browse").addEventListener("click", (e) => busy(e.currentTarget, async () => render(await api("browseSteamcmd"))));
$("autodetect").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const s = await api("autodetect");
  render(s);
  toast(s.steamcmdFound ? "steamcmd found: " + s.steamcmdPath : "steamcmd was not found automatically. Use Browse…", !s.steamcmdFound);
}));
$("sdkUpdate").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const r = await api("sdkUpdate");
  render(r.state);
  toast(r.result.changed ? `steamcmd updated to build ${r.result.build}.` : `steamcmd is up to date${r.result.build ? " (build " + r.result.build + ")" : ""}.`);
}));
$("sdkZip").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const r = await api("sdkInstallZip");
  if (r.canceled) return;
  render(r.state);
  toast(`Steamworks SDK v${r.result.version} installed (${r.result.copied} files copied, ${r.result.kept} kept).`);
}));
$("sdkDownload").addEventListener("click", (e) => { e.preventDefault(); api("openExternal", { url: (state && state.sdkInfo.downloadPage) || "https://partner.steamgames.com/downloads/list" }); });

for (const a of document.querySelectorAll("[data-link]")) {
  a.addEventListener("click", (e) => { e.preventDefault(); api("openExternal", { url: a.dataset.link }); });
}

for (const box of document.querySelectorAll(".key")) {
  const kind = box.dataset.kind;
  const input = box.querySelector("[data-input]");
  const result = box.querySelector("[data-result]");
  const show = (text, cls) => { result.textContent = text; result.className = "result " + (cls || ""); };
  const save = (btn) => busy(btn, async () => {
    if (!input.value.trim()) { show("Paste the key first.", "bad"); return; }
    render(await api("setKey", { kind, value: input.value }));
    input.value = "";
    show("Saved (encrypted).", "ok");
  });
  box.querySelector("[data-save]").addEventListener("click", (e) => save(e.currentTarget));
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(box.querySelector("[data-save]")); });
  box.querySelector("[data-clear]").addEventListener("click", (e) => busy(e.currentTarget, async () => {
    render(await api("clearKey", { kind }));
    show("Removed.");
  }));
  box.querySelector("[data-test]").addEventListener("click", async (e) => {
    show("Testing…");
    const btn = e.currentTarget;
    btn.disabled = true; btn.classList.add("busy");
    try {
      const r = await api("testKey", { kind });
      show(kind === "financial" ? `Works: Steam reported ${r.dates} date(s) with sales data.` : `Works: the key sees ${r.apps} app(s).`, "ok");
    } catch (err) {
      show(`${err.code ? err.code + ": " : ""}${err.message}`, "bad");
    } finally { btn.disabled = false; btn.classList.remove("busy"); }
  });
}

function parseAppId(text) {
  const t = text.trim();
  const m = /\/app\/(\d+)/.exec(t) || /^(\d+)$/.exec(t);
  return m ? +m[1] : null;
}
$("addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const appId = parseAppId($("appId").value);
  if (!appId) { toast("Enter a numeric App ID or a store.steampowered.com/app/… link.", true); return; }
  busy(e.submitter || $("addForm").querySelector("button"), async () => {
    const r = await api("addGame", { appId });
    $("appId").value = "";
    render(r.state);
    toast(r.game.storeError ? `Added App ${appId} (no public store page, so no name: it is shown as "${r.game.name}").` : `Added ${r.game.name}.`);
  });
});
$("importApps").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const r = await api("importPartnerApps");
  render(r.state);
  toast(`${r.added} game(s) added (${r.total} app(s) on the key).`);
}));
$("clearCache").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  await api("clearCache");
  toast("Cached wishlist reports cleared.");
}));
$("dataDir").addEventListener("click", (e) => { e.preventDefault(); api("openDataDir"); });

window.vice.on("state", (s) => render(s));
api("state").then(render).catch((err) => toast(err.message, true));
