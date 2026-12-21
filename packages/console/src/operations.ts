import { redact, type OperationResultSchema, type RegistryAuth, type RunMessage } from "@infra/shared";
import type { z } from "zod";
import { audit, type Pool } from "./db.js";
import { HttpError } from "./http-error.js";
import type { RegistryStore } from "./registries.js";
import { collectImageRefs } from "./registry-use.js";
import { getRevision, withTx } from "./stacks.js";
import type { PoolClient } from "pg";

export type OperationType = "deploy" | "stop" | "start" | "destroy";
export type OperationStatus = "pending" | "running" | "succeeded" | "failed" | "unknown";
type OperationResult = z.infer<typeof OperationResultSchema>;

const MAX_LOG_CHARS = 256 * 1024;
/** Une opération « running » plus ancienne est considérée de résultat inconnu. */
const OPERATION_TIMEOUT_MS = 20 * 60 * 1000;

/** Ce que la passerelle des agents offre au service d'opérations. */
export interface AgentTransport {
  isOnline(hostId: string): boolean;
  send(hostId: string, message: RunMessage): boolean;
}

export interface OperationView {
  id: string;
  type: OperationType;
  stackId: string;
  hostId: string;
  revision: number | null;
  status: OperationStatus;
  options: unknown;
  requestedBy: string;
  error: string | null;
  result: unknown;
  log: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface OperationRow {
  id: string;
  type: OperationType;
  stack_id: string;
  host_id: string;
  revision: number | null;
  status: OperationStatus;
  options: unknown;
  requested_by: string;
  error: string | null;
  result: unknown;
  log: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

const COLUMNS = `id, type, stack_id, host_id, revision, status, options, requested_by, error,
                 result, log, created_at, started_at, finished_at`;

const toView = (r: OperationRow): OperationView => ({
  id: r.id,
  type: r.type,
  stackId: r.stack_id,
  hostId: r.host_id,
  revision: r.revision,
  status: r.status,
  options: r.options,
  requestedBy: r.requested_by,
  error: r.error,
  result: r.result,
  log: r.log,
  createdAt: r.created_at.toISOString(),
  startedAt: r.started_at?.toISOString() ?? null,
  finishedAt: r.finished_at?.toISOString() ?? null,
});

export interface CreateOperationInput {
  /** Contrôle interne transactionnel avant réservation d'un déploiement supervisé. */
  onReserve?: (db: PoolClient, id: string, hostId: string, digest: string) => Promise<void>;
  type: OperationType;
  stackId: string;
  /** Pour `deploy` : révision à appliquer ; défaut = révision courante. */
  revision?: number;
  pullImages?: boolean;
  forceRecreate?: boolean;
  /** Pour `destroy` : éléments à retirer de l'hôte (obligatoire pour ce type). */
  removal?: NonNullable<RunMessage["removal"]>;
  requestedBy: string;
  idempotencyKey?: string;
}

export class OperationsService {
  /** Valeurs sensibles par opération, pour masquer la sortie côté console aussi. */
  private readonly secrets = new Map<string, string[]>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly pool: Pool,
    private readonly transport: AgentTransport,
    private readonly registries: Pick<RegistryStore, "authsFor">,
  ) {
    this.sweeper = setInterval(() => void this.sweepTimeouts().catch(() => {}), 30_000);
    this.sweeper.unref();
  }

  close(): void {
    clearInterval(this.sweeper);
  }

  /**
   * Au démarrage de la console, toute opération active a un résultat inconnu :
   * elle n'est jamais rejouée automatiquement.
   */
  async markInterruptedUnknown(): Promise<void> {
    await this.pool.query(
      `UPDATE operations SET status = 'unknown', finished_at = now(),
              error = 'Console redémarrée pendant l''opération : résultat inconnu'
       WHERE status IN ('pending', 'running')`,
    );
  }

  private async sweepTimeouts(): Promise<void> {
    await this.pool.query(
      `UPDATE operations SET status = 'unknown', finished_at = now(),
              error = 'Délai dépassé : résultat inconnu'
       WHERE status = 'running' AND started_at < now() - make_interval(secs => $1)`,
      [OPERATION_TIMEOUT_MS / 1000],
    );
  }

  async get(id: string): Promise<OperationView | null> {
    const { rows } = await this.pool.query<OperationRow>(
      `SELECT ${COLUMNS} FROM operations WHERE id = $1`,
      [id],
    );
    return rows[0] ? toView(rows[0]) : null;
  }

  async list(stackId: string | null, limit: number): Promise<Omit<OperationView, "log">[]> {
    const { rows } = await this.pool.query<OperationRow>(
      `SELECT ${COLUMNS} FROM operations WHERE ($1::uuid IS NULL OR stack_id = $1)
       ORDER BY created_at DESC LIMIT $2`,
      [stackId, limit],
    );
    return rows.map((r) => {
      const { log: _log, ...rest } = toView(r);
      return rest;
    });
  }

  async create(input: CreateOperationInput): Promise<{ operation: OperationView; created: boolean }> {
    if (input.idempotencyKey) {
      const { rows } = await this.pool.query<OperationRow>(
        `SELECT ${COLUMNS} FROM operations WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      const existing = rows[0];
      if (existing) {
        if (input.onReserve) throw new HttpError(409, "rollout_reserved", "Commande supervisée déjà réservée");
        if (existing.stack_id !== input.stackId || existing.type !== input.type) {
          throw new HttpError(422, "idempotency_key_reused", "Clé d'idempotence déjà utilisée pour une autre commande");
        }
        return { operation: toView(existing), created: false };
      }
    }

    const stack = await this.pool.query<{ name: string; host_id: string; current_revision: number; adopt_pending: boolean }>(
      "SELECT name, host_id, current_revision, adopt_pending FROM stacks WHERE id = $1",
      [input.stackId],
    );
    const s = stack.rows[0];
    if (!s) throw new HttpError(404, "stack_not_found", "Stack introuvable");
    if (!this.transport.isOnline(s.host_id)) {
      throw new HttpError(409, "host_offline", "L'agent de l'hôte est hors ligne : l'état réel est inconnu, rien n'a été lancé");
    }

    let payload: RunMessage["revision"];
    let registryAuths: RegistryAuth[] = [];
    let revisionNumber: number | null = null;
    let revisionDigest = "";
    const secretValues: string[] = [];
    if (input.type === "deploy") {
      revisionNumber = input.revision ?? s.current_revision;
      const rev = await getRevision(this.pool, input.stackId, revisionNumber);
      if (!rev) throw new HttpError(404, "revision_not_found", "Révision introuvable");
      revisionDigest = rev.digest;
      if (rev.abandonedAt) {
        throw new HttpError(409, "revision_abandoned", `La révision ${rev.revision} a été abandonnée${rev.abandonedReason ? " (" + rev.abandonedReason + ")" : ""} : rétablissez-la avant de la déployer.`);
      }
      const variables: Record<string, string> = {};
      const sensitive: string[] = [];
      for (const [name, v] of Object.entries(rev.variables)) {
        variables[name] = v.value;
        if (v.sensitive) {
          sensitive.push(name);
          secretValues.push(v.value);
        }
      }
      payload = { number: rev.revision, compose: rev.compose, variables, sensitive, files: rev.files };
      // Identifiants des registres privés utilisés par cette révision ; masqués dans les journaux comme les variables sensibles.
      registryAuths = await this.registries.authsFor(collectImageRefs(rev.compose, variables, rev.files), [rev.compose, ...Object.values(rev.files)]);
      for (const a of registryAuths) secretValues.push(a.password, Buffer.from(`${a.username}:${a.password}`).toString("base64"));
    }

    if (input.type === "destroy" && !input.removal) throw new HttpError(400, "removal_missing", "Détail de la suppression absent.");
    const options = {
      pullImages: input.pullImages ?? false,
      forceRecreate: input.forceRecreate ?? false,
      // Premier déploiement d'une stack importée : reprise explicite du projet existant.
      ...(s.adopt_pending ? { adoptExisting: true } : {}),
    };
    // Ce qui est enregistré avec l'opération : pour une suppression, la liste demandée (jamais de secret).
    const recorded = input.type === "destroy" ? { removal: input.removal } : options;
    let id: string;
    try {
      id = await withTx(this.pool, async db => {
        const ins = await db.query<{ id: string }>(
          `INSERT INTO operations (type, stack_id, host_id, revision, status, options, requested_by, idempotency_key)
           VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7) RETURNING id`,
          [input.type, input.stackId, s.host_id, revisionNumber, JSON.stringify(recorded), input.requestedBy, input.idempotencyKey ?? null],
        );
        const operationId = ins.rows[0]!.id;
        await input.onReserve?.(db, operationId, s.host_id, revisionDigest);
        return operationId;
      });
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e.code === "23505" && input.onReserve) throw new HttpError(409, "rollout_busy", "Une opération est déjà réservée");
      if (e.code === "23505" && e.constraint === "operations_active_per_stack") {
        throw new HttpError(409, "stack_busy", "Une opération est déjà en cours sur cette stack");
      }
      throw err;
    }

    this.secrets.set(id, secretValues);
    const message: RunMessage = {
      type: "run",
      operationId: id,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      action: input.type,
      stack: { id: input.stackId, project: s.name },
      ...(payload ? { revision: payload } : {}),
      ...(input.type === "deploy" ? { options } : {}),
      ...(registryAuths.length > 0 ? { registryAuths } : {}),
      ...(input.type === "destroy" && input.removal ? { removal: input.removal } : {}),
    };

    // L'opération passe à « en cours » AVANT l'envoi : un agent qui répond tout de suite (refus immédiat, erreur de
    // configuration) renvoie son résultat en quelques millisecondes ; si l'opération était encore « en attente », ce
    // résultat serait ignoré et l'opération resterait « en cours » indéfiniment.
    await this.pool.query("UPDATE operations SET status = 'running', started_at = now() WHERE id = $1", [id]);
    if (!this.transport.send(s.host_id, message)) {
      await this.pool.query(
        `UPDATE operations SET status = 'failed', finished_at = now(),
                error = 'Agent hors ligne : commande non envoyée' WHERE id = $1`,
        [id],
      );
      this.secrets.delete(id);
      throw new HttpError(409, "host_offline", "L'agent de l'hôte est hors ligne : rien n'a été lancé");
    }
    await audit(this.pool, input.requestedBy, `operation.${input.type}`, id, "success");
    const op = await this.get(id);
    if (!op) throw new Error("opération introuvable après création");
    return { operation: op, created: true };
  }

  // --- Retours de l'agent ---------------------------------------------------

  async onLog(hostId: string, operationId: string, text: string): Promise<void> {
    const clean = redact(text, this.secrets.get(operationId) ?? []);
    // Taille bornée : on garde le début ; la fin est perdue au-delà de la limite.
    await this.pool.query(
      `UPDATE operations SET log = substr(log || $3, 1, $4)
       WHERE id = $1 AND host_id = $2 AND status IN ('running', 'unknown')`,
      [operationId, hostId, clean, MAX_LOG_CHARS],
    );
  }

  async onResult(hostId: string, msg: OperationResult): Promise<void> {
    const { rows } = await this.pool.query<{ type: OperationType; stack_id: string; revision: number | null }>(
      `UPDATE operations
          SET status = $3, finished_at = now(), error = $4, result = $5
        WHERE id = $1 AND host_id = $2 AND status IN ('running', 'unknown')
        RETURNING type, stack_id, revision`,
      [
        msg.operationId,
        hostId,
        msg.status,
        redact(msg.error ?? "", this.secrets.get(msg.operationId) ?? []) || null,
        JSON.stringify({ images: msg.images ?? [], services: msg.services ?? [] }),
      ],
    );
    this.secrets.delete(msg.operationId);
    const op = rows[0];
    if (!op) return; // inconnue, d'un autre hôte ou déjà terminée : ignorée
    if (op.type === "deploy" && msg.status === "succeeded" && op.revision !== null) {
      await this.pool.query(
        "UPDATE stacks SET deployed_revision = $2, deployed_at = now(), adopt_pending = false WHERE id = $1",
        [op.stack_id, op.revision],
      );
    }
    // Application retirée de l'hôte : elle n'est plus déployée (un nouveau déploiement repart de zéro).
    if (op.type === "destroy" && msg.status === "succeeded") {
      await this.pool.query("UPDATE stacks SET deployed_revision = NULL, deployed_at = NULL, adopt_pending = false WHERE id = $1", [op.stack_id]);
    }
  }

  /** Perte de connexion : le résultat des opérations en cours est inconnu. */
  async onDisconnect(hostId: string): Promise<void> {
    await this.pool.query(
      `UPDATE operations SET status = 'unknown', finished_at = now(),
              error = 'Connexion à l''agent perdue : résultat inconnu, rien n''est rejoué automatiquement'
       WHERE host_id = $1 AND status = 'running'`,
      [hostId],
    );
  }
}
