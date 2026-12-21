import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createPool, migrate } from "../db.js";
import { registerMcpAdminRoutes } from "./admin.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)("API écran MCP : état sans secret, révocation locale, audit", async () => {
  const pool = createPool(url!);
  const app = Fastify();
  const user = randomUUID();
  const raw = JSON.stringify({ origin: "https://infra.example.org", issuer: "https://auth.example.org/o/infra/", jwks: "https://auth.example.org/jwks/",
    grants: [{ client: "claude", subject: "subject-1234567890", user, hosts: "*", stacks: "*", create: true, updates: false }] });
  try {
    await migrate(pool);
    await pool.query("INSERT INTO users(id,email,role) VALUES($1,$2,'operator')", [user, user + "@example.org"]);
    registerMcpAdminRoutes(app, { pool, auth: async () => undefined, raw });
    const status = async () => (await app.inject({ method: "GET", url: "/api/v1/mcp/status" })).json();
    const first = await status();
    expect(first.enabled).toBe(true);
    expect(first.url).toBe("https://infra.example.org/mcp");
    expect(first.grants[0].subject).not.toBe("subject-1234567890");
    expect(first.grants[0].destroy).toBe(false);
    expect(first.grants[0].revoked).toBeNull();
    const body = { client: "claude", subject: "subject-1234567890" };
    expect((await app.inject({ method: "POST", url: "/api/v1/mcp/grants/revoke", payload: { client: "x", subject: "y" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/v1/mcp/grants/revoke", payload: body })).statusCode).toBe(200);
    expect((await status()).grants[0].revoked).not.toBeNull();
    expect((await app.inject({ method: "POST", url: "/api/v1/mcp/grants/restore", payload: body })).statusCode).toBe(200);
    expect((await status()).grants[0].revoked).toBeNull();
    const events = (await app.inject({ method: "GET", url: "/api/v1/mcp/audit" })).json().events as { action: string }[];
    expect(events.map(e => e.action)).toContain("mcp.grant.revoke");
  } finally {
    await pool.query("DELETE FROM mcp_revocations");
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
    await app.close();
    await pool.end();
  }
});
