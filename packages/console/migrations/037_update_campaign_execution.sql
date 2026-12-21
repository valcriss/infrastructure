-- Campagnes d'exécution réelle : une attestation de restauration, un délai entre applications et la raison d'un arrêt.
-- Le planificateur quotidien n'écrit jamais execute=true.
ALTER TABLE update_simulations
  ADD COLUMN execute boolean NOT NULL DEFAULT false,
  ADD COLUMN delay_seconds integer NOT NULL DEFAULT 0 CHECK (delay_seconds BETWEEN 0 AND 86400),
  ADD COLUMN approved_by uuid,
  ADD COLUMN evidence jsonb,
  ADD COLUMN note text;
ALTER TABLE update_simulations ADD CONSTRAINT update_simulation_execute_evidence
  CHECK (NOT execute OR (approved_by IS NOT NULL AND evidence IS NOT NULL AND scheduled_day IS NULL));
