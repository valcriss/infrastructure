import { z } from "zod";
import { HttpError } from "./http-error.js";

export const RecoveryEvidence = z.strictObject({
  revision: z.number().int().positive(),
  reference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/),
  backupAt: z.iso.datetime(), restoredAt: z.iso.datetime(),
  compatible: z.literal(true),
});
export type Evidence = z.infer<typeof RecoveryEvidence>;

export const CampaignBody = z.strictObject({
  stackIds: z.array(z.uuid()).min(1).max(50), stopOnBlock: z.boolean().default(true),
  delaySeconds: z.number().int().min(0).max(86400).default(0), evidence: RecoveryEvidence.omit({ revision: true }),
});

export function evidenceFresh(e: Pick<Evidence, "backupAt" | "restoredAt">, now = Date.now()) {
  const backup = Date.parse(e.backupAt), restored = Date.parse(e.restoredAt);
  return backup <= restored && restored <= now && now - backup <= 24 * 3600_000;
}

export function verifyEvidence(e: Evidence) {
  if (!evidenceFresh(e))
    throw new HttpError(409, "backup_expired", "Attester une sauvegarde de moins de 24 h et sa restauration de test.");
}
