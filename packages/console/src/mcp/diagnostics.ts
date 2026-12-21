import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Container } from "@infra/shared";
import type { Pool } from "../db.js";
import { HttpError } from "../http-error.js";
import { LogOfflineError, LogLimitError } from "../log-streams.js";
import { RANGES } from "../metrics-store.js";
import { redactText } from "./secrets.js";

export interface Diagnostics {
  isOnline: (hostId: string) => boolean;
  logs: { start: (hostId: string, target: { stack: { id: string; project: string } }, options: { service?: string; tail: number }, sink: { lines(l: string[]): void; end(r: string): void }) => { stop: () => void } };
  metrics: { series: (hostId: string, project: string | null, rangeSec: number, service?: string) => Promise<{ rangeSec: number; stepSec: number; containers: { container: string; service: string | null; points: unknown[] }[] }> };
  dashboard: { snapshot: (filter: { stackId?: string; hostId?: string }) => Promise<{ alerts: { id: string; severity: string; kind: string; title: string; message: string; target: { type: string; id: string; name: string }; since: string | null }[] }> };
}

export const LOG_WAIT_MS = 3000;
export const MAX_LOG_LINES = 200;

interface Ctx {
  server: McpServer; pool: Pool; diag: Diagnostics;
  run: (tool: string, target: string, fn: () => Promise<unknown>) => Promise<CallToolResult>;
  checkStack: (id: string) => Promise<void>;
  hostAllowed: (id: string) => boolean;
  visibleStackIds: () => Promise<string[] | "*">;
}

const READ = { readOnlyHint: true } as const;

