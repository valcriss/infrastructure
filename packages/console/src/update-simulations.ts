import { editServiceImageTag, listComposeServices } from "@infra/shared";
import { isDeepStrictEqual } from "node:util";
import { HttpError } from "./http-error.js";
import { changeStack, getRevision } from "./stacks.js";
import { randomUUID } from "node:crypto";
import type { Application } from "./applications.js";
import { readPolicy } from "./automation.js";
import type { BackupStatus } from "./backup.js";
import type { CandidateScans } from "./candidates.js";
import { audit, type Pool } from "./db.js";
import { selfProjects } from "./display.js";
import { currentChecks, type ImageWatcher } from "./image-watch.js";
import { loadUsedImages } from "./images.js";
import type { RegistryClient } from "./registry.js";
import type { ScanService } from "./scans.js";
import { previewUpdates } from "./update-preview.js";
import { deployedImage, preflight, resolveTarget } from "./update-preflight.js";

interface Deps {
  applications: () => Promise<Application[]>;
  registry: RegistryClient;
  watcher: ImageWatcher;
  candidates: CandidateScans;
  scans: ScanService;
  backup: () => Promise<Pick<BackupStatus, "state" | "pendingRevisions">>;
}

export function simulationDay(date: Date, zone: string) {
  const values = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const part = (name: string) => values.find(p => p.type === name)!.value;
  return ["03", "04"].includes(part("hour")) ? [part("year"), part("month"), part("day")].join("-") : null;
}

type Job = { id: string; campaign: string; stack_id: string; requested_by: string; scheduled_day: string | null; stop_on_block: boolean };

export type Report = Awaited<ReturnType<UpdateSimulations["preview"]>>;

export function composeForPlan(compose: string, changes: Report["changes"]) {
  for (const change of changes) {
    if (!("currentRef" in change) || !("targetRef" in change) || !change.targetTag || !change.targetDigest) throw Error("Plan incomplet");
    const edit = editServiceImageTag(compose, change.service, change.targetTag, change.targetDigest);
    if (edit.from !== change.currentRef || edit.to !== change.targetRef + "@" + change.targetDigest) throw Error("Image modifiée");
    compose = edit.compose;
  }
  return compose;
}

export class UpdateSimulations {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(private pool: Pool, private deps: Deps, private zone?: string) {
    if (zone) simulationDay(new Date(), zone);
  }

  async scan(stackId: string, service: string, tag: string, actor: string, expectedDigest?: string) {
    const deployed = deployedImage(await loadUsedImages(this.pool, { stackId }), stackId, service);
    if (!deployed) throw new HttpError(409, "missing_service", "Inventaire absent ou incohérent.");
    const { image, user } = deployed;
    const target = await resolveTarget(this.deps.registry, user.ref, tag, image.platform).catch(() => null);
    if (!target || target.configDigest === image.imageId || (expectedDigest && target.manifestDigest !== expectedDigest))
      throw new HttpError(409, "candidate_changed", "Candidat indisponible, modifié ou déjà déployé. Relancer la vérification.");
    const { row, created } = await this.deps.candidates.begin({ stackId, service, tag, actor,
      target: { baseRef: user.ref, hostId: user.hostId, manifestDigest: target.manifestDigest } });
    return { id: row.id, created, status: row.status, manifestDigest: row.manifestDigest };
  }

  async scanFromPlan(stackId: string, id: string, service: string, actor: string) {
    const entry = (await this.pool.query<{ report: Report }>(
      "SELECT report FROM update_simulations WHERE stack_id=$1 AND id=$2 AND status='completed'", [stackId, id])).rows[0];
    const change = entry?.report.changes.find(c => c.service === service);
    if (!change?.targetTag || !change.targetDigest || !("targetRef" in change))
      throw new HttpError(409, "missing_candidate", "Aucun manifeste identifié pour ce service.");
    return this.scan(stackId, service, change.targetTag, actor, change.targetDigest);
  }

