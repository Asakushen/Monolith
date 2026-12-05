import {
  type ApiEnv,
  fetchBackend,
  fetchWithEdgeCache,
  resolveAbsoluteUrl,
  toIso8601Utc,
} from "./_shared";

// Cloudflare Pages Function — 边缘 HTML 增强中间件
//
// 职责概览：
// 1) 全站 HTML 统一注入安全响应头（HSTS / X-Content-Type-Options / Referrer-Policy / X-Frame-Options）
// 2) [浅草物语本地魔改] 任意 UA 访问 /page/link 或 /friends 时，把友链绝对 URL 注入首包 HTML
//    —— 解决 SPA 空壳导致友链自动检测脚本误判「未收录」
// 3) 社交/搜索/AI 爬虫访问文章页及主要公开路由时，注入完整 SEO Head、真实封面 og:image/twitter:image、
//    ISO 8601 日期、JSON-LD 结构化数据与语义化首包正文（含真实 404 状态）

const BOT_UA_REGEX =
  /bot|crawl|spider|facebookexternalhit|Facebot|Twitterbot|LinkedInBot|Slackbot|TelegramBot|WhatsApp|Discordbot|Embedly|Quora Link Preview|Showyoubot|outbrain|pinterest|vkShare|W3C_Validator|baiduspider|yandex|sogou|360Spider|MicroMessenger|QQ\/|MQQBrowser|Weibo|DingTalk|Lark|Feishu|Bytespider|Applebot|GPTBot|ClaudeBot|PerplexityBot|OAI-SearchBot|BingPreview/i;

const DEFAULT_SITE_TITLE = "浅草物语";
const DEFAULT_SITE_DESC =
  "浅草物语是一个专注于全栈工程、云与边缘原生、以及数字生活的个人数字化空间。在此记录技术沉淀与思考，与你一起成长。";

interface Env extends ApiEnv {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
}

interface PublicSeoSettings {
  site_title?: string;
  site_description?: string;
  site_og_image?: string;
  author_name?: string;
}

