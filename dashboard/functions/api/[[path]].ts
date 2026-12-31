// Same-origin proxy: browser -> Pages Function -> Worker B.
// Keeps API_SHARED_SECRET server-side; the browser never sees it.
// Only the admin's requests reach Worker B. Everyone else who is signed in gets made-up data.
import { type AuthEnv, json, readSession } from "../../server/auth";
import { demoResponse } from "../../server/demo";

interface Env extends AuthEnv {
  API_BASE_URL: string; // e.g. https://llmstats-api.<subdomain>.workers.dev
  API_SHARED_SECRET: string;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const session = await readSession(request, env);
  if (!session) return json({ error: "sign in required" }, 401);

  const url = new URL(request.url);
  if (session.role !== "admin") {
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
