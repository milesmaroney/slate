CREATE TABLE passkeys (
  id TEXT PRIMARY KEY, userId TEXT NOT NULL, publicKey TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL,
  name TEXT NOT NULL, createdAt INTEGER NOT NULL, lastUsedAt INTEGER
);
CREATE INDEX passkeys_user ON passkeys(userId);
CREATE TABLE authChallenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, purpose TEXT NOT NULL, userId TEXT, expiresAt INTEGER NOT NULL);
