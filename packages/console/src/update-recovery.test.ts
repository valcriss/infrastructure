import { expect, it, vi } from "vitest";

vi.mock("./update-preflight.js", async orig => ({ ...(await orig<object>()),
  preflight: async () => ({ decision: "requires_approval", blockers: [], changes: [
    { service: "web", type: "minor" }, { service: "worker", type: "patch" }] }) }));
vi.mock("./update-preview.js", () => ({ previewUpdates: () => ({ blockers: [] }) }));
vi.mock("./images.js", () => ({ loadUsedImages: async () => [] }));
vi.mock("./image-watch.js", () => ({ currentChecks: () => [] }));
vi.mock("./automation.js", () => ({ readPolicy: async () => ({ effective: "manual" }) }));
vi.mock("./stacks.js", () => ({ getRevision: async () => ({ compose: "services:\n  web:\n    image: a:1\n" }), changeStack: vi.fn() }));

const { UpdateSimulations } = await import("./update-simulations.js");

it("bloque tout changement autre que patch ou digest sans restauration vérifiée (migration non réversible)", async () => {
  const app = { stackId: "s", kind: "managed", name: "app", hostId: "h", hostPresence: "online", status: "running",
    services: ["web", "worker"], currentRevision: 1, deployedRevision: 1, pendingDeploy: false };
  const pool = { query: async () => ({ rows: [{ current_revision: 1, deployed_revision: 1, host_id: "h", managed_by: null, busy: false }] }) };
  const deps = { backup: async () => ({ state: "ok", pendingRevisions: 0 }),
    watcher: { checks: async () => [], isChecking: () => false, policies: async () => ({}), ignoredTags: async () => ({}) },
    candidates: { list: async () => [] }, registry: {}, scans: {} };
  const worker = new UpdateSimulations(pool as never, deps as never);
  const unverified = await worker.preview(app as never, undefined, false);
  expect(unverified.blockers).toEqual(["web:restore_unverified"]);
  expect(unverified.decision).toBe("blocked");
  expect((await worker.preview(app as never, undefined, true)).blockers).not.toContain("web:restore_unverified");
  expect((await worker.preview(app as never)).blockers).not.toContain("web:restore_unverified");
});
