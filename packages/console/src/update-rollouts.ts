import { editServiceImageTag, listComposeServices, type Container } from "@infra/shared";
import { isDeepStrictEqual } from "node:util";
import { readPolicy, savePolicy } from "./automation.js";
import type { Application } from "./applications.js";
import { audit, type Pool } from "./db.js";
import { HttpError } from "./http-error.js";
import type { Notifier } from "./notifications.js";
import type { OperationsService } from "./operations.js";
import { changeStack, digestOf, getRevision, withTx } from "./stacks.js";
import { composeForPlan, type Report, type UpdateSimulations } from "./update-simulations.js";
import { resolveRollback } from "./update-preflight.js";
import type { RegistryClient } from "./registry.js";
import { selfProjects } from "./display.js";

import { RecoveryEvidence, verifyEvidence, type Evidence } from "./update-evidence.js";
export { RecoveryEvidence };
type Target = { service: string; currentRef: string; currentTag: string; platform: string; configDigest: string;
  rollback: { manifestDigest: string; imageId: string } };
type Row = {
  plan_id: string; stack_id: string; host_id: string; source_revision: number; target_revision: number;
  target_digest: string; status: string; operation_id: string; return_operation_id: string | null;
  return_revision: number | null; stable_since: Date | null; last_sample: Date | null; report: Report;
  approved_at: Date; updated_at: Date; name: string; current_revision: number; deployed_revision: number | null; superseded: boolean;
  inventory: Container[] | null; inventory_observed_at: Date | null; replicas: Record<string, number> | null;
};
const select = `SELECT r.*,p.report,s.name,s.current_revision,s.deployed_revision,h.inventory,h.inventory_observed_at,
 EXISTS (SELECT 1 FROM operations newer JOIN operations current_op ON current_op.id=COALESCE(r.return_operation_id,r.operation_id)
   WHERE newer.stack_id=r.stack_id AND newer.created_at>current_op.created_at) AS superseded
 FROM update_rollouts r JOIN update_simulations p ON p.id=r.plan_id
 JOIN stacks s ON s.id=r.stack_id JOIN hosts h ON h.id=r.host_id`;
const stale = () => new HttpError(409, "rollout_changed", "Conditions de déploiement modifiées. Vérifier la révision, le plan et les sauvegardes.");
const sha = /^sha256:[a-f0-9]{64}$/;
function targets(report: Report): Target[] {
  return report.changes.map(change => {
    const target = change as unknown as Target;
    if (!target.rollback || !sha.test(target.rollback.imageId) || !sha.test(target.rollback.manifestDigest) ||
        !sha.test(target.configDigest) || !target.currentRef || !target.currentTag) throw stale();
    return target;
  });
}
const interval = 300_000;

export function observe(row: Row, finished: Date, now: Date, returning: boolean) {
  const sample = row.inventory_observed_at;
  const waiting = now.getTime() - finished.getTime() > 15 * 60_000 ? "observation_timeout" : "waiting";
  if (!sample || sample <= finished || sample > now || now.getTime() - sample.getTime() > 90_000 ||
    (row.last_sample && sample <= row.last_sample)) return waiting;
  const containers = (row.inventory ?? []).filter(c => c.composeProject === row.name);
  for (const t of targets(row.report)) {
    const instances = containers.filter(c => c.composeService === t.service);
    if (!instances.length || instances.length !== row.replicas?.[t.service] ||
        instances.some(c => c.imageId !== (returning ? t.rollback.imageId : t.configDigest)))
      return sample.getTime() - finished.getTime() > 90_000 ? "image_mismatch" : "starting";
    if (instances.some(c => c.health === "unhealthy" || ["dead", "exited", "restarting"].includes(c.state))) return "unhealthy";
    if (instances.some(c => c.state !== "running" || c.health !== "healthy")) return waiting === "waiting" ? "starting" : waiting;
  }
  if (row.stable_since && row.last_sample && sample.getTime() - row.last_sample.getTime() <= 90_000 &&
      sample.getTime() - row.stable_since.getTime() >= interval) return "stable";
  return waiting === "waiting" ? "healthy" : waiting;
}

export class Rollouts {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(private pool: Pool, private deps: {
    applications: () => Promise<Application[]>; simulations: UpdateSimulations; ops: OperationsService;
    registry: RegistryClient; notify: Notifier["notify"]; online: (host: string) => boolean;
  }) {}

  private async get(stackId: string, plan: string) {
    const row = (await this.pool.query<Row>(select + " WHERE r.stack_id=$1 AND r.plan_id=$2", [stackId, plan])).rows[0];
    if (!row || selfProjects().includes(row.name)) throw stale();
    return row;
  }

