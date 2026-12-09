CREATE TABLE revokedGrants (userId TEXT NOT NULL, grantId TEXT NOT NULL, revokedAt INTEGER NOT NULL, PRIMARY KEY (userId, grantId));
