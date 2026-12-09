CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, createdAt INTEGER NOT NULL);
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, createdAt INTEGER NOT NULL);
CREATE TABLE memberships (
  workspaceId TEXT NOT NULL, userId TEXT NOT NULL, role TEXT NOT NULL, createdAt INTEGER NOT NULL,
  PRIMARY KEY (workspaceId, userId)
);
CREATE INDEX memberships_user ON memberships(userId);
CREATE TABLE sessions (id TEXT PRIMARY KEY, userId TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, userAgent TEXT);
CREATE INDEX sessions_user ON sessions(userId);
CREATE TABLE emailLinks (tokenHash TEXT PRIMARY KEY, email TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, usedAt INTEGER);
CREATE TABLE rateLimits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
CREATE TABLE emailOutbox (id TEXT PRIMARY KEY, toAddress TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL, html TEXT NOT NULL, createdAt INTEGER NOT NULL);
CREATE INDEX emailOutbox_to ON emailOutbox(toAddress, createdAt);
