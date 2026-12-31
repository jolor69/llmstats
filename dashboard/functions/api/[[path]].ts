// Same-origin proxy: browser -> Pages Function -> Worker B.
// Keeps API_SHARED_SECRET server-side; the browser never sees it.
// Only the admin's requests get live data. Everyone else gets made-up data, and only while the admin
// has the demo open. X-Demo tells the page which one it got.
import { type AuthEnv, json, readAdmin } from "../../server/auth";
import { type AccessEnv, isDemoOpen } from "../../server/access";
import { demoResponse } from "../../server/demo";

export const onRequestGet: PagesFunction<AuthEnv & AccessEnv> = async ({ request, env }) => {
  const url = new URL(request.url);
  if (!(await readAdmin(request, env))) {
    if (!(await isDemoOpen(env))) return json({ error: "demo closed" }, 403);
    const demo = demoResponse(url.pathname, url.searchParams);
    return demo ? json(demo, 200, { "X-Demo": "1" }) : json({ error: "not found" }, 404);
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
