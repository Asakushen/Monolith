export interface ApiEnv {
  API?: Fetcher;
  API_BASE?: string;
}

const MISSING_API_BASE_MESSAGE =
  "Pages Functions 未配置 API 或 API_BASE。请在 Cloudflare Pages 项目中绑定 Service Binding 或设置 API_BASE 后重新部署当前分支。";

export function getBackendUrl(env: ApiEnv): string | null {
  const backend = env.API_BASE?.trim();
  if (!backend) return null;
  return backend.replace(/\/+$/, "");
}

export function buildTargetUrl(backend: string, request: Request): string {
  const url = new URL(request.url);
  return `${backend}${url.pathname}${url.search}`;
}

export async function fetchBackend(
  env: ApiEnv,
  requestUrl: string | URL,
  pathWithQuery: string,
  init?: RequestInit,
): Promise<Response | null> {
  const normalizedPath = pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`;
  if (env.API) {
    // Service Binding 决定目标 Worker；保留原始请求的公开 origin，避免回退内部占位域名。
    const publicOrigin = (requestUrl instanceof URL ? requestUrl : new URL(requestUrl)).origin;
    return env.API.fetch(new Request(`${publicOrigin}${normalizedPath}`, init));
  }
  const backend = getBackendUrl(env);
  if (!backend) return null;
  return fetch(`${backend}${normalizedPath}`, init);
}

export function getEdgeCache(): Cache | null {
  try {
    const cacheStorage = caches as unknown as { default?: Cache };
    return cacheStorage.default ?? null;
  } catch {
    return null;
  }
}

export async function fetchWithEdgeCache(
  context: { waitUntil: (promise: Promise<unknown>) => void },
  cacheUrl: string,
  sMaxAge: number,
  fetcher: () => Promise<Response>,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const cache = getEdgeCache();
  const cacheKey = new Request(cacheUrl, { method: "GET" });

  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set("X-Edge-Cache", "HIT");
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
      }
      return new Response(hit.body, {
        status: hit.status,
        statusText: hit.statusText,
        headers,
      });
    }
  }

  const upstream = await fetcher();
  const headers = new Headers(upstream.headers);
  headers.delete("Set-Cookie");
  headers.delete("Vary");
  if (upstream.status === 200) {
    headers.set(
      "Cache-Control",
      `public, max-age=${Math.min(60, sMaxAge)}, s-maxage=${sMaxAge}, stale-while-revalidate=${Math.max(300, sMaxAge * 5)}`,
    );
    const body = await upstream.arrayBuffer();
    if (cache) {
      const toStore = new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: new Headers(headers),
      });
      context.waitUntil(cache.put(cacheKey, toStore));
    }
    headers.set("X-Edge-Cache", "MISS");
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    }
    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export function purgeEdgeCachePaths(
  context: { waitUntil: (promise: Promise<unknown>) => void },
  origin: string,
  paths: string[],
): void {
  const cache = getEdgeCache();
  if (!cache) return;
  const tasks = paths.map((p) => cache.delete(new Request(`${origin}${p}`, { method: "GET" })));
  context.waitUntil(Promise.allSettled(tasks));
}

export function resolveCorsOrigin(request: Request): string {
  const origin = request.headers.get("Origin");
  if (!origin) return "*";
  if (origin === "https://www.chillg.de" || origin === "https://chillg.de") return origin;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".pages.dev")) return origin;
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return origin;
    }
  } catch {
    return "https://www.chillg.de";
  }
  const path = new URL(request.url).pathname;
  return path.startsWith("/api/admin") || path.startsWith("/api/auth")
    ? "https://www.chillg.de"
    : "*";
}

export function toIso8601Utc(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed.replace(" ", "T")}Z`;
  }
  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed) ||
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+$/.test(trimmed)
  ) {
    return `${trimmed}Z`;
  }
  return trimmed;
}

export function resolveAbsoluteUrl(origin: string, raw?: string | null, fallbackPath = "/og-default.png"): string {
  const base = origin.replace(/\/+$/, "");
  const trimmed = raw?.trim() || "";
  if (!trimmed) return `${base}${fallbackPath}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("/")) return `${base}${trimmed}`;
  return `${base}/${trimmed}`;
}

export function createApiBaseErrorResponse(headers?: HeadersInit): Response {
  return new Response(
    JSON.stringify({
      error: "API_BASE_MISSING",
      message: MISSING_API_BASE_MESSAGE,
    }),
    {
      status: 500,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...headers,
      },
    },
  );
}

export function createPlainApiBaseErrorResponse(headers?: HeadersInit): Response {
  return new Response(MISSING_API_BASE_MESSAGE, {
    status: 500,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...headers,
    },
  });
}