  async launch(stackId: string, plan: string, input: Evidence, user: string, actor: string) {
    const evidence = RecoveryEvidence.parse(input);
    verifyEvidence(evidence);
    const row = await this.get(stackId, plan);
    const app = (await this.deps.applications()).find(a => a.stackId === stackId);
    if (!app || app.hostId !== row.host_id || row.status !== "prepared" || app.deployedRevision !== row.source_revision ||
        app.currentRevision !== evidence.revision || evidence.revision !== row.target_revision || !this.deps.online(row.host_id)) throw stale();
    const src = await getRevision(this.pool, stackId, row.source_revision);
    const fresh = await this.deps.simulations.preview(app, row.target_revision);
    if (!src || fresh.decision !== "requires_approval" || !isDeepStrictEqual(row.report, JSON.parse(JSON.stringify(fresh))) ||
        digestOf({ ...src, compose: composeForPlan(src.compose, fresh.changes) }) !== row.target_digest) throw stale();
    const all = targets(fresh);
    // Chaque service doit avoir un couple source/cible vérifié pour garantir un retour complet.
    if (!all.length || listComposeServices(src.compose).some(s => !all.some(t => t.service === s.name)))
      throw new HttpError(409, "incomplete_coverage", "Un service ne dispose pas de deux images vérifiées. Déploiement supervisé indisponible.");
    return this.dispatch(row, user, actor, evidence);
  }

  private async dispatch(row: Row, user: string, actor: string, evidence: Evidence, rollbackDigest?: string) {
    const returning = !!rollbackDigest;
    const revision = returning ? row.return_revision! : row.target_revision;
    const { operation } = await this.deps.ops.create({ stackId: row.stack_id, type: "deploy", revision, requestedBy: actor,
      pullImages: true, idempotencyKey: "rollout-" + row.plan_id + (returning ? "-return" : "-deploy"),
      onReserve: async (db, id, host, digest) => {
        verifyEvidence(evidence);
        await db.query("SELECT id FROM update_automation FOR SHARE");
        const stack = (await db.query("SELECT * FROM stacks WHERE id=$1 FOR UPDATE", [row.stack_id])).rows[0];
        const policy = await readPolicy(db, row.stack_id);
        const account = await db.query("SELECT 1 FROM users WHERE id=$1 AND role='admin' AND active AND NOT must_change_password FOR SHARE", [user]);
        if (!account.rowCount) throw new HttpError(403, "forbidden", "Compte administrateur actif requis.");
        if (!stack || stack.current_revision !== revision || stack.host_id !== host || host !== row.host_id ||
          stack.name !== row.name || stack.managed_by || stack.adopt_pending || stack.deployed_revision !== row.deployed_revision ||
          policy.globalPause || policy.localPause || policy.effective !== row.report.mode || !this.deps.online(host) ||
          digest !== (rollbackDigest ?? row.target_digest)) throw stale();
        const rev = await getRevision(db, row.stack_id, revision);
        if (!rev || rev.abandonedAt || rev.digest !== digest) throw stale();
        const synced = await db.query(`SELECT 1 FROM backup_settings b CROSS JOIN config_state c
          WHERE b.enabled AND b.pushed_revision=c.config_revision AND b.pushed_commit=b.local_commit AND b.last_error_code IS NULL FOR SHARE`);
        if (!synced.rowCount && !returning) throw new HttpError(409, "git_pending", "Synchroniser la révision préparée dans Git.");
        const hostRow = (await db.query("SELECT inventory FROM hosts WHERE id=$1 AND revoked_at IS NULL AND inventory_observed_at > now()-interval '90 seconds' FOR SHARE", [host])).rows[0];
        if (!hostRow || !Array.isArray(hostRow.inventory)) throw stale();
        const replicas: Record<string, number> = Object.create(null);
        if (!returning) {
          for (const t of targets(row.report)) {
            const instances = (hostRow.inventory as Container[]).filter(c => c.composeProject === stack.name && c.composeService === t.service);
            replicas[t.service] = instances.length;
            if (!instances.length || instances.some(c => c.imageId !== t.rollback.imageId || c.state !== "running" || c.health !== "healthy"))
              throw new HttpError(409, "baseline_unhealthy", "Chaque service doit avoir un healthcheck sain et une image source vérifiée.");
          }
        }
        const reserved = await db.query(`UPDATE update_rollouts SET status=$2,
          approved_by=COALESCE(approved_by,$3::uuid), backup_reference=COALESCE(backup_reference,$4::text),
          backup_at=COALESCE(backup_at,$5::timestamptz),recovery_test_at=COALESCE(recovery_test_at,$6::timestamptz),
          approved_at=COALESCE(approved_at,now()),updated_at=now(),stable_since=NULL,last_sample=NULL,reason=NULL,
          return_attestation=CASE WHEN $2='returning' THEN jsonb_build_object('actor',$3::uuid,'reference',$4::text,
            'backupAt',$5::timestamptz,'restoredAt',$6::timestamptz,'at',now()) END,
          ${returning ? "return_operation_id" : "operation_id"}=$7
          WHERE plan_id=$1 AND status=$8 AND ${returning ? "return_operation_id IS NULL" :
            "updated_at > now()-interval '15 minutes' AND plan_id=(SELECT id FROM update_simulations WHERE stack_id=$9 ORDER BY created_at DESC LIMIT 1)"}`,
          [row.plan_id, returning ? "returning" : "deploying", user, evidence.reference, evidence.backupAt, evidence.restoredAt,
            id, returning ? "attention" : "prepared", ...(returning ? [] : [row.stack_id])]);
        if (!reserved.rowCount) throw stale();
        if (!returning) await db.query("UPDATE update_rollouts SET replicas=$2 WHERE plan_id=$1", [row.plan_id, replicas]);
        await audit(db, actor, returning ? "updates.return" : "updates.launch", row.plan_id, "success");
      } });
    return { operationId: operation.id, revision };
  }

