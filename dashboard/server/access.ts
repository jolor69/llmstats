// The window in which visitors may see the demo. The end time lives in D1, behind Worker B.
// Closed unless a valid end time in the future can be read, so any failure keeps visitors out.

export interface AccessEnv {
  API_BASE_URL: string; // e.g. https://llmstats-api.<subdomain>.workers.dev
  API_SHARED_SECRET: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 365;

function call(env: AccessEnv, init: { method?: string; body?: string } = {}): Promise<Response> {
  return fetch(`${env.API_BASE_URL}/api/demo-access`, {
    ...init,
    headers: { "X-API-Key": env.API_SHARED_SECRET, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8000),
  });
}

/** The end time in ms, or null when none is set. Throws when it can't be read. */
export async function readOpenUntil(env: AccessEnv): Promise<number | null> {
  const res = await call(env);
  if (!res.ok) throw new Error(`demo access read failed: ${res.status}`);
  const { open_until } = (await res.json()) as { open_until?: unknown };
  if (open_until === null) return null;
  const time = typeof open_until === "string" ? Date.parse(open_until) : NaN;
  if (Number.isNaN(time)) throw new Error("demo access has no valid end time");
  return time;
}

export async function writeOpenUntil(env: AccessEnv, until: number | null): Promise<void> {
  const res = await call(env, { method: "PUT", body: JSON.stringify({ open_until: until === null ? null : new Date(until).toISOString() }) });
  if (!res.ok) throw new Error(`demo access write failed: ${res.status}`);
}

export async function isDemoOpen(env: AccessEnv, now = Date.now()): Promise<boolean> {
  try {
    const until = await readOpenUntil(env);
    return until !== null && until > now;
  } catch (err) {
    console.error(err);
    return false;
  }
}

/**
 * Works out the new end time from the admin's request: {close: true}, {addDays: n} or {until: ISO date}.
 * Days count from now when closed, and from the current end when open. Undefined means a bad request.
 */
export function nextOpenUntil(body: unknown, current: number | null, now = Date.now()): number | null | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { close, addDays, until } = body as Record<string, unknown>;
  if ([close, addDays, until].filter((v) => v !== undefined).length !== 1) return undefined;
  if (close !== undefined) return close === true ? null : undefined;
  let end = NaN;
  if (typeof addDays === "number" && Number.isInteger(addDays) && addDays > 0) end = Math.max(now, current ?? now) + addDays * DAY_MS;
  // Require an explicit time zone, or the server would read it as UTC.
  if (typeof until === "string" && /(Z|[+-]\d\d:\d\d)$/.test(until)) end = Date.parse(until);
  return end > now && end <= now + MAX_DAYS * DAY_MS ? end : undefined;
}
