import {
  type ApiEnv,
  createPlainApiBaseErrorResponse,
  fetchBackend,
  getEdgeCache,
} from "../_shared";

// 代理 /cdn/uploads/* 到 Workers 后端（仅允许 GET/HEAD + 严格前缀限制 + 边缘缓存）
export const onRequest: PagesFunction<ApiEnv> = async (context) => {
  const method = context.request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const url = new URL(context.request.url);
  if (!url.pathname.startsWith("/cdn/uploads/") || url.pathname.includes("..") || url.pathname.includes("\\")) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const cache = getEdgeCache();
  const cacheKey = new Request(`${url.origin}${url.pathname}`, { method: "GET" });
  if (cache && method === "GET") {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set("X-Edge-Cache", "HIT");
      return new Response(hit.body, { status: hit.status, headers });
    }
  }

  const res = await fetchBackend(context.env, url, `${url.pathname}${url.search}`, {
    method,
    headers: { Accept: context.request.headers.get("Accept") || "*/*" },
  });
  if (!res) {
    return createPlainApiBaseErrorResponse();
  }

  const headers = new Headers(res.headers);
  headers.delete("Set-Cookie");
  headers.delete("Vary");
  if (res.status === 200 && method === "GET") {
    if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
    const body = await res.arrayBuffer();
    if (cache) {
      context.waitUntil(
        cache.put(cacheKey, new Response(body, { status: 200, headers: new Headers(headers) })),
      );
    }
    headers.set("X-Edge-Cache", "MISS");
    return new Response(body, { status: 200, headers });
  }

  return new Response(res.body, { status: res.status, headers });
};
