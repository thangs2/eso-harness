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
