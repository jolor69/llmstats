import { fetchActivity, fetchAllKeys } from "../../../shared/openrouter";
import { parseAccounts } from "../../../shared/accounts";

export interface Env {
  DB: D1Database;
  API_SHARED_SECRET: string;
  OPENROUTER_ACCOUNTS: string; // JSON: [{"name":"neuralstocks.dev","key":"sk-or-..."}]
}

interface LatestKeyRow {
  account_name: string;
  key_label: string;
  key_hash: string;
  usage: number;
  limit_value: number | null;
  disabled: number;
  fetched_at: string;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "X-API-Key, Content-Type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (req.headers.get("X-API-Key") !== env.API_SHARED_SECRET) {
      return json({ error: "unauthorized" }, 401);
    }

    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean); // e.g. ["api", "apps"]

    try {
      if (parts[0] !== "api") return json({ error: "not found" }, 404);

      if (parts.length === 2 && parts[1] === "apps") {
        return json(await getApps(env.DB));
      }

      if (parts.length === 4 && parts[1] === "apps" && parts[3] === "history") {
        const days = Number(url.searchParams.get("days") ?? "7");
        return json(await getKeyHistory(env.DB, decodeURIComponent(parts[2]), days));
      }

      if (parts.length === 4 && parts[1] === "apps" && parts[3] === "models") {
        const days = Number(url.searchParams.get("days") ?? "7");
        return json(await getKeyModels(env.DB, env.OPENROUTER_ACCOUNTS, decodeURIComponent(parts[2]), days));
      }

      if (parts.length === 2 && parts[1] === "account") {
        return json(await getAccounts(env.DB));
      }

      if (parts.length === 2 && parts[1] === "daily") {
        return json(await getDaily(env.DB, clampDays(url.searchParams.get("days"))));
      }

      if (parts.length === 2 && parts[1] === "activity") {
        const days = clampDays(url.searchParams.get("days"));
        return json(
          await cached(`activity:${days}`, () => getActivity(env.OPENROUTER_ACCOUNTS, days), (r) => r.accounts.every((a) => !a.error && !a.keys_error))
        );
      }

      if (parts.length === 2 && parts[1] === "key-models") {
        const days = clampDays(url.searchParams.get("days"));
        return json(
          await cached(`key-models:${days}`, () => getAllKeyModels(env.DB, env.OPENROUTER_ACCOUNTS, days), (r) => r.keys.every((k) => !k.error))
        );
      }

      if (parts.length === 2 && parts[1] === "demo-access") {
        if (req.method === "PUT") {
          const body = (await req.json().catch(() => null)) as { open_until?: unknown } | null;
          const until = body?.open_until;
          if (until !== null && (typeof until !== "string" || Number.isNaN(Date.parse(until)))) return json({ error: "bad open_until" }, 400);
          return json(await setDemoAccess(env.DB, until));
        }
        return json(await getDemoAccess(env.DB));
      }

      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: "internal error" }, 500);
    }
  },
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

/** When the dashboard's demo closes for visitors; null means it is closed. */
async function getDemoAccess(db: D1Database) {
  const row = await db.prepare("SELECT open_until FROM demo_access WHERE id = 1").first<{ open_until: string | null }>();
  return { open_until: row?.open_until ?? null };
}

async function setDemoAccess(db: D1Database, until: string | null) {
  const value = until === null ? null : new Date(until).toISOString();
  await db
    .prepare(
      `INSERT INTO demo_access (id, open_until, updated_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET open_until = excluded.open_until, updated_at = excluded.updated_at`
    )
    .bind(value, new Date().toISOString())
    .run();
  return { open_until: value };
}

async function getApps(db: D1Database) {
  // Latest snapshot per (account_name, key_hash), via a self-join on max(fetched_at).
  const latest = await db
    .prepare(
      `SELECT ks.account_name, ks.key_label, ks.key_hash, ks.usage, ks.limit_value, ks.disabled, ks.fetched_at
       FROM key_snapshots ks
       INNER JOIN (
         SELECT account_name, key_hash, MAX(fetched_at) AS max_fetched_at
         FROM key_snapshots
         GROUP BY account_name, key_hash
       ) latest ON ks.account_name = latest.account_name
                AND ks.key_hash = latest.key_hash
                AND ks.fetched_at = latest.max_fetched_at`
    )
    .all<LatestKeyRow>();

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const apps = await Promise.all(
    (latest.results ?? []).map(async (row) => {
      const prior = await db
        .prepare(
          `SELECT usage FROM key_snapshots
           WHERE account_name = ? AND key_hash = ? AND fetched_at <= ?
           ORDER BY fetched_at DESC LIMIT 1`
        )
        .bind(row.account_name, row.key_hash, cutoff)
        .first<{ usage: number }>();

      return {
        account: row.account_name,
        label: row.key_label,
        hash: row.key_hash,
        usage: row.usage,
        limit: row.limit_value,
        disabled: !!row.disabled,
        fetched_at: row.fetched_at,
        delta_24h: prior ? row.usage - prior.usage : null,
      };
    })
  );

  return { apps };
}

