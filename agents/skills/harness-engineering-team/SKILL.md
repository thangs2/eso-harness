---
name: harness-engineering-team
description: Runs one eso-harness ticket through SLP — scout, plan, disjoint slices, build peers, verify, audit rubric (>=85, 0 CRITICAL), QC. Use when a request touches more than one layer of agent config (agents/rules, skills, subagents, hooks, mcp) or more than one script. Lead-facing procedure; the law is core.slp.mdc.
---

# harness-engineering-team

**You are Lead.** This skill is the **order**; the **law** is `agents/rules/core.slp.mdc`. On a host that does not load rules
(DSH), §1–§4 below are the minimum required behavior.

Operator shorthand: `impl <KEY> slp g` — implement the ticket through SLP with the guardrails in `core.slp.mdc` §4.1
(scope · status · contract · evidence).

Execution shape (optional): add `swarm` or `swarm=build|qc` — see §5.1. Default is isolated subagents.

Workers: `agents/subagents/*-runtime.md` (**7**) — each host receives the generated copy under `<tree>/agents/`. Blackboard DAG:
workers speak only to the Lead (Antigravity: `invoke_subagent`).

## 0. When to use

A task needs >1 file or >1 agent-config layer (`agents/rules` · `skills` · `subagents` · `hooks` · `mcp`), or edits
`scripts/`. **Do not** use this for a question, typo, or one-line edit (but still run verify + audit).

## 1. Four layers

**S** = human (approve plan · handle escalation · sign `Done`) · **L** = you · **P** = `scout` `plan` `build` `fixbug` · **A** =
`verify` `audit` `qc`. S is **never** an agent; gates **do not** edit `agents/` · `scripts/` · `tools/`.

## 2. Prompt contract — always four parts

`INV ids` · `AC rows in scope` · `allowed_files` · `verify command`. If missing, the worker asks again; it **does not guess**.

## 3. Returns — one typed JSON per worker

| Worker | Returns |
|---|---|
| `scout` | `domains[]` `inv[]` `touched_files[]` `open_gaps[]` `risks[]` (≤300 words) |
| `plan` | `slices[]`: `id` `role` `ac[]` `inv[]` `allowed_files[]` `depends_on[]` `verify` |
| `build` | `status` `DONE\|BLOCKED_SCOPE` · `files_changed[]` `tests_added[]` |
| `verify` | `status` PASS/FAIL · `commands_run[]` · `failure_log` |
| `audit` | `verdict` · `score` · `critical[]` · `findings[{file,line,rule,fix}]` · `ac_coverage{}` |
| `qc` | `status` · `failed_gates[]` · `scenarios_run[]` · `residual_open[]` |

Typed JSON is the point: you can assemble results without reading prose, and `findings[].file:line` gives `fixbug` work
without asking again.

## 4. Hard rules

1. Slice `allowed_files` are **disjoint** — overlap = invalid plan; split again.
2. Any write outside the slice ⇒ `BLOCKED_SCOPE`; stop.
3. Zero-crawl: a peer receives the pack in the prompt and does not read `sdlc/01…09`.
4. Same root error **3** times ⇒ stop, list `OPEN`, escalate **to the human**.
5. No `Done`, no commit/push/PR unless S asks.
6. If codegraph/docgraph is missing, say so and fall back; **never** claim success.
7. `.cursor/**`, `.agents/**`, `AGENTS.local.md` are **generated artifacts** — no worker writes them; the Lead runs the generator.
8. Guardrails from `core.slp.mdc` §4.1 apply: scope · status · contract · evidence.
9. **A gate observes, it does not disturb** (`core.slp.mdc` §4 rule 10) — `verify`/`audit`/`qc` never run
   `git checkout`/`stash`/`reset`/`restore`/`clean` against the tree they grade, and never run DDL/DML against a
   shared database. Base versions come from `git show <sha>:<path>` into `/tmp/slp/<worker>/`; DB checks use a
   throwaway database, not a shared schema (a pinned `search_path` is not isolation when the driver pools connections).
   Put this line in **every** gate prompt — three incidents on 2026-11-28 came from prompts that omitted it (§4.2).

## 5. Gate order — numbered, no skipping

1. **Classify** — `agent-config` (`agents/*`, `scripts/*`) · `law/spec` (`sdlc/`) · `ticket`. Mixed prompt ⇒ **ask or
   REWORK**; never guess AC.
2. **Pack** — ticket + `sdlc/01.agent-manifests/` + AC + **one** verify command. Incomplete ⇒ spawn `scout` **first**; without a
   pack, **do not** spawn `build`.
