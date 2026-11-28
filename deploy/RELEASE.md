# Release — images & build inputs (provider-neutral)

> **No CI/CD provider is configured in this repo** (operator decision, 2026-11-28). GitHub Actions workflows were
> removed: they ran on an account the operator does not use, and ESO has never depended on a CI provider.
> This file preserves the **facts** those workflows carried, so a future release pipeline — on whatever provider, or
> run by hand — does not have to rediscover them.

## Contract

One command, any machine:

```bash
node scripts/verify.mjs --full          # needs ESO_TEST_DB_URL for the DB-backed suite
node scripts/verify.mjs --fast          # gates only, no tests
```

There is **no** `.github/workflows/`, no `.gitlab-ci.yml`, and no CI runner configured. Releases are **manual**.

## Images

| Image | Build context | Dockerfile |
|---|---|---|
| `eso-control-plane` | `eso/control-plane` | `eso/control-plane/Dockerfile` |
| `eso/ui` | `eso/ui` | `eso/ui/Dockerfile` |

Build by hand:

```bash
docker build -t eso-control-plane:local -f eso/control-plane/Dockerfile eso/control-plane
docker build -t eso-ui:local           -f eso/ui/Dockerfile           eso/ui
```

The compose stack (`deploy/compose/compose.*.yml`, driven by `make`) builds these itself — a CI image build was only
ever needed for publishing, never for running.

## Tag scheme (previously used by the removed workflow)

Tags were derived from git tags matching `v*`, expanded as:

```text
v1.2.3  →  1.2.3 · 1.2 · sha-<short>
```

If a registry is reintroduced, keep this scheme so existing deployments keep resolving the same tags.

## What is NOT preserved

The removed workflows also did: `bun install --frozen-lockfile`, `bun run build`, `bun test`, a Postgres service
container, and a Playwright e2e run against `deploy/`. All of that is expressible through `scripts/verify.mjs` plus
`deploy/`; nothing in it was CI-provider-specific logic.
