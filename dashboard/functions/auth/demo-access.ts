import { type AuthEnv, isSameOrigin, json, readAdmin } from "../../server/auth";
import { type AccessEnv, nextOpenUntil, readOpenUntil, writeOpenUntil } from "../../server/access";

/** Admin only: opens, extends or closes the demo. */
export const onRequestPut: PagesFunction<AuthEnv & AccessEnv> = async ({ request, env }) => {
  if (!isSameOrigin(request)) return json({ error: "forbidden" }, 403);
  if (!(await readAdmin(request, env))) return json({ error: "sign in required" }, 401);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    // Only extending depends on the current end, so closing works even when it can't be read.
    const current = body?.addDays === undefined ? null : await readOpenUntil(env);
    const until = nextOpenUntil(body, current);
    if (until === undefined) return json({ error: "choose an end time within the next year" }, 400);
    await writeOpenUntil(env, until);
    return json({ demoUntil: until === null ? null : new Date(until).toISOString() });
  } catch (err) {
    console.error(err);
    return json({ error: "couldn't save demo access" }, 502);
  }
};
