"use strict";
// Who may call which export.
//
//  - "public"    : anyone (public Steam data, apiVersion).
//  - "dependent" : modules whose manifest declares `"requires": { "steam-core": "..." }`, and Steam
//                  Core itself. Until Vice reports `requires` in vice.modules.list() at all, calls
//                  are allowed with a warning (logged once per caller).
//  - "tools"     : Agent Tools (it runs `tool:<name>` exports for AI agents) and Steam Core itself.

const { fail } = require("./errors");

/** Does a vice.modules.list() entry require `id`? Accepts { id: range } or [id | { id }]. */
function requiresModule(entry, id) {
  const r = entry && entry.requires;
  if (!r) return false;
  if (Array.isArray(r)) return r.some((x) => (typeof x === "string" ? x : x && x.id) === id);
  if (typeof r === "object") return Object.prototype.hasOwnProperty.call(r, id);
  return typeof r === "string" && r === id;
}

/** true when this Vice puts a `requires` field on module list entries. */
function viceReportsRequires(list) {
  return list.some((m) => m && Object.prototype.hasOwnProperty.call(m, "requires"));
}

class Access {
  /**
   * @param {object} opts
   * @param {string} opts.selfId
   * @param {() => Array<object>} opts.list   vice.modules.list
   * @param {(...a:any[]) => void} [opts.log]
   * @param {boolean} [opts.requiresSupported]  force the answer (otherwise detected from the list)
   */
  constructor(opts) {
    this.selfId = opts.selfId;
    this.list = opts.list;
    this.log = opts.log || (() => {});
    this.requiresSupported = opts.requiresSupported;
    this.warned = new Set();
  }

  check(level, from, exportName) {
    if (level === "public" || from === this.selfId) return;
    if (level === "tools") {
      if (from === "agent-tools") return;
      throw fail("FORBIDDEN", `${exportName} is only for Agent Tools.`);
    }
    let list = [];
    try { list = this.list() || []; } catch { list = []; }
    const entry = list.find((m) => m && m.id === from);
    if (entry && requiresModule(entry, this.selfId)) return;
    const supported = this.requiresSupported ?? viceReportsRequires(list);
    if (!supported) {
      if (!this.warned.has(from)) {
        this.warned.add(from);
        this.log(`warning: "${from}" called ${exportName}; this Vice does not report module "requires" yet, so the call is allowed. Modules using Steam Core's keys must declare "requires": { "${this.selfId}": "^0.1.0" }.`);
      }
      return;
    }
    throw fail("FORBIDDEN", `${exportName} needs the Steamworks keys: only modules whose vice-module.json has "requires": { "${this.selfId}": "..." } may call it ("${from}" does not).`);
  }
}

module.exports = { Access, requiresModule, viceReportsRequires };
