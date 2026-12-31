// Same-origin proxy: browser -> Pages Function -> Worker B.
// Keeps API_SHARED_SECRET server-side; the browser never sees it.
// Only the admin's requests get live data. Everyone else who is signed in gets made-up data, and only
// while the admin has the demo open.
import { type AuthEnv, json, readSession } from "../../server/auth";
import { type AccessEnv, isDemoOpen } from "../../server/access";
import { demoResponse } from "../../server/demo";

export const onRequestGet: PagesFunction<AuthEnv & AccessEnv> = async ({ request, env }) => {
  const session = await readSession(request, env);
  if (!session) return json({ error: "sign in required" }, 401);

  const url = new URL(request.url);
  if (session.role !== "admin") {
    if (!(await isDemoOpen(env))) return json({ error: "demo closed" }, 403);
    const demo = demoResponse(url.pathname, url.searchParams);
    return demo ? json(demo) : json({ error: "not found" }, 404);
  }

  const upstream = await fetch(`${env.API_BASE_URL}${url.pathname}${url.search}`, {
    headers: { "X-API-Key": env.API_SHARED_SECRET },
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") ?? "application/json",
      "Cache-Control": "private, no-store",
    },
  });
};