  async restore(stackId: string, plan: string, input: Evidence, user: string, actor: string) {
    const evidence = RecoveryEvidence.parse(input);
    verifyEvidence(evidence);
    const row = await this.get(stackId, plan);
    if (row.superseded || row.status !== "attention" || row.return_operation_id || row.target_revision !== evidence.revision ||
      row.current_revision !== (row.return_revision ?? row.target_revision) || ![row.source_revision, row.target_revision].includes(row.deployed_revision ?? -1)) throw stale();
    const account = await this.pool.query("SELECT 1 FROM users WHERE id=$1 AND role='admin' AND active AND NOT must_change_password", [user]);
    if (!account.rowCount) throw new HttpError(403, "forbidden", "Compte administrateur actif requis.");
    const op = await this.deps.ops.get(row.operation_id);
    if (!op || !["failed","succeeded"].includes(op.status)) throw stale();
    const prepared = await getRevision(this.pool, stackId, row.target_revision);
    if (!prepared || prepared.digest !== row.target_digest) throw stale();
    const src = await getRevision(this.pool, stackId, row.source_revision);
    if (!src || !this.deps.online(row.host_id) || digestOf({ ...src, compose: composeForPlan(src.compose, row.report.changes) }) !== row.target_digest) throw stale();
    let compose = src.compose;
    for (const t of targets(row.report)) {
      const match = await resolveRollback(this.deps.registry, t.currentRef, t.rollback.manifestDigest, t.platform, t.rollback.imageId).catch(() => null);
      if (!match) throw new HttpError(409, "rollback_missing", "Image de retour indisponible.");
      const edit = editServiceImageTag(compose, t.service, t.currentTag, match.manifestDigest);
      if (edit.from !== t.currentRef) throw stale();
      compose = edit.compose;
    }
    const policy = await readPolicy(this.pool, stackId);
    if (policy.localPause || policy.globalPause || policy.effective !== row.report.mode) throw stale();
    const content = { ...src, compose };
    if (row.return_revision) return this.dispatch(row, user, actor, evidence, digestOf(content));
    const result = await changeStack(this.pool, stackId, row.target_revision, actor, "Retour supervisé " + plan, () => content,
      { onRevision: async (db, revision) => {
        const updated = await db.query("UPDATE update_rollouts SET return_revision=$2 WHERE plan_id=$1 AND status='attention' AND return_revision IS NULL", [plan,revision]);
        if (!updated.rowCount) throw stale();
      } });
    row.return_revision = result.revision;
    return this.dispatch(row, user, actor, evidence, digestOf(content));
  }

