CREATE TABLE invites (id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, email TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE,
  invitedBy TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, acceptedAt INTEGER, revokedAt INTEGER);
CREATE INDEX invites_workspace ON invites(workspaceId, email);
CREATE UNIQUE INDEX invites_pending ON invites(workspaceId, email) WHERE acceptedAt IS NULL AND revokedAt IS NULL;
ALTER TABLE apiTokens ADD COLUMN access TEXT NOT NULL DEFAULT 'edit';
UPDATE apiTokens SET access = 'manage';
CREATE TABLE grantAccess (grantId TEXT PRIMARY KEY, userId TEXT NOT NULL, workspaceId TEXT NOT NULL, access TEXT NOT NULL);
CREATE INDEX grantAccess_workspace ON grantAccess(workspaceId);
CREATE TABLE projectMoves (id TEXT PRIMARY KEY, fromWorkspaceId TEXT NOT NULL, toWorkspaceId TEXT NOT NULL, projectId TEXT NOT NULL,
  key TEXT NOT NULL, keys TEXT NOT NULL, movedBy TEXT NOT NULL, step TEXT NOT NULL, error TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
CREATE UNIQUE INDEX projectMoves_open ON projectMoves(projectId) WHERE step NOT IN ('done', 'failed');
CREATE INDEX projectMoves_from ON projectMoves(fromWorkspaceId);
