CREATE TABLE update_automation (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  mode text NOT NULL DEFAULT 'automatic' CHECK (mode IN ('manual','assisted','semi','automatic')),
  pause jsonb
);
INSERT INTO update_automation DEFAULT VALUES;

-- Une exception par application, les politiques de sélection des tags restent intactes.
ALTER TABLE stacks
  ADD COLUMN automation_mode text CHECK (automation_mode IN ('manual','assisted','semi','automatic')),
  ADD COLUMN automation_pause jsonb;
