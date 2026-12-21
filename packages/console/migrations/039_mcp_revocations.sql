-- Révocation locale d'un accès MCP (client + sujet) : s'ajoute au grant de MCP_CONFIG sans le modifier.
CREATE TABLE mcp_revocations (
  client     text        NOT NULL,
  subject    text        NOT NULL,
  revoked_by text        NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client, subject)
);