async function getKeyHistory(db: D1Database, hash: string, days: number) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const points = await db
    .prepare(
      `SELECT usage, fetched_at FROM key_snapshots
       WHERE key_hash = ? AND fetched_at >= ?
       ORDER BY fetched_at ASC`
    )
    .bind(hash, since)
    .all<{ usage: number; fetched_at: string }>();

  const labelRow = await db
    .prepare(`SELECT key_label, account_name FROM key_snapshots WHERE key_hash = ? ORDER BY fetched_at DESC LIMIT 1`)
    .bind(hash)
    .first<{ key_label: string; account_name: string }>();

  return {
    hash,
    label: labelRow?.key_label ?? null,
    account: labelRow?.account_name ?? null,
    days,
    points: points.results ?? [],
  };
}

// OpenRouter's /activity endpoint only ever returns the last 30 completed UTC
// days of per-model rows (each tagged with its own `date`), regardless of query
// params. We can filter that window down (e.g. to 7 days) but never extend it.
const MAX_ACTIVITY_DAYS = 30;

async function getKeyModels(db: D1Database, accountsSecret: string, hash: string, days: number) {
  const labelRow = await db
    .prepare(`SELECT key_label, account_name FROM key_snapshots WHERE key_hash = ? ORDER BY fetched_at DESC LIMIT 1`)
    .bind(hash)
    .first<{ key_label: string; account_name: string }>();

  if (!labelRow) return { hash, label: null, account: null, models: [], days: 0 };

  const accounts = parseAccounts(accountsSecret);
  const account = accounts.find((a) => a.name === labelRow.account_name);
  if (!account) return { hash, label: labelRow.key_label, account: labelRow.account_name, models: [], days: 0 };

  const items = await fetchActivity(account.managementKey, { apiKeyHash: hash });

  const effectiveDays = Math.min(days, MAX_ACTIVITY_DAYS);
  const cutoff = new Date(Date.now() - effectiveDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const windowed = items.filter((item) => item.date >= cutoff);

  const byModel = new Map<string, { usage: number; requests: number; prompt_tokens: number; completion_tokens: number }>();
  for (const item of windowed) {
    const acc = byModel.get(item.model) ?? { usage: 0, requests: 0, prompt_tokens: 0, completion_tokens: 0 };
    acc.usage += item.usage;
    acc.requests += item.requests;
    acc.prompt_tokens += item.prompt_tokens;
    acc.completion_tokens += item.completion_tokens;
    byModel.set(item.model, acc);
  }

  const models = [...byModel.entries()]
    .map(([model, s]) => ({ model, ...s }))
    .sort((a, b) => b.usage - a.usage);

  return { hash, label: labelRow.key_label, account: labelRow.account_name, models, days: effectiveDays };
}

async function getAccounts(db: D1Database) {
  const latestPerAccount = await db
    .prepare(
      `SELECT acs.account_name, acs.total_credits, acs.total_usage, acs.balance, acs.fetched_at
       FROM account_snapshots acs
       INNER JOIN (
         SELECT account_name, MAX(fetched_at) AS max_fetched_at
         FROM account_snapshots GROUP BY account_name
       ) latest ON acs.account_name = latest.account_name AND acs.fetched_at = latest.max_fetched_at`
    )
    .all<{ account_name: string; total_credits: number; total_usage: number; balance: number; fetched_at: string }>();

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const accounts = await Promise.all(
    (latestPerAccount.results ?? []).map(async (row) => {
      const prior = await db
        .prepare(
          `SELECT total_usage FROM account_snapshots
           WHERE account_name = ? AND fetched_at <= ?
           ORDER BY fetched_at DESC LIMIT 1`
        )
        .bind(row.account_name, cutoff)
        .first<{ total_usage: number }>();

      return {
        name: row.account_name,
        total_credits: row.total_credits,
        total_usage: row.total_usage,
        balance: row.balance,
        fetched_at: row.fetched_at,
        delta_24h: prior ? row.total_usage - prior.total_usage : null,
      };
    })
  );

  const aggregate =
    accounts.length === 0
      ? null
      : accounts.reduce(
          (acc, a) => ({
            total_credits: acc.total_credits + a.total_credits,
            total_usage: acc.total_usage + a.total_usage,
            balance: acc.balance + a.balance,
            delta_24h: acc.delta_24h == null || a.delta_24h == null ? null : acc.delta_24h + a.delta_24h,
            fetched_at: acc.fetched_at > a.fetched_at ? acc.fetched_at : a.fetched_at,
          }),
          { total_credits: 0, total_usage: 0, balance: 0, delta_24h: 0 as number | null, fetched_at: "" }
        );

  return { accounts, aggregate };
}

// Per-isolate cache for the endpoints that fan out to OpenRouter, so page views don't each cost ~25 calls.
// Holds finished values only: a Workers request can't await another request's I/O.
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: unknown }>();

