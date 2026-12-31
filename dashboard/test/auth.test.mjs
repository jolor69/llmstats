import test from "node:test";
import assert from "node:assert/strict";
import { createSessionCookie, readSession, verifyGoogleIdToken } from "../server/auth.ts";
import { demoResponse } from "../server/demo.ts";

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const google = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const stranger = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", google.publicKey)), kid: "k1" };
globalThis.fetch = async () => Response.json({ keys: [jwk] });

const now = Date.now();
const claims = { iss: "https://accounts.google.com", aud: "client", exp: now / 1000 + 600, email: "Owner@example.com", email_verified: true };
async function token(change = {}, header = { alg: "RS256", kid: "k1" }, key = google.privateKey) {
  const body = `${b64(header)}.${b64({ ...claims, ...change })}`;
  return `${body}.${Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, Buffer.from(body))).toString("base64url")}`;
}

test("accepts a genuine Google token", async () => {
  assert.equal(await verifyGoogleIdToken(await token(), "client", now), "owner@example.com");
});

test("rejects tokens that aren't a valid sign-in for this site", async () => {
  const bad = {
    "another site's token": await token({ aud: "other" }),
    "wrong issuer": await token({ iss: "https://evil.example" }),
    expired: await token({ exp: now / 1000 - 600 }),
    "no expiry": await token({ exp: undefined }),
    "unverified email": await token({ email_verified: false }),
    "signed by someone else": await token({}, undefined, stranger.privateKey),
    "unknown key id": await token({}, { alg: "RS256", kid: "k2" }),
    "alg none": `${b64({ alg: "none", kid: "k1" })}.${b64(claims)}.`,
    "edited claims": (await token()).split(".").map((p, i) => (i === 1 ? b64({ ...claims, email: "x@example.com" }) : p)).join("."),
    garbage: "abc",
  };
  for (const [name, value] of Object.entries(bad)) assert.equal(await verifyGoogleIdToken(value, "client", now), null, name);
});

const env = { SESSION_SECRET: "s".repeat(40), ADMIN_EMAIL: "owner@example.com" };
const request = (cookie) => new Request("https://site.example/", { headers: { Cookie: cookie } });
const cookieFor = async (email, e = env, at = now) => (await createSessionCookie(email, e, at)).split(";")[0];

test("only the admin email gets the admin role", async () => {
  assert.equal((await readSession(request(await cookieFor("owner@example.com")), env)).role, "admin");
  for (const email of ["visitor@example.com", "owner@example.com.evil.example", "xowner@example.com", ""]) {
    assert.equal((await readSession(request(await cookieFor(email)), env)).role, "demo", email);
  }
});

test("rejects forged, edited and expired sessions, and fails closed without config", async () => {
  const good = await cookieFor("visitor@example.com");
  const mac = good.split(".")[1];
  const forged = b64({ email: "owner@example.com", exp: now / 1000 + 999 });
  assert.equal(await readSession(request(`__Host-session=${forged}.${mac}`), env), null);
  assert.equal(await readSession(request(`__Host-session=${forged}.`), env), null);
  assert.equal(await readSession(request(`${good}.x`), env), null);
  assert.equal(await readSession(request(""), env), null);
  assert.equal(await readSession(request(await cookieFor("owner@example.com", env, now - 8 * 86400_000)), env), null);
  assert.equal(await readSession(request(await cookieFor("owner@example.com", { ...env, SESSION_SECRET: "t".repeat(40) })), env), null);
  assert.equal(await createSessionCookie("owner@example.com", {}), null);
  assert.equal(await readSession(request(good), {}), null);
  assert.equal((await readSession(request(await cookieFor("owner@example.com")), { SESSION_SECRET: env.SESSION_SECRET })).role, "demo");
});

test("demo numbers agree with each other on any day", () => {
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  for (let d = 0; d < 400; d += 7) {
    const at = now + d * 86400_000 + d * 1234567;
    const get = (path, q = "") => demoResponse(`/api/${path}`, new URLSearchParams(q), at);
    const [account, apps, daily, activity, models] = [get("account"), get("apps"), get("daily"), get("activity"), get("key-models")];
    assert.equal(daily.dates.length, 31);
    for (const a of account.accounts) {
      const keys = apps.apps.filter((k) => k.account === a.name);
      const day = daily.accounts.find((x) => x.name === a.name);
      assert.ok(Math.abs(sum(keys.map((k) => k.usage)) - a.total_usage) < 0.01, "key totals");
      assert.ok(keys.every((k) => k.limit == null || k.usage <= k.limit), "within limits");
      assert.ok(day.balance.every((b) => b > 0), `balance stays positive: ${a.name} day ${d} ${Math.min(...day.balance)}`);
      const byModel = sum(activity.accounts.find((x) => x.name === a.name).rows.map((r) => r.usage));
      const byKey = sum(models.keys.filter((k) => k.account === a.name).flatMap((k) => k.rows.map((r) => r.usage)));
      assert.ok(Math.abs(byModel - sum(day.spend.slice(0, -1))) < 0.01 && Math.abs(byModel - byKey) < 0.01, "model totals");
    }
  }
  assert.equal(demoResponse("/api/apps/nope/models", new URLSearchParams()), null);
  assert.equal(demoResponse("/api/anything", new URLSearchParams()), null);
});
