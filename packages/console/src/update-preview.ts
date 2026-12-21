import type { AutomationPolicy } from "@infra/shared";
import type { Application } from "./applications.js";
import type { CheckRow } from "./image-watch.js";
import { parseImageRef } from "./image-ref.js";
import { parseTag } from "./image-tags.js";

function changeType(current: string | null, next: string | undefined) {
  if (!next) return "digest";
  const a = current && parseTag(current);
  const b = parseTag(next);
  if (!a || !b || a.prerelease || b.prerelease || a.prefix !== b.prefix || a.suffix !== b.suffix
    || a.nums.length !== 3 || b.nums.length !== 3) return "unknown";
  for (const [i, level] of (["major", "minor", "patch"] as const).entries()) {
    if (a.nums[i]! < b.nums[i]!) return level;
    if (a.nums[i]! > b.nums[i]!) return "unknown";
  }
  return "unknown";
}

/** Simulation de sélection uniquement. Aucun plan issu de cette fonction ne vaut autorisation de déploiement. */
export function previewUpdates(app: Pick<Application, "status" | "services" | "pendingDeploy" | "currentRevision" | "deployedRevision">,
  policy: AutomationPolicy, checks: CheckRow[]) {
  const blockers = new Set<string>();
  if (policy.globalPause || policy.localPause) blockers.add("paused");
  if (app.pendingDeploy || app.currentRevision !== app.deployedRevision) blockers.add("pending_revision");
  if (app.status !== "running" || !app.services.length) blockers.add("not_healthy");
  const changes = [];
  for (const service of app.services) {
    const row = checks.find(c => c.service === service);
    const d = row?.detail;
    if (!row || row.status !== "ok" || !d || !row.kind) {
      blockers.add(service + (row?.status === "error" ? ":registry_error" : ":missing_check"));
      continue;
    }
    if (row.kind === "pinned") continue;
    if (parseImageRef(d.ref)?.digest) {
      blockers.add(service + ":pinned");
      continue;
    }
    if (row.kind === "up_to_date") {
      if (d.contentChanged === null) blockers.add(service + ":uncertain");
      continue;
    }
    if (row.kind !== "update_available") {
      blockers.add(service + ":unsupported");
      continue;
    }
    const next = d.candidates[0];
    const type = changeType(d.tag, next);
    if (d.built) blockers.add(service + ":rebuild");
    if (d.uncertain || d.tagsTruncated || type === "unknown") blockers.add(service + ":uncertain");
    if (!next && (!d.contentChanged || !d.remoteDigest)) blockers.add(service + ":missing_digest");
    if (type === "major") blockers.add(service + ":migration_review");
    if (policy.effective === "semi" && type !== "patch") blockers.add(service + ":approval_required");
    changes.push({ service, currentTag: d.tag, currentDigest: d.deployedDigest, targetTag: next ?? d.tag,
      targetDigest: next ? null : d.remoteDigest, type, checkedAt: row.checkedAt });
  }
  if (changes.length && ["manual", "assisted"].includes(policy.effective)) blockers.add("approval_required");
  return { simulation: true, revision: app.currentRevision, mode: policy.effective, changes, blockers: [...blockers],
    decision: blockers.size ? "blocked" : changes.length ? "requires_preflight" : "no_change" };
}
