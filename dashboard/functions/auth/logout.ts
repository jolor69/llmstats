import { type AuthEnv, clearSessionCookie, isSameOrigin, json } from "../../server/auth";

export const onRequestPost: PagesFunction<AuthEnv> = async ({ request }) =>
  isSameOrigin(request) ? json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie }) : json({ error: "forbidden" }, 403);
