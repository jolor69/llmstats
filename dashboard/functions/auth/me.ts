import { type AuthEnv, json, readSession } from "../../server/auth";

export const onRequestGet: PagesFunction<AuthEnv> = async ({ request, env }) => {
  const session = await readSession(request, env);
  return json({ role: session?.role ?? null, email: session?.email ?? null, clientId: env.GOOGLE_CLIENT_ID ?? null });
};
