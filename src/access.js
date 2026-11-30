"use strict";
// Who may call which export.
//
//  - "public"    : anyone (public Steam data, apiVersion).
//  - "dependent" : modules whose manifest declares `"requires": { "steam-core": "..." }`, and Steam
//                  Core itself. Vice reports this as `requires: string[]` (module ids) on every
//                  vice.modules.list() entry; a missing field means "not a dependent".
//  - "tools"     : Agent Tools (it runs `tool:<name>` exports for AI agents) and Steam Core itself.

const { fail } = require("./errors");

/** Does a vice.modules.list() entry require `id`? (`requires` is an array of module ids.) */
function requiresModule(entry, id) {
  const r = entry && entry.requires;
  return Array.isArray(r) && r.includes(id);
}

class Access {
  /**
   * @param {object} opts
   * @param {string} opts.selfId
   * @param {() => Array<object>} opts.list   vice.modules.list
   */
  constructor(opts) {
    this.selfId = opts.selfId;
    this.list = opts.list;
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
    throw fail("FORBIDDEN", `${exportName} needs the user's Steam settings or keys: only modules whose vice-module.json has "requires": { "${this.selfId}": "^0.1.0" } may call it ("${from}" does not).`);
  }
}

module.exports = { Access, requiresModule };
