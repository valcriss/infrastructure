-- Un seul envoi par plan. La réservation et l'opération Docker sont atomiques.
CREATE TABLE update_rollouts (
  plan_id uuid PRIMARY KEY REFERENCES update_simulations(id) ON DELETE CASCADE,
  stack_id uuid NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  host_id uuid NOT NULL,
  source_revision integer NOT NULL,
  target_revision integer NOT NULL,
  target_digest text NOT NULL,
  status text NOT NULL DEFAULT 'prepared' CHECK(status IN
    ('prepared','deploying','observing','succeeded','attention','returning','checking_return','restored')),
  approved_by uuid,
  backup_reference text,
  backup_at timestamptz,
  recovery_test_at timestamptz,
  approved_at timestamptz,
  return_attestation jsonb,
  replicas jsonb,
  operation_id uuid,
  return_operation_id uuid,
  return_revision integer,
  stable_since timestamptz,
  last_sample timestamptz,
  reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX update_rollout_single_active ON update_rollouts ((true))
  WHERE status IN ('deploying','observing','returning','checking_return');
