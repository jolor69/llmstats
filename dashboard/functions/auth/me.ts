import { type AuthEnv, json, readAdmin } from "../../server/auth";
import { type AccessEnv, isDemoOpen, readOpenUntil } from "../../server/access";

export const onRequestGet: PagesFunction<AuthEnv & AccessEnv> = async ({ request, env }) => {
  const email = await readAdmin(request, env);
  if (!email) return json({ admin: false, clientId: env.GOOGLE_CLIENT_ID ?? null, demoOpen: await isDemoOpen(env) });
  try {
    const until = await readOpenUntil(env);
    return json({ admin: true, email, demoUntil: until === null ? null : new Date(until).toISOString() });
  } catch (err) {
    console.error(err);
    return json({ admin: true, email, demoError: true });
  }
};
