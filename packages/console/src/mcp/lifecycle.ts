import { createHash, randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
  ComposeEditError, RESERVED_STACK_NAMES, editServiceEnvironment, editServiceHealthcheck, editServiceTraefik,
  listComposeServices, traefikRouterName, validateEnvironmentName, validateFilePath, validateHealthcheck,
  validateStackName, validateTraefikExposure, validateVariableValue, type Container,
} from "@infra/shared";
import type { Pool } from "../db.js";
import { HttpError } from "../http-error.js";
import type { OperationsService } from "../operations.js";
import {
  abandonRevision, applyVariableChanges, changeStack, createStack, digestOf, getRevision, maskVariables,
  restoreRevision, type RevisionContent,
} from "../stacks.js";
import { getTraefikSettings } from "../traefik-routes.js";
import { checkCompose, type ComposeReport } from "./compose-guard.js";
import { redactText } from "./secrets.js";

export const PLAN_TTL_MS = 15 * 60_000;

/** Différence ligne à ligne bornée, déjà filtrée des secrets. */
export function lineDiff(before: string, after: string, max = 200): { lines: string[]; truncated: boolean } {
  const a = redactText(before).split("\n"), b = redactText(after).split("\n");
  if (a.length > 1500 || b.length > 1500) return { lines: ["(fichier trop volumineux pour une différence)"], truncated: true };
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; }
    else if (j < b.length && (i === a.length || dp[i]![j + 1]! >= dp[i + 1]![j]!)) out.push("+ " + b[j++]);
    else out.push("- " + a[i++]);
  }
  return { lines: out.slice(0, max), truncated: out.length > max };
}

export interface Plan {
  id: string; actor: string; kind: string; stackId: string | null; hostId: string; expectedRevision: number;
  digest: string; expiresAt: number; apply: () => Promise<unknown>; result?: unknown; applying?: boolean;
}

export interface LifecycleContext {
  server: McpServer; pool: Pool; actor: string; owner: string;
  grant: { hosts: string[] | "*"; stacks: string[] | "*"; create: boolean; manage: boolean };
  scopes: string[]; operator: boolean;
  run: (tool: string, target: string, fn: () => Promise<unknown>) => Promise<CallToolResult>;
  checkStack: (id: string) => Promise<void>;
  hostAllowed: (id: string) => boolean;
  ops: OperationsService;
  plans: Map<string, Plan>;
  removalPlan?: (hostId: string, stack: { id: string; project: string }) => Promise<unknown>;
  isOnline?: (hostId: string) => boolean;
}

const NETWORK_ATTRS = ["aliases", "ipv4_address", "ipv6_address", "link_local_ips", "mac_address", "driver_opts", "priority", "gw_priority", "interface_name"] as const;
const networkValue = z.union([z.string().max(256), z.number(), z.boolean(), z.array(z.string().max(256)).max(50), z.record(z.string(), z.string().max(256))]);
const key = z.string().regex(/^[A-Za-z0-9_.:-]{8,64}$/);
const variable = z.union([z.string().max(10_000), z.strictObject({ value: z.string().max(10_000).optional(), sensitive: z.boolean().optional() })]);
const Change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("compose"), compose: z.string().max(500_000) }),
  z.strictObject({ kind: z.literal("variables"), set: z.record(z.string(), variable).optional(), unset: z.array(z.string()).max(200).optional() }),
  z.strictObject({ kind: z.literal("environment"), service: z.string().min(1).max(128), set: z.record(z.string(), z.string()).optional(), unset: z.array(z.string()).max(200).optional() }),
  z.strictObject({ kind: z.literal("image"), service: z.string().min(1).max(128), image: z.string().max(256).regex(/^[a-z0-9][a-z0-9._:/-]*(:[\w.-]+|@sha256:[a-f0-9]{64})$/) }),
  z.strictObject({ kind: z.literal("healthcheck"), service: z.string().min(1).max(128), test: z.string().min(1).max(1000), interval: z.string().max(16), timeout: z.string().max(16), retries: z.number().int(), startPeriod: z.string().max(16) }),
  z.strictObject({ kind: z.literal("traefik"), service: z.string().min(1).max(128), expose: z.boolean().default(true), hosts: z.array(z.string().max(253)).max(5).default([]), port: z.number().int().default(0), middlewares: z.array(z.string().max(100)).max(10).default([]) }),
  z.strictObject({ kind: z.literal("network"), service: z.string().min(1).max(128), network: z.string().min(1).max(128), set: z.partialRecord(z.enum(NETWORK_ATTRS), networkValue).optional(), unset: z.array(z.enum(NETWORK_ATTRS)).max(20).optional(), detach: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal("file"), path: z.string().max(200), content: z.string().max(200_000).optional(), sensitive: z.boolean().optional() }),
]);

