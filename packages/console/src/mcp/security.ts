import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Pool } from "../db.js";
import { HttpError } from "../http-error.js";
import { loadUsedImages } from "../images.js";
import type { RemediationApply } from "../remediation-apply.js";
import type { JobView, RemediationService } from "../remediation.js";
import type { ScanRow, ScanService } from "../scans.js";
import { getRevision } from "../stacks.js";
import { checkCompose } from "./compose-guard.js";
import { PLAN_TTL_MS, lineDiff, type Plan } from "./lifecycle.js";
import { redactText } from "./secrets.js";

export interface SecurityServices { scans: ScanService; remediation: RemediationService; apply: RemediationApply }

interface Ctx {
  server: McpServer; pool: Pool; actor: string; services: SecurityServices;
  run: (tool: string, target: string, fn: () => Promise<unknown>) => Promise<CallToolResult>;
  checkStack: (id: string) => Promise<void>;
  hostAllowed: (id: string) => boolean;
  grant: { hosts: string[] | "*"; stacks: string[] | "*"; manage: boolean };
  scopes: string[]; operator: boolean;
  plans: Map<string, Plan>;
}

const READ = { readOnlyHint: true } as const;
const imageId = z.string().regex(/^(sha256:)?[0-9a-f]{12,64}$/);
const platform = z.string().regex(/^linux\/(amd64|arm64)$/);
const norm = (id: string) => (id.startsWith("sha256:") ? id : `sha256:${id}`);
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

const scanView = (s: ScanRow | null) => s && ({
  id: s.id, status: s.status, trigger: s.trigger, createdAt: iso(s.createdAt), finishedAt: iso(s.finishedAt),
  counts: s.counts, accepted: s.accepted, total: s.total, truncated: s.truncated, trivyVersion: s.trivyVersion,
  dbUpdatedAt: iso(s.dbUpdatedAt), os: s.os, error: s.error ? redactText(s.error).slice(0, 300) : null,
});

/** Un job est visible par un compte dont les hôtes autorisés incluent celui qui l'exécute. */
const jobView = (j: JobView, detail: boolean) => ({
  id: j.id, imageId: j.imageId, platform: j.platform, hostId: j.hostId, imageRef: j.imageRef, status: j.status, active: j.active,
  sourceTag: j.sourceTag, patchedTag: j.patchedTag, patchedRef: j.patchedRef, sourceDigest: j.sourceDigest, patchedDigest: j.patchedDigest,
  bilan: j.bilan, automatic: j.automatic, requestedBy: j.requestedBy, reviewedAt: j.reviewedAt, imageDeleted: j.imageDeleted,
  cancelRequested: j.cancelRequested, error: j.error ? redactText(j.error).slice(0, 300) : null,
  applied: j.applied, createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
  ...(detail ? { tools: j.tools, packageChanges: j.packageChanges, configChanges: j.configChanges, labelsAdded: j.labelsAdded, vexStatements: j.vexStatements } : {}),
});

