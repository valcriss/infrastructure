import type { Vulnerability } from "@infra/shared";
import { withTag, type CandidateRow } from "./candidates.js";
import { parseImageRef, localRepoDigest } from "./image-ref.js";
import type { UsedImage } from "./images.js";
import type { RegistryClient } from "./registry.js";
import type { ScanRow, ScanService } from "./scans.js";
import type { previewUpdates } from "./update-preview.js";
import type { CheckRow, PolicyRow } from "./image-watch.js";

type Registry = Pick<RegistryClient, "resolvePlatform" | "configCreated">;
type Scans = Pick<ScanService, "get" | "latest" | "vulnerabilities">;
const digest = /^sha256:[0-9a-f]{64}$/;
const hour = 3600_000;

export function deployedImage(images: UsedImage[], stackId: string, service: string) {
  const matches = images.flatMap(image => image.usedBy.filter(u => u.stackId === stackId && u.service === service)
    .map(user => ({ image, user })));
  const first = matches[0];
  if (!first || matches.some(m => m.image.imageId !== first.image.imageId || m.user.ref !== first.user.ref
    || m.user.hostId !== first.user.hostId || m.image.platform !== first.image.platform)) return null;
  return first;
}

export async function resolveTarget(registry: Registry, baseRef: string, tag: string, platform: string) {
  const parsed = parseImageRef(baseRef);
  const [os, arch, variant, extra] = platform.split("/");
  if (!parsed || parsed.digest || !os || !arch || extra !== undefined || !/^[\w][\w.-]{0,127}$/.test(tag)) return null;
  const manifest = await registry.resolvePlatform(parsed, tag, { os, arch, ...(variant ? { variant } : {}) });
  if (!digest.test(manifest.manifestDigest) || !manifest.configDigest || !digest.test(manifest.configDigest)
    || (manifest.indexDigest !== null && !digest.test(manifest.indexDigest))) return null;
  return { ...manifest, configDigest: manifest.configDigest, ref: withTag(baseRef, tag), platform };
}

/** Le digest Docker local peut désigner un index multi-architecture. Résoudre sa variante sans relire le tag. */
export async function resolveRollback(registry: Registry, ref: string, source: string, platform: string, imageId: string) {
  const parsed = parseImageRef(ref);
  const [os, arch, variant, extra] = platform.split("/");
  if (!parsed || !digest.test(source) || !digest.test(imageId) || !os || !arch || extra !== undefined) return null;
  const manifest = await registry.resolvePlatform(parsed, source, { os, arch, ...(variant ? { variant } : {}) });
  if ((manifest.indexDigest ?? manifest.manifestDigest) !== source || !digest.test(manifest.manifestDigest)
    || manifest.configDigest !== imageId) return null;
  return { manifestDigest: manifest.manifestDigest, imageId };
}

function findings(rows: Vulnerability[]) {
  const map = new Map<string, { id: string; pkg: string; fixed: string | null; severity: string }>();
  for (const { id, pkg, fixed, severity, kind } of rows) {
    const key = JSON.stringify([id, pkg, kind ?? ""]);
    if (!map.has(key) || fixed) map.set(key, { id, pkg, fixed, severity });
  }
  return map;
}

export async function compareScans(scans: Scans, current: ScanRow | null, candidate: ScanRow | null, now: number) {
  const blockers: string[] = [];
  function summary(scan: ScanRow | null, name: string) {
    if (!scan || scan.status !== "succeeded" || !scan.counts || !scan.finishedAt) blockers.push(name + "_scan_missing");
    else {
      if (scan.truncated) blockers.push(name + "_scan_truncated");
      if (scan.finishedAt.getTime() > now || now - scan.finishedAt.getTime() > 24 * hour) blockers.push(name + "_scan_stale");
      if (!scan.dbUpdatedAt || scan.dbUpdatedAt.getTime() > now || now - scan.dbUpdatedAt.getTime() > 24 * hour)
        blockers.push(name + "_database_stale");
    }
    return scan && { id: scan.id, status: scan.status, finishedAt: scan.finishedAt, dbUpdatedAt: scan.dbUpdatedAt,
      counts: scan.counts, accepted: scan.accepted, truncated: scan.truncated };
  }
  const info = { current: summary(current, "current"), candidate: summary(candidate, "candidate"), blockers };
  if (!current || !candidate || current.status !== "succeeded" || candidate.status !== "succeeded") return info;
  if (current.platform !== candidate.platform) blockers.push("platform_changed");
  if (current.dbUpdatedAt?.getTime() !== candidate.dbUpdatedAt?.getTime()) blockers.push("different_databases");
  if (candidate.os?.eosl) blockers.push("end_of_life");
  // Les acceptations ne doivent pas dissimuler une régression dans un plan de mise à jour.
  if ((candidate.counts?.critical ?? 0) + (candidate.accepted?.critical ?? 0)
    > (current.counts?.critical ?? 0) + (current.accepted?.critical ?? 0)) blockers.push("critical_increase");
  if (blockers.some(b => b !== "critical_increase" && b !== "end_of_life")) return info;
  const [before, after] = await Promise.all([scans.vulnerabilities(current.id), scans.vulnerabilities(candidate.id)]);
  const rawTotal = (s: ScanRow) => s.total === null ? null : s.total + Object.values(s.accepted ?? {}).reduce<number>((n, v) => n + Number(v), 0);
  if (before.length !== rawTotal(current) || after.length !== rawTotal(candidate)) {
    blockers.push("incomplete_findings");
    return info;
  }
  const a = findings(before), b = findings(after);
  function subset(source: ReturnType<typeof findings>, include: (key: string) => boolean) {
    const items = [...source].filter(([key]) => include(key)).map(([, item]) => item);
    return { total: items.length, items: items.slice(0, 25) };
  }
  return { ...info, introduced: subset(b, k => !a.has(k)), resolved: subset(a, k => !b.has(k)),
    fixable: subset(b, k => !!b.get(k)?.fixed) };
}

