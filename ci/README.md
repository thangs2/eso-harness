# CI — verification contract

**No CI/CD provider is configured.** GitHub Actions was removed on 2026-11-28 (operator decision): it ran on an account
that is not used, and ESO has never depended on a provider. There is no `.github/`, no `.gitlab-ci.yml`, and no runner.

The contract is **one command**, run wherever you choose — a shell, cron, or any future provider:

```bash
node scripts/verify.mjs --full          # needs ESO_TEST_DB_URL for the DB-backed suite
node scripts/verify.mjs --fast          # repo gates only, no tests
```

That command is the product boundary. It does not know which machine runs it.

## Extra suites (same command shape)

```bash
node scripts/verify.mjs --load
node scripts/verify.mjs --stress
node scripts/verify.mjs --e2e-consumers
node scripts/verify.mjs --full --coverage
node scripts/ci/cross-host-smoke.mjs
```

`cross-host-smoke` is repeatable from cron or any scheduler. It checks both hosts' `/health`, then runs the flow
orchestrator. Set `ESO_DRY=0` for real adapters. Example crontab (dry every 6h):

```cron
0 */6 * * * cd /repo && ESO_OPERATOR_TOKEN=... ESO_CONSUMER=fineso ESO_FLOW=that-tinh-tran   ESO_RUNTIME_KEY=cursor:cursor-agent ESO_REMOTE_TOKEN=...   ESO_REMOTE_HOSTS='{"agy:agy":"http://127.0.0.1:8788"}'   ESO_WORKSPACE_REPO=/repo/FinESO node scripts/ci/cross-host-smoke.mjs >> /tmp/cross-host.log 2>&1
```

Current suites include unit/service tests, deterministic property tests for write-policy, consumer E2E
(setup/index/flow/placement/P8), load smoke and stress smoke. Coverage is reported for control-plane tests.

**No pipeline file is required to run ESO.** Nothing was replaced when `.github/` was deleted; the product is unaffected.
If a scheduler is ever wanted, it only has to call `node scripts/verify.mjs --full`.