export function registerSecurityTools(c: Ctx) {
  const { server, pool, run, services, actor } = c;
  const { scans, remediation, apply } = services;
  const hostFilter = c.grant.hosts === "*" ? null : c.grant.hosts;
  const mutating = c.grant.manage && c.scopes.includes("infra:updates") && c.operator;

  const job = async (id: string) => {
    const j = await remediation.get(id);
    if (!j || !c.hostAllowed(j.hostId)) throw new HttpError(404, "not_found", "Introuvable");
    return j;
  };
  // Un correctif porte sur une image partagée : la création et l'annulation exigent donc l'accès à tout le parc.
  const wide = (host: string) => {
    if (c.grant.stacks !== "*" || !c.hostAllowed(host)) throw new HttpError(404, "not_found", "Introuvable");
  };

  server.registerTool("get_scan_queue", {
    description: "File globale des scans Trivy (en attente et en cours) limitée aux hôtes autorisés, avec les compteurs de la file complète",
    inputSchema: {}, annotations: READ,
  }, () => run("get_scan_queue", "*", async () => {
    const rows = (await pool.query<{ id: string; image_ref: string; host_id: string; platform: string; status: string; trigger: string; created_at: Date; started_at: Date | null }>(
      "SELECT id, image_ref, host_id, platform, status, trigger, created_at, started_at FROM image_scans WHERE status IN ('pending','running') AND ($1::uuid[] IS NULL OR host_id = ANY($1)) ORDER BY created_at LIMIT 100", [hostFilter])).rows;
    const queue = await scans.queue();
    return {
      visible: { pending: rows.filter(r => r.status === "pending").length, running: rows.filter(r => r.status === "running").length },
      global: { pending: queue.pending.length, running: queue.running },
      items: rows.map(r => ({ id: r.id, imageRef: r.image_ref, hostId: r.host_id, platform: r.platform, status: r.status, trigger: r.trigger, createdAt: iso(r.created_at), startedAt: iso(r.started_at) })),
    };
  }));

  server.registerTool("list_risk_acceptances", {
    description: "Risques acceptés (CVE, portée, justification, expiration, auteur). Lecture seule : création et révocation restent réservées au Web",
    inputSchema: { includeExpired: z.boolean().default(false) }, annotations: READ,
  }, ({ includeExpired }) => run("list_risk_acceptances", "*", async () => {
    const rows = (await pool.query<{ id: string; cve: string; repository: string | null; justification: string; expires_at: Date; created_by: string; created_at: Date }>(
      "SELECT id, cve, repository, justification, expires_at, created_by, created_at FROM vulnerability_acceptances WHERE revoked_at IS NULL AND ($1 OR expires_at > now()) ORDER BY created_at DESC LIMIT 200", [includeExpired])).rows;
    return { items: rows.map(r => ({ id: r.id, cve: r.cve, scope: r.repository ?? "toutes les images", justification: redactText(r.justification),
      expiresAt: iso(r.expires_at), expired: r.expires_at.getTime() <= Date.now(), createdBy: r.created_by, createdAt: iso(r.created_at) })) };
  }));

  server.registerTool("get_stack_image_scans", {
    description: "Scans des images réellement en service pour une application : dernière tentative, dernier succès, état (jamais scanné, en cours, échec, valide)",
    inputSchema: { stackId: z.uuid() }, annotations: READ,
  }, ({ stackId }) => run("get_stack_image_scans", stackId, async () => {
    await c.checkStack(stackId);
    const used = (await loadUsedImages(pool, {})).filter(i => i.usedBy.some(x => x.stackId === stackId));
    const latest = await scans.latestAll();
    return { images: used.map(u => {
      const l = latest.get(`${u.imageId}|${u.platform}`);
      const state = !l ? "never" : l.attempt.status === "pending" || l.attempt.status === "running" ? l.attempt.status
        : l.attempt.status === "failed" ? "failed" : (l.attempt.total ?? 0) === 0 ? "clean" : "vulnerable";
      return { imageId: u.imageId, platform: u.platform, refs: u.refs.slice(0, 5), state,
        services: [...new Set(u.usedBy.filter(x => x.stackId === stackId).map(x => x.service).filter(Boolean))],
        // Seules les applications autorisées pour ce jeton sont comptées.
        sharedWith: new Set(u.usedBy.filter(x => x.stackId && x.stackId !== stackId && c.hostAllowed(x.hostId) && (c.grant.stacks === "*" || c.grant.stacks.includes(x.stackId))).map(x => x.stackId)).size,
        attempt: scanView(l?.attempt ?? null), lastSuccess: scanView(l?.ok ?? null) };
    }) };
  }));

  server.registerTool("get_remediation_eligibility", {
    description: "Éligibilité d'une image en service à un correctif (os_safe) : raison, hôtes capables, registre prêt",
    inputSchema: { imageId, platform: platform.optional() }, annotations: READ,
  }, ({ imageId: id, platform: p }) => run("get_remediation_eligibility", id, async () => {
    const r = await remediation.eligibility(norm(id), p ?? null);
    const hosts = (r.hosts ?? []).filter(h => c.hostAllowed(h.id));
    if (!hosts.length) throw new HttpError(404, "not_found", "Introuvable");
    return { ...r, hosts, activeJob: r.activeJob };
  }));

  server.registerTool("list_remediations", {
    description: "Correctifs d'images visibles (statut, bilan, provenance), plus récents d'abord",
    inputSchema: { imageId: imageId.optional(), status: z.string().max(32).optional(), limit: z.number().int().min(1).max(50).default(20) }, annotations: READ,
  }, ({ imageId: id, status, limit }) => run("list_remediations", id ?? "*", async () => {
    const rows = await remediation.list({ imageId: id ? norm(id) : undefined, hostId: undefined, status, limit: 200 });
    return { items: rows.filter(j => c.hostAllowed(j.hostId)).slice(0, limit).map(j => jobView(j, false)) };
  }));

  server.registerTool("get_remediation", {
    description: "Détail d'un correctif : bilan avant/après, paquets modifiés, outils, provenance (digests source et corrigé), révisions déjà proposées",
    inputSchema: { remediationId: z.uuid() }, annotations: READ,
  }, ({ remediationId }) => run("get_remediation", remediationId, async () => jobView(await job(remediationId), true)));

  server.registerTool("get_remediation_targets", {
    description: "Applications et services qui utilisent l'image corrigée, avec ce qui bloque chaque proposition. Seules les applications autorisées sont listées",
    inputSchema: { remediationId: z.uuid() }, annotations: READ,
  }, ({ remediationId }) => run("get_remediation_targets", remediationId, async () => {
    await job(remediationId);
    const t = await apply.targets(remediationId);
    return { ...t, targets: t.targets.filter(x => c.hostAllowed(x.hostId) && (c.grant.stacks === "*" || c.grant.stacks.includes(x.stackId))) };
  }));

  if (!mutating) return;

  server.registerTool("start_remediation", {
    description: "Lancer la création d'une image corrigée (aucun déploiement). Idempotent : un correctif actif identique est renvoyé",
    inputSchema: { imageId, platform, hostId: z.uuid().optional() },
  }, ({ imageId: id, platform: p, hostId }) => run("start_remediation", id, async () => {
    const elig = await remediation.eligibility(norm(id), p);
    if (!elig.hosts.length) throw new HttpError(404, "not_found", "Introuvable");
    for (const h of elig.hosts) wide(h.id);
    if (hostId) wide(hostId);
    const { job: j, created } = await remediation.create({ imageId: norm(id), platform: p, hostId, requestedBy: actor });
    return { created, ...jobView(j, false) };
  }));

  server.registerTool("cancel_remediation", {
    description: "Annuler un correctif en cours",
    inputSchema: { remediationId: z.uuid() },
  }, ({ remediationId }) => run("cancel_remediation", remediationId, async () => {
    const j = await job(remediationId);
    wide(j.hostId);
    return jobView(await remediation.cancel(remediationId, actor), false);
  }));

  const gc = () => { const now = Date.now(); for (const [k, p] of c.plans) if (p.expiresAt < now) c.plans.delete(k); };
  const body = { remediationId: z.uuid(), stackId: z.uuid(), service: z.string().min(1).max(128), expectedRevision: z.number().int().positive(), acceptPartial: z.boolean().default(false) };

  server.registerTool("preview_remediation_revision", {
    description: "Prévisualiser l'utilisation de l'image corrigée dans un service d'une application : différence, contrôle Compose, provenance. Renvoie un planId (15 min) pour apply_remediation_revision",
    inputSchema: body, annotations: READ,
  }, (a) => run("preview_remediation_revision", a.stackId, async () => {
    await c.checkStack(a.stackId);
    const j = await job(a.remediationId);
    const req = { stackId: a.stackId, service: a.service, expectedRevision: a.expectedRevision, acceptPartial: a.acceptPartial };
    const managed = (await pool.query<{ managed_by: string | null; host_id: string }>("SELECT managed_by, host_id FROM stacks WHERE id=$1", [a.stackId])).rows[0];
    if (!managed) throw new HttpError(404, "not_found", "Introuvable");
    if (managed.managed_by) throw new HttpError(423, "locked", "Application gérée par la console");
    const p = await apply.preview(a.remediationId, req);
    // Les mêmes contrôles que toute modification d'application : le Compose résultant doit rester conforme.
    const rev = await getRevision(pool, a.stackId, a.expectedRevision);
    const report = checkCompose(p.subject === "compose" ? p.after : rev?.compose ?? "");
    if (!report.ok) throw new HttpError(422, "compose_forbidden", "Compose refusé", report.violations);
    gc();
    const plan: Plan = { id: randomUUID(), actor, kind: "remediation", stackId: a.stackId, hostId: managed.host_id, expectedRevision: a.expectedRevision,
      digest: j.patchedDigest ?? "", expiresAt: Date.now() + PLAN_TTL_MS, apply: async () => {
        const fresh = await job(a.remediationId);
        if ((fresh.patchedDigest ?? "") !== (j.patchedDigest ?? "")) throw new HttpError(409, "conflict", "Correctif modifié");
        const r = await apply.apply(a.remediationId, req, actor);
        return { ...r, deployed: false, provenance: { sourceDigest: j.sourceDigest, patchedDigest: j.patchedDigest, patchedRef: j.patchedRef } };
      } };
    c.plans.set(plan.id, plan);
    return { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), mode: p.mode, from: p.from, to: p.to, variable: p.variable,
      diff: lineDiff(p.before, p.after), warnings: report.warnings, remediation: jobView(j, false) };
  }));

  server.registerTool("apply_remediation_revision", {
    description: "Appliquer un plan de correctif : crée une révision de l'application sans la déployer. Déployer ensuite par deploy_stack ; un nouveau scan vérifie l'image en service",
    inputSchema: { planId: z.uuid() },
  }, ({ planId }) => run("apply_remediation_revision", planId, async () => {
    gc();
    const plan = c.plans.get(planId);
    if (!plan || plan.actor !== actor || plan.kind !== "remediation" || !plan.stackId) throw new HttpError(404, "not_found", "Plan inconnu ou expiré");
    await c.checkStack(plan.stackId);
    if (plan.result !== undefined) return { ...(plan.result as object), replayed: true };
    if (plan.applying) throw new HttpError(409, "conflict", "Plan en cours d'application");
    plan.applying = true;
    try { plan.result = await plan.apply(); } finally { plan.applying = false; }
    return plan.result;
  }));
}