export function registerDiagnostics(c: Ctx) {
  const { server, pool, diag, run } = c;
  const stackRow = async (id: string) => {
    const r = (await pool.query<{ name: string; host_id: string; inventory: Container[] | null; observed: Date | null }>(
      "SELECT s.name, s.host_id, h.inventory, h.inventory_observed_at AS observed FROM stacks s JOIN hosts h ON h.id=s.host_id WHERE s.id=$1", [id])).rows[0];
    if (!r) throw new HttpError(404, "not_found", "Introuvable");
    return r;
  };

  server.registerTool("get_host", {
    description: "Détail d’un hôte : présence de l’agent, versions, dernière vue, réseaux, informations système",
    inputSchema: { hostId: z.uuid() }, annotations: READ,
  }, ({ hostId }) => run("get_host", hostId, async () => {
    if (!c.hostAllowed(hostId)) throw new HttpError(404, "not_found", "Introuvable");
    const h = (await pool.query(
      "SELECT id,name,agent_version,docker_version,last_seen_at,host_info,networks,inventory_observed_at FROM hosts WHERE id=$1 AND revoked_at IS NULL", [hostId])).rows[0];
    if (!h) throw new HttpError(404, "not_found", "Introuvable");
    return { id: h.id, name: h.name, agent: { online: diag.isOnline(hostId), version: h.agent_version, lastSeenAt: h.last_seen_at },
      dockerVersion: h.docker_version, info: h.host_info, networks: h.networks ?? [], inventoryObservedAt: h.inventory_observed_at };
  }));

  server.registerTool("get_health", {
    description: "Diagnostic d’une application : distingue agent hors ligne (état inconnu), données absentes et panne applicative, avec healthchecks par conteneur",
    inputSchema: { stackId: z.uuid() }, annotations: READ,
  }, ({ stackId }) => run("get_health", stackId, async () => {
    await c.checkStack(stackId);
    const s = await stackRow(stackId);
    const online = diag.isOnline(s.host_id);
    const mine = (s.inventory ?? []).filter(x => x.composeProject === s.name);
    const containers = mine.map(x => ({
      service: x.composeService ?? null, name: x.names[0] ?? null, state: x.state, status: x.status, health: x.health ?? "none",
      probe: x.healthProbe ? { exitCode: x.healthProbe.exitCode, failingStreak: x.healthProbe.failingStreak, retries: x.healthProbe.retries,
        output: redactText(String(x.healthProbe.output ?? "")).slice(0, 600) } : null,
    }));
    const failing = containers.filter(x => x.state !== "running" || x.health === "unhealthy");
    const diagnosis = !online ? "agent_offline" : !s.observed || mine.length === 0 ? "no_data" : failing.length ? "application_failure" : "healthy";
    return { diagnosis, agentOnline: online,
      note: diagnosis === "agent_offline" ? "L’état affiché est le dernier connu et peut être périmé" : diagnosis === "no_data" ? "Aucun conteneur observé pour cette application" : undefined,
      inventoryObservedAt: s.observed, containers };
  }));

  server.registerTool("get_logs", {
    description: "Dernières lignes de logs (≤200, secrets masqués), filtrables par service et texte. Agent hors ligne signalé explicitement.",
    inputSchema: { stackId: z.uuid(), service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).optional(),
      tail: z.number().int().min(1).max(MAX_LOG_LINES).default(100), contains: z.string().min(1).max(200).optional() },
    annotations: READ,
  }, ({ stackId, service, tail, contains }) => run("get_logs", stackId, async () => {
    await c.checkStack(stackId);
    const s = await stackRow(stackId);
    if (!diag.isOnline(s.host_id)) return { available: false, reason: "agent_offline", lines: [] };
    const out: string[] = [];
    let stop = () => {};
    const done = new Promise<string>(resolve => {
      try {
        const h = diag.logs.start(s.host_id, { stack: { id: stackId, project: s.name } }, { ...(service ? { service } : {}), tail },
          { lines: l => { out.push(...l); if (out.length >= tail * 4) resolve("enough"); }, end: r => resolve(r || "end") });
        stop = h.stop;
      } catch (e) {
        if (e instanceof LogOfflineError) resolve("agent_offline");
        else if (e instanceof LogLimitError) resolve("busy");
        else throw e;
      }
      setTimeout(() => resolve("timeout"), LOG_WAIT_MS).unref();
    });
    const reason = await done;
    stop();
    if (reason === "agent_offline") return { available: false, reason, lines: [] };
    if (reason === "busy") throw new HttpError(409, "conflict", "Trop de flux de logs");
    const needle = contains?.toLowerCase();
    const lines = out.map(l => redactText(l).slice(0, 2000)).filter(l => !needle || l.toLowerCase().includes(needle)).slice(-tail);
    return { available: true, lines, count: lines.length, filtered: !!needle };
  }));

  server.registerTool("get_metrics", {
    description: "Séries CPU, mémoire et réseau de l’application (≤240 points par conteneur)",
    inputSchema: { stackId: z.uuid(), range: z.enum(Object.keys(RANGES) as [string, ...string[]]).default("1h"), service: z.string().max(128).optional() },
    annotations: READ,
  }, ({ stackId, range, service }) => run("get_metrics", stackId, async () => {
    await c.checkStack(stackId);
    const s = await stackRow(stackId);
    const r = await diag.metrics.series(s.host_id, s.name, RANGES[range]!, service);
    const empty = r.containers.every(x => x.points.length === 0);
    return { ...r, agentOnline: diag.isOnline(s.host_id), diagnosis: empty ? (diag.isOnline(s.host_id) ? "no_data" : "agent_offline") : "ok" };
  }));

  server.registerTool("list_alerts", {
    description: "Alertes actives sur les applications et hôtes autorisés",
    inputSchema: { stackId: z.uuid().optional(), hostId: z.uuid().optional() }, annotations: READ,
  }, ({ stackId, hostId }) => run("list_alerts", stackId ?? hostId ?? "*", async () => {
    if (stackId) await c.checkStack(stackId);
    if (hostId && !c.hostAllowed(hostId)) throw new HttpError(404, "not_found", "Introuvable");
    const { alerts } = await diag.dashboard.snapshot({ ...(stackId ? { stackId } : {}), ...(hostId ? { hostId } : {}) });
    const visible = await c.visibleStackIds();
    const hosts = new Set<string>();
    const rows = (await pool.query<{ id: string }>("SELECT id FROM hosts WHERE revoked_at IS NULL")).rows;
    for (const r of rows) if (c.hostAllowed(r.id)) hosts.add(r.id);
    return alerts.filter(a => a.target.type === "host" ? hosts.has(a.target.id)
      : a.target.type === "stack" ? visible === "*" || visible.includes(a.target.id) : stackId !== undefined || hostId !== undefined)
      .slice(0, 100).map(a => ({ id: a.id, severity: a.severity, kind: a.kind, title: redactText(a.title), message: redactText(a.message), target: a.target, since: a.since }));
  }));
}
