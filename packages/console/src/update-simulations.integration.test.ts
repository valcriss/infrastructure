import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createPool, migrate } from "./db.js";
import { nextWindowOpening, simulationDay, UpdateSimulations } from "./update-simulations.js";
import { createStack, getRevision } from "./stacks.js";
import { OperationsService } from "./operations.js";
import { Rollouts } from "./update-rollouts.js";
import { readPolicy, savePolicy } from "./automation.js";

it("applique les bornes locales même le jour du changement d’heure", () => {
  const local = (time: string) => simulationDay(new Date("2026-03-29T" + time + "Z"), "Europe/Paris");
  expect(local("00:59")).toBeNull();
  expect(local("01:00")).toBe("2026-03-29");
  expect(local("02:59")).toBe("2026-03-29");
  expect(local("03:00")).toBeNull();
});

it("applique une fenêtre configurable, y compris au-delà de minuit", () => {
  const at = (time: string, window: { start: number; end: number }) => simulationDay(new Date("2026-12-01T" + time + "Z"), "UTC", window);
  expect(at("01:30", { start: 1, end: 2 })).toBe("2026-12-01");
  expect(at("02:00", { start: 1, end: 2 })).toBeNull();
  expect(at("23:30", { start: 22, end: 2 })).toBe("2026-12-01");
  expect(at("01:30", { start: 22, end: 2 })).toBe("2026-11-30");
  expect(at("12:00", { start: 22, end: 2 })).toBeNull();
});