async function cached<T>(key: string, load: () => Promise<T>, complete: (value: T) => boolean): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as T;
  const value = await load();
  if (complete(value)) cache.set(key, { at: Date.now(), value });
  return value;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function clampDays(raw: string | null): number {
  const n = Math.trunc(Number(raw ?? MAX_ACTIVITY_DAYS));
  return Number.isFinite(n) ? Math.min(MAX_ACTIVITY_DAYS, Math.max(1, n)) : MAX_ACTIVITY_DAYS;
}

/** UTC dates for the last `days` completed days plus today, oldest first (same window as getKeyModels). */
function windowDates(days: number, now = Date.now()): string[] {
  return Array.from({ length: days + 1 }, (_, i) => new Date(now - (days - i) * DAY_MS).toISOString().slice(0, 10));
}

/**
 * Turns cumulative readings at each day boundary into per-day spend. `readings[0]` is the baseline
 * before the window, `readings[i + 1]` the close of day i. A missing baseline counts as 0 only when
 * the account was already being polled then (i.e. the key is new); otherwise the day is unknown.
 */
function toDailySpend(readings: (number | null)[], polledAt: boolean[]): (number | null)[] {
  return readings.slice(1).map((close, i) => {
    const open = readings[i] ?? (polledAt[i] ? 0 : null);
    if (close == null) return polledAt[i + 1] ? 0 : null;
    return open == null ? null : Math.max(0, close - open);
  });
}

async function getDaily(db: D1Database, days: number) {
  const dates = windowDates(days);
  // Exclusive upper bounds: start of the window, then the end of each day in it.
  const bounds = [
    `${dates[0]}T00:00:00.000Z`,
    ...dates.map((d) => new Date(Date.parse(`${d}T00:00:00.000Z`) + DAY_MS).toISOString()),
  ];
  const boundsJson = JSON.stringify(bounds);

  // One index seek per (key, boundary). `k` and `a` walk the index from one key/account to the next
  // rather than using DISTINCT, which would read every retained snapshot.
  const [keyRes, accountRes] = await db.batch<Record<string, any>>([
    db
      .prepare(
        `WITH RECURSIVE k(id, account_name, key_hash) AS (
           SELECT * FROM (SELECT id, account_name, key_hash FROM key_snapshots ORDER BY account_name, key_hash LIMIT 1)
           UNION ALL
           SELECT s.id, s.account_name, s.key_hash FROM k JOIN key_snapshots s ON s.id = COALESCE(
             (SELECT n.id FROM key_snapshots n
              WHERE n.account_name = k.account_name AND n.key_hash > k.key_hash
              ORDER BY n.key_hash LIMIT 1),
             (SELECT n.id FROM key_snapshots n
              WHERE n.account_name > k.account_name
              ORDER BY n.account_name, n.key_hash LIMIT 1))
         )
         SELECT k.account_name, k.key_hash, b.key AS i,
           (SELECT usage FROM key_snapshots s
            WHERE s.account_name = k.account_name AND s.key_hash = k.key_hash AND s.fetched_at < b.value
            ORDER BY s.fetched_at DESC LIMIT 1) AS usage
         FROM k CROSS JOIN json_each(?) b`
      )
      .bind(boundsJson),
    db
      .prepare(
        `WITH RECURSIVE a(name) AS (
           SELECT MIN(account_name) FROM account_snapshots
           UNION ALL
           SELECT (SELECT MIN(account_name) FROM account_snapshots WHERE account_name > a.name) FROM a WHERE a.name IS NOT NULL
         )
         SELECT a.name AS account_name, b.key AS i, s.total_usage, s.total_credits, s.balance
         FROM a CROSS JOIN json_each(?) b
         LEFT JOIN account_snapshots s ON s.id = (
           SELECT id FROM account_snapshots x
           WHERE x.account_name = a.name AND x.fetched_at < b.value
           ORDER BY x.fetched_at DESC LIMIT 1)
         WHERE a.name IS NOT NULL`
      )
      .bind(boundsJson),
  ]);

  const blank = () => new Array<number | null>(bounds.length).fill(null);

  const accounts = new Map<string, { usage: (number | null)[]; credits: (number | null)[]; balance: (number | null)[] }>();
  for (const r of accountRes.results ?? []) {
    const acc = accounts.get(r.account_name) ?? { usage: blank(), credits: blank(), balance: blank() };
    acc.usage[r.i] = r.total_usage;
    acc.credits[r.i] = r.total_credits;
    acc.balance[r.i] = r.balance;
    accounts.set(r.account_name, acc);
  }

  const keys = new Map<string, { account: string; hash: string; usage: (number | null)[] }>();
  for (const r of keyRes.results ?? []) {
    const id = `${r.account_name}\n${r.key_hash}`;
    const key = keys.get(id) ?? { account: r.account_name, hash: r.key_hash, usage: blank() };
    key.usage[r.i] = r.usage;
    keys.set(id, key);
  }

  return {
    dates,
    accounts: [...accounts].map(([name, a]) => ({
      name,
      // An account has no "new key" case: without a baseline its first day is unknown.
      spend: toDailySpend(a.usage, bounds.map(() => false)),
      balance: a.balance.slice(1),
      topup: toDailySpend(a.credits, bounds.map(() => false)),
    })),
    keys: [...keys.values()].map((k) => ({
      account: k.account,
      hash: k.hash,
      spend: toDailySpend(k.usage, accounts.get(k.account)?.usage.map((u) => u != null) ?? bounds.map(() => false)),
    })),
  };
}

