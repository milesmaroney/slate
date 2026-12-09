CREATE TABLE apiTokens (
  id TEXT PRIMARY KEY, userId TEXT NOT NULL, workspaceId TEXT NOT NULL, name TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL, createdAt INTEGER NOT NULL, lastUsedAt INTEGER, revokedAt INTEGER
);
CREATE INDEX apiTokens_user ON apiTokens(userId);