interface PostPrerenderData {
  title: string;
  excerpt: string;
  content: string;
  slug: string;
  tags: string[];
  coverImage?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PostSummaryItem {
  slug: string;
  title: string;
  excerpt?: string;
  createdAt?: string;
}

interface PagePrerenderData {
  slug: string;
  title: string;
  content: string;
  createdAt?: string;
  updatedAt?: string;
}

// ========== BEGIN LOCAL MOD: friend-link SSR for /page/link & /friends (浅草物语) ==========
const FRIEND_LINK_PATHS = new Set(["/page/link", "/page/link/", "/friends", "/friends/"]);

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildFriendLinkPrerenderBlock(links: { href: string; label: string }[]): string {
  const items = links
    .map(
      (l) =>
        `    <li><a href="${escapeHtml(l.href)}" rel="noopener noreferrer">${escapeHtml(l.label)}</a></li>`,
    )
    .join("\n");

  return [
    `<!-- LOCAL MOD: friend-link prerender for crawlers / mutual-link checkers; data from /api/friends -->`,
    `<nav id="friend-links-prerender" aria-label="Friend links" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0">`,
    `  <ul>`,
    items,
    `  </ul>`,
    `</nav>`,
  ].join("\n");
}

async function tryInjectFriendLinks(
  context: EventContext<Env, any, Record<string, unknown>>,
  request: Request,
): Promise<Response | null> {
  const url = new URL(request.url);
  try {
    const dataResponse = await fetchWithEdgeCache(
      context,
      `${url.origin}/api/friends`,
      120,
      async () => {
        const res = await fetchBackend(context.env, url, "/api/friends", {
          headers: { Accept: "application/json", "User-Agent": "MonolithFriendLinkPrerender/1.0" },
        });
        return res ?? new Response("[]", { status: 503 });
      },
    );
    if (!dataResponse.ok) return null;
    const entries = (await dataResponse.json()) as Array<{ name?: string; url?: string }>;
    const links = entries
      .filter((entry) => typeof entry.url === "string" && /^https?:\/\//i.test(entry.url))
      .map((entry) => ({ href: entry.url!, label: entry.name?.trim() || entry.url! }));
    if (!links.length) return null;

    const pageResponse = await context.next();
    const contentType = pageResponse.headers.get("content-type") || "";
    if (!contentType.includes("text/html")) return pageResponse;
    const html = await pageResponse.text();
    const injected = buildFriendLinkPrerenderBlock(links);
    const bodyEnd = html.lastIndexOf("</body>");
    const enhanced =
      bodyEnd >= 0 ? `${html.slice(0, bodyEnd)}${injected}${html.slice(bodyEnd)}` : `${html}${injected}`;

    const headers = new Headers(pageResponse.headers);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "public, max-age=120, s-maxage=300, stale-while-revalidate=600");
    headers.set("X-Robots-Tag", "index, follow");
    headers.set("X-Friend-Link-Prerender", String(links.length));
    return new Response(enhanced, {
      status: pageResponse.status,
      headers,
    });
  } catch {
    return null;
  }
}
// ========== END LOCAL MOD: friend-link SSR for /page/link & /friends ==========

const withSecurityHeaders: PagesFunction<Env> = async (context) => {
  const response = await context.next();
  const secured = new Response(response.body, response);
  if (new URL(context.request.url).protocol === "https:" && !secured.headers.has("Strict-Transport-Security")) {
    secured.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  }
  if (!secured.headers.has("X-Content-Type-Options")) {
    secured.headers.set("X-Content-Type-Options", "nosniff");
  }
  if (!secured.headers.has("Referrer-Policy")) {
    secured.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  if (!secured.headers.has("X-Frame-Options")) {
    secured.headers.set("X-Frame-Options", "DENY");
  }
  return secured;
};

function stripHtmlAndMarkdown(s: string): string {
  let result = s;
  let prev = "";
  while (prev !== result) {
    prev = result;
    result = result.replace(/<[^>]*>?/g, "");
  }
  return result
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripDefaultSeoTags(html: string): string {
  return html
    .replace(/<title>[^<]*<\/title>\s*/i, "")
    .replace(/<meta\s+(?:property|name)=["'](?:og:[^"']+|twitter:[^"']+|description)["']\s+content=[^>]*>\s*/gi, "")
    .replace(/<link\s+rel=["']canonical["']\s+href=[^>]*>\s*/gi, "");
}

function injectIntoRoot(html: string, innerHtml: string): string {
  return html.replace(/<div\s+id="root"([^>]*)><\/div>/i, `<div id="root"$1>${innerHtml}</div>`);
}

async function fetchIndexShell(context: EventContext<Env, any, Record<string, unknown>>, request: Request): Promise<string> {
  const indexUrl = new URL("/", request.url);
  const assetRes = await context.env.ASSETS.fetch(new Request(indexUrl.toString()));
  return assetRes.text();
}

async function fetchPublicSettingsCached(
  context: EventContext<Env, any, Record<string, unknown>>,
  origin: string,
): Promise<PublicSeoSettings> {
  try {
    const res = await fetchWithEdgeCache(context, `${origin}/api/settings/public`, 60, async () => {
      const r = await fetchBackend(context.env, origin, "/api/settings/public", {
        headers: { "User-Agent": "Monolith-Prerender/1.0" },
      });
      return r ?? new Response("{}", { status: 503 });
    });
    if (!res.ok) return {};
    return (await res.json()) as PublicSeoSettings;
  } catch {
    return {};
  }
}

function renderSeoMetaBlock(opts: {
  fullTitle: string;
  ogTitle: string;
  description: string;
  canonicalUrl: string;
  ogType: "website" | "article";
  siteTitle: string;
  ogImage: string;
  extraTags?: string[];
  jsonLd?: unknown[];
  noindex?: boolean;
}): string {
  const safeJsonLd = (data: unknown) => JSON.stringify(data).replace(/</g, "\\u003c");
  const lines = [
    `<title>${escapeHtml(opts.fullTitle)}</title>`,
    `<meta name="description" content="${escapeHtml(opts.description)}" />`,
    ...(opts.noindex ? [`<meta name="robots" content="noindex, nofollow" />`] : []),
    `<link rel="canonical" href="${escapeHtml(opts.canonicalUrl)}" />`,
    `<meta property="og:title" content="${escapeHtml(opts.ogTitle)}" />`,
    `<meta property="og:description" content="${escapeHtml(opts.description)}" />`,
    `<meta property="og:type" content="${opts.ogType}" />`,
    `<meta property="og:url" content="${escapeHtml(opts.canonicalUrl)}" />`,
    `<meta property="og:site_name" content="${escapeHtml(opts.siteTitle)}" />`,
    `<meta property="og:locale" content="zh_CN" />`,
    `<meta property="og:image" content="${escapeHtml(opts.ogImage)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeHtml(opts.ogTitle)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(opts.description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(opts.ogImage)}" />`,
    ...(opts.extraTags || []),
    ...(opts.jsonLd && opts.jsonLd.length > 0
      ? [
          `<script type="application/ld+json" data-seo="json-ld">${safeJsonLd(
            opts.jsonLd.length === 1 ? opts.jsonLd[0] : opts.jsonLd,
          )}</script>`,
        ]
      : []),
  ];
  return lines.join("\n    ");
}

function buildNotFoundResponse(html: string, title: string, siteTitle: string, canonicalUrl: string, ogImage: string): Response {
  const cleaned = stripDefaultSeoTags(html);
  const head = renderSeoMetaBlock({
    fullTitle: `${title} | ${siteTitle}`,
    ogTitle: title,
    description: "您访问的页面不存在或已被移除。",
    canonicalUrl,
    ogType: "website",
    siteTitle,
    ogImage,
    noindex: true,
  });
  const bodyHtml = `<main style="max-width:720px;margin:48px auto;padding:0 20px"><h1>${escapeHtml(title)}</h1><p>您访问的页面不存在或已被移除。</p><p><a href="/">返回首页</a></p></main>`;
  const finalHtml = injectIntoRoot(cleaned.replace("</head>", `    ${head}\n  </head>`), bodyHtml);
  return new Response(finalHtml, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Vary": "User-Agent",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

const prerender: PagesFunction<Env> = async (context) => {
  const { request } = context;
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return context.next();
  }

  const url = new URL(request.url);
  const pathname = url.pathname;

  // 1. 友链页（全 UA 注入 #friend-links-prerender，支持 /page/link 与 /friends）
  if (FRIEND_LINK_PATHS.has(pathname)) {
    const injected = await tryInjectFriendLinks(context, request);
    if (injected) return injected;
    return context.next();
  }

  // 2. 爬虫识别（含微信/QQ/国内搜索引擎/AI 爬虫）
  const ua = request.headers.get("user-agent") || "";
  if (!BOT_UA_REGEX.test(ua)) {
    return context.next();
  }

  const siteOrigin = url.origin;
  const settings = await fetchPublicSettingsCached(context, siteOrigin);
  const siteTitle = settings.site_title?.trim() || DEFAULT_SITE_TITLE;
  const siteDesc = settings.site_description?.trim() || DEFAULT_SITE_DESC;
  const defaultOgImage = resolveAbsoluteUrl(siteOrigin, settings.site_og_image, "/og-default.png");
  const authorName = settings.author_name?.trim() || siteTitle;

  // 3. 文章页 /posts/:slug
  const postMatch = pathname.match(/^\/posts\/([^/]+)$/);
  if (postMatch) {
    const slug = postMatch[1];
    try {
      const apiRes = await fetchBackend(context.env, request.url, `/api/posts/${encodeURIComponent(slug)}`, {
        headers: {
          "User-Agent": "Monolith-Prerender/1.0",
          "X-Monolith-Prerender": "1",
        },
      });
      if (!apiRes) return context.next();
      if (apiRes.status === 404) {
        const shell = await fetchIndexShell(context, request);
        return buildNotFoundResponse(shell, "文章未找到", siteTitle, `${siteOrigin}${pathname}`, defaultOgImage);
      }
      if (!apiRes.ok) return context.next();

      const post = (await apiRes.json()) as PostPrerenderData;
      const plainText = post.content ? stripHtmlAndMarkdown(post.content) : "";
      const description = (post.excerpt?.trim() || plainText.slice(0, 160) || siteDesc).slice(0, 220);
      const canonicalUrl = `${siteOrigin}/posts/${post.slug}`;
      const ogImage = resolveAbsoluteUrl(siteOrigin, post.coverImage || settings.site_og_image, "/og-default.png");
      const publishedIso = toIso8601Utc(post.createdAt);
      const modifiedIso = toIso8601Utc(post.updatedAt || post.createdAt);

      const extraTags = [
        ...(publishedIso ? [`<meta property="article:published_time" content="${escapeHtml(publishedIso)}" />`] : []),
        ...(modifiedIso ? [`<meta property="article:modified_time" content="${escapeHtml(modifiedIso)}" />`] : []),
        ...(post.tags || []).map((tag) => `<meta property="article:tag" content="${escapeHtml(tag)}" />`),
      ];
      const jsonLd = [
        {
          "@context": "https://schema.org",
          "@type": "BlogPosting",
          headline: post.title,
          description,
          url: canonicalUrl,
          mainEntityOfPage: canonicalUrl,
          image: ogImage,
          ...(publishedIso ? { datePublished: publishedIso } : {}),
          ...(modifiedIso ? { dateModified: modifiedIso } : {}),
          author: { "@type": "Person", name: authorName },
          publisher: { "@type": "Organization", name: siteTitle },
          ...(post.tags?.length ? { keywords: post.tags.join(", ") } : {}),
        },
        {
          "@context": "https://schema.org",
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "首页", item: `${siteOrigin}/` },
            { "@type": "ListItem", position: 2, name: post.title, item: canonicalUrl },
          ],
        },
      ];

      let html = stripDefaultSeoTags(await fetchIndexShell(context, request));
      const head = renderSeoMetaBlock({
        fullTitle: `${post.title} | ${siteTitle}`,
        ogTitle: post.title,
        description,
        canonicalUrl,
        ogType: "article",
        siteTitle,
        ogImage,
        extraTags,
        jsonLd,
      });
      const tagsHtml = (post.tags || []).map((t) => `<span>${escapeHtml(t)}</span>`).join(" · ");
      const semanticBody = [
        `<article style="max-width:760px;margin:32px auto;padding:0 20px">`,
        `  <nav aria-label="Breadcrumb"><a href="/">首页</a> / <span>${escapeHtml(post.title)}</span></nav>`,
        `  <h1>${escapeHtml(post.title)}</h1>`,
        publishedIso ? `  <p><time datetime="${escapeHtml(publishedIso)}">${escapeHtml(publishedIso)}</time>${tagsHtml ? ` · ${tagsHtml}` : ""}</p>` : "",
        description ? `  <p>${escapeHtml(description)}</p>` : "",
        plainText ? `  <div>${escapeHtml(plainText.slice(0, 2000))}</div>` : "",
        `</article>`,
      ]
        .filter(Boolean)
        .join("\n");

      html = injectIntoRoot(html.replace("</head>", `    ${head}\n  </head>`), semanticBody);
      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=600, s-maxage=600",
          "Vary": "User-Agent",
          "X-Robots-Tag": "index, follow",
        },
      });
    } catch {
      return context.next();
    }
  }

  // 4. 独立页 /page/:slug（非 link）
  const pageMatch = pathname.match(/^\/page\/([^/]+)$/);
  if (pageMatch) {
    const slug = pageMatch[1];
    try {
      const apiRes = await fetchBackend(context.env, request.url, `/api/pages/${encodeURIComponent(slug)}`, {
        headers: { "User-Agent": "Monolith-Prerender/1.0" },
      });
      if (!apiRes) return context.next();
      if (apiRes.status === 404) {
        const shell = await fetchIndexShell(context, request);
        return buildNotFoundResponse(shell, "页面不存在", siteTitle, `${siteOrigin}${pathname}`, defaultOgImage);
      }
      if (!apiRes.ok) return context.next();
      const page = (await apiRes.json()) as PagePrerenderData;
      const plainText = page.content ? stripHtmlAndMarkdown(page.content) : "";
      const description = plainText.slice(0, 160) || `${page.title} — ${siteTitle}`;
      const canonicalUrl = `${siteOrigin}/page/${page.slug}`;
      let html = stripDefaultSeoTags(await fetchIndexShell(context, request));
      const head = renderSeoMetaBlock({
        fullTitle: `${page.title} | ${siteTitle}`,
        ogTitle: page.title,
        description,
        canonicalUrl,
        ogType: "website",
        siteTitle,
        ogImage: defaultOgImage,
      });
      const semanticBody = `<article style="max-width:760px;margin:32px auto;padding:0 20px"><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(plainText.slice(0, 1500))}</p></article>`;
      html = injectIntoRoot(html.replace("</head>", `    ${head}\n  </head>`), semanticBody);
      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=600, s-maxage=600",
          "Vary": "User-Agent",
          "X-Robots-Tag": "index, follow",
        },
      });
    } catch {
      return context.next();
    }
  }

  // 5. 首页、归档、关于、留言板、隐私政策
  const staticPages: Record<string, { title: string; desc: string; jsonLd?: unknown[] }> = {
    "/": {
      title: siteTitle,
      desc: siteDesc,
      jsonLd: [
        {
          "@context": "https://schema.org",
          "@type": "WebSite",
          name: siteTitle,
          url: siteOrigin,
          description: siteDesc,
          potentialAction: {
            "@type": "SearchAction",
            target: `${siteOrigin}/?q={search_term_string}`,
            "query-input": "required name=search_term_string",
          },
        },
      ],
    },
    "/archive": {
      title: `归档 | ${siteTitle}`,
      desc: `${siteTitle}全部文章时间线归档索引。`,
    },
    "/about": {
      title: `关于我 | ${siteTitle}`,
      desc: `关于${authorName} —— 计算机科学学生、折腾型极客、INTP-A 逻辑学家。`,
      jsonLd: [
        {
          "@context": "https://schema.org",
          "@type": "ProfilePage",
          name: `关于 ${authorName}`,
          url: `${siteOrigin}/about`,
          mainEntity: { "@type": "Person", name: authorName },
        },
      ],
    },
    "/guestbook": {
      title: `留言板 | ${siteTitle}`,
      desc: `在 ${siteTitle} 留下问候、反馈或交流。`,
    },
    "/privacy": {
      title: `隐私政策 | ${siteTitle}`,
      desc: `${siteTitle} 的数据收集与隐私保护政策。`,
    },
  };

  const meta = staticPages[pathname];
  if (!meta) {
    return context.next();
  }

  try {
    let listHtml = "";
    if (pathname === "/" || pathname === "/archive") {
      const postsRes = await fetchWithEdgeCache(context, `${siteOrigin}/api/posts`, 60, async () => {
        const r = await fetchBackend(context.env, request.url, "/api/posts", {
          headers: { "User-Agent": "Monolith-Prerender/1.0" },
        });
        return r ?? new Response("[]", { status: 503 });
      });
      if (postsRes.ok) {
        const posts = (await postsRes.json()) as PostSummaryItem[];
        const items = posts
          .slice(0, 30)
          .map(
            (p) =>
              `<li><a href="/posts/${escapeHtml(p.slug)}">${escapeHtml(p.title)}</a>${p.excerpt ? `<p>${escapeHtml(p.excerpt)}</p>` : ""}</li>`,
          )
          .join("\n");
        listHtml = `<section><h2>最新文章</h2><ul>${items}</ul></section>`;
      }
    }

    let html = stripDefaultSeoTags(await fetchIndexShell(context, request));
    const head = renderSeoMetaBlock({
      fullTitle: pathname === "/" ? `${siteTitle} — ${siteDesc}` : meta.title,
      ogTitle: pathname === "/" ? siteTitle : meta.title.replace(` | ${siteTitle}`, ""),
      description: meta.desc,
      canonicalUrl: `${siteOrigin}${pathname}`,
      ogType: "website",
      siteTitle,
      ogImage: defaultOgImage,
      jsonLd: meta.jsonLd,
    });
    const semanticBody = [
      `<main style="max-width:960px;margin:32px auto;padding:0 20px">`,
      `  <nav><a href="/">首页</a> · <a href="/archive">归档</a> · <a href="/friends">友链</a> · <a href="/guestbook">留言</a> · <a href="/about">关于</a> · <a href="/rss.xml">RSS</a></nav>`,
      `  <h1>${escapeHtml(pathname === "/" ? siteTitle : meta.title.replace(` | ${siteTitle}`, ""))}</h1>`,
      `  <p>${escapeHtml(meta.desc)}</p>`,
      listHtml,
      `</main>`,
    ].join("\n");

    html = injectIntoRoot(html.replace("</head>", `    ${head}\n  </head>`), semanticBody);
    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=600",
        "Vary": "User-Agent",
        "X-Robots-Tag": "index, follow",
      },
    });
  } catch {
    return context.next();
  }
};

export const onRequest = [withSecurityHeaders, prerender];
