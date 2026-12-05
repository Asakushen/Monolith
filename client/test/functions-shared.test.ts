import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { fetchBackend, type ApiEnv } from "../functions/_shared.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("fetchBackend preserves public request origin when using Service Binding", async () => {
  const seenUrls: string[] = [];
  const fakeBinding = {
    async fetch(input: RequestInfo | URL) {
      seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return new Response("ok", { status: 200 });
    },
  } as unknown as ApiEnv["API"];

  await fetchBackend(
    { API: fakeBinding },
    "https://www.chillg.de/sitemap.xml",
    "/sitemap.xml",
  );
  await fetchBackend(
    { API: fakeBinding },
    new URL("https://www.chillg.de/posts/hello"),
    "//evil.example/steal",
  );

  assert.deepEqual(seenUrls, [
    "https://www.chillg.de/sitemap.xml",
    "https://www.chillg.de//evil.example/steal",
  ]);
  for (const url of seenUrls) {
    assert.equal(url.includes("monolith-server.internal"), false);
  }
});

test("fetchBackend falls back to trimmed API_BASE or returns null when unconfigured", async () => {
  const seenUrls: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    seenUrls.push(String(input));
    return new Response("ok", { status: 200 });
  });

  await fetchBackend(
    { API_BASE: "https://worker.example.com///" },
    "https://www.chillg.de/rss.xml",
    "rss.xml",
  );
  assert.deepEqual(seenUrls, ["https://worker.example.com/rss.xml"]);

  const unconfigured = await fetchBackend({}, "https://www.chillg.de/robots.txt", "/robots.txt");
  assert.equal(unconfigured, null);
});