  async preview(app: Application, preparedRevision?: number) {
    const stackId = app.stackId;
    if (!stackId || app.kind !== "managed") throw Error("Application non gérée");
    const { registry, watcher, candidates, scans, backup } = this.deps;
    const images = await loadUsedImages(this.pool, { stackId });
    const checks = currentChecks(await watcher.checks(stackId), images);
    const policy = await readPolicy(this.pool, stackId);
    const source = preparedRevision === undefined ? app : { ...app, currentRevision: app.deployedRevision, pendingDeploy: false };
    const plan = previewUpdates(source, policy, checks);
    if (preparedRevision !== undefined && preparedRevision !== app.currentRevision) plan.blockers.push("application_changed");
    if (selfProjects().includes(app.name)) plan.blockers.push("self_project");
    if (app.hostPresence !== "online") plan.blockers.push("host_offline");
    if (watcher.isChecking(stackId)) plan.blockers.push("check_in_progress");
    const report = await preflight(plan, { stackId, images, checks, registry, scans,
      candidates: await candidates.list(stackId), policies: await watcher.policies(stackId), ignored: await watcher.ignoredTags(stackId) });
    const git = await backup();
    if (report.changes.length && !report.blockers.length && source.currentRevision !== null) {
      const rev = await getRevision(this.pool, stackId, source.currentRevision);
      if (!rev || listComposeServices(rev.compose).some(s => !s.optional && !app.services.includes(s.name))) report.blockers.push("incomplete_inventory");
      else {
        try { composeForPlan(rev.compose, report.changes); }
        catch { report.blockers.push("unsupported_compose"); }
      }
    }
    const latest = (await this.pool.query(`SELECT current_revision,deployed_revision,host_id,managed_by,
      EXISTS (SELECT 1 FROM operations WHERE stack_id=$1 AND status IN ('pending','running')) AS busy
      FROM stacks WHERE id=$1`, [stackId])).rows[0];
    if (latest?.busy) report.blockers.push("operation_pending");
    if (latest?.managed_by) report.blockers.push("managed_application");
    if (!latest || latest.host_id !== app.hostId || latest.current_revision !== app.currentRevision ||
      latest.deployed_revision !== app.deployedRevision || JSON.stringify(policy) !== JSON.stringify(await readPolicy(this.pool, stackId)))
      report.blockers.push("application_changed");
    if (report.changes.length && (git.state !== "ok" || git.pendingRevisions)) report.blockers.push("configuration_backup_required");
    if (report.blockers.length) report.decision = "blocked";
    return { ...report, configurationBackup: git.state, dataBackup: "unverified", automaticRollback: false };
  }

  /** Seule la session Web d'un opérateur peut créer la révision. Recalcul intégral avant écriture. */
  async prepare(stackId: string, id: string, actor: string) {
    const stale = () => new HttpError(409, "plan_changed", "Plan expiré ou modifié. Relancer la simulation.");
    const entry = (await this.pool.query(
      `SELECT report FROM update_simulations WHERE stack_id=$1 AND id=$2 AND status='completed'
       AND finished_at > now() - interval '15 minutes'
       AND id=(SELECT id FROM update_simulations WHERE stack_id=$1 ORDER BY created_at DESC LIMIT 1)`, [stackId, id])).rows[0];
    if (entry?.report?.decision !== "requires_approval") throw stale();
    const app = (await this.deps.applications()).find(a => a.stackId === stackId);
    if (!app) throw stale();
    const fresh = await this.preview(app);
    if (fresh.decision !== "requires_approval" || !fresh.revision || !fresh.changes.length ||
      !isDeepStrictEqual(entry.report, JSON.parse(JSON.stringify(fresh)))) throw stale();
    return changeStack(this.pool, stackId, fresh.revision, actor, "Mise à jour vérifiée " + id,
      current => ({ ...current, compose: composeForPlan(current.compose, fresh.changes) }), {
        onRevision: async (db, revision, digest) => {
          await db.query(`INSERT INTO update_rollouts(plan_id,stack_id,host_id,source_revision,target_revision,target_digest)
            VALUES ($1,$2,$3,$4,$5,$6)`, [id, stackId, app.hostId, fresh.revision, revision, digest]);
        },
      });
  }

  async enqueue(stackIds: string[], actor: string, stopOnBlock: boolean, day: string | null = null) {
    const campaign = randomUUID();
    const result = await this.pool.query(
      `INSERT INTO update_simulations(campaign,position,stack_id,requested_by,stop_on_block,scheduled_day)
       SELECT $1, n, id, $3, $4, $5 FROM unnest($2::uuid[]) WITH ORDINALITY AS targets(id,n)
       ON CONFLICT DO NOTHING RETURNING stack_id`, [campaign, stackIds, actor, stopOnBlock, day]);
    return { campaign, queued: result.rowCount ?? 0 };
  }