it("calcule le prochain passage du planificateur", () => {
  const w = { start: 3, end: 5 };
  expect(nextWindowOpening(new Date("2026-12-01T10:30:00Z"), "UTC", w)).toEqual({ active: false, next: "2026-12-02T03:00:00.000Z" });
  expect(nextWindowOpening(new Date("2026-12-01T04:10:00Z"), "UTC", w)).toEqual({ active: true, next: null });
  expect(nextWindowOpening(new Date("2026-12-01T20:00:00Z"), "Europe/Paris", w).next).toBe("2026-12-02T02:00:00.000Z");
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)("exécute une campagne réelle application par application, avec délai, arrêt sur échec et rapport", async () => {
  const admin = createPool(url!);
  const schema = "campaign_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const isolated = new URL(url!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  const pool = createPool(isolated.href);
  await migrate(pool);
  const host = randomUUID(), ids = [randomUUID(), randomUUID(), randomUUID()];
  const apps = ids.map(stackId => ({ stackId, kind: "managed", name: stackId, hostId: host,
    hostPresence: "online", status: "running", services: ["web"], currentRevision: 1, deployedRevision: 1, pendingDeploy: false }));
  const worker = new UpdateSimulations(pool, { applications: async () => apps, watcher: { checkStack: async () => {} } } as unknown as ConstructorParameters<typeof UpdateSimulations>[1]);
  const evidence = { revision: 1, reference: "snap-001", backupAt: new Date(Date.now() - 60000).toISOString(), restoredAt: new Date().toISOString(), compatible: true as const };
  const user = randomUUID();
  const launcher = vi.fn(async (stackId: string, plan: string) => {
    await pool.query(`INSERT INTO update_rollouts(plan_id,stack_id,host_id,source_revision,target_revision,target_digest,status)
      VALUES ($1,$2,$3,1,2,'x','deploying')`, [plan, stackId, host]);
  });
  vi.spyOn(worker, "preview").mockResolvedValue({ decision: "requires_approval", blockers: [], changes: [] } as never);
  vi.spyOn(worker, "prepare").mockResolvedValue({ revision: 2 } as never);
  worker.setLauncher(launcher as never);
  const rollout = async (stack: string, status: string, age = 0) => pool.query(
    "UPDATE update_rollouts SET status=$2,updated_at=now()-$3*interval '1 second' WHERE stack_id=$1", [stack, status, age]);
  try {
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES ($1,'campaign','x')", [host]);
    for (const id of ids) await pool.query("INSERT INTO stacks(id,host_id,name,current_revision,deployed_revision) VALUES ($1,$2,$1::uuid::text,1,1)", [id, host]);
    const { campaign } = await worker.enqueue(ids, "admin", true, null, { user, evidence, delaySeconds: 600 });
    await worker.tick();
    expect(launcher).toHaveBeenCalledTimes(1);
    expect(launcher.mock.calls[0]![0]).toBe(ids[0]);
    await worker.tick();
    expect(launcher).toHaveBeenCalledTimes(1);
    expect((await worker.campaignReport(campaign)).status).toBe("running");
    await rollout(ids[0]!, "succeeded");
    await worker.tick();
    expect(launcher).toHaveBeenCalledTimes(1);
    await rollout(ids[0]!, "succeeded", 700);
    await worker.tick();
    expect(launcher).toHaveBeenCalledTimes(2);
    expect(launcher.mock.calls[1]![0]).toBe(ids[1]);
    await rollout(ids[1]!, "attention");
    await worker.tick();
    expect(launcher).toHaveBeenCalledTimes(2);
    const report = await worker.campaignReport(campaign);
    expect(report).toMatchObject({ status: "failed", summary: { total: 3, succeeded: 1, failed: 1, cancelled: 1 },
      applications: [{ outcome: "succeeded" }, { outcome: "failed" }, { outcome: "cancelled", note: "deployment_failed" }] });
    expect(JSON.stringify(report)).not.toContain("snap-001");
    const stopped = await worker.enqueue([ids[2]!], "admin", true, null, { user, evidence, delaySeconds: 0 });
    launcher.mockRejectedValueOnce(Object.assign(Error(), { code: "git_pending" }));
    await rollout(ids[1]!, "restored");
    await worker.tick();
    expect(await worker.campaignReport(stopped.campaign)).toMatchObject({ status: "failed", applications: [{ outcome: "failed", note: "git_pending" }] });
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);
it.skipIf(!url)("reprend sans double traitement, arrête, annule et respecte les pauses", async () => {
  const admin = createPool(url!);
  const schema = "simulation_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const isolated = new URL(url!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  const pool = createPool(isolated.href);
  await migrate(pool);
  const a = randomUUID(), b = randomUUID(), host = randomUUID();
  const apps = [a,b].map(stackId => ({ stackId, kind: "managed", name: stackId, hostId: host,
    hostPresence: "online", status: "running", services: ["web"], currentRevision: 1, deployedRevision: 1, pendingDeploy: false }));
  const checkStack = vi.fn(async (_id: string) => {});
  const deps = { applications: async () => apps, backup: async () => ({ state: "ok", pendingRevisions: 0 }),
    watcher: { checks: async () => [], checkStack, isChecking: () => false, policies: async () => ({}), ignoredTags: async () => ({}) },
    candidates: { list: async () => [] } } as unknown as ConstructorParameters<typeof UpdateSimulations>[1];
  const worker = new UpdateSimulations(pool, deps);
  const restart = new UpdateSimulations(pool, deps);
  const date = new Date("2026-12-01T03:30Z");
  try {
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES ($1,'simulation','x')", [host]);
    await pool.query("INSERT INTO stacks(id,host_id,name,current_revision,deployed_revision) VALUES ($1,$3,$1::uuid::text,1,1),($2,$3,$2::uuid::text,1,1)", [a,b,host]);
    const first = await worker.enqueue([a,b], "operator", true);
    expect(first.queued).toBe(2);
    await Promise.all([worker.tick(), restart.tick()]);
    expect(await worker.history(a, 1, first.campaign)).toMatchObject([{ status: "completed", report: {
      decision: "blocked", blockers: ["web:missing_check"], executionEnabled: false } }]);
    expect(await worker.history(b, 1, first.campaign)).toMatchObject([{ status: "cancelled" }]);
    const second = await worker.enqueue([b,a], "operator", false);
    expect((await worker.cancel(second.campaign, "stranger")).cancelled).toBe(0);
    await restart.tick();
    expect((await worker.cancel(second.campaign, "operator")).cancelled).toBe(1);
    const paused = await worker.enqueue([a], "operator", false);
    await savePolicy(pool, a, { mode: "manual", pause: { reason: "test", until: null } }, "operator");
    await worker.tick();
    expect(await worker.history(a, 1, paused.campaign)).toMatchObject([{ status: "skipped", report: { skipped: "paused" } }]);
    const scheduler = new UpdateSimulations(pool, deps, "UTC");
    await scheduler.tick(date);
    await scheduler.tick(date);
    expect(checkStack.mock.calls.filter(([id]) => id === b)).toHaveLength(1);
    expect(checkStack.mock.calls.filter(([id]) => id === a)).toHaveLength(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM operations WHERE stack_id IN ($1,$2)", [a,b])).rows[0].n).toBe(0);
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);

it.skipIf(!url).each(["success", "failed", "unknown", "rollback_failed", "offline", "unhealthy", "wrong_image", "expired", "missing_replica", "concurrent"])("prépare puis supervise une révision multiservice avec agent simulé (%s)", async outcome => {
  const admin = createPool(url!);
  const schema = "rollout_" + randomUUID().replaceAll("-", "");
  const isolated = new URL(url!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const pool = createPool(isolated.href);
  await migrate(pool);
  const send = vi.fn(() => true);
  const ops = new OperationsService(pool, { isOnline: () => true, send }, { authsFor: async () => [] });
  const hostId = randomUUID(), name = "test-" + hostId;
  const sha = (c: string) => "sha256:" + c.repeat(64);
  const services = ["web", "worker"];
  const platform = "linux/amd64", ref = "nginx:1.0.0";
  const now = new Date(Date.now() - 5000);
  try {
    const inventory = services.map(composeService => ({ composeProject: name, composeService, names: [composeService], image: ref, imageId: sha("a"), health: "healthy", state: "running" }));
    if (outcome === "missing_replica") inventory.push({ ...inventory[0]!, names: ["web-2"] });
    const images = [{ id: sha("a"), os: "linux", arch: "amd64", repoTags: [ref], repoDigests: ["nginx@" + sha("b")] }];
    await pool.query("INSERT INTO hosts(id,name,secret_hash,inventory,images) VALUES ($1,'test','x',$2,$3)",
      [hostId, JSON.stringify(inventory), JSON.stringify(images)]);
    const { id } = await createStack(pool, { hostId, name, adopt: true, author: "test", variables: {}, description: "",
      compose: "services:\n  web:\n    image: nginx:1.0.0\n  worker:\n    image: nginx:1.0.0\n" });
    await pool.query("UPDATE stacks SET deployed_revision=1,adopt_pending=false WHERE id=$1", [id]);
    const scan = (key: string) => ({ status: "succeeded", platform, imageId: sha(key), id: key,
      finishedAt: now, dbUpdatedAt: now, counts: { critical: 0 }, total: 0 });
    let manifestDigest = sha("c");
    const app = { stackId: id, hostId, name, services, status: "running", kind: "managed",
      hostPresence: "online", pendingDeploy: false, currentRevision: 1, deployedRevision: 1 };
    const worker = new UpdateSimulations(pool, {
      applications: async () => [app], backup: async () => ({ state: "ok", pendingRevisions: 0 }),
      registry: { resolvePlatform: async (_ref: unknown, tag: string) => tag === sha("b")
        ? { manifestDigest: sha("b"), configDigest: sha("a"), indexDigest: null }
        : { manifestDigest, configDigest: sha("d"), indexDigest: null },
        configCreated: async () => 1700000000000 },
      watcher: { isChecking: () => false, ignoredTags: async () => ({}), policies: async () => ({}),
        checks: async () => services.map(service => ({ stackId: id, service, status: "ok", kind: "update_available", checkedAt: now,
          detail: { platform, ref, policy: "same_tag", pattern: null, tag: "1.0.0", candidates: [], contentChanged: true,
            remoteDigest: sha("c"), deployedDigest: sha("b") } })) },
      candidates: { list: async () => services.map(service => ({ service, hostId, stackId: id, manifestDigest: sha("c"),
        status: "succeeded", platform, ref, baseRef: ref, imageId: sha("d"), scanId: "d" })) },
      scans: { get: async () => scan("d"), latest: async () => scan("a"), vulnerabilities: async () => [] },
    } as unknown as ConstructorParameters<typeof UpdateSimulations>[1]);
    const { campaign } = await worker.enqueue([id], "test", true);
    await worker.tick();
    const [job] = await worker.history(id, 1, campaign);
    expect(job.report).toMatchObject({ decision: "requires_approval", blockers: [] });
    manifestDigest = sha("e");
    await expect(worker.prepare(id, job.id, "test")).rejects.toMatchObject({ status: 409 });
    expect(await getRevision(pool, id, 2)).toBeNull();
    manifestDigest = sha("c");
    await pool.query("UPDATE update_simulations SET finished_at=now()-interval '16 minutes' WHERE id=$1", [job.id]);
    await expect(worker.prepare(id, job.id, "test")).rejects.toMatchObject({ status: 409 });
    await pool.query("UPDATE update_simulations SET finished_at=now() WHERE id=$1", [job.id]);
    expect(await worker.prepare(id, job.id, "test")).toMatchObject({ changed: true, revision: 2 });
    expect((await getRevision(pool, id, 2))?.compose.split(ref + "@" + manifestDigest)).toHaveLength(3);
    await expect(worker.prepare(id, job.id, "test")).rejects.toMatchObject({ status: 409 });
    expect((await pool.query("SELECT deployed_revision FROM stacks WHERE id=$1", [id])).rows[0].deployed_revision).toBe(1);
    expect((await pool.query("SELECT 1 FROM operations WHERE stack_id=$1", [id])).rowCount).toBe(0);
    const user = randomUUID();
    await pool.query("INSERT INTO users(id,email,role) VALUES($1,'admin@example.org','admin')", [user]);
    await pool.query("UPDATE hosts SET inventory_observed_at=now() WHERE id=$1", [hostId]);
    const notify = vi.fn();
    let online = true;
    const rollout = new Rollouts(pool, { ops, simulations: worker, online: () => online, notify,
      applications: async () => [{ ...app, currentRevision: 2, pendingDeploy: true } as never],
      registry: { resolvePlatform: async () => ({ manifestDigest: sha("b"), indexDigest: null, configDigest: sha("a") }) } as never });
    const evidence = { revision: 2, backupAt: now.toISOString(), restoredAt: new Date().toISOString(), compatible: true as const, reference: "snap-001" };
    const launch = () => rollout.launch(id, job.id, evidence, user, "admin");
    await expect(rollout.launch(id, job.id, { ...evidence, backupAt: new Date(0).toISOString() }, user, "admin")).rejects.toMatchObject({ status: 409 });
    await expect(launch()).rejects.toMatchObject({ code: "git_pending" });
    await pool.query("UPDATE users SET role='viewer' WHERE id=$1", [user]);
    await expect(launch()).rejects.toMatchObject({ status: 403 });
    await pool.query("UPDATE users SET role='admin' WHERE id=$1", [user]);
    await savePolicy(pool, id, { mode: null, pause: { reason: "stop", until: null } }, "admin");
    await expect(launch()).rejects.toMatchObject({ status: 409 });
    await savePolicy(pool, id, { mode: null, pause: null }, "admin");
    await pool.query(`INSERT INTO backup_settings(repo_url,username,token_enc,local_commit,pushed_commit,pushed_revision)
      SELECT 'https://example.org','test','x','abc','abc',config_revision FROM config_state`);
    expect(send).not.toHaveBeenCalled();
    if (outcome === "concurrent") {
      const attempts = await Promise.allSettled([launch(), launch()]);
      expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect((await pool.query("SELECT 1 FROM operations WHERE stack_id=$1", [id])).rowCount).toBe(1);
      return;
    }
    const { operationId } = await launch();
    expect(send).toHaveBeenCalledTimes(1);
    await expect(launch()).rejects.toMatchObject({ status: 409 });
    if (outcome === "unknown") {
      await ops.markInterruptedUnknown();
      await rollout.tick();
      await expect(rollout.restore(id, job.id, evidence, user, "admin")).rejects.toMatchObject({ status: 409 });
      expect(send).toHaveBeenCalledTimes(1);
      expect((await worker.history(id,1))[0].reason).toBe("unknown");
      return;
    }
    const returning = outcome === "failed" || outcome === "rollback_failed";
    await ops.onResult(hostId, { type: "operation_result", operationId, status: returning ? "failed" : "succeeded" });
    if (returning) {
      await rollout.tick();
      expect((await worker.history(id,1))[0].rollout).toBe("attention");
      const restored = await rollout.restore(id, job.id, evidence, user, "admin");
      expect(restored.revision).toBe(3);
      expect((await getRevision(pool,id,3))?.compose.split(ref + "@" + sha("b"))).toHaveLength(3);
      await ops.onResult(hostId, { type: "operation_result", operationId: restored.operationId, status: outcome === "rollback_failed" ? "failed" : "succeeded" });
      if (outcome === "rollback_failed") {
        await rollout.tick();
        await rollout.tick();
        expect((await worker.history(id,1))[0].rollout).toBe("attention");
        await expect(rollout.restore(id, job.id, evidence, user, "admin")).rejects.toMatchObject({ status: 409 });
        expect(send).toHaveBeenCalledTimes(2);
        return;
      }
      await expect(rollout.restore(id, job.id, evidence, user, "admin")).rejects.toMatchObject({ status: 409 });
    }
    const updated = inventory.map(c => ({ ...c, imageId: returning ? sha("a") : sha("d") }));
    const start = Date.now() + 2000;
    if (!returning && outcome !== "success") {
      if (outcome === "offline") online = false;
      if (outcome === "unhealthy") updated[1]!.health = "unhealthy";
      if (outcome === "wrong_image") updated[0]!.imageId = sha("f");
      if (outcome === "missing_replica") updated.pop();
      const sample = new Date(start + 95000);
      await pool.query("UPDATE hosts SET inventory=$1,inventory_observed_at=$2 WHERE id=$3", [JSON.stringify(updated), sample, hostId]);
      await rollout.tick(outcome === "expired" ? new Date(start + 960000) : sample);
      expect((await worker.history(id,1))[0]).toMatchObject({ rollout: "attention",
        reason: ["wrong_image","missing_replica"].includes(outcome) ? "image_mismatch" : outcome === "expired" ? "observation_timeout" : outcome });
      expect(send).toHaveBeenCalledTimes(1);
      return;
    }
    for (let minute = 0; minute <= 5; minute++) {
      const sample = new Date(start + minute * 60000);
      await pool.query("UPDATE hosts SET inventory=$1,inventory_observed_at=$2 WHERE id=$3", [JSON.stringify(updated), sample, hostId]);
      await rollout.tick(sample);
      expect((await worker.history(id,1))[0].rollout).toBe(minute < 5 ? (returning ? "checking_return" : "observing") : (returning ? "restored" : "succeeded"));
    }
    expect(notify).toHaveBeenCalledTimes(returning ? 2 : 1);
    expect(send).toHaveBeenCalledTimes(returning ? 2 : 1);
  } finally {
    ops.close();
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);

it.skipIf(!url)("attend les scans manquants sans dépasser les files, puis retour automatique unique, suspension et anti-boucle", async () => {
  const admin = createPool(url!);
  const schema = "recovery_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const isolated = new URL(url!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  const pool = createPool(isolated.href);
  await migrate(pool);
  const host = randomUUID(), id = randomUUID(), user = randomUUID();
  const app = { stackId: id, kind: "managed", name: id, hostId: host, hostPresence: "online", status: "running",
    services: ["web"], currentRevision: 1, deployedRevision: 1, pendingDeploy: false };
  const checkStack = vi.fn(async (_id: string) => {});
  const deps = { applications: async () => [app], watcher: { checkStack } };
  const worker = new UpdateSimulations(pool, deps as never);
  const evidence = { revision: 2, reference: "snap-001", backupAt: new Date(Date.now() - 60000).toISOString(), restoredAt: new Date().toISOString(), compatible: true as const };
  const scan = vi.spyOn(worker, "scan").mockRejectedValue(Object.assign(Error(), { status: 429 }));
  const preview = vi.spyOn(worker, "preview").mockResolvedValue({ decision: "blocked", blockers: ["web:candidate_scan_missing"],
    changes: [{ service: "web", targetTag: "2", targetDigest: "sha256:" + "a".repeat(64) }] } as never);
  try {
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES ($1,'recovery','x')", [host]);
    await pool.query("INSERT INTO stacks(id,host_id,name,current_revision,deployed_revision) VALUES ($1,$2,'recovery',1,1)", [id, host]);
    await pool.query("INSERT INTO users(id,email,role) VALUES($1,'admin@example.org','admin')", [user]);
    const { campaign } = await worker.enqueue([id], "admin", true, null, { user, evidence, delaySeconds: 0 });
    await worker.tick();
    expect(checkStack).toHaveBeenCalledWith(id);
    expect(scan).toHaveBeenCalledTimes(1);
    expect((await worker.history(id, 1, campaign))[0]).toMatchObject({ status: "pending" });
    await worker.tick();
    expect(scan).toHaveBeenCalledTimes(1);
    await pool.query("UPDATE update_simulations SET retry_after=now()-interval '1 second',created_at=now()-interval '2 hours' WHERE campaign=$1", [campaign]);
    await worker.tick();
    expect((await worker.history(id, 1, campaign))[0]).toMatchObject({ status: "completed", report: { decision: "blocked" } });
    expect(preview).toHaveBeenCalled();

    const [job] = await worker.history(id, 1, campaign);
    await pool.query(`INSERT INTO update_rollouts(plan_id,stack_id,host_id,source_revision,target_revision,target_digest,status,reason)
      VALUES ($1,$2,$3,1,2,'x','attention','unhealthy')`, [job.id, id, host]);
    const notify = vi.fn();
    const rollouts = new Rollouts(pool, { notify } as never);
    const restore = vi.spyOn(rollouts, "restore").mockImplementation((async () => { await pool.query("UPDATE update_rollouts SET status='returning' WHERE plan_id=$1", [job.id]); return { revision: 3 }; }) as never);
    const react = () => (rollouts as unknown as { react(): Promise<void> }).react();
    await react();
    await react();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0]![2]).toMatchObject({ revision: 2, compatible: true });
    expect(notify).not.toHaveBeenCalled();
    await pool.query("UPDATE update_rollouts SET status='restored' WHERE plan_id=$1", [job.id]);
    await react();
    await react();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notify.mock.calls)).not.toContain("snap-001");
    expect((await readPolicy(pool, id)).localPause).toBeTruthy();
    expect(restore).toHaveBeenCalledTimes(1);
    preview.mockResolvedValue({ decision: "requires_approval", blockers: [], changes: [] } as never);
    const again = await worker.enqueue([id], "admin", true, null, { user, evidence, delaySeconds: 0 });
    await savePolicy(pool, id, { mode: null, pause: null }, "admin");
    await worker.tick();
    expect((await worker.history(id, 1, again.campaign))[0]).toMatchObject({ report: { blockers: expect.arrayContaining(["recent_failure"]) } });
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);

it.skipIf(!url).each(["manual", "assisted", "semi", "automatic"])("mode %s : le planificateur simule sans jamais déployer, même hôte hors ligne", async mode => {
  const admin = createPool(url!);
  const schema = "modes_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const isolated = new URL(url!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  const pool = createPool(isolated.href);
  await migrate(pool);
  const host = randomUUID(), id = randomUUID();
  const app = { stackId: id, kind: "managed", name: id, hostId: host, hostPresence: "offline", status: "running",
    services: ["web"], currentRevision: 1, deployedRevision: 1, pendingDeploy: false };
  const launcher = vi.fn();
  const deps = { applications: async () => [app], backup: async () => ({ state: "ok", pendingRevisions: 0 }),
    watcher: { checks: async () => [], checkStack: vi.fn(), isChecking: () => false, policies: async () => ({}), ignoredTags: async () => ({}) },
    candidates: { list: async () => [] } } as unknown as ConstructorParameters<typeof UpdateSimulations>[1];
  const worker = new UpdateSimulations(pool, deps, "UTC");
  worker.setLauncher(launcher as never);
  try {
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES ($1,'modes','x')", [host]);
    await pool.query("INSERT INTO stacks(id,host_id,name,current_revision,deployed_revision) VALUES ($1,$2,'modes',1,1)", [id, host]);
    await savePolicy(pool, id, { mode: mode as never, pause: null }, "admin");
    const date = new Date("2026-12-01T03:30Z");
    await worker.tick(date);
    await worker.tick(date);
    expect(launcher).not.toHaveBeenCalled();
    expect((await pool.query("SELECT count(*)::int AS n FROM update_simulations WHERE execute")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM update_rollouts")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM operations")).rows[0].n).toBe(0);
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);
