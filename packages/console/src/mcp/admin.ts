import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { audit, type Pool } from "../db.js";
import { HttpError } from "../http-error.js";
import { parseMcpConfig } from "./server.js";

const target = z.strictObject({ client: z.string().min(1).max(300), subject: z.string().min(1).max(300) });
const mask = (value: string) => value.length <= 8 ? "***" : value.slice(0, 4) + "…" + value.slice(-4);

/** API de l'écran « Paramètres → MCP & IA » (administrateurs). Aucun secret n'est renvoyé. */
export function registerMcpAdminRoutes(app: FastifyInstance, deps: { pool: Pool; auth: preHandlerHookHandler; raw?: string }) {
  const { pool, auth } = deps;
  const config = deps.raw ? parseMcpConfig(deps.raw) : null;
  const grantFor = (client: string, subject: string) => config?.grants.find(g => g.client === client && g.subject === subject);

  app.get("/api/v1/mcp/status", { preHandler: auth }, async () => {
    if (!config) return { enabled: false, grants: [], scopes: [] };
    const revoked = (await pool.query<{ client: string; subject: string; revoked_by: string; revoked_at: Date }>(
      "SELECT client, subject, revoked_by, revoked_at FROM mcp_revocations")).rows;
    const users = (await pool.query<{ id: string; email: string; role: string; active: boolean; must_change_password: boolean }>(
      "SELECT id, email, role, active, must_change_password FROM users WHERE id = ANY($1::uuid[])", [config.grants.map(g => g.user)])).rows;
    const stats = (await pool.query<{ action: string; result: string; n: string; last: Date }>(
      `SELECT action, result, count(*) AS n, max(at) AS last FROM audit_events
        WHERE action LIKE 'mcp.%' AND at > now() - interval '24 hours' GROUP BY action, result`)).rows;
    const ok = stats.filter(s => s.result === "success").reduce((a, s) => a + Number(s.n), 0);
    const ko = stats.filter(s => s.result === "failure").reduce((a, s) => a + Number(s.n), 0);
    return {
      enabled: true,
      url: config.origin + "/mcp",
      discovery: ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"].map(p => config.origin + p),
      issuer: config.issuer,
      jwksHost: new URL(config.jwks).host,
      scopes: ["infra:read", "infra:create", "infra:updates"],
      last24h: { success: ok, failure: ko },
      grants: config.grants.map(g => {
        const user = users.find(u => u.id === g.user);
        const rev = revoked.find(r => r.client === g.client && r.subject === g.subject);
        return {
          client: g.client, subject: mask(g.subject), subjectKey: g.subject,
          user: user ? { email: user.email, role: user.role, active: user.active && !user.must_change_password } : null,
          hosts: g.hosts, stacks: g.stacks, create: g.create, updates: g.updates,
          // La suppression n'est jamais accordée par MCP : réservée à l'interface Web.
          destroy: false,
          revoked: rev ? { by: rev.revoked_by, at: rev.revoked_at } : null,
        };
      }),
      managedIn: {
        local: "Révocation d'un accès dans la console (bloque immédiatement le grant)",
        authentik: "Application infra-mcp : comptes autorisés, MFA, durée de session, URL de retour, révocation des jetons",
        file: "Grants (clients, comptes, hôtes, stacks, droits) : variable MCP_CONFIG, modifiée hors de la console",
      },
    };
  });

  app.get("/api/v1/mcp/audit", { preHandler: auth }, async (req) => {
    const limit = Math.min(200, Math.max(1, Number((req.query as { limit?: string }).limit ?? 50) || 50));
    const { rows } = await pool.query(
      "SELECT id, at, actor, action, target, result FROM audit_events WHERE action LIKE 'mcp.%' ORDER BY id DESC LIMIT $1", [limit]);
    return { events: rows };
  });

  app.post("/api/v1/mcp/grants/revoke", { preHandler: auth }, async (req) => {
    const body = target.parse(req.body);
    if (!grantFor(body.client, body.subject)) throw new HttpError(404, "not_found", "Accès MCP inconnu");
    const actor = req.user?.email ?? "admin";
    await pool.query(
      "INSERT INTO mcp_revocations (client, subject, revoked_by) VALUES ($1,$2,$3) ON CONFLICT (client, subject) DO NOTHING",
      [body.client, body.subject, actor]);
    await audit(pool, actor, "mcp.grant.revoke", body.client, "success");
    return { revoked: true };
  });

  app.post("/api/v1/mcp/grants/restore", { preHandler: auth }, async (req) => {
    const body = target.parse(req.body);
    if (!grantFor(body.client, body.subject)) throw new HttpError(404, "not_found", "Accès MCP inconnu");
    const actor = req.user?.email ?? "admin";
    await pool.query("DELETE FROM mcp_revocations WHERE client=$1 AND subject=$2", [body.client, body.subject]);
    await audit(pool, actor, "mcp.grant.restore", body.client, "success");
    return { revoked: false };
  });
}
