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
it.skipIf(!url)("MCP Lot 09 : file de scans, risques acceptés, correctifs filtrés et plan lié", async () => {
  const pool = createPool(url!);
  const app = Fastify();
  const hostId = randomUUID(), other = randomUUID(), user = randomUUID();
  const origin = "https://infra.example.org", issuer = "https://auth.example.org/o/infra/";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const sign = (scope: string) => new SignJWT({ scope, client_id: "claude", iss: issuer, sub: "alice", aud: origin + "/mcp", exp: Math.floor(Date.now() / 1000) + 600 })
    .setProtectedHeader({ alg: "RS256" }).setIssuedAt().sign(privateKey);
  const jobId = randomUUID(), hiddenJob = randomUUID(), image = "sha256:" + "a".repeat(64);
  const job = (id: string, host: string) => ({ id, imageId: image, platform: "linux/amd64", hostId: host, imageRef: "nginx:1", status: "validated", active: false,
    requestedBy: "u", patchedRef: "r/x@sha256:" + "b".repeat(64), patchedDigest: "sha256:" + "b".repeat(64), sourceDigest: "sha256:" + "c".repeat(64), applied: [], error: "token=abc123secret" });
  const applied: string[] = [];
  const stack = randomUUID();
  const remediation = {
    get: async (id: string) => (id === jobId ? job(id, hostId) : id === hiddenJob ? job(id, other) : null),
    list: async () => [job(jobId, hostId), job(hiddenJob, other)],
    eligibility: async () => ({ eligible: true, hosts: [{ id: hostId, name: "h", online: true, capable: true }, { id: other, name: "o", online: true, capable: true }], activeJob: null }),
    create: async () => ({ job: job(jobId, hostId), created: true }),
    cancel: async () => job(jobId, hostId),
  };
  const apply = {
    targets: async () => ({ patchedRef: "x", verdict: "validated", registryReady: true, targets: [{ stackId: stack, hostId, service: "web" }, { stackId: randomUUID(), hostId: other, service: "web" }] }),
    preview: async () => ({ before: "services:\n  web:\n    image: nginx:1\n", after: "services:\n  web:\n    image: r/x@sha256:" + "b".repeat(64) + "\n", from: "nginx:1", to: "x", mode: "image", subject: "compose", variable: null }),
    apply: async () => { applied.push("1"); return { revision: 2, changed: true, stackId: stack }; },
  };
  const scans = { queue: async () => ({ pending: [], running: 1, current: null }), latestAll: async () => new Map() };
  try {
    await migrate(pool);
    await pool.query("INSERT INTO users(id,email,role) VALUES($1,$2,'operator')", [user, user + "@example.org"]);
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES($1,'test','x'),($2,'hidden','y')", [hostId, other]);
    await pool.query("INSERT INTO stacks(id,name,host_id) VALUES($1,$2,$3)", [stack, "s-" + stack.slice(0, 8), hostId]).catch(() => {});
    await pool.query("INSERT INTO image_scans(host_id,image_id,platform,image_ref,status,trigger,requested_by) VALUES($1,'i1','p','visible:1','pending','manual','u'),($2,'i2','p','hidden:1','pending','manual','u')", [hostId, other]);
    const cve = "CVE-2099-" + Date.now() % 100000;
    await pool.query("INSERT INTO vulnerability_acceptances(cve,justification,expires_at,created_by) VALUES($1,'accepté, token=zzz999secret',now()+interval '7 days','admin')", [cve]);
    registerMcp(app, JSON.stringify({ origin, issuer, jwks: issuer + "jwks/",
      grants: [{ user, client: "claude", subject: "alice", hosts: [hostId], stacks: "*", create: false, updates: true }] }),
      pool, async () => [] as Application[],
      { ops: {}, watcher: {}, candidates: {}, scans, simulations: {}, security: { remediation, apply } } as unknown as Parameters<typeof registerMcp>[4], async () => publicKey);
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const connect = async (scope: string) => {
      const c = new Client({ name: "t", version: "1" });
      await c.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + await sign(scope) } } }));
      return c;
    };
    const call = async (c: Client, name: string, args: object) => {
      const r = await c.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0]!.text;
      return { error: !!r.isError, text, body: text.startsWith("MCP error") ? { error: text } : JSON.parse(text) };
    };
    const reader = await connect("infra:read");
    const writer = await connect("infra:read infra:updates");
    try {
      const names = (await reader.listTools()).tools.map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(["get_scan_queue", "list_risk_acceptances", "get_remediation", "get_stack_image_scans"]));
      for (const t of ["start_remediation", "cancel_remediation", "apply_remediation_revision"]) expect(names).not.toContain(t);

      const q = await call(reader, "get_scan_queue", {});
      expect(q.text).toContain("visible:1");
      expect(q.text).not.toContain("hidden:1");
      const acc = await call(reader, "list_risk_acceptances", {});
      expect(acc.text).toContain(cve);
      expect(acc.text).not.toContain("zzz999secret");

      expect((await call(reader, "get_remediation", { remediationId: hiddenJob })).error).toBe(true);
      const g = await call(reader, "get_remediation", { remediationId: jobId });
      expect(g.text).not.toContain("abc123secret");
      expect((await call(reader, "list_remediations", {})).body.items).toHaveLength(1);
      expect((await call(reader, "get_remediation_targets", { remediationId: jobId })).body.targets).toHaveLength(1);
      expect((await call(reader, "get_remediation_eligibility", { imageId: image, platform: "linux/amd64" })).body.hosts).toHaveLength(1);

      // Un correctif porte sur une image partagée : un compte limité à un hôte ne peut pas le lancer.
      expect((await call(writer, "start_remediation", { imageId: image, platform: "linux/amd64" })).error).toBe(true);

      const p = await call(writer, "preview_remediation_revision", { remediationId: jobId, stackId: stack, service: "web", expectedRevision: 1 });
      expect(p.error).toBe(false);
      expect(p.body.diff.lines.join("\n")).toContain("sha256:");
      expect(applied).toHaveLength(0);
      expect((await call(reader, "apply_remediation_revision", { planId: p.body.planId })).error).toBe(true);
      const a1 = await call(writer, "apply_remediation_revision", { planId: p.body.planId });
      expect(a1.body.deployed).toBe(false);
      expect(a1.body.provenance.patchedDigest).toContain("sha256:");
      expect((await call(writer, "apply_remediation_revision", { planId: p.body.planId })).body.replayed).toBe(true);
      expect(applied).toHaveLength(1);
    } finally {
      await reader.close(); await writer.close();
    }
  } finally {
    await app.close();
    await pool.query("DELETE FROM stacks WHERE host_id IN ($1,$2)", [hostId, other]);
    await pool.query("DELETE FROM hosts WHERE id IN ($1,$2)", [hostId, other]);
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
    await pool.query("DELETE FROM vulnerability_acceptances WHERE created_by='admin' AND justification LIKE '%zzz999secret'");
    await pool.end();
  }
}, 30_000);
