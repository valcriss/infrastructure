import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import type { Application } from "../applications.js";
import { audit, type Pool } from "../db.js";
import { hasRole, type Role } from "../permissions.js";
import { createStack } from "../stacks.js";
import type { UpdateSimulations } from "../update-simulations.js";
import { currentChecks, type ImageWatcher } from "../image-watch.js";
import { loadUsedImages } from "../images.js";
import type { CandidateScans } from "../candidates.js";
import type { ScanService } from "../scans.js";
import { compareScans, deployedImage } from "../update-preflight.js";
import { POLICIES } from "../image-tags.js";
import type { OperationsService } from "../operations.js";
import { listExceptions, readPolicy, savePolicy, StackPolicy } from "../automation.js";
import { HttpError } from "../http-error.js";
import { registerDiagnostics, type Diagnostics } from "./diagnostics.js";
import { registerLifecycleTools, type Plan } from "./lifecycle.js";
import { redactText } from "./secrets.js";
import { registerSecurityTools } from "./security.js";
import type { RemediationApply } from "../remediation-apply.js";
import type { RemediationService } from "../remediation.js";

const https = z.url({ protocol: /^https$/ }).refine(value => {
  const u = new URL(value);
  return !u.username && !u.password && !u.search && !u.hash;
});
const ids = z.union([z.literal("*"), z.array(z.uuid())]);
const settings = z.strictObject({
  origin: https.refine(value => new URL(value).origin === value),
  issuer: https, jwks: https,
  grants: z.array(z.strictObject({
    client: z.string().min(1), subject: z.string().min(1), user: z.uuid(),
    hosts: ids, stacks: ids, create: z.boolean().default(false),
    updates: z.boolean().default(false),
  })).min(1),
});
export const parseMcpConfig = (raw: string) => settings.parse(JSON.parse(raw));
const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(25) };
const read = "infra:read";
const create = "infra:create";
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const allowed = (list: string[] | "*", id: string) => list === "*" || list.includes(id);
// Bornes communes à tous les outils : durée d’exécution et taille de la réponse.
export const TOOL_TIMEOUT_MS = 20_000;
export const TOOL_MAX_RESULT = 200_000;
const failure = (code: string, message: string, retryable: boolean) =>
  ({ ...result({ error: { code, message, retryable } }), isError: true });
export const classify = (error: unknown) => {
  const status = error instanceof HttpError ? error.status : 0;
  if (error instanceof HttpError && error.code === "compose_forbidden")
    return { ...result({ error: { code: "compose_forbidden", message: "Compose refusé par la politique de sécurité", retryable: false, violations: error.details } }), isError: true };
  if (status === 429) return failure("rate_limited", "Trop de demandes, réessayer plus tard", true);
  if (status === 404) return failure("not_found", "Ressource introuvable ou non autorisée", false);
  if (status === 409) return failure("conflict", error instanceof HttpError ? error.message : "Conflit avec l’état actuel", false);
  if (status === 400 || status === 422) return failure("invalid_request", error instanceof HttpError ? error.message : "Paramètres invalides", false);
  if (status === 403) return failure("forbidden", "Action refusée", false);
  return failure("unavailable", "Action refusée ou indisponible", false);
};

