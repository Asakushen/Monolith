import {
  type ApiEnv,
  createPlainApiBaseErrorResponse,
  fetchBackend,
  fetchWithEdgeCache,
} from "./_shared";

// 代理 /sitemap.xml 到 Workers 后端（仅 GET/HEAD + 剥离敏感请求头 + 边缘缓存）
export const onRequest: PagesFunction<ApiEnv> = async (context) => {
  const method = context.request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const url = new URL(context.request.url);
  if (method === "GET") {
    return fetchWithEdgeCache(context, `${url.origin}/sitemap.xml`, 600, async () => {
      const res = await fetchBackend(context.env, url, "/sitemap.xml", {
        method: "GET",
        headers: { Accept: "application/xml, text/xml" },
      });
      return res ?? createPlainApiBaseErrorResponse();
    });
  }

  const res = await fetchBackend(context.env, url, "/sitemap.xml", {
    method: "HEAD",
    headers: { Accept: "application/xml, text/xml" },
  });
  return res ?? createPlainApiBaseErrorResponse();
};
