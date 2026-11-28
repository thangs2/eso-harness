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
