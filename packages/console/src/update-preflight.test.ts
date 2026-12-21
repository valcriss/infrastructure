import { expect, it, vi } from "vitest";
import { compareScans, preflight, resolveTarget, type PreflightInput } from "./update-preflight.js";
import type { ScanRow } from "./scans.js";
import { previewUpdates } from "./update-preview.js";

const now = Date.now(), day = 86400000;
const sha = (c: string) => "sha256:" + c.repeat(64);
const platform = "linux/arm64/v8";
const ref = "reg.example:5000/org/app:1.0.0";
const target = "reg.example:5000/org/app:1.0.1";
const row = (id: string) => ({ id, imageId: sha(id), platform, status: "succeeded", dbUpdatedAt: new Date(now - 1000),
  finishedAt: new Date(now), counts: { critical: 0 }, total: 1, truncated: false } as ScanRow);
function fixture() {
  const registry = { resolvePlatform: vi.fn(async (_ref: unknown, tag: string) => tag === sha("e")
    ? { configDigest: sha("a"), indexDigest: sha("e"), manifestDigest: sha("f") }
    : { configDigest: sha("b"), indexDigest: sha("c"), manifestDigest: sha("d") }),
    configCreated: vi.fn(async () => now - 3 * day) };
  const scans = { latest: vi.fn(async () => row("a")), get: vi.fn(async () => row("b")),
    vulnerabilities: vi.fn(async (id: string) => [{ id: "CVE-" + id, pkg: "test", fixed: id === "b" ? "2" : null, severity: "HIGH" }]) };
  const input = { registry, scans, stackId: "s", ignored: {}, policies: { web: { policy: "patch", pattern: null } },
    checks: [{ service: "web", status: "ok", kind: "update_available", checkedAt: new Date(now),
      detail: { platform, ref, policy: "patch", pattern: null, tag: "1.0.0", candidates: ["1.0.1"], deployedDigest: sha("e") } }],
    images: [{ imageId: sha("a"), platform, info: { repoDigests: ["reg.example:5000/org/app@" + sha("e")] },
      usedBy: [{ stackId: "s", hostId: "h", service: "web", ref }] }],
    candidates: [{ service: "web", status: "succeeded", stackId: "s", hostId: "h", ref: target, baseRef: ref,
      manifestDigest: sha("d"), platform, imageId: sha("b"), scanId: "b" }] } as unknown as PreflightInput;
  const plan = previewUpdates({ currentRevision: 1, deployedRevision: 1, services: ["web"], status: "running", pendingDeploy: false },
    { effective: "automatic", global: "automatic", override: null, globalPause: null, localPause: null }, input.checks);
  return { input, registry, plan, run: () => preflight(plan, input, now) };
}

it("vérifie la plateforme privée, distingue les trois digests et compare les CVE", async () => {
  const { run, registry } = fixture();
  const report = await run();
  expect(report).toMatchObject({ decision: "requires_approval", executionEnabled: false, blockers: [] });
  expect(registry.resolvePlatform).toHaveBeenCalledWith(expect.objectContaining({ registry: "reg.example:5000" }), "1.0.1",
    { os: "linux", arch: "arm64", variant: "v8" });
  expect(report.changes[0]).toMatchObject({ targetDigest: sha("d"), indexDigest: sha("c"), configDigest: sha("b"),
    comparison: { resolved: { total: 1, items: [{ id: "CVE-a" }] }, introduced: { total: 1, items: [{ id: "CVE-b" }] }, fixable: { total: 1 } } });
});
it("refuse un manifeste remplacé, une autre plateforme ou un résultat portant sur un autre contenu", async () => {
  for (const changed of [{ manifestDigest: sha("f") }, { platform: "linux/amd64" }, { imageId: sha("f") }, { manifestDigest: null }]) {
    const { input, run } = fixture();
    Object.assign(input.candidates[0]!, changed);
    expect((await run()).blockers).toContain("web:candidate_changed");
  }
  const { input, run } = fixture();
  input.scans.get = async () => row("e");
  expect((await run()).blockers).toContain("web:candidate_scan_missing");
});
it("ne lève jamais un épinglage et distingue une panne de registre", async () => {
  const { run, registry } = fixture();
  expect(await resolveTarget(registry, ref + "@" + sha("a"), "latest", platform)).toBeNull();
  expect(registry.resolvePlatform).not.toHaveBeenCalled();
  registry.resolvePlatform.mockRejectedValue(Error("offline"));
  expect((await run()).blockers).toContain("web:registry_unavailable");
});
it("refuse un retour dont l’index ne correspond plus à la configuration de l’image déployée", async () => {
  const { run, registry } = fixture();
  registry.resolvePlatform.mockResolvedValueOnce({ configDigest: sha("b"), indexDigest: sha("e"), manifestDigest: sha("f") });
  expect((await run()).blockers).toContain("web:rollback_image_unavailable");
  expect((await run()).changes[0]).toMatchObject({ rollback: { imageId: sha("a"), manifestDigest: sha("f") } });
});

it("bloque les résultats incomplets, périmés et les régressions critiques", async () => {
  const { input } = fixture();
  for (const [change, blocker] of [
    [{ truncated: true }, "candidate_scan_truncated"], [{ total: 4 }, "incomplete_findings"],
    [{ finishedAt: new Date(now - 2 * day) }, "candidate_scan_stale"],
    [{ dbUpdatedAt: null }, "candidate_database_stale"], [{ dbUpdatedAt: new Date(now) }, "different_databases"],
    [{ status: "failed" }, "candidate_scan_missing"], [{ counts: { critical: 1 } }, "critical_increase"],
  ] as const) {
    const result = await compareScans(input.scans, row("a"), Object.assign(row("b"), change), now);
    expect(result.blockers).toContain(blocker);
  }
});
it("revalide les règles et la cohérence de toutes les répliques", async () => {
  const { input, run } = fixture();
  input.ignored.web = [{ tag: "1.0.1" }];
  expect((await run()).blockers).toContain("web:policy_changed");
  input.images.push({ ...input.images[0]!, imageId: sha("f") });
  expect((await run()).decision).toBe("blocked");
});
