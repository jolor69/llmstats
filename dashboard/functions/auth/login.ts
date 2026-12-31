import { type AuthEnv, createSessionCookie, isAdminEmail, isSameOrigin, json, verifyGoogleIdToken } from "../../server/auth";

export const onRequestPost: PagesFunction<AuthEnv> = async ({ request, env }) => {
  if (!isSameOrigin(request)) return json({ error: "forbidden" }, 403);
  if (!env.GOOGLE_CLIENT_ID) return json({ error: "sign-in is not configured" }, 503);
  const body = (await request.json().catch(() => null)) as { credential?: unknown } | null;
  if (typeof body?.credential !== "string") return json({ error: "missing credential" }, 400);
  const email = await verifyGoogleIdToken(body.credential, env.GOOGLE_CLIENT_ID);
  if (!email) return json({ error: "sign-in failed" }, 401);
  if (!isAdminEmail(email, env)) return json({ error: "not the admin" }, 403);
  const cookie = await createSessionCookie(email, env);
  if (!cookie) return json({ error: "sign-in is not configured" }, 503);
  return json({ ok: true }, 200, { "Set-Cookie": cookie });
};
