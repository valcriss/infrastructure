-- Attente des scans dans une campagne réelle, retour automatique unique et suspension après échec.
ALTER TABLE update_simulations ADD COLUMN retry_after timestamptz;
ALTER TABLE update_rollouts ADD COLUMN auto_return_at timestamptz;
ALTER TABLE update_rollouts ADD COLUMN suspended_at timestamptz;