interface ActivityRow {
  date: string;
  model: string;
  provider: string;
  usage: number;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
}

/**
 * Account-wide activity by UTC day, model and provider, plus live key metadata D1 doesn't store.
 * One failing account doesn't hide the others.
 */
async function getActivity(accountsSecret: string, days: number) {
  const dates = windowDates(days);
  const accounts = await Promise.all(
    parseAccounts(accountsSecret).map(async ({ name, managementKey }) => {
      const [activity, keyList] = await Promise.allSettled([fetchActivity(managementKey), fetchAllKeys(managementKey)]);
      if (activity.status === "rejected") console.error(`Activity fetch failed for account "${name}":`, activity.reason);
      if (keyList.status === "rejected") console.error(`Key metadata fetch failed for account "${name}":`, keyList.reason);

      const rows = new Map<string, ActivityRow>();
      for (const item of activity.status === "fulfilled" ? activity.value : []) {
        const date = item.date.slice(0, 10);
        if (date < dates[0]) continue;
        const provider = item.provider_name || "Unknown";
        const id = `${date}\n${item.model}\n${provider}`;
        const row = rows.get(id) ?? {
          date, model: item.model, provider,
          usage: 0, requests: 0, prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cached_tokens: 0,
        };
        row.usage += item.usage;
        row.requests += item.requests;
        row.prompt_tokens += item.prompt_tokens;
        row.completion_tokens += item.completion_tokens;
        row.reasoning_tokens += item.reasoning_tokens ?? 0;
        row.cached_tokens += item.cached_tokens ?? 0;
        rows.set(id, row);
      }

      return {
        name,
        rows: [...rows.values()],
        error: activity.status === "rejected",
        keys_error: keyList.status === "rejected",
        keys: (keyList.status === "fulfilled" ? keyList.value : []).map((k) => ({
          hash: k.hash,
          label: k.label,
          created_at: k.created_at,
          last_used_at: k.last_used_at,
        })),
      };
    })
  );
  return { dates, accounts };
}

/** Spend by UTC day and model for every key that spent anything in the window. */
async function getAllKeyModels(db: D1Database, accountsSecret: string, days: number) {
  const { dates, keys } = await getDaily(db, days);
  const managementKeys = new Map(parseAccounts(accountsSecret).map((a) => [a.name, a.managementKey]));
  const active = keys.filter((k) => managementKeys.has(k.account) && k.spend.some((v) => (v ?? 0) > 0));

  return {
    dates,
    keys: await Promise.all(
      active.map(async ({ account, hash }) => {
        try {
          const rows = new Map<string, { date: string; model: string; usage: number; requests: number }>();
          for (const item of await fetchActivity(managementKeys.get(account)!, { apiKeyHash: hash })) {
            const date = item.date.slice(0, 10);
            if (date < dates[0]) continue;
            const id = `${date}\n${item.model}`;
            const row = rows.get(id) ?? { date, model: item.model, usage: 0, requests: 0 };
            row.usage += item.usage;
            row.requests += item.requests;
            rows.set(id, row);
          }
          return { account, hash, rows: [...rows.values()], error: false };
        } catch (err) {
          console.error(`Model fetch failed for key ${hash.slice(0, 8)} on "${account}":`, err);
          return { account, hash, rows: [], error: true };
        }
      })
    ),
  };
}
