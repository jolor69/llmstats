import test from "node:test";
import assert from "node:assert/strict";
import { isDemoOpen, nextOpenUntil } from "../server/access.ts";

const now = Date.parse("2026-12-31T04:00:00Z");
const DAY = 86400_000;
const env = { API_BASE_URL: "http://worker", API_SHARED_SECRET: "x" };
const iso = (t) => new Date(t).toISOString();

test("days count from now when closed or expired, and from the current end when open", () => {
  assert.equal(nextOpenUntil({ addDays: 1 }, null, now), now + DAY);
  assert.equal(nextOpenUntil({ addDays: 7 }, now - 5 * DAY, now), now + 7 * DAY);
  assert.equal(nextOpenUntil({ addDays: 2 }, now + DAY, now), now + 3 * DAY);
  assert.equal(nextOpenUntil({ close: true }, now + DAY, now), null);
  assert.equal(nextOpenUntil({ until: "2027-01-07T15:00:00+08:00" }, null, now), Date.parse("2027-01-07T07:00:00Z"));
});

test("rejects anything else", () => {
  const bad = [null, {}, "x", { addDays: 0 }, { addDays: -1 }, { addDays: 1.5 }, { addDays: "1" }, { addDays: 366 }, { addDays: Infinity },
    { close: false }, { until: iso(now) }, { until: iso(now - DAY) }, { until: iso(now + 400 * DAY) }, { until: "soon" }, { until: null },
    { until: "2027-01-07T15:00:00" }, { close: true, addDays: 1 }];
  for (const body of bad) assert.equal(nextOpenUntil(body, null, now), undefined, JSON.stringify(body));
});

test("the demo is open only while a valid end time is in the future", async () => {
  const check = (reply) => ((globalThis.fetch = async () => reply()), isDemoOpen(env, now));
  const log = console.error;
  console.error = () => {};
  assert.equal(await check(() => Response.json({ open_until: iso(now + 1) })), true);
  assert.equal(await check(() => Response.json({ open_until: iso(now) })), false);
  assert.equal(await check(() => Response.json({ open_until: null })), false);
  assert.equal(await check(() => Response.json({ open_until: "whenever" })), false);
  assert.equal(await check(() => Response.json({})), false);
  assert.equal(await check(() => new Response("no", { status: 500 })), false);
  assert.equal(await check(() => { throw new Error("offline"); }), false);
  console.error = log;
});
