# AGENTS.md

## Dev environment (sandbox / fresh clone)

Run once, idempotent & non-interactive:

```bash
bash scripts/init-dev.sh        # or: npm run init-dev
```

It aligns Node with `.nvmrc` (auto-installs if needed), runs `npm ci`, installs/starts a local
PostgreSQL 16 via apt (no Docker required), writes `.env.local` (random `ADMIN_TOKEN`), applies
migrations + dev seed, then verifies with typecheck / lint / unit / integration tests.

- Start dev server (sandbox preview needs 0.0.0.0): `npm run dev -- -H 0.0.0.0`
- `npm run test:integration` reads `DATABASE_URL` from `.env.local` automatically
- Status / stop / reset / options: `bash scripts/init-dev.sh --status | --stop | --reset-db | --help`
- Full details: README「本地开发 · 方式 A」

## Agent skills

### Issue tracker

Issues are tracked as local markdown files under `.scratch/<feature>`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context layout — one `CONTEXT.md` at the root + `docs/adr/` for architectural decisions. See `docs/agents/domain.md`.
