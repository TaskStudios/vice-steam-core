"use strict";
// Errors with a stable `code`. Vice forwards a string `code` to the calling module
// (vice.modules.call rejects with the same message and code).

class SteamCoreError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = "SteamCoreError";
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

const fail = (code, message, extra) => new SteamCoreError(code, message, extra);

module.exports = { SteamCoreError, fail };
