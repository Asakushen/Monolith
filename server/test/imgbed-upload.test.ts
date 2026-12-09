import { describe, expect, it } from "vitest";
import { sign } from "hono/jwt";
import { app } from "../src/index";
import { ImgbedAdapter } from "../src/storage/object/imgbed";
import { createImgbedAdapter } from "../src/storage/factory";
import { createTrackingMockD1 } from "./helpers/mock-d1";

const TEST_SECRET = "test-jwt-secret";

function makeTrackedBucket(seed: Record<string, { body: string; contentType: string }> = {}) {
  const putCalls: string[] = [];
  return {
    putCalls,
    bucket: {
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
      async put(key: string) {
        putCalls.push(key);
      },
      async delete() {},
      async list() {
        return { objects: [] };
      },
    },
  };
}

async function createAdminToken(): Promise<string> {
  return sign(
    { sub: "admin", scope: "admin", exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET,
  );
}

describe("ImgbedAdapter publicOrigin & IMGBED_DEFAULT_UPLOAD", () => {
  it("ImgbedAdapter.ownsUrl checks upload origin and optional publicOrigin", () => {
    const withPublic = new ImgbedAdapter({
      uploadUrl: "https://pic.bxyz.de/api/v1/upload",
      publicOrigin: "https://s3.bxxb.de",
    });
    expect(withPublic.ownsUrl("https://pic.bxyz.de/file/a.webp")).toBe(true);
    expect(withPublic.ownsUrl("https://s3.bxxb.de/img/a.webp")).toBe(true);
    expect(withPublic.ownsUrl("https://other.example/a.webp")).toBe(false);

    const withoutPublic = new ImgbedAdapter({
      uploadUrl: "https://pic.bxyz.de/api/v1/upload",
    });
    expect(withoutPublic.ownsUrl("https://pic.bxyz.de/file/a.webp")).toBe(true);
    expect(withoutPublic.ownsUrl("https://s3.bxxb.de/img/a.webp")).toBe(false);
  });

  it("createImgbedAdapter forwards IMGBED_PUBLIC_ORIGIN and rejects invalid/non-HTTPS values", () => {
    const adapter = createImgbedAdapter({
      IMGBED_UPLOAD_URL: "https://pic.bxyz.de/api/v1/upload",
      IMGBED_PUBLIC_ORIGIN: "https://s3.bxxb.de/prefix-ignored",
    });
    expect(adapter.ownsUrl("https://s3.bxxb.de/img/20261209/a.webp")).toBe(true);

    expect(() =>
      createImgbedAdapter({
        IMGBED_UPLOAD_URL: "https://pic.bxyz.de/api/v1/upload",
        IMGBED_PUBLIC_ORIGIN: "not-a-url",
      }),
    ).toThrow(/IMGBED_PUBLIC_ORIGIN/);

    expect(() =>
      createImgbedAdapter({
        IMGBED_UPLOAD_URL: "https://pic.bxyz.de/api/v1/upload",
        IMGBED_PUBLIC_ORIGIN: "http://s3.bxxb.de",
      }),
    ).toThrow(/https:\/\//);

    const localAdapter = createImgbedAdapter({
      IMGBED_UPLOAD_URL: "https://pic.bxyz.de/api/v1/upload",
      IMGBED_PUBLIC_ORIGIN: "http://127.0.0.1:8095",
    });
    expect(localAdapter.ownsUrl("http://127.0.0.1:8095/img/a.webp")).toBe(true);
  });

  it("routes POST /api/admin/upload to imgbed without writing R2 when IMGBED_DEFAULT_UPLOAD=true", async () => {
    const { d1 } = createTrackingMockD1();
    const { bucket, putCalls } = makeTrackedBucket();
    const token = await createAdminToken();
    const originalFetch = globalThis.fetch;
    const captured: { url: string; method: string; auth: string | null }[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        method: init?.method || "GET",
        auth: headers.get("Authorization"),
      });
      return new Response(
        JSON.stringify({
          status: true,
          data: { links: { url: "https://s3.bxxb.de/img/20261209/mock.webp" } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const form = new FormData();
      form.append("file", new Blob(["fake-webp"], { type: "image/webp" }), "sample.webp");

      const res = await app.request(
        "https://www.chillg.de/api/admin/upload",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        },
        {
          DB: d1,
          BUCKET: bucket,
          JWT_SECRET: TEST_SECRET,
          AUTO_SCHEMA_MIGRATION: "false",
          IMGBED_DEFAULT_UPLOAD: "true",
          IMGBED_UPLOAD_URL: "https://pic.bxyz.de/api/v1/upload",
          IMGBED_TOKEN: "test-luma-tok",
          IMGBED_JSON_PATH: "data.links.url",
        } as never,
      );

      expect(res.status).toBe(200);
      const data = await res.json() as { url: string; key: string };
      expect(data.url).toBe("https://s3.bxxb.de/img/20261209/mock.webp");
      expect(data.key).toMatch(/^uploads\/.+\.webp$/);
      expect(captured).toEqual([
        {
          url: "https://pic.bxyz.de/api/v1/upload",
          method: "POST",
          auth: "Bearer test-luma-tok",
        },
      ]);
      expect(putCalls).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uploads to R2 and returns /cdn/uploads/* when IMGBED_DEFAULT_UPLOAD is unset", async () => {
    const { d1 } = createTrackingMockD1();
    const { bucket, putCalls } = makeTrackedBucket();
    const token = await createAdminToken();
    const form = new FormData();
    form.append("file", new Blob(["fake-png"], { type: "image/png" }), "sample.png");

    const res = await app.request(
      "https://www.chillg.de/api/admin/upload",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
      {
        DB: d1,
        BUCKET: bucket,
        JWT_SECRET: TEST_SECRET,
        AUTO_SCHEMA_MIGRATION: "false",
      } as never,
    );

    expect(res.status).toBe(200);
    const data = await res.json() as { url: string; key: string };
    expect(data.url).toMatch(/^\/cdn\/uploads\/.+\.png$/);
    expect(putCalls.length).toBe(1);
    expect(putCalls[0]).toBe(data.key);
  });

  it("returns 400 and does not fall back to R2 when IMGBED_DEFAULT_UPLOAD=true without IMGBED_UPLOAD_URL", async () => {
    const { d1 } = createTrackingMockD1();
    const { bucket, putCalls } = makeTrackedBucket();
    const token = await createAdminToken();
    const form = new FormData();
    form.append("file", new Blob(["fake-png"], { type: "image/png" }), "sample.png");

    const res = await app.request(
      "https://www.chillg.de/api/admin/upload",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
      {
        DB: d1,
        BUCKET: bucket,
        JWT_SECRET: TEST_SECRET,
        AUTO_SCHEMA_MIGRATION: "false",
        IMGBED_DEFAULT_UPLOAD: "true",
      } as never,
    );

    expect(res.status).toBe(400);
    expect(putCalls).toEqual([]);
  });

  it("still serves legacy /cdn/uploads/* from R2 when IMGBED_DEFAULT_UPLOAD=true", async () => {
    const { d1 } = createTrackingMockD1();
    const { bucket } = makeTrackedBucket({
      "uploads/legacy.png": { body: "legacy-bytes", contentType: "image/png" },
    });

    const res = await app.request(
      "https://www.chillg.de/cdn/uploads/legacy.png",
      { method: "GET" },
      {
        DB: d1,
        BUCKET: bucket,
        AUTO_SCHEMA_MIGRATION: "false",
        IMGBED_DEFAULT_UPLOAD: "true",
      } as never,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("legacy-bytes");
  });
});
