import { AUTOMATION_MODES, effectiveMode, type AutomationMode, type AutomationPause, type AutomationPolicy } from "@infra/shared";
import { bumpConfigRevision } from "./stacks.js";
import { z } from "zod";
import { audit, type Pool } from "./db.js";
import { HttpError } from "./http-error.js";

const mode = z.enum(AUTOMATION_MODES);
const pause = z.strictObject({ reason: z.string().trim().min(1).max(250), until: z.iso.datetime().nullable() }).nullable();
export const GlobalPolicy = z.strictObject({ mode, pause });
export const StackPolicy = z.strictObject({ mode: mode.nullable(), pause });
type Change = z.infer<typeof StackPolicy>;

export async function readPolicy(db: Pick<Pool, "query">, id: string | null): Promise<AutomationPolicy> {
  const { rows } = await db.query<{ mode: AutomationMode; automation_mode: AutomationMode | null;
    pause: AutomationPause | null; automation_pause: AutomationPause | null }>(
    `SELECT a.mode, a.pause, s.automation_mode, s.automation_pause
       FROM update_automation a LEFT JOIN stacks s ON s.id=$1
      WHERE $1::uuid IS NULL OR s.id IS NOT NULL`, [id]);
  const row = rows[0];
  if (!row) throw new HttpError(404, "not_found", "Application introuvable");
  const active = (p: AutomationPause | null) => p?.until && Date.parse(p.until) <= Date.now() ? null : p;
  return { global: row.mode, override: row.automation_mode, effective: effectiveMode(row.mode, row.automation_mode),
    globalPause: active(row.pause), localPause: active(row.automation_pause) };
}

export async function listExceptions(pool: Pool, hosts: string[] | "*" = "*", stacks: string[] | "*" = "*") {
  const { rows } = await pool.query<{ id: string; name: string; host_id: string; mode: AutomationMode;
    automation_mode: AutomationMode | null; automation_pause: AutomationPause | null }>(
    `SELECT s.id,s.name,s.host_id,a.mode,s.automation_mode,s.automation_pause
       FROM stacks s JOIN hosts h ON h.id=s.host_id CROSS JOIN update_automation a
      WHERE h.revoked_at IS NULL AND (s.automation_mode IS NOT NULL OR s.automation_pause IS NOT NULL)
        AND ($1::uuid[] IS NULL OR s.host_id=ANY($1)) AND ($2::uuid[] IS NULL OR s.id=ANY($2))
      ORDER BY s.name, s.id`, [hosts === "*" ? null : hosts, stacks === "*" ? null : stacks]);
  return rows.flatMap(r => {
    const pause = r.automation_pause;
    const paused = !!pause && (!pause.until || Date.parse(pause.until) > Date.now());
    if (!r.automation_mode && !paused) return [];
    return [{ stackId: r.id, name: r.name, hostId: r.host_id, override: r.automation_mode,
      effective: effectiveMode(r.mode, r.automation_mode), paused, until: paused ? pause?.until : null }];
  });
}

export async function savePolicy(pool: Pool, id: string | null, input: Change, actor: string) {
  const change = (id ? StackPolicy : GlobalPolicy).parse(input);
  if (change.pause?.until && Date.parse(change.pause.until) <= Date.now())
    throw new HttpError(400, "expired_pause", "Choisir une échéance future");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM update_automation FOR UPDATE");
    const current = await readPolicy(db, id);
    if (id && change.mode && change.mode !== current.override && effectiveMode(current.global, change.mode) !== change.mode)
      throw new HttpError(400, "invalid_mode", "Le mode local dépasse le niveau global");
    if (id) {
      await db.query("UPDATE stacks SET automation_mode=$1, automation_pause=$2 WHERE id=$3", [change.mode, change.pause, id]);
    } else {
      await db.query("UPDATE update_automation SET mode=$1, pause=$2", [change.mode, change.pause]);
    }
    const saved = await readPolicy(db, id);
    await bumpConfigRevision(db);
    await audit(db, actor, "automation." + (change.mode ?? "inherit") + (change.pause ? ".paused" : ""), id, "success");
    await db.query("COMMIT");
    return saved;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
