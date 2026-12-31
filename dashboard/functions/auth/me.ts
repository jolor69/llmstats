import { type AuthEnv, json, readSession } from "../../server/auth";
import { type AccessEnv, isDemoOpen, readOpenUntil } from "../../server/access";

export const onRequestGet: PagesFunction<AuthEnv & AccessEnv> = async ({ request, env }) => {
  const session = await readSession(request, env);
  const me = { role: session?.role ?? null, email: session?.email ?? null, clientId: env.GOOGLE_CLIENT_ID ?? null };
  if (session?.role !== "admin") return json({ ...me, demoOpen: await isDemoOpen(env) });
  try {
    const until = await readOpenUntil(env);
    return json({ ...me, demoUntil: until === null ? null : new Date(until).toISOString() });
  } catch (err) {
    console.error(err);
    return json({ ...me, demoError: true });
  }
};
