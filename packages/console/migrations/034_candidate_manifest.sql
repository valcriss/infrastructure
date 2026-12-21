-- Les comparaisons historiques par tag restent consultables mais ne valident pas un plan.
ALTER TABLE candidate_scans ADD COLUMN manifest_digest text
  CHECK (manifest_digest ~ '^sha256:[0-9a-f]{64}$');
