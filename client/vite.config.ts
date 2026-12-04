import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      // LOCAL MOD: public brand for PWA install name/icons
      includeAssets: ["favicon.png", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "og-default.png"],
      manifest: {
        name: "浅草物语",
        short_name: "浅草物语",
        description: "浅草物语是一个专注于全栈工程、云与边缘原生、以及数字生活的个人数字化空间。",
        lang: "zh-CN",
        theme_color: "#0a0a0f",
        background_color: "#0a0a0f",
        icons: [
          {
            src: "icon-192.png",
            sizes: "192x192",
            type: "image/png"
          },
          {
            src: "icon-512.png",
            sizes: "512x512",
            type: "image/png"
          }
        ]
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,ico,png,svg}"],
        // 排除分享大图、后台大包、KaTeX 字体与文章解析器，避免首屏抢占带宽
        globIgnores: [
          "**/og-default.png",
          "**/tracker.js",
          "**/assets/katex*",
          "**/assets/KaTeX_*",
          "**/assets/markdown-*",
          "**/assets/editor-*",
          "**/assets/settings-*",
          "**/assets/backup-*",
          "**/assets/analytics-*",
          "**/assets/seo-*",
          "**/assets/dashboard-*",
          "**/assets/media-*",
          "**/assets/pages-*",
          "**/assets/comments-*",
          "**/assets/admin-*",
        ],
        cleanupOutdatedCaches: true,
        navigateFallbackDenylist: [/^\/sitemap\.xml$/i, /^\/robots\.txt$/i, /^\/rss\.xml$/i, /^\/api\//i, /^\/cdn\//i],
        runtimeCaching: [
          {
            urlPattern: /\/(?:sitemap\.xml|robots\.txt|rss\.xml)$/i,
            handler: "NetworkOnly",
          },
          {
            urlPattern: /\/cdn\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "monolith-images",
              expiration: { maxEntries: 50, maxAgeSeconds: 30 * 24 * 60 * 60 },
              cacheableResponse: { statuses: [0, 200] }
            }
          },
          {
            urlPattern: /\/api\/(?!auth\/|admin\/).*/i,
            handler: "NetworkFirst",
            options: {
              cacheName: "monolith-api",
              expiration: { maxEntries: 100, maxAgeSeconds: 24 * 60 * 60 },
              networkTimeoutSeconds: 5,
              cacheableResponse: { statuses: [0, 200] }
            }
          }
        ]
      }
    })
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    proxy: {
      "/api": "http://localhost:8787",
      "/cdn": "http://localhost:8787",
      "/rss.xml": "http://localhost:8787",
      "/sitemap.xml": "http://localhost:8787",
      "/robots.txt": "http://localhost:8787",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/lucide-react")) return "icons";
          if (id.includes("node_modules/katex")) return "katex";
          return undefined;
        },
      },
    },
  },
});
