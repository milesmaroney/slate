# Slate

A fast, offline-first issue tracker built on Cloudflare Workers, Durable Objects, D1, and R2—with passkeys, real-time sync, insights, team workspaces, project access controls, and a built-in remote MCP server.

## Features

- **Offline-first real-time sync:** Local IndexedDB replica with optimistic mutations, WebSocket live updates, and per-workspace SQLite Durable Objects.
- **Issue tracking & planning:** List and board views, saved views, rich Markdown editor (Tiptap), sub-issues, relations, file attachments, comments, labels, milestones, Inbox, My Issues, Trash (30-day auto-purge), command palette, keyboard shortcuts, light/dark themes, and mobile PWA support.
- **Insights:** Milestone burndown and Monte Carlo forecasting, cumulative flow, weekly throughput, cycle time, open-work breakdowns, workspace health board, roadmap, and activity heatmap.
- **Team workspaces & access control:** Personal and team workspaces, email invites, roles (`owner`, `admin`, `member`), project moves between workspaces, and per-project visibility (`open` or `restricted`).
- **Built-in MCP server:** Remote MCP server at `/mcp` supporting OAuth 2.1 (dynamic client registration) and personal API tokens with scoped access levels (`read`, `edit`, `manage`).
- **Passwordless auth:** WebAuthn passkeys and email magic links (via Resend in production, local outbox in dev/tests).

## Local Development

```bash
cp .dev.vars.example .dev.vars
cp wrangler.jsonc.example wrangler.jsonc
npm install
npm run dev:worker   # Worker + Durable Objects + D1 on :8787
npm run dev          # Vite on :5173 (proxies /api)
```

In local development (`EMAIL_MODE=outbox`), sign-in emails land in the local outbox:

```
http://localhost:5173/api/dev/outbox?to=<email>
```

## Testing

```bash
npm run typecheck    # TypeScript check
npm test             # Shared, replica, and Worker/Durable Object tests
npm run e2e          # Playwright end-to-end suite (artifacts in e2e-artifacts/<run>/)
```

## Self-Hosting on Cloudflare

Slate runs on Cloudflare Workers (Paid plan recommended for Durable Objects SQLite and KV limits).

1. **Create Cloudflare resources:**
   ```bash
   npx wrangler d1 create slate
   npx wrangler r2 bucket create slate-files
   npx wrangler kv namespace create OAUTH_KV
   ```
2. **Configure `wrangler.jsonc`:**
   ```bash
   cp wrangler.jsonc.example wrangler.jsonc
   ```
   Fill in your D1 `database_id`, KV namespace `id`, custom domain (`routes`, `APP_ORIGINS`, `RP_ID`, `PUBLIC_ORIGIN`), `EMAIL_FROM`, and `SIGNUP_ALLOWLIST`. (`wrangler.jsonc` is gitignored so your deployment config stays local.)
3. **Set your email API key:**
   ```bash
   npx wrangler secret put RESEND_API_KEY
   ```
4. **Deploy:**
   ```bash
   npm run deploy       # Builds SPA, applies D1 migrations remotely, deploys Worker
   ```

## MCP Server

Once deployed, connect your MCP client to `https://<your-domain>/mcp` (OAuth 2.1 with dynamic client registration). For example, in Claude Code:

```bash
claude mcp add --transport http --scope user slate https://<your-domain>/mcp
```

Then run `/mcp` and choose `slate` to sign in and authorize.

If several CLI or agent sessions share one credential at the same time, **use a personal API token** from **Settings → API tokens**. Send it as `Authorization: Bearer slate_…`. This also works for headless clients.

Slate accepts only the current and previous OAuth refresh tokens for each grant. If several sessions refresh independently, one session can invalidate another’s token and force it to sign in again.

## Architecture Notes

- [CLAUDE.md](CLAUDE.md) has the workflow, the rules every change keeps, and the traps.
- [docs/rulings.md](docs/rulings.md) documents architecture rulings and schema versions, with reasons.
- [docs/sync-failure-modes.md](docs/sync-failure-modes.md) catalogs the sync, auth, and access failure modes covered by the test suite.

## License

[MIT](LICENSE)
