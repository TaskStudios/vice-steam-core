"use strict";
// Calendar dates as "YYYY-MM-DD" strings (no time zone math beyond UTC "today").

const { fail } = require("./errors");

const DAY_MS = 86400000;

/** Accepts YYYY-MM-DD, YYYY/MM/DD or YYYYMMDD; returns YYYY-MM-DD or throws INVALID_ARGS. */
function normDate(v, what = "date") {
  const m = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})$/.exec(String(v == null ? "" : v).trim());
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  throw fail("INVALID_ARGS", `${what} must be a date like 2026-11-30 (got ${JSON.stringify(v)}).`);
}

const toUtc = (d) => Date.parse(d + "T00:00:00Z");
const fromUtc = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d, n) => fromUtc(toUtc(d) + n * DAY_MS);
const utcToday = (now = new Date()) => now.toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((toUtc(b) - toUtc(a)) / DAY_MS);

module.exports = { normDate, addDays, utcToday, daysBetween, DAY_MS };
