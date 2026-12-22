# Slate

Offline-first issue tracker on Cloudflare Workers, Durable Objects, D1 and R2, with passkeys, real-time
sync and a built-in MCP server. Each workspace is one SQLite Durable Object (`WorkspaceDO`); D1 is the
directory (users, sessions, memberships). Clients keep an IndexedDB replica and mutate optimistically.

**Before changing how a feature behaves, search `docs/rulings.md`** by feature, `SLATE-n` or `FM-n`. It
holds decisions that differ from the specs, with reasons. Failure modes are in
`docs/sync-failure-modes.md`. New rulings go there, not here.

## Development workflow
- Testing: Playwright E2E tests (`npm run e2e`, artifact in `e2e-artifacts/<run>/`) plus isolated tests for shared mutators, the replica, and Worker/DO, each tied to a failure mode in `docs/sync-failure-modes.md`.
- Verification gate before merge or deploy: `npm run typecheck && npm test && npm run e2e`.
- Deploy: `npm run deploy` (requires your local `wrangler.jsonc`, copied from `wrangler.jsonc.example` and gitignored).
- For e2e, set `PASSKEY_LIMIT_PER_IP` and `OAUTH_REGISTER_LIMIT_PER_IP` to 1000 in local `.dev.vars`, or
  the suite hits 429.

## Rules every change keeps
- All workspace writes go through `shared/mutators` via `WorkspaceDO.mutate`. Callers generate the ids
  (UUIDv7). The trash purge is the only hard delete.
- A new mutator needs a `MUTATION_ROLES` entry. A new MCP tool needs a `TOOL_ACCESS` entry, and a write
  tool takes `idempotency_key`. A new entity ships with its MCP tools.
- A new project-scoped table goes in `PROJECT_SCOPED` and `projectsOf` (`shared/access.ts`), or it syncs
  to everyone. DO reads that return rows or changes take the `Viewer` and filter with
  `hiddenFor`/`changeView`. Change rows are written only through `appendChanges`.
- To someone without access, a hidden issue, project, key or file reads exactly like one that doesn't
  exist.
- Every JSON column is listed in `JSON_COLUMNS`.
- Colours: `wash` and `shade`, never `white/…` or `black/…`, so both themes work.
- d3 and Motion are imported only under `web/charts/`, so the chart chunk stays lazy.

## Traps that fail silently
- DO migrations (`worker/workspace/migrations.ts`) are append-only. Each new one bumps `SCHEMA_VERSION`
  and `shared/schema-version.ts`. After a deploy that adds tables, reload open tabs.
- A new top-level Worker path goes in `assets.run_worker_first` (`wrangler.jsonc`) and in
  `WORKER_ROUTES` (`public/sw.js`), or the app shell answers it. Paths under `/api/` need neither.
- The Worker's default export is the hand-written `{ fetch, scheduled }` in `worker/index.ts`. If the
  OAuth provider becomes the default export, the registration limit and scheduled jobs disappear.
- The purge derives R2 keys from workspace and attachment ids. Never trust `attachments.r2Key`: it could
  name another workspace's object.
- `MemoryStore` doesn't enforce unique indexes. A mutator that touches a unique column needs a DO-level
  test too.
- `test/*.ts` isn't type-checked by `tsc -b`, so a missing argument fails only when the test runs.
- An E2E assertion that depends on the date or weekday is computed from the rows, never hard-coded.
- `page.route` can't intercept what the service worker answers: set `serviceWorkers: 'block'`.
