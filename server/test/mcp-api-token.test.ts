import { describe, expect, it } from "vitest";
import { sign } from "hono/jwt";
import { app } from "../src/index";
import { createBaselineSqlite, createTrackingMockD1 } from "./helpers/mock-d1";

const TEST_SECRET = "test-jwt-secret";

function makeMemoryBucket() {
  return {
    async get() {
      return null;
    },
    async put() {},
    async delete() {},
    async list() {
      return { objects: [] };
    },
  };
}

async function createAdminJwt(): Promise<string> {
  return sign(
    { sub: "admin", scope: "admin", exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET,
  );
}

describe("MCP_API_TOKEN admin authentication", () => {
  it("accepts a valid static MCP_API_TOKEN on /api/admin/* (including trimmed env whitespace)", async () => {
    const { d1 } = createTrackingMockD1();
    const bucket = makeMemoryBucket();

    const exactRes = await app.request(
      "https://www.chillg.de/api/admin/turnstile-status",
      { headers: { Authorization: "Bearer mcp_valid_token_123" } },
      {
        DB: d1,
        BUCKET: bucket,
        JWT_SECRET: TEST_SECRET,
        AUTO_SCHEMA_MIGRATION: "false",
        MCP_API_TOKEN: "mcp_valid_token_123",
      } as never,
    );
    expect(exactRes.status).toBe(200);
    expect(await exactRes.json()).toEqual({ secretConfigured: false });

    const trimmedRes = await app.request(
      "https://www.chillg.de/api/admin/turnstile-status",
      { headers: { Authorization: "Bearer mcp_valid_token_123" } },
      {
        DB: d1,
        BUCKET: bucket,
        JWT_SECRET: TEST_SECRET,
        AUTO_SCHEMA_MIGRATION: "false",
        MCP_API_TOKEN: "  mcp_valid_token_123\n",
      } as never,
    );
    expect(trimmedRes.status).toBe(200);
  });

  it("rejects wrong Bearer token, empty Bearer token, and missing Authorization header with 401", async () => {
    const { d1 } = createTrackingMockD1();
    const env = {
      DB: d1,
      BUCKET: makeMemoryBucket(),
      JWT_SECRET: TEST_SECRET,
      AUTO_SCHEMA_MIGRATION: "false",
      MCP_API_TOKEN: "mcp_valid_token_123",
    };

    for (const headers of [
      { Authorization: "Bearer wrong-token" },
      { Authorization: "Bearer " },
      {},
    ] as Record<string, string>[]) {
      const res = await app.request(
        "https://www.chillg.de/api/admin/turnstile-status",
        { headers },
        env as never,
      );
      expect(res.status).toBe(401);
    }
  });

  it("continues accepting HS256 admin JWT when MCP_API_TOKEN is configured", async () => {
    const { d1 } = createTrackingMockD1();
    const jwt = await createAdminJwt();

    const res = await app.request(
      "https://www.chillg.de/api/admin/turnstile-status",
      { headers: { Authorization: `Bearer ${jwt}` } },
      {
        DB: d1,
        BUCKET: makeMemoryBucket(),
        JWT_SECRET: TEST_SECRET,
        AUTO_SCHEMA_MIGRATION: "false",
        MCP_API_TOKEN: "mcp_valid_token_123",
      } as never,
    );
    expect(res.status).toBe(200);
  });

  it("rejects arbitrary Bearer and accepts HS256 admin JWT when MCP_API_TOKEN is unset or whitespace-only", async () => {
    const { d1 } = createTrackingMockD1();
    const bucket = makeMemoryBucket();
    const jwt = await createAdminJwt();

    for (const tokenEnv of [undefined, "   "]) {
      const env = {
        DB: d1,
        BUCKET: bucket,
        JWT_SECRET: TEST_SECRET,
        AUTO_SCHEMA_MIGRATION: "false",
        ...(tokenEnv !== undefined ? { MCP_API_TOKEN: tokenEnv } : {}),
      };

      const badRes = await app.request(
        "https://www.chillg.de/api/admin/turnstile-status",
        { headers: { Authorization: "Bearer arbitrary-token" } },
        env as never,
      );
      expect(badRes.status).toBe(401);

      const okRes = await app.request(
        "https://www.chillg.de/api/admin/turnstile-status",
        { headers: { Authorization: `Bearer ${jwt}` } },
        env as never,
      );
      expect(okRes.status).toBe(200);
    }
  });

  it("enforces turnstile_required on /api/auth/login while allowing MCP_API_TOKEN on /api/admin/*", async () => {
    const sqlite = createBaselineSqlite();
    sqlite.exec(`
      INSERT INTO settings (key, value) VALUES
        ('turnstile_enabled', 'true'),
        ('turnstile_sitekey', '0x4test');
    `);
    const { d1 } = createTrackingMockD1(sqlite);
    const env = {
      DB: d1,
      BUCKET: makeMemoryBucket(),
      JWT_SECRET: TEST_SECRET,
      ADMIN_PASSWORD: "admin-password",
      AUTO_SCHEMA_MIGRATION: "false",
      TURNSTILE_SECRET: "test-turnstile-secret",
      MCP_API_TOKEN: "test-mcp-token",
    };

    const loginRes = await app.request(
      "https://www.chillg.de/api/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "any" }),
      },
      env as never,
    );
    expect(loginRes.status).toBe(400);
    expect((await loginRes.json() as { code?: string }).code).toBe("turnstile_required");

    const adminRes = await app.request(
      "https://www.chillg.de/api/admin/turnstile-status",
      { headers: { Authorization: "Bearer test-mcp-token" } },
      env as never,
    );
    expect(adminRes.status).toBe(200);
    expect(await adminRes.json()).toEqual({ secretConfigured: true });
  });
});