export interface PreflightInput {
  stackId: string;
  images: UsedImage[];
  checks: CheckRow[];
  policies: Record<string, PolicyRow>;
  ignored: Record<string, { tag: string }[]>;
  candidates: CandidateRow[];
  registry: Registry;
  scans: Scans;
  minAgeHours?: number;
}

export async function preflight(plan: ReturnType<typeof previewUpdates>, input: PreflightInput, now = Date.now()) {
  const { stackId, images, checks, candidates, registry, scans } = input;
  const approvals = plan.blockers.filter(reason => reason.split(":").at(-1) === "approval_required");
  const blockers = new Set(plan.blockers.filter(reason => !approvals.includes(reason)));
  const changes = [];
  for (const change of plan.changes) {
    const { service, targetTag } = change;
    const block = (reason: string) => blockers.add(service + ":" + reason);
    const deployed = deployedImage(images, stackId, service);
    const detail = checks.find(c => c.service === service)?.detail;
    const policy = input.policies[service] ?? { policy: "same_tag", pattern: null };
    if (!deployed || !detail || !targetTag || detail.built) {
      block("unsupported_image");
      changes.push(change);
      continue;
    }
    const { image, user } = deployed;
    const parsed = parseImageRef(user.ref);
    if (!parsed || parsed.digest || !image.info || detail.ref !== user.ref || image.platform !== detail.platform ||
      !change.currentDigest || !digest.test(change.currentDigest) || localRepoDigest(image.info, parsed) !== change.currentDigest) {
      block(parsed?.digest ? "pinned" : "inventory_changed");
      changes.push(change);
      continue;
    }
    if (policy.policy !== detail.policy || policy.pattern !== detail.pattern || input.ignored[service]?.some(i => i.tag === targetTag))
      block("policy_changed");
    if (change.checkedAt.getTime() > now || now - change.checkedAt.getTime() > 6 * hour) block("check_stale");
    const rollback = await resolveRollback(registry, user.ref, change.currentDigest, image.platform, image.imageId).catch(() => null);
    if (!rollback) block("rollback_image_unavailable");
    const target = await resolveTarget(registry, user.ref, targetTag, image.platform).catch(() => null);
    if (!target) {
      block("registry_unavailable");
      changes.push(change);
      continue;
    }
    if (change.type === "digest" && change.targetDigest !== (target.indexDigest ?? target.manifestDigest)) block("tag_moved");
    const created = await registry.configCreated(parsed, target.configDigest).catch(() => null);
    if (!created || now - created < (input.minAgeHours ?? 48) * hour) block("image_age_unverified");
    const candidate = candidates.find(c => c.stackId === stackId && c.hostId === user.hostId && c.service === service
      && c.baseRef === user.ref && c.ref === target.ref);
    const bound = candidate?.status === "succeeded" && candidate.manifestDigest === target.manifestDigest
      && candidate.platform === image.platform && candidate.imageId === target.configDigest && candidate.scanId;
    if (candidate && !bound) block(candidate.status === "succeeded" ? "candidate_changed" : "candidate_" + candidate.status);
    const scan = bound ? await scans.get(bound) : null;
    const comparison = await compareScans(scans, await scans.latest(image.imageId, image.platform),
      scan?.imageId === target.configDigest && scan.platform === image.platform ? scan : null, now);
    for (const reason of comparison.blockers) block(reason);
    changes.push({ ...change, rollback, currentRef: user.ref, targetDigest: target.manifestDigest, indexDigest: target.indexDigest, configDigest: target.configDigest,
      targetRef: target.ref, platform: image.platform, imageCreatedAt: created ? new Date(created) : null, comparison });
  }
  return { ...plan, changes, approvals, blockers: [...blockers], decision: blockers.size ? "blocked" : changes.length ? "requires_approval" : "no_change",
    executionEnabled: false };
}