  /**
   * Après un échec d'une campagne réelle : un seul retour automatique par déploiement (jamais de nouvelle tentative),
   * puis suspension de l'application et diagnostic. Seul un administrateur peut la réarmer.
   */
  private async react() {
    const failed = (await this.pool.query<{ plan_id: string; stack_id: string; evidence: Evidence; approved_by: string; requested_by: string; target_revision: number }>(
      `SELECT r.plan_id,r.stack_id,p.evidence,p.approved_by,p.requested_by,r.target_revision
         FROM update_rollouts r JOIN update_simulations p ON p.id=r.plan_id
        WHERE r.status='attention' AND r.return_operation_id IS NULL AND r.auto_return_at IS NULL
          AND p.execute AND p.evidence IS NOT NULL AND p.approved_by IS NOT NULL ORDER BY r.updated_at LIMIT 1`)).rows[0];
    if (failed) {
      const claimed = await this.pool.query("UPDATE update_rollouts SET auto_return_at=now() WHERE plan_id=$1 AND auto_return_at IS NULL", [failed.plan_id]);
      if (claimed.rowCount) {
        try {
          await this.restore(failed.stack_id, failed.plan_id, { ...failed.evidence, revision: failed.target_revision }, failed.approved_by, failed.requested_by);
          await audit(this.pool, "scheduler", "updates.auto_return", failed.plan_id, "success");
        } catch {
          await audit(this.pool, "scheduler", "updates.auto_return", failed.plan_id, "failure");
        }
      }
    }
    const done = (await this.pool.query<{ plan_id: string; stack_id: string; name: string; status: string; reason: string | null }>(
      `SELECT r.plan_id,r.stack_id,s.name,r.status,r.reason FROM update_rollouts r JOIN update_simulations p ON p.id=r.plan_id JOIN stacks s ON s.id=r.stack_id
        WHERE p.execute AND r.suspended_at IS NULL AND (r.status='restored' OR r.status='attention' AND r.auto_return_at IS NOT NULL) LIMIT 5`)).rows;
    for (const row of done) {
      const marked = await this.pool.query("UPDATE update_rollouts SET suspended_at=now() WHERE plan_id=$1 AND suspended_at IS NULL", [row.plan_id]);
      if (!marked.rowCount) continue;
      const policy = await readPolicy(this.pool, row.stack_id);
      const why = row.status === "restored" ? "images source restaurées" : "retour automatique impossible ou échoué";
      await savePolicy(this.pool, row.stack_id, { mode: policy.override, pause: { reason:
        `Échec du déploiement supervisé ${row.plan_id.slice(0, 8)} (${row.reason ?? "inconnu"}), ${why} : diagnostic requis`.slice(0, 250), until: null } }, "scheduler")
        .catch(() => {});
      await audit(this.pool, "scheduler", "updates.suspended", row.plan_id, "failure");
      this.deps.notify({ type: "updates.finished", title: "Application suspendue après échec", text: row.name + " · " + why + " (" + (row.reason ?? "inconnu") + ")",
        status: row.status, path: "/stacks/" + row.stack_id, severity: "error" });
    }
  }

  async tick(now = new Date()) {
    await this.react().catch(() => {});
    const row = (await this.pool.query<Row>(select + " WHERE r.status IN ('deploying','returning','observing','checking_return') LIMIT 1")).rows[0];
    if (!row) return;
    const returning = !!row.return_operation_id;
    const op = await this.deps.ops.get(row.return_operation_id ?? row.operation_id);
    if (op && ["pending","running"].includes(op.status)) return;
    let reason: string;
    if (row.superseded) reason = "superseded";
    else if (!op || op.status === "unknown" || !op.finishedAt) reason = "unknown";
    else if (op.status === "failed") reason = "operation_failed";
    else if (!this.deps.online(row.host_id)) reason = "offline";
    else if (row.current_revision !== (returning ? row.return_revision : row.target_revision)) reason = "revision_changed";
    else if (row.deployed_revision !== row.current_revision) {
      if (now.getTime() - Date.parse(op.finishedAt) < 30_000) return;
      reason = "revision_changed";
    } else reason = observe(row, new Date(op.finishedAt), now, returning);
    if (reason === "waiting") return;
    const monitoring = reason === "starting" || reason === "healthy";
    const status = monitoring ? (returning ? "checking_return" : "observing") :
      reason === "stable" ? (returning ? "restored" : "succeeded") : "attention";
    const stable = reason === "healthy" && row.inventory_observed_at
      ? (row.last_sample && row.inventory_observed_at.getTime() - row.last_sample.getTime() <= 90_000 ? row.stable_since : null) ?? row.inventory_observed_at : null;
    const changed = await withTx(this.pool, async db => {
      const saved = await db.query(`UPDATE update_rollouts SET status=$2,reason=$3,stable_since=$4,last_sample=$5,updated_at=now()
        WHERE plan_id=$1 AND status=$6 AND last_sample IS NOT DISTINCT FROM $7`,
        [row.plan_id,status,reason,stable,row.inventory_observed_at,row.status,row.last_sample]);
      if (saved.rowCount && !monitoring) await audit(db,"scheduler","updates." + status,row.plan_id,status === "attention" ? "failure" : "success");
      return saved.rowCount;
    });
    if (changed && !monitoring) this.deps.notify({ type: "updates.finished", title: "Mise à jour supervisée",
      text: row.name + " · " + status + " (" + reason + ")", status, path: "/stacks/" + row.stack_id,
      severity: status === "attention" ? "error" : "info" });
  }

  start(onError: (e: unknown) => void) {
    this.timer = setInterval(() => {
      if (!this.running) this.running = this.tick().catch(onError).finally(() => { this.running = undefined; });
    }, 15_000);
    this.timer.unref();
  }

  async close() {
    clearInterval(this.timer);
    await this.running;
  }
}