  async history(stackId: string, limit: number, campaign?: string) {
    return (await this.pool.query(
      `SELECT p.id,p.campaign,p.status,p.created_at,p.finished_at,p.report,
          r.status AS rollout,r.target_revision,r.return_revision,r.operation_id,r.return_operation_id,r.reason,r.stable_since
        FROM update_simulations p LEFT JOIN update_rollouts r ON r.plan_id=p.id
        WHERE p.stack_id=$1 AND ($3::uuid IS NULL OR p.campaign=$3)
        ORDER BY CASE WHEN r.status IN ('deploying','returning','observing','checking_return') THEN 0
          WHEN r.status='attention' AND r.target_revision=(SELECT current_revision FROM stacks WHERE id=p.stack_id) THEN 1 ELSE 2 END,
          p.created_at DESC LIMIT $2`,
      [stackId, limit, campaign ?? null])).rows;
  }

  async cancel(campaign: string, actor: string) {
    const result = await this.pool.query(
      "UPDATE update_simulations SET status='cancelled',finished_at=now() WHERE campaign=$1 AND requested_by=$2 AND status='pending'",
      [campaign, actor]);
    return { cancelled: result.rowCount };
  }

  private async schedule(day: string) {
    const targets = await this.pool.query<{ id: string }>(
      `SELECT s.id FROM stacks s JOIN hosts h ON h.id=s.host_id CROSS JOIN update_automation a
        WHERE h.revoked_at IS NULL AND s.deployed_revision IS NOT NULL AND s.managed_by IS NULL
          AND NOT (s.name=ANY($1::text[])) AND a.mode <> 'manual' AND s.automation_mode IS DISTINCT FROM 'manual'
          AND NOT EXISTS(SELECT 1 FROM update_simulations j WHERE j.stack_id=s.id AND j.scheduled_day=$2)
        ORDER BY s.name`, [selfProjects(), day]);
    if (targets.rows.length) await this.enqueue(targets.rows.map(t => t.id), "scheduler", false, day);
  }

  private async simulate(job: Job, day: string | null) {
    const policy = await readPolicy(this.pool, job.stack_id);
    if (policy.globalPause || policy.localPause) return { skipped: "paused" };
    if (job.scheduled_day && (job.scheduled_day !== day || policy.effective === "manual")) return { skipped: "manual_or_outside_window" };
    const app = (await this.deps.applications()).find(a => a.stackId === job.stack_id);
    if (!app || app.kind !== "managed" || selfProjects().includes(app.name)) return { skipped: "ineligible" };
    if (job.scheduled_day && app.hostPresence === "online") await this.deps.watcher.checkStack(job.stack_id);
    return this.preview(app);
  }

  // Verrou lié à la connexion. En cas d'arrêt brutal, PostgreSQL le libère et le travail reste en attente.
  async tick(now = new Date()) {
    const db = await this.pool.connect();
    let locked = false;
    try {
      locked = (await db.query("SELECT pg_try_advisory_lock(727035) AS acquired")).rows[0].acquired;
      if (!locked) return;
      const day = this.zone ? simulationDay(now, this.zone) : null;
      if (day) await this.schedule(day);
      const job = (await db.query<Job>(
        "SELECT id,campaign,stack_id,requested_by,scheduled_day::text,stop_on_block FROM update_simulations WHERE status='pending' ORDER BY created_at,position LIMIT 1")).rows[0];
      if (!job) return;
      const report = await this.simulate(job, day).catch(() => ({ failed: true }));
      const status = "failed" in report ? "failed" : "skipped" in report ? "skipped" : "completed";
      const stop = job.stop_on_block && (!("decision" in report) || report.decision === "blocked");
      await db.query("BEGIN");
      const saved = await db.query(
        "UPDATE update_simulations SET status=$2,report=$3,finished_at=now() WHERE id=$1 AND status='pending'",
        [job.id, status, report]);
      if (saved.rowCount) {
        if (stop) await db.query("UPDATE update_simulations SET status='cancelled',finished_at=now() WHERE campaign=$1 AND status='pending'", [job.campaign]);
        await audit(db, job.requested_by, "updates.simulate." + status, job.stack_id, status === "failed" ? "failure" : "success");
      }
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      if (locked) await db.query("SELECT pg_advisory_unlock(727035)").catch(() => {});
      db.release();
    }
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