const editError = (e: unknown): never => {
  if (e instanceof ComposeEditError) throw new HttpError(e.code === "service_not_found" ? 404 : 422, e.code, e.message);
  throw e;
};

function setImage(compose: string, service: string, image: string): string {
  const doc = parseDocument(compose);
  if (!doc.hasIn(["services", service])) throw new HttpError(404, "service_not_found", "Service introuvable");
  doc.setIn(["services", service, "image"], image);
  return String(doc);
}

const guardOrThrow = (compose: string): ComposeReport => {
  const report = checkCompose(compose);
  if (!report.ok) throw new HttpError(422, "compose_forbidden", "Compose refusé", report.violations);
  return report;
};

const domains = (compose: string) => [...new Set([...compose.matchAll(/Host\(`([^`]+)`\)/g)].map(m => m[1]!))];

const MASKED = /\*\*\*/;
const refuseMasked = (...values: (string | undefined)[]) => {
  if (values.some(v => v !== undefined && MASKED.test(v)))
    throw new HttpError(422, "masked_values", "Le contenu contient des valeurs masquées (***) renvoyées par les outils de lecture : elles ne sont jamais écrites. Utilisez une modification ciblée (network, environment, image, healthcheck, traefik, variables) qui préserve les secrets existants.");
};

function editNetwork(compose: string, service: string, network: string, set: Record<string, unknown>, unset: string[], detach: boolean): string {
  const doc = parseDocument(compose);
  if (!doc.hasIn(["services", service])) throw new HttpError(404, "service_not_found", "Service introuvable");
  if (!doc.hasIn(["networks", network])) throw new HttpError(404, "network_not_found", "Réseau non déclaré dans le Compose");
  const current = doc.getIn(["services", service, "networks"]);
  const json = (current && typeof (current as { toJSON?: unknown }).toJSON === "function" ? (current as { toJSON(): unknown }).toJSON() : current) as unknown;
  const map: Record<string, Record<string, unknown> | null> = Array.isArray(json)
    ? Object.fromEntries((json as string[]).map(n => [n, null])) : { ...((json as Record<string, Record<string, unknown> | null> | undefined) ?? {}) };
  if (detach) delete map[network];
  else {
    const attrs = { ...(map[network] ?? {}) };
    for (const k of unset) delete attrs[k];
    Object.assign(attrs, set);
    map[network] = attrs;
  }
  doc.setIn(["services", service, "networks"], doc.createNode(map));
  return String(doc);
}

export function registerLifecycleTools(ctx: LifecycleContext) {
  const { server, pool, actor, run, plans } = ctx;
  const gc = () => { const now = Date.now(); for (const [id, p] of plans) if (p.expiresAt < now) plans.delete(id); };
  const addPlan = (p: Omit<Plan, "id" | "actor" | "expiresAt">) => {
    gc();
    const plan: Plan = { ...p, id: randomUUID(), actor, expiresAt: Date.now() + PLAN_TTL_MS };
    plans.set(plan.id, plan);
    return plan;
  };
  const claim = (planId: string) => {
    gc();
    const plan = plans.get(planId);
    // Un plan n’est applicable que par son auteur, avant expiration.
    if (!plan || plan.actor !== actor) throw new HttpError(404, "not_found", "Plan inconnu ou expiré");
    return plan;
  };
  const once = async (plan: Plan) => {
    if (plan.result !== undefined) return { ...(plan.result as object), replayed: true };
    if (plan.applying) throw new HttpError(409, "conflict", "Plan en cours d’application");
    plan.applying = true;
    try { plan.result = await plan.apply(); } finally { plan.applying = false; }
    return plan.result;
  };
  const stackRow = async (id: string) => {
    const row = (await pool.query<{ name: string; host_id: string; current_revision: number; deployed_revision: number | null; managed_by: string | null }>(
      "SELECT name, host_id, current_revision, deployed_revision, managed_by FROM stacks WHERE id=$1", [id])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Introuvable");
    return row;
  };
  const stackId = { stackId: z.uuid() };
  const mutating = ctx.grant.manage && ctx.scopes.includes("infra:updates") && ctx.operator;

  // --- Lot 04 : configuration et révisions filtrées ---
  server.registerTool("get_stack_config", {
    description: "Configuration de la révision courante sans secret : services, ports, volumes, variables masquées, noms de fichiers, contrôle Compose",
    inputSchema: { ...stackId, includeCompose: z.boolean().default(false) }, annotations: { readOnlyHint: true },
  }, ({ stackId: id, includeCompose }) => run("get_stack_config", id, async () => {
    await ctx.checkStack(id);
    const row = await stackRow(id);
    const rev = await getRevision(pool, id, row.current_revision);
    if (!rev) throw new HttpError(404, "not_found", "Introuvable");
    return {
      revision: rev.revision, deployedRevision: row.deployed_revision, managedBy: row.managed_by, digest: rev.digest,
      variables: maskVariables(rev.variables).map(v => ({ ...v, value: v.value === null ? null : redactText(v.name + "=" + v.value).slice(v.name.length + 1) })),
      files: Object.keys(rev.files).sort().map(p => ({ path: p, bytes: Buffer.byteLength(rev.files[p]!), sensitive: rev.sensitiveFiles.includes(p) })),
      compose: rev.composeSensitive ? { sensitive: true } : { check: checkCompose(rev.compose), ...(includeCompose ? { text: redactText(rev.compose) } : {}) },
      domains: rev.composeSensitive ? [] : domains(rev.compose),
    };
  }));
  server.registerTool("list_revisions", {
    description: "Historique des révisions de l’application", inputSchema: { ...stackId, limit: z.number().int().min(1).max(100).default(25) },
    annotations: { readOnlyHint: true },
  }, ({ stackId: id, limit }) => run("list_revisions", id, async () => {
    await ctx.checkStack(id);
    const { rows } = await pool.query(
      "SELECT revision, digest, author, message, created_at, abandoned_at, abandoned_reason FROM stack_revisions WHERE stack_id=$1 ORDER BY revision DESC LIMIT $2", [id, limit]);
    const row = await stackRow(id);
    return rows.map(r => ({ revision: r.revision, digest: r.digest, author: String(r.author).replace(/^mcp:.*/, "mcp"), message: r.message ? redactText(r.message) : null,
      createdAt: r.created_at, abandoned: r.abandoned_at ? { at: r.abandoned_at, reason: r.abandoned_reason ? redactText(r.abandoned_reason) : null } : null,
      current: r.revision === row.current_revision, deployed: r.revision === row.deployed_revision }));
  }));
  server.registerTool("get_revision", {
    description: "Contenu d’une révision sans secret (Compose, variables masquées, fichiers non sensibles)",
    inputSchema: { ...stackId, revision: z.number().int().positive(), compareTo: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true },
  }, ({ stackId: id, revision, compareTo }) => run("get_revision", id, async () => {
    await ctx.checkStack(id);
    const rev = await getRevision(pool, id, revision);
    if (!rev) throw new HttpError(404, "not_found", "Introuvable");
    const other = compareTo ? await getRevision(pool, id, compareTo) : null;
    if (compareTo && !other) throw new HttpError(404, "not_found", "Introuvable");
    return {
      revision: rev.revision, digest: rev.digest, message: rev.message ? redactText(rev.message) : null, createdAt: rev.createdAt, abandoned: !!rev.abandonedAt,
      variables: maskVariables(rev.variables).map(v => v.value === null ? v : { ...v, value: redactText(v.name + "=" + v.value).slice(v.name.length + 1) }),
      compose: rev.composeSensitive ? null : redactText(rev.compose),
      files: Object.fromEntries(Object.entries(rev.files).filter(([p]) => !rev.sensitiveFiles.includes(p)).map(([p, c]) => [p, redactText(c).slice(0, 20_000)])),
      sensitiveFiles: rev.sensitiveFiles,
      ...(other && !rev.composeSensitive && !other.composeSensitive ? { diffFrom: compareTo, diff: lineDiff(other.compose, rev.compose) } : {}),
    };
  }));
  server.registerTool("list_projects", {
    description: "Projets Compose observés sur un hôte (candidats à l’adoption)", inputSchema: { hostId: z.uuid() }, annotations: { readOnlyHint: true },
  }, ({ hostId }) => run("list_projects", hostId, async () => {
    if (!ctx.hostAllowed(hostId)) throw new HttpError(404, "not_found", "Introuvable");
    const host = (await pool.query<{ inventory: Container[] | null }>("SELECT inventory FROM hosts WHERE id=$1 AND revoked_at IS NULL", [hostId])).rows[0];
    if (!host) throw new HttpError(404, "not_found", "Introuvable");
    const managed = new Set((await pool.query<{ name: string }>("SELECT name FROM stacks WHERE host_id=$1", [hostId])).rows.map(r => r.name));
    const byName = new Map<string, Container[]>();
    for (const c of host.inventory ?? []) if (c.composeProject) byName.set(c.composeProject, [...(byName.get(c.composeProject) ?? []), c]);
    return [...byName].sort(([a], [b]) => a.localeCompare(b)).map(([name, cs]) => ({
      name, managed: managed.has(name), importable: !managed.has(name) && !RESERVED_STACK_NAMES.includes(name),
      containers: cs.length, running: cs.filter(c => c.state === "running").length,
      services: [...new Set(cs.map(c => c.composeService ?? "?"))],
    }));
  }));

  if (!mutating) return;

  // --- Lot 05 : modifications prévisualisées puis appliquées ---
  server.registerTool("preview_change", {
    description: "Prévisualiser une modification (compose, variables, environment, image, healthcheck, traefik, network, file) : différence, contrôle Compose, dépendances externes. Renvoie un planId valable 15 min, à appliquer avec apply_change.",
    inputSchema: { ...stackId, expectedRevision: z.number().int().positive(), change: Change, message: z.string().max(200).optional() },
    annotations: { readOnlyHint: true },
  }, ({ stackId: id, expectedRevision, change, message }) => run("preview_change", id, async () => {
    await ctx.checkStack(id);
    const row = await stackRow(id);
    if (row.managed_by) throw new HttpError(423, "locked", "Application gérée par la console");
    if (row.current_revision !== expectedRevision) throw new HttpError(409, "conflict", "Révision modifiée");
    const rev = await getRevision(pool, id, row.current_revision);
    if (!rev) throw new HttpError(404, "not_found", "Introuvable");
    const settings = change.kind === "traefik" ? await getTraefikSettings(pool) : null;
    const mutate = (c: RevisionContent): RevisionContent => {
      switch (change.kind) {
        case "compose": refuseMasked(change.compose); return { ...c, compose: change.compose };
        case "variables": {
          refuseMasked(...Object.values(change.set ?? {}).map(v => typeof v === "string" ? v : v.value));
          return { ...c, variables: applyVariableChanges(c.variables, change.set, change.unset) };
        }
        case "environment": {
          refuseMasked(...Object.values(change.set ?? {}));
          for (const [n, v] of [...Object.entries(change.set ?? {}), ...(change.unset ?? []).map(n => [n, ""] as const)]) {
            const err = validateEnvironmentName(n) ?? validateVariableValue(v);
            if (err) throw new HttpError(400, "invalid_request", `${n} : ${err}`);
          }
          try { return { ...c, compose: editServiceEnvironment(c.compose, change.service, change.set ?? {}, change.unset ?? []) }; } catch (e) { return editError(e); }
        }
        case "image": return { ...c, compose: setImage(c.compose, change.service, change.image) };
        case "healthcheck": {
          const err = validateHealthcheck(change);
          if (err) throw new HttpError(400, "invalid_request", err);
          try { return { ...c, compose: editServiceHealthcheck(c.compose, change.service, change) }; } catch (e) { return editError(e); }
        }
        case "traefik": {
          if (!settings || settings.hostId !== row.host_id) throw new HttpError(409, "conflict", "Traefik indisponible sur cet hôte");
          const exposure = { hosts: change.hosts.map(h => h.trim().toLowerCase()), port: change.port, middlewares: change.middlewares.map(m => m.trim()).filter(Boolean) };
          if (change.expose) { const err = validateTraefikExposure(exposure); if (err) throw new HttpError(400, "invalid_request", err); }
          const context = { routerName: traefikRouterName(row.name, change.service), entryPoint: settings.httpsEntryPoint, certResolver: settings.certResolver, network: settings.network };
          try { return { ...c, compose: editServiceTraefik(c.compose, change.service, context, change.expose ? exposure : null) }; } catch (e) { return editError(e); }
        }
        case "network": return { ...c, compose: editNetwork(c.compose, change.service, change.network, change.set ?? {}, change.unset ?? [], change.detach) };
        case "file": {
          refuseMasked(change.content);
          const err = validateFilePath(change.path);
          if (err) throw new HttpError(400, "invalid_request", err);
          const files = { ...c.files };
          if (change.content === undefined) delete files[change.path]; else files[change.path] = change.content;
          const sensitive = change.content === undefined ? c.sensitiveFiles.filter(p => p !== change.path)
            : change.sensitive === undefined ? c.sensitiveFiles : change.sensitive ? [...new Set([...c.sensitiveFiles, change.path])] : c.sensitiveFiles.filter(p => p !== change.path);
          return { ...c, files, sensitiveFiles: sensitive };
        }
      }
    };
    const next = mutate({ compose: rev.compose, variables: rev.variables, files: rev.files, sensitiveFiles: rev.sensitiveFiles, composeSensitive: rev.composeSensitive });
    const report = guardOrThrow(next.compose);
    const digest = digestOf(next);
    const changed = digest !== rev.digest;
    const warnings = [...report.warnings];
    if (change.kind === "traefik" && change.expose && !change.middlewares.some(m => /authentik|auth/i.test(m)))
      warnings.push({ service: change.service, rule: "no_auth_middleware", detail: "Aucun middleware d’authentification : l’application sera exposée sans protection Authentik" });
    const varDiff = Object.keys({ ...rev.variables, ...next.variables }).sort().flatMap(n => {
      const a = rev.variables[n], b = next.variables[n];
      return !a ? [{ name: n, change: "added" }] : !b ? [{ name: n, change: "removed" }] : a.value !== b.value || a.sensitive !== b.sensitive ? [{ name: n, change: "modified" }] : [];
    });
    const fileDiff = Object.keys({ ...rev.files, ...next.files }).sort().filter(p => rev.files[p] !== next.files[p])
      .map(p => ({ path: p, change: !(p in rev.files) ? "added" : !(p in next.files) ? "removed" : "modified" }));
    const plan = addPlan({ kind: "change", stackId: id, hostId: row.host_id, expectedRevision, digest, apply: async () => {
      const result = await changeStack(pool, id, expectedRevision, actor, message ?? `Modification ${change.kind} (MCP)`, c => {
        const n = mutate(c);
        guardOrThrow(n.compose);
        if (digestOf(n) !== digest) throw new HttpError(409, "conflict", "Plan modifié");
        return n;
      });
      return { ...result, deployed: false };
    } });
    return { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), changed, expectedRevision, compose: { diff: lineDiff(rev.compose, next.compose) },
      variables: varDiff, files: fileDiff, warnings, domains: domains(next.compose), services: report.services };
  }));
  server.registerTool("apply_change", {
    description: "Appliquer un plan de modification vérifié : crée une révision sans déployer. Un second appel renvoie le même résultat.",
    inputSchema: { planId: z.uuid() },
  }, ({ planId }) => run("apply_change", planId, async () => {
    const plan = claim(planId);
    if (plan.kind !== "change" || !plan.stackId) throw new HttpError(404, "not_found", "Plan inconnu");
    await ctx.checkStack(plan.stackId);
    return once(plan);
  }));

  // Création depuis un Compose complet, ou adoption d’un projet existant.
  if (ctx.grant.create && ctx.grant.stacks === "*" && ctx.scopes.includes("infra:create")) {
    server.registerTool("preview_stack_creation", {
      description: "Prévisualiser la création d’une application depuis un Compose complet (adopt pour reprendre un projet observé). Aucun déploiement. Renvoie un planId à confirmer.",
      inputSchema: { name: z.string().max(63), hostId: z.uuid(), compose: z.string().max(500_000), variables: z.record(z.string(), variable).default({}), adopt: z.boolean().default(false) },
      annotations: { readOnlyHint: true },
    }, ({ name, hostId, compose, variables, adopt }) => run("preview_stack_creation", hostId, async () => {
      if (!ctx.hostAllowed(hostId)) throw new HttpError(404, "not_found", "Introuvable");
      const nameError = validateStackName(name);
      if (nameError) throw new HttpError(400, "invalid_request", nameError);
      const report = guardOrThrow(compose);
      const host = (await pool.query<{ inventory: Container[] | null }>("SELECT inventory FROM hosts WHERE id=$1 AND revoked_at IS NULL", [hostId])).rows[0];
      if (!host) throw new HttpError(404, "not_found", "Introuvable");
      if ((await pool.query("SELECT 1 FROM stacks WHERE name=$1", [name])).rowCount) throw new HttpError(409, "conflict", "Nom déjà utilisé");
      const observed = (host.inventory ?? []).some(c => c.composeProject === name);
      if (observed !== adopt) throw new HttpError(409, "conflict", adopt ? "Aucun projet observé de ce nom" : "Un projet de ce nom existe sur l’hôte : utiliser adopt");
      const vars = applyVariableChanges({}, variables, undefined);
      const digest = digestOf({ compose, variables: vars, files: {}, sensitiveFiles: [], composeSensitive: false });
      const plan = addPlan({ kind: "create", stackId: null, hostId, expectedRevision: 0, digest, apply: async () => {
        const stack = await createStack(pool, { name, hostId, description: "", compose, variables, adopt, author: actor });
        return { ...stack, revision: 1, deployed: false };
      } });
      return { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), adopt, services: report.services, warnings: report.warnings,
        domains: domains(compose), variables: maskVariables(vars).map(v => v.name) };
    }));
    server.registerTool("confirm_stack_creation", {
      description: "Confirmer un plan de création : crée la révision 1 sans déployer", inputSchema: { planId: z.uuid() },
    }, ({ planId }) => run("confirm_stack_creation", planId, async () => {
      const plan = claim(planId);
      if (plan.kind !== "create" || !ctx.hostAllowed(plan.hostId)) throw new HttpError(404, "not_found", "Plan inconnu");
      return once(plan);
    }));
  }

  // --- Déploiement, cycle de vie, révisions ---
  const idem = (k: string) => "mcp:" + createHash("sha256").update(ctx.owner + ":" + k).digest("hex").slice(0, 40);
  const accepted = ({ operation, created }: { operation: { id: string; status: string }; created: boolean }) =>
    ({ operationId: operation.id, status: operation.status, replayed: !created, follow: "get_operation" });
  server.registerTool("deploy_stack", {
    description: "Déployer une révision précise (asynchrone, idempotent par idempotencyKey). Suivre avec get_operation.",
    inputSchema: { ...stackId, revision: z.number().int().positive(), idempotencyKey: key, pullImages: z.boolean().default(false) },
  }, ({ stackId: id, revision, idempotencyKey, pullImages }) => run("deploy_stack", id, async () => {
    await ctx.checkStack(id);
    const rev = await getRevision(pool, id, revision);
    if (!rev) throw new HttpError(404, "not_found", "Introuvable");
    guardOrThrow(rev.compose);
    return accepted(await ctx.ops.create({ type: "deploy", stackId: id, revision, pullImages, requestedBy: actor, idempotencyKey: idem(idempotencyKey) }));
  }));
  for (const type of ["start", "stop"] as const) {
    server.registerTool(type + "_stack", {
      description: (type === "start" ? "Démarrer" : "Arrêter") + " l’application (asynchrone, idempotent par idempotencyKey)",
      inputSchema: { ...stackId, idempotencyKey: key },
    }, ({ stackId: id, idempotencyKey }) => run(type + "_stack", id, async () => {
      await ctx.checkStack(id);
      return accepted(await ctx.ops.create({ type, stackId: id, requestedBy: actor, idempotencyKey: idem(idempotencyKey) }));
    }));
  }
  server.registerTool("restart_stack", {
    description: "Redémarrer en recréant les conteneurs de la révision déployée (asynchrone, idempotent)",
    inputSchema: { ...stackId, idempotencyKey: key },
  }, ({ stackId: id, idempotencyKey }) => run("restart_stack", id, async () => {
    await ctx.checkStack(id);
    const row = await stackRow(id);
    if (row.deployed_revision === null) throw new HttpError(409, "conflict", "Application non déployée");
    return accepted(await ctx.ops.create({ type: "deploy", stackId: id, revision: row.deployed_revision, forceRecreate: true, requestedBy: actor, idempotencyKey: idem(idempotencyKey) }));
  }));
  server.registerTool("abandon_revision", {
    description: "Écarter une révision du déploiement (conservée dans l’historique, réversible avec restore_revision)",
    inputSchema: { ...stackId, revision: z.number().int().positive(), reason: z.string().max(200).optional() },
  }, ({ stackId: id, revision, reason }) => run("abandon_revision", id, async () => {
    await ctx.checkStack(id);
    return abandonRevision(pool, id, revision, actor, reason?.trim() || null);
  }));
  server.registerTool("restore_revision", {
    description: "Annuler l’abandon d’une révision antérieure, puis la déployer avec deploy_stack",
    inputSchema: { ...stackId, revision: z.number().int().positive() },
  }, ({ stackId: id, revision }) => run("restore_revision", id, async () => {
    await ctx.checkStack(id);
    await restoreRevision(pool, id, revision, actor);
    return { revision, abandoned: false, deployed: false };
  }));
  if (ctx.removalPlan) {
    const removalPlan = ctx.removalPlan;
    server.registerTool("get_removal_plan", {
      description: "Plan de retrait en lecture seule : ce que la suppression retirerait de l’hôte et de la console. La suppression elle-même reste réservée au Web (administrateur).",
      inputSchema: stackId, annotations: { readOnlyHint: true },
    }, ({ stackId: id }) => run("get_removal_plan", id, async () => {
      await ctx.checkStack(id);
      const row = await stackRow(id);
      if (RESERVED_STACK_NAMES.includes(row.name)) throw new HttpError(403, "forbidden", "Application protégée");
      if (ctx.isOnline && !ctx.isOnline(row.host_id)) return { available: false, reason: "agent_offline" };
      return { available: true, ...(await removalPlan(row.host_id, { id, project: row.name }) as object) };
    }));
  }
  void listComposeServices;
}