3. **Session** — `AGENTS.md` Read; MCP/brain per `core.harness-tooling.mdc`. Missing tool ⇒ state it; do not assume.
4. **Plan** — spawn `plan`. **S-GATE 1** when >1 layer or ambiguous scope: show the slice table to S for approval.
5. **Build × N** — one `build` per slice; parallel when `depends_on` is empty.
6. **Regenerate** — **Lead** runs `node scripts/build-host-trees.mjs` (workers must not write trees).
7. **Verify** — spawn `verify` with the **exact** Task commands: `node scripts/build-host-trees.mjs --check` and
   `node scripts/check-dual-harness.mjs`. FAIL ⇒ step 8.
8. **Audit** — spawn `audit` on the diff. `AUDIT_FAIL` ⇒ `fixbug` ↺ step 6. **3** rounds ⇒ **S-GATE 2**.
9. **Human In Review** — Lead writes comment + label + rollup. **No** `Done`: that is S's signature.
10. **QC** — when the operator asks: spawn `qc` (scenario results in response; temporary log `/tmp/slp/qc/`). **S-GATE 3**: S signs `Done`.

## 5.1 Execution shape — subagent (default) vs swarm

| Shape | Prompt | When | Constraint |
|---|---|---|---|
| `subagent` | `impl <KEY> slp g` | default; any host | isolated children, results returned per worker |
| `swarm` | `impl <KEY> slp g swarm` | AGY only; long parallel build/qc fan-out | persistent workers, shared board |
| `swarm=build` / `swarm=qc` | `impl <KEY> slp g swarm=qc` | only that phase fans out | other phases stay subagents |

Rules for swarm:

1. **AGY only.** On another host the router blocks the prompt; do not silently fall back.
2. **One shape per run.** Never mix swarm and subagent in the same turn.
3. **Lead owns the board.** Workers post to the Lead (`post_message` → `read_board`); no worker-to-worker authority.
4. **Close before answering.** Lead MUST `swarm_wait` until every swarm worker finishes; a worker alive after the answer is
   an unclosed run.
5. **No Mode B.** `mode=B … slp g swarm` is rejected: persistent workers cross the trace boundary.
6. **Evidence.** Observations must carry `executionShape` (`swarm` | `subagent`) so the trace shows how SLP ran.

## 6. `audit` rubric (summary — details in rule §6)

`30` deterministic green (both gate scripts green **in this session**) · `30` invariants (no **second source of truth**: edit only
`agents/`, not provider trees; `D-108` rules 1–7) · `25` AC complete + no invented contract · `15` boundary discipline. **CRITICAL**
(INV violation · second source of truth · invented contract · fake green) ⇒ FAIL regardless of score.

## 7. Slice selection (default, by config layer)

`rules` (`agents/rules/`) → `skills` (`agents/skills/`) → `subagents` (`agents/subagents/`) → `hooks` (`agents/hooks/`) →
`scripts` (`scripts/*.mjs`) · `law/sdlc` (**Lead/human**, not a peer).

Read-only slices (`scout`/`verify`/`audit`) use the same axis but hold no write scope.

## 8. End-of-turn evidence

`class` · pack read · codegraph/docgraph status · verify commands + log · `audit` score/verdict · slice + files written ·
`memory_save` if a decision was made. Missing evidence ⇒ **do not** say "done".

## 9. One turn, briefly

```text
Lead: pack ESO-… → plan → S1(agents/rules) ∥ S2(agents/skills) → regenerate → verify(PASS) → audit(91, 0 CRITICAL) → HIR
      if audit fails: fixbug(findings) → regenerate → verify ↺ (loop 2/3)
```

## Jira — ticket standard & rollup

Tickets come from **packet + AC**. Hierarchy: `Epic → (Story|Task|Bug) → Subtask`. Use **Story** only when it maps 1:1 to
`US-nn` with user-visible AC; technical work packages/enablers = **Task**; do not create a Story and a Task for the same work.
Every ticket needs four relations: `subtask` · `relates` · `blocks` · `is blocked by` (root exception needs `why`).
Points: **Fibonacci 1/2/3/5/8/13 on Subtasks only**; parent = Σ subtasks, Epic = Σ tasks; `jira-points-rollup.mjs` checks.
Status rollup: run `jira-rollup.mjs` after **every** child transition; the agent never signs `Done`.
**Language:** all Jira content (summary/description/comment/label/attachment) = **English**; non-Jira docs may be Vietnamese.
Details: rule `delivery.jira-agent-execution`.
