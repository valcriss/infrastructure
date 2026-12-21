-- Une campagne contient une ligne par application. Aucun ordre Docker n'est enregistré ici.
CREATE TABLE update_simulations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign uuid NOT NULL,
  position integer NOT NULL,
  stack_id uuid NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  requested_by text NOT NULL,
  scheduled_day date,
  stop_on_block boolean NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed','skipped','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  report jsonb,
  UNIQUE(campaign,stack_id),
  UNIQUE(scheduled_day,stack_id)
);
CREATE INDEX update_simulation_history ON update_simulations(stack_id,created_at DESC);
CREATE INDEX update_simulation_queue ON update_simulations(created_at,position) WHERE status='pending';
