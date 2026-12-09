import { expect, it } from "vitest";
import { sign } from "hono/jwt";
import { app } from "../src/index";
import { buildCommentReplyEmail } from "../src/comment-notifications";
import { createTrackingMockD1 } from "./helpers/mock-d1";

const TEST_SECRET = "test-jwt-secret";

function makeMemoryBucket(seed: Record<string, { body: string; contentType: string }> = {}) {
  return {
    async get(key: string) {
      const entry = seed[key];
      if (!entry) return null;
      return {
        body: new Blob([entry.body]).stream(),
        httpMetadata: { contentType: entry.contentType },
        size: entry.body.length,
        httpEtag: '"etag"',
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", entry.contentType);
        },
      };
    },
    async put() {},
    async delete() {},
    async list() {
      return { objects: [] };
    },
  };
}

it("uses configured siteTitle and defaults to 浅草物语 in reply emails", () => {
  const custom = buildCommentReplyEmail({
    recipientName: "Alice",
    replyAuthorName: "Bob",
    replyContent: "Thanks",
    postTitle: "Hello",
    postSlug: "hello",
    parentCommentId: 1,
    siteOrigin: "https://www.chillg.de",
    siteTitle: "浅草测试",
  });
  expect(custom.subject).toBe("[浅草测试] 你在《Hello》的评论收到了回复");

  const fallback = buildCommentReplyEmail({
    recipientName: "Alice",
    replyAuthorName: "Bob",
    replyContent: "Thanks",
    postTitle: "Hello",
    postSlug: "hello",
    parentCommentId: 1,
    siteOrigin: "https://www.chillg.de",
  });
  expect(fallback.subject).toBe("[浅草物语] 你在《Hello》的评论收到了回复");
});

it("does not reflect untrusted origins on /api/auth/* CORS", async () => {
  const { d1 } = createTrackingMockD1();
  const res = await app.request(
    "https://www.chillg.de/api/auth/login",
    {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "POST",
      },
    },
    { DB: d1, BUCKET: makeMemoryBucket(), AUTO_SCHEMA_MIGRATION: "false" } as never,
  );
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://www.chillg.de");
});

it("rejects backup traversal names on r2-delete, r2-preview and r2-restore", async () => {
  const { d1 } = createTrackingMockD1();
  const token = await sign(
    { sub: "admin", exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET,
  );
  const env = {
    DB: d1,
    BUCKET: makeMemoryBucket(),
    JWT_SECRET: TEST_SECRET,
    AUTO_SCHEMA_MIGRATION: "false",
  };

  for (const endpoint of ["r2-delete", "r2-preview", "r2-restore"]) {
    const res = await app.request(
      `https://www.chillg.de/api/admin/backup/${endpoint}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: "../secret.json" }),
      },
      env as never,
    );
    expect(res.status).toBe(400);
  }
});

it("applies sandbox CSP on SVG assets served from /cdn/uploads/*", async () => {
  const { d1 } = createTrackingMockD1();
  const bucket = makeMemoryBucket({
    "uploads/icon.svg": { body: "<svg xmlns='http://www.w3.org/2000/svg'/>", contentType: "image/svg+xml" },
  });
  const res = await app.request(
    "https://www.chillg.de/cdn/uploads/icon.svg",
    { method: "GET" },
    { DB: d1, BUCKET: bucket, AUTO_SCHEMA_MIGRATION: "false" } as never,
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
});