export function registerMcp(app: FastifyInstance, raw: string, pool: Pool,
  applications: () => Promise<Application[]>,
  services: { watcher: ImageWatcher; candidates: CandidateScans; scans: ScanService; ops: OperationsService; simulations: UpdateSimulations; diagnostics?: Diagnostics; security?: { remediation: RemediationService; apply: RemediationApply }; removalPlan?: (hostId: string, stack: { id: string; project: string }) => Promise<unknown> },
  key?: JWTVerifyGetKey) {
  const plans = new Map<string, Plan>();
  const config = settings.parse(JSON.parse(raw));
  const resource = config.origin + "/mcp";
  const discovery = "/.well-known/oauth-protected-resource";
  const keys = key ?? createRemoteJWKSet(new URL(config.jwks), { timeoutDuration: 5000 });
  for (const path of [discovery, discovery + "/mcp"]) {
    app.get(path, async () => ({ resource, authorization_servers: [config.issuer],
      scopes_supported: [read, create, "infra:updates"], bearer_methods_supported: ["header"] }));
  }

  app.route({
    method: ["POST", "GET", "DELETE"], url: "/mcp", bodyLimit: 256 * 1024,
    async handler(req, reply) {
      reply.header("Cache-Control", "no-store");
      if (req.headers.origin && req.headers.origin !== config.origin) return reply.code(403).send();
      const challenge = 'Bearer resource_metadata="' + config.origin + discovery + '/mcp"';
      const token = /^Bearer ([^ ]+)$/i.exec(req.headers.authorization ?? "")?.[1];
      const verified = token && await jwtVerify(token, keys, {
        issuer: config.issuer, audience: resource, algorithms: ["RS256", "ES256"],
        requiredClaims: ["sub", "exp", "iat"], maxTokenAge: "1h",
      }).catch(() => null);
      if (!verified) return reply.header("WWW-Authenticate", challenge).code(401).send();
      const claims = verified.payload;
      const client = claims.client_id ?? claims.azp;
      const grant = config.grants.find(g => g.subject === claims.sub && g.client === client);
      if (!grant || (claims.azp && claims.azp !== client)) return reply.code(403).send();
      const revoked = await pool.query("SELECT 1 FROM mcp_revocations WHERE client=$1 AND subject=$2", [grant.client, grant.subject]);
      if (revoked.rowCount) return reply.code(403).send();
      const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
      if (!scopes.includes(read)) return reply.header("WWW-Authenticate",
        challenge + ', error="insufficient_scope", scope="infra:read"').code(403).send();
      const user = (await pool.query<{ role: Role }>(
        "SELECT role FROM users WHERE id=$1 AND active AND NOT must_change_password", [grant.user])).rows[0];
      if (!user) return reply.code(403).send();
      if (req.method !== "POST") return reply.header("Allow", "POST").code(405).send();
      const actor = "mcp:" + grant.client + ":" + grant.user;
      const owner = grant.user;
      const server = new McpServer({ name: "infrastructure", version: "1.0.0" });
      async function run(tool: string, target: string, fn: () => Promise<unknown>) {
        let timer: NodeJS.Timeout | undefined;
        try {
          // Un compte désactivé ou en changement de mot de passe perd l’accès même après la mise en file.
          const live = await pool.query("SELECT 1 FROM users WHERE id=$1 AND active AND NOT must_change_password", [owner]);
          if (!live.rowCount) throw new HttpError(403, "forbidden", "Compte inactif");
          const value = await Promise.race([fn(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new HttpError(504, "timeout", "Délai dépassé")), TOOL_TIMEOUT_MS);
          })]);
          const response = result(value);
          if ((response.content[0]?.text.length ?? 0) > TOOL_MAX_RESULT) {
            await audit(pool, actor, "mcp." + tool, target, "failure").catch(() => {});
            return failure("response_too_large", "Réponse trop volumineuse : réduire limit ou affiner la demande", false);
          }
          await audit(pool, actor, "mcp." + tool, target, "success");
          return response;
        } catch (error) {
          await audit(pool, actor, "mcp." + tool, target, "failure").catch(() => {});
          if (error instanceof HttpError && error.status === 504)
            return failure("timeout", "Délai dépassé : consulter l’opération ou réessayer", true);
          return classify(error);
        } finally {
          clearTimeout(timer);
        }
      }
      const visible = async () => (await applications()).filter(a => allowed(grant.hosts, a.hostId)
        && (grant.stacks === "*" || (a.stackId && grant.stacks.includes(a.stackId))));
      for (const tool of ["list_stacks", "list_updates"] as const) {
        server.registerTool(tool, {
          description: tool === "list_stacks" ? "Applications et état des services" : "Applications avec mises à jour détectées",
          inputSchema: page, annotations: { readOnlyHint: true },
        }, ({ offset, limit }) => run(tool, "*", async () => {
          const rows = (await visible()).filter(a => tool === "list_stacks" || a.updatesAvailable > 0);
          return { total: rows.length, items: rows.slice(offset, offset + limit).map(a => ({
            id: a.stackId, name: a.name, kind: a.kind, hostId: a.hostId, status: a.status,
            containers: a.containers, services: a.services, usage: a.usage, updatesAvailable: a.updatesAvailable,
            currentRevision: a.currentRevision, deployedRevision: a.deployedRevision, pendingDeploy: a.pendingDeploy,
          })) };
        }));
      }
      server.registerTool("list_hosts", { description: "Hôtes autorisés", inputSchema: page,
        annotations: { readOnlyHint: true } }, ({ offset, limit }) => run("list_hosts", "*", async () =>
        (await pool.query("SELECT id,name,last_seen_at FROM hosts WHERE revoked_at IS NULL AND ($1::uuid[] IS NULL OR id=ANY($1)) ORDER BY name,id LIMIT $2 OFFSET $3",
          [grant.hosts === "*" ? null : grant.hosts, limit, offset])).rows));
      const checkStack = async (id: string) => {
        const row = (await pool.query<{ host_id: string }>(
          "SELECT s.host_id FROM stacks s JOIN hosts h ON h.id=s.host_id WHERE s.id=$1 AND h.revoked_at IS NULL", [id])).rows[0];
        if (!row || !allowed(grant.hosts, row.host_id) || !allowed(grant.stacks, id)) throw Error();
      };
      server.registerTool("list_update_exceptions", {
        description: "Applications autorisées avec exception de mode ou pause locale active",
        inputSchema: page, annotations: { readOnlyHint: true },
      }, ({ offset, limit }) => run("list_update_exceptions", "*", async () => {
        const rows = await listExceptions(pool, grant.hosts, grant.stacks);
        return { total: rows.length, items: rows.slice(offset, offset + limit) };
      }));
      server.registerTool("get_update_policy", {
        description: "Mode de mise à jour et pauses de toute l’application",
        inputSchema: { stackId: z.uuid() }, annotations: { readOnlyHint: true },
      }, ({ stackId }) => run("get_update_policy", stackId, async () => {
        await checkStack(stackId);
        const policy = await readPolicy(pool, stackId);
        return { ...policy, globalPause: !!policy.globalPause, localPause: !!policy.localPause };
      }));
      const { watcher, candidates, scans, ops } = services;
      const stackInput = { stackId: z.uuid() };
      server.registerTool("list_operations", {
        description: "Historique des opérations de l’application, sans journaux ni paramètres sensibles",
        inputSchema: { ...stackInput, limit: page.limit }, annotations: { readOnlyHint: true },
      }, ({ stackId, limit }) => run("list_operations", stackId, async () => {
        await checkStack(stackId);
        return (await ops.list(stackId, limit)).map(({ id, type, status, revision, createdAt, finishedAt }) =>
          ({ id, type, status, revision, createdAt, finishedAt }));
      }));
      server.registerTool("get_operation", {
        description: "Suivre une opération par identifiant (statut, dates, révision), sans journal ni paramètre sensible",
        inputSchema: { ...stackInput, operationId: z.uuid() }, annotations: { readOnlyHint: true },
      }, ({ stackId, operationId }) => run("get_operation", operationId, async () => {
        await checkStack(stackId);
        const op = await ops.get(operationId);
        if (!op || op.stackId !== stackId) throw new HttpError(404, "not_found", "Introuvable");
        const { id, type, status, revision, createdAt, finishedAt } = op;
        const failed = ["failed", "unknown"].includes(status) && op.error ? { error: redactText(String(op.error)).slice(0, 500) } : {};
        return { id, type, status, revision, createdAt, finishedAt, ...failed, done: !["pending", "running"].includes(status) };
      }));
      const hostAllowed = (id: string) => allowed(grant.hosts, id);
      if (services.diagnostics) {
        registerDiagnostics({ server, pool, diag: services.diagnostics, run, checkStack, hostAllowed,
          visibleStackIds: async () => grant.stacks === "*" ? "*" : grant.stacks });
      }
      registerLifecycleTools({ server, pool, actor, owner, run, checkStack, hostAllowed, ops, plans,
        grant: { hosts: grant.hosts, stacks: grant.stacks, create: grant.create, manage: grant.updates },
        scopes, operator: hasRole(user.role, "operator"),
        ...(services.removalPlan ? { removalPlan: services.removalPlan } : {}),
        ...(services.diagnostics ? { isOnline: services.diagnostics.isOnline } : {}) });
      if (services.security) {
        registerSecurityTools({ server, pool, actor, run, checkStack, hostAllowed, plans,
          services: { scans: services.scans, ...services.security },
          grant: { hosts: grant.hosts, stacks: grant.stacks, manage: grant.updates },
          scopes, operator: hasRole(user.role, "operator") });
      }
      server.registerTool("get_available_versions", {
        description: "Dernières vérifications de registre, versions admissibles et digests par service",
        inputSchema: { ...stackInput, ...page }, annotations: { readOnlyHint: true },
      }, ({ stackId, offset, limit }) => run("get_available_versions", stackId, async () => {
        await checkStack(stackId);
        const checks = currentChecks(await watcher.checks(stackId), await loadUsedImages(pool, { stackId }));
        return { checking: watcher.isChecking(stackId), total: checks.length,
          items: checks.sort((a,b) => a.service.localeCompare(b.service)).slice(offset, offset + limit)
            .map(({ service, status, checkedAt, lastSuccessAt, kind, detail: d }) => ({
              service, status, checkedAt, lastSuccessAt, kind, tag: d?.tag, policy: d?.policy,
              deployedDigest: d?.deployedDigest, remoteDigest: d?.remoteDigest, contentChanged: d?.contentChanged,
              uncertain: d?.uncertain, built: !!d?.built, candidates: d?.candidates.slice(0, 50),
              truncated: d && (d.tagsTruncated || d.candidates.length > 50),
            })) };
      }));
      server.registerTool("preview_update", {
        description: "Simulation de sélection par application. Les contrôles de sécurité et de restauration restent nécessaires.",
        inputSchema: stackInput, annotations: { readOnlyHint: true },
      }, ({ stackId }) => run("preview_update", stackId, async () => {
        await checkStack(stackId);
        const app = (await visible()).find(a => a.stackId === stackId);
        if (!app) throw Error();
        return services.simulations.preview(app);
      }));
      server.registerTool("get_update_history", {
        description: "Historique des simulations pour une application, éventuellement limité à une campagne",
        inputSchema: { ...stackInput, campaign: z.uuid().optional(), limit: z.number().int().min(1).max(10).default(3) },
        annotations: { readOnlyHint: true },
      }, ({ stackId, campaign, limit }) => run("get_update_history", stackId, async () => {
        await checkStack(stackId);
        return services.simulations.history(stackId, limit, campaign);
      }));
      server.registerTool("get_update_campaign", {
        description: "Rapport consolidé d'une campagne, limité aux applications visibles. Le lancement réel reste réservé au Web.",
        inputSchema: { campaign: z.uuid() }, annotations: { readOnlyHint: true },
      }, ({ campaign }) => run("get_update_campaign", campaign, async () => {
        const report = await services.simulations.campaignReport(campaign);
        const allowed = new Set((await visible()).map(a => a.stackId));
        const applications = report.applications.filter(a => allowed.has(a.stackId));
        if (!applications.length) throw Error();
        return { campaign, status: report.status, applications: applications.map(({ stackId, ...a }) => ({ stackId, ...a })) };
      }));
      server.registerTool("compare_versions", {
        description: "Résultats Trivy des candidats et des images actuellement utilisées. Un résultat absent reste inconnu.",
        inputSchema: stackInput, annotations: { readOnlyHint: true },
      }, ({ stackId }) => run("compare_versions", stackId, async () => {
        await checkStack(stackId);
        const used = await loadUsedImages(pool, { stackId });
        return Promise.all((await candidates.list(stackId)).map(async c => {
          const deployed = deployedImage(used, stackId, c.service);
          const current = deployed && deployed.user.ref === c.baseRef && deployed.user.hostId === c.hostId
            ? await scans.latest(deployed.image.imageId, deployed.image.platform) : null;
          const scan = c.scanId ? await scans.get(c.scanId) : null;
          return { id: c.id, service: c.service, status: c.status, ref: c.ref, manifestDigest: c.manifestDigest,
            ...await compareScans(scans, current, scan && scan.imageId === c.imageId && scan.platform === c.platform ? scan : null, Date.now()) };
        }));
      }));
      if (grant.updates && scopes.includes("infra:updates") && hasRole(user.role, "operator")) {
        server.registerTool("simulate_updates", {
          description: "Planifier une simulation ordonnée sans déploiement. Consulter get_update_history avec le numéro de campagne.",
          inputSchema: { stackIds: z.array(z.uuid()).min(1).max(50), stopOnBlock: z.boolean().default(true) },
          annotations: { destructiveHint: false },
        }, ({ stackIds, stopOnBlock }) => run("simulate_updates", "*", async () => {
          const ids = [...new Set(stackIds)];
          for (const id of ids) await checkStack(id);
          return services.simulations.enqueue(ids, actor, stopOnBlock);
        }));
        server.registerTool("cancel_update_simulation", {
          description: "Annuler les simulations en attente de ma campagne",
          inputSchema: { campaign: z.uuid() }, annotations: { destructiveHint: true },
        }, ({ campaign }) => run("cancel_update_simulation", campaign, () => services.simulations.cancel(campaign, actor)));
        const serviceInput = { ...stackInput, service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/) };
        server.registerTool("set_version_rule", {
          description: "Sélection des tags d’un service. Le mode d’automatisation reste commun à toute l’application.",
          inputSchema: z.strictObject({ ...serviceInput, policy: z.enum(POLICIES), pattern: z.string().max(100).optional() }),
          annotations: { destructiveHint: true },
        }, ({ stackId, service, policy, pattern }) => run("set_version_rule", stackId, async () => {
          await checkStack(stackId);
          await watcher.setPolicy(stackId, service, policy, pattern ?? null, actor);
          return { service, policy, refreshRequired: true };
        }));
        server.registerTool("set_ignored_tag", {
          description: "Ignorer un tag ou le proposer de nouveau lors de la prochaine vérification",
          inputSchema: z.strictObject({ ...serviceInput, tag: z.string().regex(/^[\w][\w.-]{0,127}$/), ignored: z.boolean() }),
          annotations: { destructiveHint: true },
        }, ({ stackId, service, tag, ignored }) => run("set_ignored_tag", stackId, async () => {
          await checkStack(stackId);
          if (ignored) await watcher.ignoreTag(stackId, service, tag, null, actor);
          else await watcher.unignoreTag(stackId, service, tag, actor);
          return { service, tag, ignored, refreshRequired: true };
        }));
        server.registerTool("check_updates", {
          description: "Relancer la vérification des registres, puis consulter get_available_versions",
          inputSchema: stackInput, annotations: { destructiveHint: false },
        }, ({ stackId }) => run("check_updates", stackId, async () => {
          await checkStack(stackId);
          void watcher.checkStack(stackId).catch(() => audit(pool, actor, "mcp.check_updates.async", stackId, "failure").catch(() => {}));
          return { requested: true };
        }));
        server.registerTool("scan_candidate", {
          description: "Télécharger et scanner temporairement un tag sans le déployer",
          inputSchema: { ...stackInput, service: z.string().min(1).max(128), tag: z.string().regex(/^[\w][\w.-]{0,127}$/) },
          annotations: { destructiveHint: false },
        }, ({ stackId, service, tag }) => run("scan_candidate", stackId, async () => {
          await checkStack(stackId);
          return services.simulations.scan(stackId, service, tag, actor);
        }));
        server.registerTool("set_update_policy", {
          description: "Remplacer le mode et la pause de toute l’application. Mode null pour hériter, pause null pour reprendre.",
          inputSchema: z.strictObject({ stackId: z.uuid(), ...StackPolicy.shape }),
          annotations: { readOnlyHint: false, destructiveHint: true },
        }, ({ stackId, mode, pause }) => run("set_update_policy", stackId, async () => {
          await checkStack(stackId);
          const policy = await savePolicy(pool, stackId, { mode, pause }, actor);
          return { effective: policy.effective, paused: !!(policy.globalPause || policy.localPause) };
        }));
      }
      // Création limitée aux images explicites, sans YAML arbitraire, montage ni déploiement.
      if (grant.create && grant.stacks === "*" && scopes.includes(create) && hasRole(user.role, "operator")) {
        server.registerTool("create_stack", {
          description: "Créer une première révision non déployée à partir de services et images.",
          inputSchema: { name: z.string().max(63), hostId: z.uuid(), services: z.array(z.strictObject({
            name: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
            image: z.string().max(256).regex(/^[a-z0-9][a-z0-9._:/-]*(:[\w.-]+|@sha256:[a-f0-9]{64})$/),
          })).min(1).max(32) },
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        }, ({ name, hostId, services }) => run("create_stack", hostId, async () => {
          if (!allowed(grant.hosts, hostId) || new Set(services.map(s => s.name)).size !== services.length) throw Error();
          const compose = JSON.stringify({ services: Object.fromEntries(services.map(s => [s.name, { image: s.image }])) });
          const stack = await createStack(pool, { name, hostId, description: "", compose, variables: {}, author: actor });
          return { ...stack, revision: 1, deployed: false };
        }));
      }
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await server.connect(transport);
        const headers = new Headers();
        for (const h of ["accept", "content-type", "mcp-protocol-version"]) {
          const value = req.headers[h];
          if (typeof value === "string") headers.set(h, value);
        }
        const response = await transport.handleRequest(new Request(resource, { method: "POST", headers }), { parsedBody: req.body });
        return reply.code(response.status).type("application/json").send(await response.text());
      } finally {
        await server.close();
      }
    },
  });
}
