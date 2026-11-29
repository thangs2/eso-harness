# Deferred gaps

Known gaps accepted at ESO-639 review, recorded so they are not silently forgotten. Each row is a gap the
ticket deliberately did **not** close; the corresponding test pins today's measured behaviour so a later
"fix" shows up as a failing test rather than a silent behaviour change.

> **Numbering.** IDs are the ticket's own gap list; they start at `G-3` on purpose. `G-1` (no "mandatory kind"
> contract existed anywhere) and `G-2` (AC-2 named "frontmatter" while drift is between frontmatter and the
> indexed snapshot) were raised and **closed during the same review** — G-1 by the operator approving the
> opt-in `mandatory_kinds` contract, G-2 by revising AC-2 to hash-based freshness. They are not deferred, so
> they are not listed below.

| id | gap | why deferred | blocks | owner |
|---|---|---|---|---|
| G-3 | Manifest rows carry no `representation`, so freshness cannot detect "representation changed" (only hash drift). Measured: 0/4241 baplatform rows have `representation`. | Indexer does not emit it; needs manifest schema + re-index of real consumers | P8 stale-by-representation, P7 | unassigned |
| G-4 | `mandatory_kinds` is never written by `knowledge-index.service.ts`, so `P8-ORPHAN-1` is dormant on all real consumers | no manifest generator change in ESO-639 | P8 activation | unassigned |
| G-5 | Malformed `mandatory_kinds` entries are silently dropped (e.g. `42` inside an array). A `MALFORMED_MANDATORY_KINDS` warning is warranted | changes findings vocabulary; needs its own AC | P8 manifest hygiene | unassigned |
| G-6 | The indexer reads `header.type` only, the rulebook also honours the `kind` alias. A doc declaring `kind: brd` is seen as `brd` by the gate but recorded as `doc` in its manifest row | fixing means changing the indexer (`knowledge-index.service.ts:234/277/299`) plus re-indexing consumers — outside ESO-639 | P8 single-source-of-kind, P7 | unassigned |

## Evidence

- G-3 — measured 2026-11-28 by the audit **and re-measured by the Lead**: `representation` appears on 0 of 4241
  `documents[]` rows in the baplatform manifest (atrievefin 0/87, FinESO 0/151). Freshness is therefore computed
  from `content_hash` alone (`eso/knowledge/src/artifact-contract.mjs`, `collectDocuments` → `freshness`).
- G-4 — `mandatory_kinds` is read by `mandatoryKinds()` but no service writes it; the gate is opt-in and
  dormant on `baplatform` · `atrievefin` · `FinESO`. Covered by the `AC-1 negative: no mandatory_kinds key`
  test in `qc/artifact-contract-gate.test.mjs`.
- G-5 — pinned by the `malformed mandatory_kinds` test: a bare string, a number and `[null, {}]` are inert;
  `["bip", 42]` arms `bip` and drops `42` with no diagnostic.
- G-6 — measured by audit round 2: `knowledge-index.service.ts` derives row type from
  `(doc.header.type || 'doc')` at lines 234, 277 and 299 and never reads `header.kind`, while
  `documentType()` in `artifact-contract.mjs` prefers `header.type || header.kind`. Deleting either side is a
  behavioural change to a consumer manifest, so it is deferred rather than guessed.

## ESO-640 (M2.1 evidence primitives collector) — carried forward

