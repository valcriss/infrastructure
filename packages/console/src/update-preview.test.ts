import { expect, it } from "vitest";
import type { AutomationPolicy } from "@infra/shared";
import type { CheckRow } from "./image-watch.js";
import { previewUpdates } from "./update-preview.js";

const policy: AutomationPolicy = { global: "automatic", override: "semi", effective: "semi", localPause: null, globalPause: null };
const app = { services: ["web", "db"], currentRevision: 3, deployedRevision: 3, pendingDeploy: false, status: "running" as const };
function check(service: string, next: string): CheckRow {
  return { stackId: "test", service, status: "ok", checkedAt: new Date(), error: null, lastSuccessAt: new Date(),
    kind: "update_available", detail: { tag: "1.2.3", candidates: [next], contentChanged: false,
      ref: "test:1.2.3", registry: null, repository: null, deployedDigest: "old", remoteDigest: "same-tag-only",
      platform: "linux/amd64", uncertain: false, tagsTruncated: false, policy: "major", pattern: null, notes: [] } };
}
const patch = check("web", "1.2.4");
it("une migration bloque le plan complet, y compris le patch admissible", () => {
  const plan = previewUpdates(app, policy, [patch, check("db", "2.0.0")]);
  expect(plan.decision).toBe("blocked");
  expect(plan.blockers).toContain("db:migration_review");
  expect(plan.changes).toHaveLength(2);
});
it("un patch attend les contrôles et ne réutilise pas le digest du tag précédent", () => {
  const plan = previewUpdates(app, policy, [patch, check("db", "1.2.5")]);
  expect(plan.decision).toBe("requires_preflight");
  expect(plan.changes[0]).toMatchObject({ type: "patch", targetDigest: null });
});
it("bloque une vérification manquante, une pause ou un candidat incertain", () => {
  expect(previewUpdates(app, policy, [patch]).blockers).toContain("db:missing_check");
  const paused = { ...policy, globalPause: { reason: "test", until: null } };
  expect(previewUpdates(app, paused, [patch, check("db", "stable")]).blockers).toEqual(["paused", "db:uncertain", "db:approval_required"]);
});
