/**
 * MetMix - Shikimori read-only proxy for Cloudflare Workers
 *
 * Deploy this as a Cloudflare Worker. It exposes only:
 *   GET  /health
 *   GET  /animes?search=...&limit=10
 *   OPTIONS (CORS preflight)
 *
 * The Worker adds an application User-Agent on the server side because
 * browser JavaScript cannot set the User-Agent request header.
 */
const SHIKIMORI_API = "https://shikimori.io/api/animes";
const APPLICATION_USER_AGENT = "MetMix/1.0";
const MAX_QUERY_LENGTH = 100;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 10;
const CACHE_SECONDS = 3600;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After",
  "Access-Control-Max-Age": "86400",
};

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(data, status = 200, extraHeaders = {}) {
  return withCors(new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  }));
}

export default {
  async fetch(request, env, ctx) {
    const requestUrl = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET, OPTIONS" });
    }

    if (requestUrl.pathname.replace(/\/+$/, "") === "/health") {
      return json({ ok: true, service: "MetMix Shikimori Proxy" });
    }
    if (requestUrl.pathname.replace(/\/+$/, "") !== "/animes") {
      return json({ error: "Not found" }, 404);
    }

    const search = (requestUrl.searchParams.get("search") || "").trim();
    const requestedLimit = Number(requestUrl.searchParams.get("limit") || DEFAULT_LIMIT);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(requestedLimit)))
      : DEFAULT_LIMIT;

    if (search.length < 2 || search.length > MAX_QUERY_LENGTH) {
      return json({ error: `Search must be 2-${MAX_QUERY_LENGTH} characters` }, 400);
    }

    const upstreamUrl = new URL(SHIKIMORI_API);
    upstreamUrl.searchParams.set("search", search);
    upstreamUrl.searchParams.set("limit", String(limit));

    // Cache each exact query at the edge to avoid repeatedly consuming
    // Shikimori's shared per-IP request allowance.
    const cacheKey = new Request(upstreamUrl.toString(), { method: "GET" });
    try {
      const cached = await caches.default.match(cacheKey);
      if (cached) return withCors(cached);
    } catch (_) {
      // Continue without cache if Cache API is unavailable in a local preview.
    }

    let upstream;
    try {
      upstream = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": APPLICATION_USER_AGENT,
        },
        cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
      });
    } catch (_) {
      return json({ error: "Could not reach Shikimori" }, 502);
    }

    const body = await upstream.text();
    const response = new Response(body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") || "application/json; charset=utf-8",
        "Cache-Control": upstream.ok ? `public, max-age=${CACHE_SECONDS}` : "no-store",
        ...(upstream.headers.get("Retry-After")
          ? { "Retry-After": upstream.headers.get("Retry-After") }
          : {}),
      },
    });

    if (upstream.ok) {
      try {
        if (ctx?.waitUntil) ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
      } catch (_) {
        // The response is still usable when cache persistence is unavailable.
      }
    }
    return withCors(response);
  },
};