| id | gap | why deferred | blocks | owner |
|---|---|---|---|---|
| G-7 | Payload budget has no priority: when every capped list is exhausted, `cited.*` and `empty.primitives` fall to 0, so the record under-reports citations. Only `degraded.*Dropped` survives | needs a ranking rule for which primitives to keep; contract change | P4 sufficiency on large turns | unassigned |
| G-8 | `attachVerdictShadow` awaits a never-settling `collectTurn` with no timeout. The verdict is already persisted, so nothing is corrupted; the pending promise is held until the caller times out | needs a host-side deadline policy | ops robustness | unassigned |
| G-9 | The shadow `error` text (`name: message`) drops the platform error CODE, so logs cannot be matched on code | small; needs a code field on the report | observability | unassigned |
| G-10 | `READ_NOT_VERIFIABLE` is gated on `asserting` (shadow/active), so an `off` turn naming an unreadable read is never compared | needs a decision on whether `off` should still be audited | P4 shadow coverage | unassigned |
| G-11 | `rowsReturned >= limit` treats an exactly-full window as clipped, so an ordinary full window reports `degraded` and can yield `CLAIM_UNCHECKABLE` | over-approximation is intentional (false-degraded beats false-clear); revisit if it becomes noisy on real turns | nothing today | unassigned |
| G-12 | INV-EVCO-01…27 (the collector's invariants) exist only in ESO-640's ticket, not in a repo register | needs an invariant register entry under `sdlc/` | auditability of the collector | unassigned |
| G-13 | No production attach site: `attachVerdictShadow` and `ensureVerdictWithReport` are called only by tests. The collector is a tested, opt-in seam — not wired live | ruled out of scope (shadow only); live wiring is a later M2.x ticket (ESO-641 is M2.2, the hybrid verdict — it does **not** wire the collector) | P4 verdict derivation | unassigned |

## ESO-641 (M2.2 hybrid turn verdict) — carried forward

| id | gap | why deferred | blocks | owner |
|---|---|---|---|---|
| G-14 | **The hybrid is STRICTER than base in one case**, by design: base `proofGaps` allows an `allow` claim whenever an `evidence.packet` **observation exists**, whereas the hybrid also requires the packet to have **items** (via `derivedLevelOf`). So "packet row present but empty of items" moves `allow → partial + EVIDENCE_CLAIMED_UNPROVEN`. Measured end-to-end: unwired `allow/100`, wired `partial/75`. Not relaxed on purpose — an empty packet is not evidence | deliberate asymmetry; relaxing it would mean trusting an empty packet | live rollout of the hybrid | unassigned |
| G-15 | The `allow` row predicates on the derived level only and does **not** consult the comparator's disagreements. A non-raising jev beside a verified packet stays `allow`, even where `compareToClaim` would flag the claim. Not a safety hole (no upgrade, no deny overturn) — a completeness gap | wiring disagreements into the row changes which live turns become `partial`; that is a semantics change that must land separately from the mechanism | live rollout | unassigned |
| G-16 | `HybridOutcome.degraded` is **caller-supplied** and not cross-checked against the collector's own `observationWindow.degraded`. Two derivations of the same fact; a wrapper that forgets the pass-through silently changes the result | no live caller yet (see G-13) | live rollout | unassigned |
| G-17 | INV-HY-7 ("no collector ⇒ byte-identical") is proven by runtime equivalence against base (407 fixtures, 0 diffs) that lives only in a gate's /tmp, not as a repo test | needs a golden-digest fixture of the pre-M2.2 row | regression safety | unassigned |
| ~~G-18~~ **CLOSED** | ~~Score formula re-spelled instead of calling `scoreFor()`~~ — now calls `scoreFor(hybrid.gaps)`; one statement of the formula | — | — | fixed |
| ~~G-19~~ **CLOSED** | ~~de-dupe unreachable / unpinned~~ — kept (it is a real invariant: each gap is -25) and pinned by a unit test with a claim that already carries the hybrid code; mutation proves it | — | — | fixed |
| ~~G-20~~ **CLOSED** | ~~`basis` kept adjudicate's beside a contradicting gap~~ — when the hybrid changes the outcome the stored basis is `<claim basis> \| hybrid: <REASON>`. The claim's rationale is preserved, the contradiction is stated. Three tests pin it | — | — | fixed |
| G-21 | `decidedBy` is **not exposed on any API surface**: no UI/route reads it, so nobody can see *which source* decided a turn | UI surface work (out of scope here) | P4/G-M "why was this allowed" | unassigned |

## ESO-642 (store parity) — CLOSED 2026-11-28

`BunSqlPlatformStore.createSchema` issued `CREATE SCHEMA IF NOT EXISTS`, so a duplicate never rejected on Postgres while
`MemoryPlatformStore` threw `SCHEMA_EXISTS`. `RegistryService.createConsumer` calls `createSchema` **outside** any
exists-check inside its transaction, so a re-registration silently "succeeded" on Postgres and failed in memory.

Fixed by dropping `IF NOT EXISTS` and translating Postgres `42P06` (`duplicate_schema`, matched on SQLSTATE not message
text) into the memory store's `SCHEMA_EXISTS` error. Idempotency stays the caller's job — `schema-provisioning.service.ts`
already guards with `schemaExists()`, which is why onboarding remains idempotent (26/26 provisioning tests pass).

Pinned by three tests (`createSchema parity on a duplicate`): memory throws, Postgres throws, and a non-collision error
still propagates so the guard cannot swallow a real failure.

Consequence: the suite is green **with** a real database for the first time — `589 pass / 0 fail`.
**Scope correction (operator, 2026-11-28):** the repo has a GitHub remote and `.github/workflows/ci.yml` exists, but the
operator does not use GitHub CI/CD. Whether CI runs the DB suite is a **deployment choice**, not an acceptance criterion
of a bug fix — the Lead had wrongly written it as AC-4. Revised AC-4 = "runnable and green when a database is provided,
and the repo states plainly that CI does not gate it" — **met**. No Postgres service was added to the workflow: that
would change what runs on the operator's account without being asked.

## ESO-643 (M2.3 pre-execution sufficiency) — carried forward

| id | gap | why deferred | blocks | owner |
|---|---|---|---|---|
| ~~G-22~~ | **CLOSED by deletion** — the runner no longer exists; `host-runtime` is run explicitly (`cd host-runtime && bun test`). Historical note: its `SUITES` had no `host-runtime` entry, so `host-runtime/test/*` is not in the 573/589 baselines. `eso/cli` was in the same position until 2026-11-05. A host regression would not move those numbers | adding the suite changes the baseline and needs its own review | truthful test baseline for every host-side change | unassigned |
| G-23 | `INV-ESO-ACTOR-ID`: the approved `sufficiency.evaluated` evidence gains `actor.id` because the shared `validateSchemaVersionAndActor` (event-contract.ts:283) requires it for **every** contract event. That is a superset of what the operator approved, recorded here rather than presented as original | — | — | recorded |
| G-24 | The host side is **production-dark**: `judgment-client` only sends `traceId` after the host is rebuilt and redeployed. Until then `/sufficiency` calls stay traceless and no `sufficiency.evaluated` observation exists on real turns | deployment, not code | P4 on live turns | unassigned |
| G-25 | If the `sufficiency.evaluated` payload exceeds `OBSERVATION_LIMITS.evidenceMaxBytes` (32 768) the append is rejected and swallowed (INV-ESO-DEPEND). Gaps are **not** truncated — dropping the reasons P4 exists to surface would be worse than a missing observation; the failure is visible only in the log | needs a size budget or a compact gap encoding | P4 on large turns | unassigned |

## ESO-643 (continued) — contract drifts found while building

| id | gap | why deferred | blocks | owner |
|---|---|---|---|---|
| G-26 | **Two `ActorKind` vocabularies disagree.** `platform/registry/types.ts:15` = `operator\|machine\|system`; `observations/event-contract.ts:89` = `host\|operator\|agent`. A `sufficiency.evaluated` observation therefore records `machine`/`system` as `agent` — the record misstates the actor kind. Tolerable only because `actor.id` still names who acted | widening `ACTOR_KINDS` would change validation for `decision.recorded` too; needs its own contract decision | faithful provenance of who decided | unassigned |
| G-27 | `SufficiencyGap.code` is required by the contract but `formatGapReport().gap_items` carries no code. Codes are **derived** in the adapter (`MISSING_<SOURCE>` / `UNKNOWN_<SOURCE>` / `UNKNOWN_ACTOR` / `ROLE_INSUFFICIENT` / `UNSPECIFIED_*`). A canonical gap-code list belongs to the contract | contract change | stable downstream grouping | unassigned |
| G-28 | `X-Trace-Id` is the **UI's** per-request correlation id, not a host turn id. Any future code that reads it as a trace would attach browser traces to turn evidence. No code does this today (removed in ESO-643) | — | — | recorded as a hazard |
| ~~G-29~~ **CLOSED** | **`scripts/run-tests.mjs` was a v1/legacy artifact and has been DELETED** (2026-11-28). No aggregate runner exists; how to run tests is now documented in `sdlc/02.governance/01.standard/17.test-strategy.md`. Historical detail: it It lists 7 suites under `packages/` — harness-foundation, eso-harness-core, harness-decision, harness-system-one, **harness-host-generic**, harness-observe-server, harness-cli — and `packages/` now contains only `eso-harness-dsh/`. Its build step calls `build:host-pack`, which belongs to `packages/harness-host-generic` — the **host pack that CR-061 removed from every consumer** (2026-11-25). The runner therefore aborts with "build failed — suites not run" and has never been runnable since v1 was removed. **Do NOT "fix" this by restoring host-pack or adding a root package.json**: that would resurrect a legacy artifact the operator has already retired. The correct disposition is to retire or rewrite `run-tests.mjs` against the v2 trees (`eso/**`, `host-runtime`, `qc`) | needs an operator decision on v1 remnants | no trustworthy aggregate test signal exists in this repo | unassigned |
| G-30 | `store.ts listObservations` on **Memory** ordered by `received_at DESC` only, while **BunSql** orders `received_at DESC, observation_id DESC`. Two rows in the same millisecond therefore ordered differently between stores, so "the latest row" readers (`preExecution`, the M2.1 collector) could disagree — and a test could pass or fail by whichever store it ran on. **Fixed in ESO-643** (memory gained the tie-break) | — | — | fixed |
| G-31 | The `at` field added to `sufficiency.evaluated` mid-build (so `evaluatedAt` is the decision instant, not the ingest clock) was **not in the operator-approved contract**. It is a superset, ruled by the Lead, and recorded here rather than presented as original | — | — | recorded |
| G-32 | **Scope note (self-reported):** ESO-643 fixed a pre-existing defect that was not in its subject — `request.service.ts` read `receipt?.sources` from `RequestReceiptSummary`, a field that type does not have. The one-line fix was justified (it broke `tsc` for everyone, and `tsc` breaking is what silently disabled the (now deleted) aggregate runner), but it was carried inside a verdict ticket without its own AC. Risk either way: fixing it here means a reviewer of ESO-643 sees an unrelated file changed; NOT fixing it here means every later ticket keeps excusing a red typecheck and the aggregate runner stays dead. Recorded so the choice is visible rather than buried in a commit message | — | — | recorded |
| ~~G-33~~ **CLOSED** (2026-11-29) | **`@eso/host-runtime` never emitted `turn.completed`.** Measured on real FinESO traffic: 134 prompt -> 125 worker.completed -> **7 turn.completed (5.2 %)**. Every event literal in `host-runtime/src` was prompt.submitted · worker.completed · worker.failed · action.recorded · decision.recorded. Because `evidence.packet` is only produced on the completing path, this was the root cause of P7's measured 3.3 % evidence coverage: 118 of 134 real turns finished their work and left no record. **FIXED**: `emitTurnClosure()` now runs before `finalReport` on every exiting path and emits `turn.completed` when a packet exists, `turn.no_evidence` otherwise (operator ruling 2026-11-29: keep `turn.completed` meaning "closed WITH a packet"). 2 tests + mutation-verified (removing the call reddens 5 tests) | — | — | **fixed** |
| G-34 | **Diagnosis of G-33 (measured, not guessed):** `evidence.packet` is emitted only when `packetItems.length > 0` (`entrypoint.ts:731`), and `packetItems` is built solely from pre-step packet items, `report.files`, and file paths cited in stdout (`:708-724`). A turn that touches no file therefore yields an empty packet, and the completing branch that would emit `turn.completed` never runs. Correlation confirms it: of the 7 real traces that carry `turn.completed`, 5 also carry `evidence.packet`, and FinESO has exactly 6 evidence packets in total. So P7's 3.3 % is not "evidence is missing" — it is "**the turn does not close** when no file was touched", which is the common case for a Q&A turn | Fixing it changes what every real turn reports (a `turn.completed` for turns that produce no file evidence). That is an operator decision, not a defect fix | P7, and any metric that counts closed turns | operator |
| ~~G-13~~ **CLOSED** (2026-11-29, operator ruling) | **Hybrid production-dark was real and measured, not inferred**: `platform.turn_verdict` held 51 real verdicts with `count(decided_by) = 0` and `count(pre_execution) = 0` — the M2.2/M2.3 mechanisms had never graded a single real turn, because both construction sites called `new VerdictService(store)`. **Switched on**: `server.ts` now builds ONE `EvidenceIngestService`, injects `EvidenceCollectorService` through `hybridOptions()`, and passes the same `VerdictService` to `ReceiptService`/`RequestService`. `onHybridError` is wired so a collector failure is logged rather than swallowed. Measured consequence, not assumed — `hybridize()` ignores `enforcement` and `compute()` stores `level: hybrid.level`, so a claim-level `allow` the primitives cannot confirm is now stored `partial` (score 100 → 75). Two HTTP-contract tests asserted `allow` and were updated to `partial` with the reason in place — that red was the behaviour change proving itself | — | — | **fixed** |
| G-35 | **The pre-execution gate has NO activation path.** `entrypoint.ts:527` runs `evaluateJudgment()` only when `options.judgment` is set, and nothing sets it: there is no UI control (grep of `eso/ui/apps/control-plane/src` for judgment/enforcement returns nothing), no config key (`host-runtime/src/config-client.ts` has none; FinESO's `.harness/*.json` has none), no plain `--judgment` flag (the CLI has only `--judgment-requirements`, `--judgment-answers`, `--judgment-enforcement`), and FinESO's `eso-mode-router.mjs` passes eight flags, none of them judgment-related. So `sufficiency.evaluated` is 0 on all five consumers NOT because the deployed host is an old build — nothing that ships can turn it on. My earlier framing ("production-dark, just deploy") was wrong: this is an unwired feature, and building it is work, not a switch | needs the three inputs (requirements, answers, enforcement) to have a producer per turn | P4 pre-execution end-to-end; M2.3 has no live path | unassigned |
| G-36 | **`turn.no_evidence` is invisible to the UI.** The G-34 closure event was added without updating the event lists the control-plane UI renders: `observation-panel.component.ts:31`, `settings-tail.base.ts:406` and `settings-core.base.ts:411` still know only `turn.completed`. So the 129 FinESO turns that now close correctly (136 prompt − 7 completed) remain invisible to a human reading the UI, even though they are recorded. Found by re-checking a third-party report that claimed the opposite (that the control plane depends on `turn.completed` — it does not; `grep` of `eso/control-plane/src/modules/` returns nothing) | one-line list update per surface, but it changes what the UI shows | P7 visibility; the human-facing half of "did the turn finish?" | unassigned |
| ~~G-37~~ **FIXED** (2026-11-29) | **`server.ts:211` passed `undefined` as `RequestService`'s verdict** (my ESO-645 regression; `git show 9da747e` shows only the `ReceiptService` line was changed — the edit was lost when the file was reset after a failed assertion and re-applied incompletely). **Tác hại thực tế: không có, và đây là điểm phải nói rõ thay vì thổi phồng** — `requests.sealed()` (`request.service.ts:1365-1366`) gọi `this.receipt.issue()` TRƯỚC `this.verdict.ensureVerdict()`, mà `receipt.service.ts:211` cũng tạo verdict; nên verdict luôn được sinh qua đường RECEIPTS (có collector) và dòng `:211` chỉ đọc lại row đã lưu. Nó là **bom hẹn giờ**, không phải lỗi đang hoạt động: bất kỳ ai gọi `requests.getVerdict()` trực tiếp, hoặc đảo thứ tự trong `sealed()`, sẽ nhận một verdict KHÔNG có collector. Đã sửa thành `verdictService` và mutation-verified ở đường `requests`. Bài học: hai đường cùng trả lời một câu hỏi phải dùng CÙNG một instance — và một assertion chỉ trên một đường không chứng minh được đường kia | — | — | **fixed** |
| G-38 | **`SKIP_DIRS` assumes every consumer keeps its agent sources in `agents/` and treats `.cursor/`, `.agents/`, `.claude/` as generated.** That is true for this repo (18 + 29 generated files) and for FinESO (60 files under `agents/`), and excluding the generated trees is necessary — scanning them double-counts every doc and makes `ORPHAN_HUMAN_DOC` fire on the copies themselves. But a consumer that keeps agent sources ONLY under `.agents/agents/` would have them invisible to P8 while the gate reported healthy. The assumption is undocumented and unchecked | needs an explicit check: manifest declares where agent sources live, or the gate reports which dirs it skipped | P8 correctness on consumers with a different layout | unassigned |
