// Google sign-in for the admin; nobody else can sign in. The browser gets a Google ID token, /auth/login verifies it and
// swaps it for a signed, HttpOnly session cookie. Everything here fails closed: missing config or a bad
// signature means "not signed in", and only ADMIN_EMAIL ever gets a session.

export interface AuthEnv {
  GOOGLE_CLIENT_ID?: string; // OAuth web client ID (public)
  ADMIN_EMAIL?: string; // the one Google account that can sign in
  SESSION_SECRET?: string; // random, 32+ characters
}

const COOKIE = "__Host-session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const CLOCK_SKEW_SECONDS = 60;
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function fromBase64Url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}
function decodeJson(part: string): any {
  return JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
}

/** Returns the verified email address, or null when the token isn't a valid Google sign-in for this site. */
export async function verifyGoogleIdToken(token: string, clientId: string, now = Date.now()): Promise<string | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = decodeJson(parts[0]);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

    const res = await fetch(JWKS_URL);
    if (!res.ok) throw new Error(`Google keys request failed: ${res.status}`);
    const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;

    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const signed = encoder.encode(`${parts[0]}.${parts[1]}`);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64Url(parts[2]), signed))) return null;

    const claims = decodeJson(parts[1]);
    const seconds = now / 1000;
    if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") return null;
    if (claims.aud !== clientId) return null;
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS < seconds) return null;
    if (claims.email_verified !== true || typeof claims.email !== "string") return null;
    return claims.email.toLowerCase();
  } catch (err) {
    console.error("Google token check failed:", err);
    return null;
  }
}

async function sessionKey(env: AuthEnv): Promise<CryptoKey | null> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return null;
  return crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function createSessionCookie(email: string, env: AuthEnv, now = Date.now()): Promise<string | null> {
  const key = await sessionKey(env);
  if (!key) return null;
  const body = toBase64Url(encoder.encode(JSON.stringify({ email, exp: Math.floor(now / 1000) + SESSION_SECONDS })));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `${COOKIE}=${body}.${toBase64Url(mac)}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export const clearSessionCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export function isAdminEmail(email: string, env: AuthEnv): boolean {
  return !!env.ADMIN_EMAIL && email === env.ADMIN_EMAIL.trim().toLowerCase();
}

/** The admin's email when the request carries their session, else null. Checked against ADMIN_EMAIL every time. */
export async function readAdmin(req: Request, env: AuthEnv, now = Date.now()): Promise<string | null> {
  try {
    const raw = (req.headers.get("Cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const key = await sessionKey(env);
    if (!raw || !key) return null;
    const [body, mac, extra] = raw.split(".");
    if (!body || !mac || extra !== undefined) return null;
    if (!(await crypto.subtle.verify("HMAC", key, fromBase64Url(mac), encoder.encode(body)))) return null;
    const { email, exp } = decodeJson(body);
    if (typeof email !== "string" || typeof exp !== "number" || exp * 1000 < now) return null;
    return isAdminEmail(email, env) ? email : null;
  } catch {
    return null;
  }
}

/** Blocks other sites from posting to the auth endpoints. */
export function isSameOrigin(req: Request): boolean {
  return req.headers.get("Origin") === new URL(req.url).origin;
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store", ...headers },
  });
}
