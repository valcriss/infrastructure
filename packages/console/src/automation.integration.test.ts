import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AUTOMATION_MODES, effectiveMode } from "@infra/shared";
import { createPool, migrate } from "./db.js";
import { readPolicy, savePolicy, StackPolicy } from "./automation.js";

it("plafonne les 16 combinaisons et refuse un mode par service", () => {
  for (const [i, global] of AUTOMATION_MODES.entries()) {
    expect(effectiveMode(global, null)).toBe(global);
    for (const [j, local] of AUTOMATION_MODES.entries())
      expect(effectiveMode(global, local)).toBe(AUTOMATION_MODES[Math.min(i, j)]);
  }
  expect(StackPolicy.safeParse({ mode: "manual", service: "db", pause: null }).success).toBe(false);
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)("met à niveau une base 032 peuplée sans perdre les règles ni réutiliser un ancien scan", async () => {
  const admin = createPool(url!);
  const schema = "upgrade_" + randomUUID().replaceAll("-", "");
  const isolated = new URL(url!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  const pool = createPool(isolated.href);
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await pool.query("CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const dir = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(dir)).filter(f => f.endsWith(".sql") && f < "033").sort()) {
      await pool.query(await readFile(new URL(file, dir), "utf8"));
      await pool.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]);
    }
    const host = randomUUID(), id = randomUUID();
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES ($1,'ancien','x')", [host]);
    await pool.query("INSERT INTO stacks(id,host_id,name) VALUES ($1,$2,'ancienne')", [id,host]);
    await pool.query("INSERT INTO image_policies(stack_id,service,policy) VALUES ($1,'web','patch'),($1,'db','minor')", [id]);
    await pool.query(`INSERT INTO candidate_scans (stack_id,host_id,service,ref,base_ref,status,requested_by)
       VALUES ($1,$2,'web','nginx:2','nginx:1','succeeded','test')`, [id,host]);
    await migrate(pool);
    expect(await readPolicy(pool, id)).toMatchObject({ global: "automatic", effective: "automatic", override: null });
    expect((await pool.query("SELECT service,policy FROM image_policies ORDER BY service")).rows)
      .toEqual([{ service: "db", policy: "minor" }, { service: "web", policy: "patch" }]);
    expect((await pool.query("SELECT manifest_digest FROM candidate_scans")).rows).toEqual([{ manifest_digest: null }]);
    expect((await pool.query("SELECT * FROM update_simulations")).rowCount).toBe(0);
    const rerun: string[] = [];
    await migrate(pool, message => rerun.push(message));
    expect(rerun).toEqual([]);
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);

it.skipIf(!url)("héritage, plafonnement, pauses, reprise et expiration", async () => {
  const pool = createPool(url!);
  const id = randomUUID(), host = randomUUID();
  await migrate(pool);
  const initial = await readPolicy(pool, null);
  const pause = { reason: "Maintenance", until: null };
  try {
    await savePolicy(pool, null, { mode: "automatic", pause: null }, "test");
    await pool.query("INSERT INTO hosts(id,name,secret_hash) VALUES ($1,'test','x')", [host]);
    await pool.query("INSERT INTO stacks(id,name,host_id) VALUES ($1,$2,$3)", [id, "app-" + id, host]);
    expect(await readPolicy(pool, id)).toMatchObject({ override: null, effective: "automatic" });
    await savePolicy(pool, id, { mode: "semi", pause }, "test");
    await savePolicy(pool, null, { mode: "manual", pause }, "test");
    expect(await readPolicy(pool, id)).toMatchObject({ effective: "manual", override: "semi", globalPause: pause, localPause: pause });
    await expect(savePolicy(pool, id, { mode: "automatic", pause: null }, "test")).rejects.toMatchObject({ status: 400 });
    await savePolicy(pool, null, { mode: "automatic", pause: null }, "test");
    expect((await readPolicy(pool, id)).effective).toBe("semi");
    await pool.query("UPDATE stacks SET automation_pause=$2 WHERE id=$1", [id, { ...pause, until: new Date(0).toISOString() }]);
    expect((await readPolicy(pool, id)).localPause).toBeNull();
    expect((await savePolicy(pool, id, { mode: null, pause: null }, "test")).effective).toBe("automatic");
  } finally {
    await savePolicy(pool, null, { mode: initial.global, pause: initial.globalPause }, "test");
    await pool.query("DELETE FROM stacks WHERE id=$1", [id]);
    await pool.query("DELETE FROM hosts WHERE id=$1", [host]);
    await pool.end();
  }
}, 30000);
