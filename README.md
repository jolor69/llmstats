# llmstats

LLM usage stats dashboard + Telegram bot for Neulab's OpenRouter spend.

## Layout

```
shared/              OpenRouter client, multi-account config parsing, Telegram sender, formatting — imported by all 3 Workers
d1/schema.sql         D1 schema (key_snapshots, account_snapshots, telegram_config) — fresh installs
d1/migrations/        Incremental migrations applied against the already-deployed DB
workers/poller/       Worker A — cron every 15min, polls OpenRouter, writes D1, fires low-balance alerts
workers/api/          Worker B — read-only JSON API for the dashboard (X-API-Key gated)
workers/telegram/     Worker C — Telegram webhook + daily summary cron
dashboard/            Cloudflare Pages static site + a Pages Function proxy at /api/*
```

The dashboard's `functions/api/[[path]].ts` proxies same-origin `/api/*` calls to Worker B and injects
the `X-API-Key` header server-side, so the shared secret never reaches the browser.

## One-time setup (you do this — needs your real credentials)

1. **D1 database**
   ```
   wrangler d1 create llmstats-db
   ```
   Copy the returned `database_id` into all three `d1_databases` blocks (`workers/poller/wrangler.jsonc`,
   `workers/api/wrangler.jsonc`, `workers/telegram/wrangler.jsonc`).

   Apply schema:
   ```
   wrangler d1 execute llmstats-db --remote --file=d1/schema.sql
   ```

2. **account_id** — replace `REPLACE_WITH_ai.neulab.inc_ACCOUNT_ID` in the four `wrangler.jsonc` files
   (poller, api, telegram, dashboard) with your `ai.neulab.inc` Cloudflare account ID
   (`wrangler whoami` or the dashboard URL shows it).

3. **telegram_config row** — insert your authorized chat ID and threshold once the schema is applied:
   ```
   wrangler d1 execute llmstats-db --remote --command \
     "INSERT INTO telegram_config (id, chat_id, daily_alert_hour_utc, low_balance_threshold, enabled) VALUES (1, '<YOUR_CHAT_ID>', 0, 2.0, 1)"
   ```
   (`daily_alert_hour_utc` is informational only — the actual push time is the Worker C cron below.)

4. **Secrets** (per Worker, `wrangler secret put <NAME>` from inside each `workers/*` dir):
   - `workers/poller`: `OPENROUTER_ACCOUNTS`, `TELEGRAM_BOT_TOKEN` (for low-balance alerts)
   - `workers/api`: `API_SHARED_SECRET` (pick any long random string)
   - `workers/telegram`: `TELEGRAM_BOT_TOKEN`, `OPENROUTER_ACCOUNTS`

   `OPENROUTER_ACCOUNTS` is a JSON array supporting one or more OpenRouter accounts, each with its own
   Management API key — the system polls all of them and tags every key/balance with which account it
   came from:
   ```json
   [{"name":"neuralstocks.dev","key":"sk-or-v1-..."},{"name":"jolor69","key":"sk-or-v1-..."}]
   ```
   Add a new account later by re-running `wrangler secret put OPENROUTER_ACCOUNTS` with an updated array
   on both `workers/poller` and `workers/telegram`, then redeploying both.

5. **Deploy the three Workers**
   ```
   npm run deploy:poller
   npm run deploy:api
   npm run deploy:telegram
   ```
   Note the `*.workers.dev` URL printed for `llmstats-api` — you need it in step 7.

6. **Register the Telegram webhook** (one-time, after `workers/telegram` is deployed):
   ```
   curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://llmstats-telegram.<subdomain>.workers.dev"
   ```

7. **Dashboard (Pages)**
   - In `dashboard/functions/api/[[path]].ts`'s Pages project settings, set env vars:
     - `API_BASE_URL` = the `llmstats-api` Worker URL from step 5
     - `API_SHARED_SECRET` = same value as Worker B's secret in step 4
   - Deploy:
     ```
     cd dashboard && wrangler pages deploy public --project-name=llmstats-dashboard
     ```
   - Attach custom domain `llmstats.neulab.xyz` to the Pages project in the Cloudflare dashboard.

### Dashboard sign-in

Everyone signs in with Google. The Pages Function decides what they get: `ADMIN_EMAIL` sees live data,
any other Google account gets made-up data from `dashboard/server/demo.ts` with a notice on top, but only while
the admin has the demo open. It starts closed. The admin opens it for a set time with the "Demo closed" button;
the end time is the `demo_access` row in D1, checked on every visitor request (`dashboard/server/access.ts`).
Live data is never sent to anyone else's browser, and missing config means nobody gets in.

1. In Google Cloud, create an OAuth client of type "Web application" with `https://llmstats.neulab.xyz`
   as an authorized JavaScript origin. No client secret or redirect URI is needed.
   The app must be published ("In production"), or only listed test users can sign in.
2. Set these on the Pages project with `wrangler pages secret put <NAME> --project-name=llmstats-dashboard`,
   then deploy the dashboard:
   - `GOOGLE_CLIENT_ID`: the client ID from step 1
   - `ADMIN_EMAIL`: the one Google account that sees live data
   - `SESSION_SECRET`: a long random string (32+ characters); changing it signs everyone out
3. Older Pages deployments stay reachable at their own `pages.dev` addresses with the secrets they were
   deployed with. When access rules change, rotate `API_SHARED_SECRET` on the Worker and the Pages project.

An existing database needs `d1/migrations/0002_add_demo_access.sql` before `workers/api` is deployed.

Run `npm test` after touching `dashboard/server`.

### Dashboard data

- `GET /api/daily?days=1..30`: spend per UTC day for each account and key, plus closing balance and top-ups, from D1.
- `GET /api/activity?days=1..30`: spend, requests and tokens by day, model and provider, plus each key's
  created/last-used dates, live from OpenRouter (completed UTC days only).
- The run-out forecast divides the balance by the average daily spend of the last 7 completed UTC days, counting
  only keys that still exist and are enabled. The 3, 14 and 30-day averages give its range and reliability rating.
- `GET /api/key-models?days=1..30`: spend by day and model for each active key. This and `/api/activity` are cached for
  10 minutes per Worker isolate.
- "Unused keys" relies on OpenRouter's `last_used_at`, which has no records before the end of 2025.
- Browsers cache assets for 4 hours: bump `?v=` in `index.html` and `app.js` when changing the JS or CSS.
- After changing `workers/api`, deploy it before the dashboard: the page reads both endpoints.

## Decisions locked in

- Cloudflare account: `ai.neulab.inc`
- Display timezone: Asia/Singapore (storage stays UTC)
- Low-balance alert threshold: $2
- Worker B auth: shared-secret header (`X-API-Key`), proxied server-side by the Pages Function
- Domain: `llmstats.neulab.xyz`
