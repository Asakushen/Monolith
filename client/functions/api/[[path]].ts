import {
  type ApiEnv,
  createApiBaseErrorResponse,
  fetchBackend,
  fetchWithEdgeCache,
  purgeEdgeCachePaths,
  resolveCorsOrigin,
} from "../_shared";

function getPublicCacheTtlSeconds(pathname: string, hasSearch: boolean): number | null {
  if (hasSearch) return null;
  if (pathname === "/api/settings/public") return 60;
  if (pathname === "/api/posts") return 60;
  if (pathname === "/api/pages" || /^\/api\/pages\/[^/]+$/.test(pathname)) return 120;
  if (pathname === "/api/friends") return 120;
  if (pathname === "/api/categories" || pathname === "/api/tags" || pathname === "/api/stats/traffic") return 60;
  if (/^\/api\/posts\/[^/]+$/.test(pathname)) return 30;
  return null;
}

// Cloudflare Pages Function — 反向代理所有 /api/* 请求到 Workers 后端
export const onRequest: PagesFunction<ApiEnv> = async (context) => {
  const corsOrigin = resolveCorsOrigin(context.request);

  if (context.request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": corsOrigin,
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
        ...(corsOrigin !== "*" ? { Vary: "Origin" } : {}),
      },
    });
  }

  const url = new URL(context.request.url);
  const pathWithQuery = `${url.pathname}${url.search}`;
  const method = context.request.method.toUpperCase();
  const hasAuth = Boolean(context.request.headers.get("Authorization"));
  const cacheTtl = method === "GET" && !hasAuth ? getPublicCacheTtlSeconds(url.pathname, Boolean(url.search)) : null;

  const extraCors: Record<string, string> = {
    "Access-Control-Allow-Origin": corsOrigin,
    ...(corsOrigin !== "*" ? { Vary: "Origin" } : {}),
  };

  if (cacheTtl) {
    const cacheUrl = `${url.origin}${url.pathname}`;
    const cached = await fetchWithEdgeCache(
      context,
      cacheUrl,
      cacheTtl,
      async () => {
        const res = await fetchBackend(context.env, url, pathWithQuery, {
          method: "GET",
          headers: {
            Accept: context.request.headers.get("Accept") || "application/json",
            "User-Agent": context.request.headers.get("User-Agent") || "Monolith-Pages-Proxy/1.0",
            ...(context.request.headers.get("CF-Connecting-IP")
              ? { "CF-Connecting-IP": context.request.headers.get("CF-Connecting-IP")! }
              : {}),
            ...(context.request.headers.get("CF-IPCountry")
              ? { "CF-IPCountry": context.request.headers.get("CF-IPCountry")! }
              : {}),
            ...(context.request.headers.get("Referer")
              ? { Referer: context.request.headers.get("Referer")! }
              : {}),
          },
          redirect: "manual",
        });
        if (!res) {
          return createApiBaseErrorResponse(extraCors);
        }
        return res;
      },
      extraCors,
    );
    return cached;
  }

  const res = await fetchBackend(context.env, url, pathWithQuery, {
    method: context.request.method,
    headers: context.request.headers,
    body: method !== "GET" && method !== "HEAD" ? context.request.body : undefined,
    redirect: "manual",
  });

  if (!res) {
    return createApiBaseErrorResponse(extraCors);
  }

  // 管理写操作成功后主动清理公开边缘缓存，避免内容/配置修改延迟
  if (
    res.ok &&
    url.pathname.startsWith("/api/admin/") &&
    (method === "POST" || method === "PUT" || method === "DELETE")
  ) {
    const purgeTargets = [
      "/api/posts",
      "/api/settings/public",
      "/api/pages",
      "/api/friends",
      "/api/categories",
      "/api/tags",
      "/api/stats/traffic",
      "/sitemap.xml",
      "/rss.xml",
      "/robots.txt",
    ];
    const postSlugMatch = url.pathname.match(/^\/api\/admin\/posts\/([^/]+)$/);
    if (postSlugMatch) purgeTargets.push(`/api/posts/${postSlugMatch[1]}`);
    const pageSlugMatch = url.pathname.match(/^\/api\/admin\/pages\/([^/]+)$/);
    if (pageSlugMatch) purgeTargets.push(`/api/pages/${pageSlugMatch[1]}`);
    purgeEdgeCachePaths(context, url.origin, purgeTargets);
  }

  const responseHeaders = new Headers(res.headers);
  responseHeaders.set("Access-Control-Allow-Origin", corsOrigin);
  if (corsOrigin !== "*") {
    responseHeaders.set("Vary", "Origin");
  }

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: responseHeaders,
  });
};
