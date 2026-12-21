import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Fastify from "fastify";
import { generateKeyPair, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createPool, migrate } from "../db.js";
import { UpdateSimulations } from "../update-simulations.js";
import { ImageWatcher } from "../image-watch.js";
import { CandidateScans } from "../candidates.js";
import { registerMcp } from "./server.js";
import type { Application } from "../applications.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)("MCP OAuth, cloisonnement et création multiservice sans déploiement", async () => {
  const pool = createPool(url!);
  const app = Fastify();
  const hostId = randomUUID(), other = randomUUID(), user = randomUUID();
  const origin = "https://infra.example.org", issuer = "https://auth.example.org/o/infra/";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  let opStack = "";
  const opId = randomUUID();
  const sign = (extra = {}) => new SignJWT({ scope: "infra:read infra:create infra:updates", client_id: "claude",
    iss: issuer, sub: "alice", aud: origin + "/mcp", exp: Math.floor(Date.now()/1000) + 600, ...extra })
    .setProtectedHeader({ alg: "RS256" }).setIssuedAt().sign(privateKey);
  const post = (token: string, method = "tools/list", params = {}) => app.inject({
    method: "POST", url: "/mcp", headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  });
  try {
    await migrate(pool);
    await pool.query("INSERT INTO users(id,email,role) VALUES($1,$2,'operator')", [user, user + "@example.org"]);
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES($1,'test','x'),($2,'hidden','y')", [hostId, other]);
    const sent: unknown[] = [];
    const watcher = new ImageWatcher(pool, {} as never);
    const candidates = new CandidateScans(pool, {} as never,
      { isOnline: () => true, send: (_, msg) => { sent.push(msg); return true; } }, { authsFor: async () => [] });
    let manifestDigest = "sha256:" + "a".repeat(64);
    const registryClient = { resolvePlatform: async () => ({ manifestDigest, configDigest: "sha256:" + "b".repeat(64), indexDigest: null }) };
    const simulations = new UpdateSimulations(pool, { registry: registryClient, candidates } as unknown as ConstructorParameters<typeof UpdateSimulations>[1]);
    registerMcp(app, JSON.stringify({ origin, issuer, jwks: issuer + "jwks/",
      grants: [{ user, client: "claude", subject: "alice", hosts: [hostId], stacks: "*", create: true, updates: true }] }),
      pool, async () => [hostId, other].map(id => ({ hostId: id, name: id, compose: "secret", updatesAvailable: 1 } as unknown as Application)),
      { ops: { list: async () => [], get: async (id: string) => id === opId ? { id, stackId: opStack, type: "deploy", status: "running", revision: 1, createdAt: "x", finishedAt: null } : null }, watcher, candidates, simulations } as unknown as Parameters<typeof registerMcp>[4], async () => publicKey);
    for (const suffix of ["", "/mcp"]) expect((await app.inject("/.well-known/oauth-protected-resource" + suffix)).json().resource).toBe(origin + "/mcp");
    expect((await app.inject("/mcp")).headers["www-authenticate"]).toContain("resource_metadata");
    for (const extra of [{ exp: 1 }, { iss: "studio" }, { aud: "studio" }]) expect((await post(await sign(extra))).statusCode).toBe(401);
    for (const extra of [{ sub: "bob" }, { client_id: "other" }, { scope: "" }]) expect((await post(await sign(extra))).statusCode).toBe(403);
    const token = await sign();
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new Client({ name: "test", version: "1.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }));
      const tools = await client.listTools();
      expect(tools.tools.map(t => t.name)).toEqual(expect.arrayContaining(["list_hosts", "preview_update", "create_stack"]));
      const hosts = await client.callTool({ name: "list_hosts", arguments: {} });
      expect(JSON.stringify(hosts.content)).toContain(hostId);
      expect(JSON.stringify(hosts.content)).not.toContain(other);
    } finally {
      await client.close();
    }
    expect((await post(token, "initialize", { capabilities: {}, protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1" } })).json().result.serverInfo.name).toBe("infrastructure");
    expect((await post(await sign({ scope: "infra:read" }))).body).not.toContain("create_stack");
    for (const name of ["list_hosts", "list_stacks", "list_updates"]) {
      const body = (await post(token, "tools/call", { name, arguments: {} })).body;
      expect(body).toContain(hostId);
      expect(body).not.toContain(other);
      expect(body).not.toContain("secret");
    }
    const name = "test-" + hostId;
    const create = (id: string) => post(token, "tools/call", { name: "create_stack", arguments: { name, hostId: id,
      services: [{ name: "web", image: "nginx:1.27" }, { name: "db", image: "postgres:17" }] } });
    expect((await create(other)).json().result.isError).toBe(true);
    expect((await create(hostId)).json().result.isError).toBeFalsy();
    expect((await create(hostId)).json().result.isError).toBe(true);
    expect((await pool.query("SELECT current_revision,deployed_revision FROM stacks WHERE host_id=$1", [hostId])).rows)
      .toEqual([{ current_revision: 1, deployed_revision: null }]);
    const stackId = (await pool.query("SELECT id FROM stacks WHERE host_id=$1", [hostId])).rows[0].id;
    for (const tool of ["list_operations", "compare_versions", "get_available_versions", "get_update_policy"]) {
      expect((await post(token, "tools/call", { name: tool, arguments: { stackId } })).json().result.isError).toBeFalsy();
      expect((await post(token, "tools/call", { name: tool, arguments: { stackId: other } })).json().result.isError).toBe(true);
    }
    const simulate = async (stackIds: string[]) => (await post(token, "tools/call", { name: "simulate_updates", arguments: { stackIds } })).json().result;
    opStack = stackId;
    const follow = async (operationId: string, id = stackId) =>
      (await post(token, "tools/call", { name: "get_operation", arguments: { stackId: id, operationId } })).json().result;
    expect(JSON.parse((await follow(opId)).content[0].text)).toMatchObject({ status: "running", done: false });
    const missing = await follow(randomUUID());
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0].text).error).toMatchObject({ code: "not_found", retryable: false });
    expect((await follow(opId, other)).isError).toBe(true);
    expect((await simulate([stackId, other])).isError).toBe(true);
    expect(await simulations.history(stackId, 5)).toHaveLength(0);
    const { campaign } = JSON.parse((await simulate([stackId])).content[0].text);
    expect(await simulations.history(stackId, 5, campaign)).toMatchObject([{ status: "pending" }]);
    await post(token, "tools/call", { name: "cancel_update_simulation", arguments: { campaign } });
    expect(await simulations.history(stackId, 5, campaign)).toMatchObject([{ status: "cancelled" }]);
    const tool = async (name: string, args: object) =>
      (await post(token, "tools/call", { name, arguments: { stackId, service: "web", ...args } })).json().result;
    expect((await tool("set_version_rule", { policy: "patch" })).isError).toBeFalsy();
    expect((await watcher.policies(stackId)).web?.policy).toBe("patch");
    for (const ignored of [true, false]) {
      expect((await tool("set_ignored_tag", { tag: "1.28", ignored })).isError).toBeFalsy();
      expect((await watcher.ignoredTags(stackId)).web?.length ?? 0).toBe(ignored ? 1 : 0);
    }
    const imageId = "sha256:" + "c".repeat(64);
    await pool.query("UPDATE hosts SET inventory=$2,images=$3 WHERE id=$1", [hostId,
      JSON.stringify([{ composeProject: name, composeService: "web", image: "nginx:1.27", imageId, names: ["web"] }]),
      JSON.stringify([{ id: imageId, os: "linux", arch: "amd64", repoTags: ["nginx:1.27"] }])]);
    const scan = () => tool("scan_candidate", { tag: "1.27" });
    expect((await scan()).isError).toBeFalsy();
    expect((await scan()).isError).toBeFalsy();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "image_pull", ref: "nginx@" + manifestDigest });
    await pool.query("UPDATE candidate_scans SET status='succeeded' WHERE stack_id=$1", [stackId]);
    manifestDigest = "sha256:" + "d".repeat(64);
    expect((await scan()).isError).toBeFalsy();
    expect(sent[1]).toMatchObject({ ref: "nginx@" + manifestDigest });
    const change = await post(token, "tools/call", { name: "set_update_policy", arguments: { stackId, mode: "manual", pause: null } });
    expect(change.body).toContain("manual");
    const exceptions = await post(token, "tools/call", { name: "list_update_exceptions", arguments: {} });
    expect(JSON.parse(exceptions.json().result.content[0].text)).toMatchObject({ total: 1, items: [{ stackId, effective: "manual" }] });
    await pool.query("UPDATE users SET role='viewer' WHERE id=$1", [user]);
    expect((await tool("set_version_rule", { policy: "major" })).isError).toBe(true);
    expect((await watcher.policies(stackId)).web?.policy).toBe("patch");
    expect((await post(token)).body).not.toContain("create_stack");
    await pool.query("UPDATE users SET active=false WHERE id=$1", [user]);
    expect((await post(token)).statusCode).toBe(403);
  } finally {
    await app.close();
    await pool.query("DELETE FROM stacks WHERE host_id=$1", [hostId]);
    await pool.query("DELETE FROM hosts WHERE id IN ($1,$2)", [hostId, other]);
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
    await pool.end();
  }
}, 30000);
