/**
 * MetMix Worker: Shikimori search proxy + Manami cross-reference dataset proxy
 * Routes:
 *   GET /health
 *   GET /animes?search=...&limit=10
 *   GET /manami                 (streamed JSONL cross-reference dataset)
 *   OPTIONS                     (CORS preflight)
 */
const SHIKIMORI_API = "https://shikimori.io/api/animes";
const MANAMI_DATASET_URL = "https://github.com/cedya77/anime-offline-database/releases/download/latest/anime-offline-database.jsonl";
const APPLICATION_USER_AGENT = "MetMix/1.1 (+https://metmix.foxsign.workers.dev)";
const MAX_QUERY_LENGTH = 100;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 10;
const SHIKIMORI_CACHE_SECONDS = 3600;
const MANAMI_CACHE_SECONDS = 86400;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After, ETag, Last-Modified",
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

async function getManamiDataset(request, ctx) {
  // Use a stable internal cache key: the release's `latest` URL changes over time.
  const cacheKey = new Request(new URL("/__metmix_cache/manami-jsonl-v1", request.url), { method: "GET" });
  try {
    const cached = await caches.default.match(cacheKey);
    if (cached) return withCors(cached);
  } catch (_) {
    // Continue with the upstream request if edge cache is unavailable.
  }

  let upstream;
  try {
    // Workers follow GitHub's 302 release-asset redirect server-side, avoiding
    // the browser CORS failure seen when the page fetched github.com directly.
    upstream = await fetch(MANAMI_DATASET_URL, {
      method: "GET",
      redirect: "follow",
      headers: {
        Accept: "application/x-ndjson, text/plain, application/octet-stream;q=0.9, */*;q=0.8",
        "User-Agent": APPLICATION_USER_AGENT,
      },
      cf: { cacheTtl: MANAMI_CACHE_SECONDS, cacheEverything: true },
    });
  } catch (_) {
    return json({ error: "Could not reach the Manami dataset" }, 502);
  }

  if (!upstream.ok || !upstream.body) {
    return json({ error: `Manami dataset upstream returned ${upstream.status || 502}` }, 502);
  }

  // Stream the large JSONL asset without buffering it in Worker memory.
  const headers = new Headers({
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": `public, max-age=3600, s-maxage=${MANAMI_CACHE_SECONDS}`,
    "X-Content-Type-Options": "nosniff",
  });
  const etag = upstream.headers.get("ETag");
  const lastModified = upstream.headers.get("Last-Modified");
  if (etag) headers.set("ETag", etag);
  if (lastModified) headers.set("Last-Modified", lastModified);

  const response = new Response(upstream.body, { status: 200, headers });
  try {
    if (ctx?.waitUntil) {
      ctx.waitUntil(caches.default.put(cacheKey, response.clone()).catch(() => {}));
    }
  } catch (_) {
    // The streamed response remains usable if cache persistence is unavailable.
  }
  return withCors(response);
}

export default {
  async fetch(request, env, ctx) {
    const requestUrl = new URL(request.url);
    const pathname = requestUrl.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET, OPTIONS" });
    }

    if (pathname === "/health") {
      return json({ ok: true, service: "MetMix Shikimori Proxy", features: ["shikimori", "manami-index"] });
    }

    if (pathname === "/manami") {
      return getManamiDataset(request, ctx);
    }

    if (pathname !== "/animes") {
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

    const cacheKey = new Request(upstreamUrl.toString(), { method: "GET" });
    try {
      const cached = await caches.default.match(cacheKey);
      if (cached) return withCors(cached);
    } catch (_) {
      // Continue without cache if Cache API is unavailable.
    }

    let upstream;
    try {
      upstream = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": APPLICATION_USER_AGENT,
        },
        cf: { cacheTtl: SHIKIMORI_CACHE_SECONDS, cacheEverything: true },
      });
    } catch (_) {
      return json({ error: "Could not reach Shikimori" }, 502);
    }

    const body = await upstream.text();
    const response = new Response(body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") || "application/json; charset=utf-8",
        "Cache-Control": upstream.ok ? `public, max-age=${SHIKIMORI_CACHE_SECONDS}` : "no-store",
        ...(upstream.headers.get("Retry-After")
          ? { "Retry-After": upstream.headers.get("Retry-After") }
          : {}),
      },
    });

    if (upstream.ok) {
      try {
        if (ctx?.waitUntil) ctx.waitUntil(caches.default.put(cacheKey, response.clone()).catch(() => {}));
      } catch (_) {
        // Response remains usable without edge caching.
      }
    }
    return withCors(response);
  },
};
