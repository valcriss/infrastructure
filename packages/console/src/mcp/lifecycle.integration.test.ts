import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Fastify from "fastify";
import { generateKeyPair, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createPool, migrate } from "../db.js";
import { registerMcp } from "./server.js";
import type { Application } from "../applications.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)("MCP Lots 04/05 : lecture filtrée, plan, application, idempotence, droits", async () => {
  const pool = createPool(url!);
  const app = Fastify();
  const hostId = randomUUID(), other = randomUUID(), user = randomUUID();
  const origin = "https://infra.example.org", issuer = "https://auth.example.org/o/infra/";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const sign = (scope: string) => new SignJWT({ scope, client_id: "claude", iss: issuer, sub: "alice", aud: origin + "/mcp", exp: Math.floor(Date.now() / 1000) + 600 })
    .setProtectedHeader({ alg: "RS256" }).setIssuedAt().sign(privateKey);
  const created: { type: string; key?: string; revision?: number }[] = [];
  const ops = { list: async () => [], get: async () => null,
    create: async (i: { type: string; idempotencyKey?: string; revision?: number }) => {
      const prior = created.find(c => c.key === i.idempotencyKey);
      if (!prior) created.push({ type: i.type, ...(i.idempotencyKey ? { key: i.idempotencyKey } : {}), ...(i.revision ? { revision: i.revision } : {}) });
      return { operation: { id: randomUUID(), status: "running" }, created: !prior };
    } };
  try {
    await migrate(pool);
    await pool.query("INSERT INTO users(id,email,role) VALUES($1,$2,'operator')", [user, user + "@example.org"]);
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES($1,'test','x'),($2,'hidden','y')", [hostId, other]);
    registerMcp(app, JSON.stringify({ origin, issuer, jwks: issuer + "jwks/",
      grants: [{ user, client: "claude", subject: "alice", hosts: [hostId], stacks: "*", create: true, updates: true }] }),
      pool, async () => [] as Application[],
      { ops, watcher: {}, candidates: {}, scans: {}, simulations: {},
        diagnostics: { isOnline: (id: string) => id === hostId, logs: { start: () => ({ stop() {} }) },
          metrics: { series: async () => ({ rangeSec: 1, stepSec: 1, containers: [] }) }, dashboard: { snapshot: async () => ({ alerts: [] }) } },
      } as unknown as Parameters<typeof registerMcp>[4], async () => publicKey);
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const connect = async (scope: string) => {
      const c = new Client({ name: "t", version: "1" });
      await c.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + await sign(scope) } } }));
      return c;
    };
    const call = async (c: Client, name: string, args: object) => {
      const r = await c.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0]!.text;
      return { error: !!r.isError, body: text.startsWith("MCP error") ? { error: text } : JSON.parse(text) };
    };
    const reader = await connect("infra:read");
    const writer = await connect("infra:read infra:create infra:updates");
    try {
      const readerTools = (await reader.listTools()).tools.map(t => t.name);
      expect(readerTools).toEqual(expect.arrayContaining(["get_stack_config", "get_logs", "get_health", "get_metrics", "list_alerts", "get_host", "list_revisions", "get_revision"]));
      for (const t of ["preview_change", "apply_change", "deploy_stack", "stop_stack", "restore_revision", "preview_stack_creation"]) expect(readerTools).not.toContain(t);
      expect((await writer.listTools()).tools.map(t => t.name)).toEqual(expect.arrayContaining(["preview_change", "apply_change", "deploy_stack", "restart_stack"]));

      const base = "services:\n  web:\n    image: nginx:1.27\n    environment:\n      DB_PASSWORD: hunter2\n";
      const compose = base + "    networks:\n      edge: {}\nnetworks:\n  edge: {}\n";
      const name = "t-" + hostId.slice(0, 8);
      expect((await call(writer, "preview_stack_creation", { name, hostId: other, compose })).error).toBe(true);
      expect((await call(writer, "preview_stack_creation", { name, hostId, compose: base + "    privileged: true\n" })).error).toBe(true);
      const preview = await call(writer, "preview_stack_creation", { name, hostId, compose, variables: { API_TOKEN: { value: "s3cr3t", sensitive: true } } });
      expect(JSON.stringify(preview.body)).not.toMatch(/s3cr3t/);
      expect((await pool.query("SELECT 1 FROM stacks WHERE name=$1", [name])).rowCount).toBe(0);
      expect((await call(writer, "confirm_stack_creation", { planId: preview.body.planId })).error).toBe(false);
      const second = await call(writer, "confirm_stack_creation", { planId: preview.body.planId });
      expect(second.body.replayed).toBe(true);
      const stackId = (await pool.query("SELECT id FROM stacks WHERE name=$1", [name])).rows[0].id as string;
      expect((await pool.query("SELECT 1 FROM stacks WHERE name=$1", [name])).rowCount).toBe(1);

      const cfg = await call(reader, "get_stack_config", { stackId, includeCompose: true });
      expect(JSON.stringify(cfg.body)).not.toMatch(/hunter2|s3cr3t/);
      expect(cfg.body.revision).toBe(1);

      const change = { kind: "environment", service: "web", set: { LOG_LEVEL: "debug" } };
      expect((await call(writer, "preview_change", { stackId, expectedRevision: 9, change })).error).toBe(true);
      expect((await call(writer, "preview_change", { stackId: randomUUID(), expectedRevision: 1, change })).error).toBe(true);
      expect((await call(writer, "preview_change", { stackId, expectedRevision: 1, change: { kind: "compose", compose: base + "    network_mode: host\n" } })).error).toBe(true);
      const masked = await call(writer, "preview_change", { stackId, expectedRevision: 1, change: { kind: "compose", compose: "services:\n  web:\n    image: nginx\n    environment:\n      DB_PASSWORD: ***\n" } });
      expect(masked.error).toBe(true);
      expect(JSON.stringify(masked.body)).toContain("valeurs masquées");
      expect((await call(writer, "preview_change", { stackId, expectedRevision: 1, change: { kind: "environment", service: "web", set: { DB_PASSWORD: "***" } } })).error).toBe(true);
      expect((await call(writer, "preview_change", { stackId, expectedRevision: 1, change: { kind: "network", service: "web", network: "nope", set: { gw_priority: -1 } } })).error).toBe(true);
      const net = await call(writer, "preview_change", { stackId, expectedRevision: 1, change: { kind: "network", service: "web", network: "edge", set: { gw_priority: -1 } } });
      expect(net.error, JSON.stringify(net.body)).toBe(false);
      expect(net.body.compose.diff.lines.join("\n")).toContain("gw_priority");
      expect(JSON.stringify(net.body)).not.toMatch(/hunter2/);
      const p = await call(writer, "preview_change", { stackId, expectedRevision: 1, change });
      expect(JSON.stringify(p.body)).not.toMatch(/hunter2/);
      expect(p.body.compose.diff.lines.join("\n")).toContain("LOG_LEVEL");
      expect((await call(reader, "apply_change", { planId: p.body.planId })).error).toBe(true);
      expect((await call(writer, "apply_change", { planId: p.body.planId })).body.revision).toBe(2);
      expect((await call(writer, "apply_change", { planId: p.body.planId })).body.replayed).toBe(true);
      expect((await pool.query("SELECT current_revision FROM stacks WHERE id=$1", [stackId])).rows[0].current_revision).toBe(2);
      const rev = await call(reader, "get_revision", { stackId, revision: 2, compareTo: 1 });
      expect(JSON.stringify(rev.body)).not.toMatch(/hunter2/);
      expect(rev.body.diff.lines.join("\n")).toContain("LOG_LEVEL");

      const dep = { stackId, revision: 2, idempotencyKey: "deploy-key-0001" };
      const a = await call(writer, "deploy_stack", dep), b = await call(writer, "deploy_stack", dep);
      expect(a.body.replayed).toBe(false);
      expect(b.body.replayed).toBe(true);
      expect(created).toHaveLength(1);
      expect((await call(writer, "deploy_stack", { ...dep, stackId: other })).error).toBe(true);

      expect((await call(writer, "abandon_revision", { stackId, revision: 2, reason: "test" })).error).toBe(false);
      expect((await call(writer, "restore_revision", { stackId, revision: 2 })).error).toBe(false);

      expect((await call(reader, "get_logs", { stackId })).body.available).toBe(true);
      expect((await call(reader, "get_health", { stackId })).body.diagnosis).toBe("no_data");
      expect((await call(reader, "get_host", { hostId: other })).error).toBe(true);
      expect((await call(reader, "get_host", { hostId })).body.agent.online).toBe(true);
      const audits = await pool.query("SELECT action FROM audit_events WHERE action LIKE 'mcp.%' ");
      expect(audits.rows.map(r => r.action)).toEqual(expect.arrayContaining(["mcp.apply_change", "mcp.deploy_stack"]));
    } finally {
      await reader.close(); await writer.close();
    }
  } finally {
    await app.close();
    await pool.query("DELETE FROM stacks WHERE host_id IN ($1,$2)", [hostId, other]);
    await pool.query("DELETE FROM hosts WHERE id IN ($1,$2)", [hostId, other]);
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
    await pool.end();
  }
}, 30_000);
