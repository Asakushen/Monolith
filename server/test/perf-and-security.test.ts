import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../src/storage/factory.ts";
import { app } from "../src/index.ts";
import { TursoAdapter } from "../src/storage/db/turso.ts";

function createBaselineSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY, slug TEXT, title TEXT, content TEXT, excerpt TEXT, cover_color TEXT,
      published INTEGER, listed INTEGER, created_at TEXT, updated_at TEXT, view_count INTEGER DEFAULT 0,
      pinned INTEGER DEFAULT 0, publish_at TEXT, series_slug TEXT, series_order INTEGER DEFAULT 0, category TEXT DEFAULT '',
      cover_image TEXT DEFAULT '', card_width INTEGER DEFAULT 100, card_height INTEGER DEFAULT 220
    );
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
    CREATE TABLE post_tags (post_id INTEGER, tag_id INTEGER, PRIMARY KEY (post_id, tag_id));
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE pages (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, content TEXT, sort_order INTEGER, published INTEGER, show_in_nav INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INTEGER, author_name TEXT, author_email TEXT, content TEXT, approved INTEGER, parent_id INTEGER, is_admin INTEGER, created_at TEXT);
    CREATE TABLE guestbook_messages (id INTEGER PRIMARY KEY, author_name TEXT, author_email TEXT, content TEXT, approved INTEGER, created_at TEXT);
    CREATE TABLE friend_links (id INTEGER PRIMARY KEY, name TEXT, url TEXT, description TEXT, avatar_url TEXT, owner_name TEXT, owner_email TEXT, status TEXT, source TEXT, sort_order INTEGER, created_at TEXT, updated_at TEXT, reviewed_at TEXT);
    CREATE TABLE post_versions (id INTEGER PRIMARY KEY, post_id INTEGER, title TEXT, content TEXT, excerpt TEXT, created_at TEXT);
    CREATE TABLE reactions (id INTEGER PRIMARY KEY, post_slug TEXT, type TEXT, ip_hash TEXT, created_at TEXT);
    CREATE TABLE visits (id INTEGER PRIMARY KEY, path TEXT, country TEXT, referer_domain TEXT, device_type TEXT, created_at TEXT);
    CREATE TABLE daily_views (date TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
    INSERT INTO posts (id, slug, title, content, published, listed) VALUES (1, 'hello', 'Hello', 'Body', 1, 1);
  `);
  return sqlite;
}

function createTrackingMockD1(sqlite: DatabaseSync) {
  const queries: string[] = [];
  const d1 = {
    prepare(query: string) {
      return {
        _query: query,
        _params: [] as unknown[],
        bind(...params: unknown[]) {
          this._params = params;
          return this;
        },
        async run() {
          queries.push(this._query);
          const stmt = sqlite.prepare(this._query);
          const results = stmt.all(...(this._params as never[]));
          return { results, success: true, meta: { changes: 0 } };
        },
        async all() {
          queries.push(this._query);
          const stmt = sqlite.prepare(this._query);
          const results = stmt.all(...(this._params as never[]));
          return { results, success: true, meta: { changes: 0 } };
        },
        async raw() {
          queries.push(this._query);
          const stmt = sqlite.prepare(this._query);
          const rows = stmt.all(...(this._params as never[])) as Record<string, unknown>[];
          return rows.map((row) => Object.values(row));
        },
      };
    },
  };
  return { d1, queries };
}

let tempDir: string | null = null;
afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

test("D1Adapter skips all DDL/PRAGMA ensure queries when AUTO_SCHEMA_MIGRATION=false", async () => {
  const sqlite = createBaselineSqlite();
  const mock = createTrackingMockD1(sqlite);

  const db = await createDatabase({ DB: mock.d1, AUTO_SCHEMA_MIGRATION: "false" });
  mock.queries.length = 0;

  await db.getPublishedPages();
  await db.getViewStats(1);
  await db.incrementViewCount("hello");
  await db.getApprovedComments("hello");
  await db.getApprovedFriendLinks();
  await db.recordVisit({ path: "/posts/hello", country: "US", refererDomain: "", deviceType: "desktop" });
  await db.getRecentPublishedPosts(10);

  const ddlOrPragma = mock.queries.filter((q) =>
    /CREATE TABLE|CREATE INDEX|ALTER TABLE|pragma_table_info/i.test(q),
  );
  assert.deepEqual(ddlOrPragma, [], `Expected zero DDL/PRAGMA queries, got: ${ddlOrPragma.join(" | ")}`);

  // getRecentPublishedPosts must not pull post content column
  const rssQuery = mock.queries.find((q) => /FROM.*posts/i.test(q) && /listed/i.test(q));
  assert.ok(rssQuery, "Expected getRecentPublishedPosts query");
  assert.equal(/\bcontent\b/i.test(rssQuery), false, "getRecentPublishedPosts must not select content");
});

test("/cdn/* rejects non-uploads prefixes (e.g. backups/) and path traversal with 404", async () => {
  const storageCalls: string[] = [];
  const fakeBucket = {
    async get(key: string) {
      storageCalls.push(key);
      return {
        body: new ReadableStream(),
        size: 4,
        httpEtag: '"etag"',
        httpMetadata: { contentType: "application/json" },
        writeHttpMetadata() {},
      };
    },
  };
  const env = {
    DB_PROVIDER: "turso",
    TURSO_URL: "file::memory:",
    JWT_SECRET: "test-secret",
    BUCKET: fakeBucket,
  };
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

  const resBackup = await app.request("/cdn/backups/monolith-backup-2026.json", {}, env as never, ctx as never);
  assert.equal(resBackup.status, 404);

  const resTrav = await app.request("/cdn/uploads/../backups/secret.json", {}, env as never, ctx as never);
  assert.equal(resTrav.status, 404);

  assert.equal(storageCalls.length, 0, "Storage bucket must never be queried for forbidden keys");
});

test("GET /api/posts/:slug skips view_count increment for bots and prerender requests", async () => {
  tempDir = await mkdtemp(join(tmpdir(), "monolith-bot-view-"));
  const dbUrl = `file:${join(tempDir, "test.db")}`;
  const adapter = new TursoAdapter(dbUrl);
  await adapter.ensureCoreTables();
  await adapter.createPost({ slug: "bot-check", title: "Bot Check", content: "Hello", published: true });

  const pending: Promise<unknown>[] = [];
  const env = {
    DB_PROVIDER: "turso",
    TURSO_URL: dbUrl,
    JWT_SECRET: "test-secret",
    BUCKET: {},
  };
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} };

  const r1 = await app.request(
    "/api/posts/bot-check",
    { headers: { "User-Agent": "Googlebot/2.1" } },
    env as never,
    ctx as never,
  );
  assert.equal(r1.status, 200);

  const rGoogleOther = await app.request(
    "/api/posts/bot-check",
    { headers: { "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GoogleOther) Chrome/120.0.0.0 Safari/537.36" } },
    env as never,
    ctx as never,
  );
  assert.equal(rGoogleOther.status, 200);

  const r2 = await app.request(
    "/api/posts/bot-check",
    { headers: { "User-Agent": "Monolith-Prerender/1.0", "X-Monolith-Prerender": "1" } },
    env as never,
    ctx as never,
  );
  assert.equal(r2.status, 200);

  const r3 = await app.request(
    "/api/posts/bot-check",
    { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0" } },
    env as never,
    ctx as never,
  );
  assert.equal(r3.status, 200);

  await Promise.allSettled(pending);
  const postAfter = await adapter.getPostBySlug("bot-check");
  assert.equal(postAfter?.viewCount, 1, "Only real browser hit should increment view_count");

  const inAppUa = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) MicroMessenger/8.0.50 DingTalk/7.5";
  const rInApp = await app.request(
    "/api/posts/bot-check",
    { headers: { "User-Agent": inAppUa } },
    env as never,
    ctx as never,
  );
  assert.equal(rInApp.status, 200);
  await Promise.allSettled(pending);
  const postAfterInApp = await adapter.getPostBySlug("bot-check");
  assert.equal(postAfterInApp?.viewCount, 2, "In-app browser readers must still increment view_count");

  const rInAppPrerender = await app.request(
    "/api/posts/bot-check",
    { headers: { "User-Agent": inAppUa, "X-Monolith-Prerender": "1" } },
    env as never,
    ctx as never,
  );
  assert.equal(rInAppPrerender.status, 200);
  await Promise.allSettled(pending);
  const postAfterInAppPrerender = await adapter.getPostBySlug("bot-check");
  assert.equal(postAfterInAppPrerender?.viewCount, 2, "Prerender requests with in-app UAs must skip view writes");
});
