/** Append-only. Each entry runs once, in order, inside a transaction. */
export const DO_MIGRATIONS: string[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL, description TEXT NOT NULL, icon TEXT,
     color TEXT NOT NULL, state TEXT NOT NULL, nextNumber INTEGER NOT NULL, sortOrder TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE UNIQUE INDEX projects_key ON projects(key);
   CREATE TABLE statuses (
     id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL, category TEXT NOT NULL,
     sortOrder TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX statuses_project ON statuses(projectId);
   CREATE TABLE issueTypes (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL, color TEXT NOT NULL, sortOrder TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE TABLE issues (
     id TEXT PRIMARY KEY, projectId TEXT NOT NULL, number INTEGER, title TEXT NOT NULL, description TEXT NOT NULL,
     typeId TEXT NOT NULL, statusId TEXT NOT NULL, priority INTEGER NOT NULL, estimate INTEGER, assigneeId TEXT,
     creatorId TEXT NOT NULL, parentId TEXT, milestoneId TEXT, dueDate TEXT, sortOrder TEXT NOT NULL,
     startedAt INTEGER, completedAt INTEGER, canceledAt INTEGER,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE UNIQUE INDEX issues_number ON issues(projectId, number);
   CREATE INDEX issues_project ON issues(projectId);
   CREATE TABLE changes (
     seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, mid TEXT, actor TEXT NOT NULL, mutation TEXT NOT NULL,
     entityType TEXT NOT NULL, entityId TEXT NOT NULL, op TEXT NOT NULL, diff TEXT NOT NULL);
   CREATE INDEX changes_mid ON changes(mid);
   CREATE INDEX changes_entity ON changes(entityType, entityId);`,
  `CREATE TABLE comments (
     id TEXT PRIMARY KEY, issueId TEXT NOT NULL, parentCommentId TEXT, authorKind TEXT NOT NULL, authorId TEXT NOT NULL,
     authorName TEXT NOT NULL, body TEXT NOT NULL, editedAt INTEGER,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX comments_issue ON comments(issueId);
   CREATE TABLE idempotency (
     key TEXT PRIMARY KEY, mid TEXT NOT NULL, mutation TEXT NOT NULL, fingerprint TEXT NOT NULL, entityId TEXT,
     createdAt INTEGER NOT NULL);`,
  `CREATE TABLE labels (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, projectId TEXT,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX labels_project ON labels(projectId);
   ALTER TABLE issues ADD COLUMN labelIds TEXT NOT NULL DEFAULT '[]';`,
  `CREATE TABLE relations (
     id TEXT PRIMARY KEY, issueId TEXT NOT NULL, relatedIssueId TEXT NOT NULL, kind TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX relations_issue ON relations(issueId);
   CREATE INDEX relations_related ON relations(relatedIssueId);
   CREATE TABLE attachments (
     id TEXT PRIMARY KEY, issueId TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
     r2Key TEXT, size INTEGER, mime TEXT, meta TEXT NOT NULL DEFAULT '{}',
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX attachments_issue ON attachments(issueId);
   CREATE TABLE issueAliases (
     id TEXT PRIMARY KEY, legacyId TEXT NOT NULL, issueId TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE UNIQUE INDEX issue_aliases_legacy ON issueAliases(legacyId);`,
  `CREATE TABLE milestones (
     id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
     startDate TEXT, targetDate TEXT, sortOrder TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX milestones_project ON milestones(projectId);
   CREATE TABLE keyAliases (
     id TEXT PRIMARY KEY, alias TEXT NOT NULL, projectId TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE UNIQUE INDEX key_aliases_alias ON keyAliases(alias) WHERE deletedAt IS NULL;
   CREATE TABLE views (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, projectId TEXT, query TEXT NOT NULL DEFAULT '{}', sortOrder TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX views_project ON views(projectId);`,
  `CREATE TABLE inboxReads (
     id TEXT PRIMARY KEY, userId TEXT NOT NULL, issueId TEXT NOT NULL, readSeq INTEGER NOT NULL DEFAULT 0,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX inbox_reads_user ON inboxReads(userId);
   CREATE INDEX changes_ts ON changes(ts);`,
  `CREATE TABLE members (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, removedAt INTEGER,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);`,
  // v8 (SLATE-93): project access. Change rows record the project(s) their entity belonged to before and after
  // (JSON arrays of project ids; NULL = unstamped, visible only to people who see every project). The backfill stamps
  // existing rows from current state, both sides equal, by the rules of `projectsOf` (shared/access.ts); a row whose
  // entity, relation end or alias's issue no longer exists stays NULL (fail closed). Keys hold no '-', so an issue
  // alias's legacy key is everything before the first '-'.
  `ALTER TABLE projects ADD COLUMN visibility TEXT NOT NULL DEFAULT 'open';
   CREATE TABLE projectMembers (
     id TEXT PRIMARY KEY, projectId TEXT NOT NULL, userId TEXT NOT NULL,
     createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER);
   CREATE INDEX project_members_project ON projectMembers(projectId);
   CREATE INDEX project_members_user ON projectMembers(userId);
   CREATE TABLE accessResets (userId TEXT PRIMARY KEY, seq INTEGER NOT NULL);
   ALTER TABLE changes ADD COLUMN scopeBefore TEXT;
   ALTER TABLE changes ADD COLUMN scopeAfter TEXT;
   UPDATE changes SET scopeAfter = CASE entityType
     WHEN 'issueTypes' THEN '[]'
     WHEN 'members' THEN '[]'
     WHEN 'projects' THEN (SELECT json_array(r.id) FROM projects r WHERE r.id = changes.entityId)
     WHEN 'statuses' THEN (SELECT json_array(r.projectId) FROM statuses r WHERE r.id = changes.entityId)
     WHEN 'issues' THEN (SELECT json_array(r.projectId) FROM issues r WHERE r.id = changes.entityId)
     WHEN 'milestones' THEN (SELECT json_array(r.projectId) FROM milestones r WHERE r.id = changes.entityId)
     WHEN 'keyAliases' THEN (SELECT json_array(r.projectId) FROM keyAliases r WHERE r.id = changes.entityId)
     WHEN 'labels' THEN (SELECT CASE WHEN r.projectId IS NULL THEN '[]' ELSE json_array(r.projectId) END FROM labels r WHERE r.id = changes.entityId)
     WHEN 'views' THEN (SELECT CASE WHEN r.projectId IS NULL THEN '[]' ELSE json_array(r.projectId) END FROM views r WHERE r.id = changes.entityId)
     WHEN 'comments' THEN (SELECT json_array(i.projectId) FROM comments r JOIN issues i ON i.id = r.issueId WHERE r.id = changes.entityId)
     WHEN 'attachments' THEN (SELECT json_array(i.projectId) FROM attachments r JOIN issues i ON i.id = r.issueId WHERE r.id = changes.entityId)
     WHEN 'inboxReads' THEN (SELECT json_array(i.projectId) FROM inboxReads r JOIN issues i ON i.id = r.issueId WHERE r.id = changes.entityId)
     WHEN 'issueAliases' THEN (SELECT json_array(i.projectId) FROM issueAliases r JOIN issues i ON i.id = r.issueId WHERE r.id = changes.entityId)
     WHEN 'relations' THEN (
       SELECT CASE WHEN a.projectId = b.projectId THEN json_array(a.projectId) ELSE json_array(a.projectId, b.projectId) END
       FROM relations r JOIN issues a ON a.id = r.issueId JOIN issues b ON b.id = r.relatedIssueId WHERE r.id = changes.entityId)
     ELSE NULL END;
   UPDATE changes SET scopeAfter = json_array(k.issueProject, k.keyProject)
   FROM (
     SELECT a.id, i.projectId AS issueProject, COALESCE(
       (SELECT p.id FROM projects p WHERE p.key = a.legacyKey),
       (SELECT ka.projectId FROM keyAliases ka WHERE ka.alias = a.legacyKey ORDER BY ka.deletedAt IS NOT NULL LIMIT 1)) AS keyProject
     FROM (SELECT id, issueId, substr(legacyId, 1, instr(legacyId, '-') - 1) AS legacyKey FROM issueAliases WHERE instr(legacyId, '-') > 1) a
     JOIN issues i ON i.id = a.issueId) k
   WHERE changes.entityType = 'issueAliases' AND changes.entityId = k.id AND k.keyProject IS NOT NULL AND k.keyProject <> k.issueProject;
   UPDATE changes SET scopeBefore = scopeAfter;`,
];

/**
 * The DO's schema version. shared/schema-version.ts holds the same number for browser bundles (a stale tab compares
 * against it and reloads); test/workspace-do.test.ts fails when a migration is added without bumping that constant.
 */
export const SCHEMA_VERSION = DO_MIGRATIONS.length;

export function migrate(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)');
  const row = sql.exec<{ version: number }>('SELECT version FROM _schema').toArray()[0];
  if (!row) sql.exec('INSERT INTO _schema (version) VALUES (0)');
  for (let version = row?.version ?? 0; version < DO_MIGRATIONS.length; version++) {
    sql.exec(DO_MIGRATIONS[version]);
    sql.exec('UPDATE _schema SET version = ?', version + 1);
  }
}
