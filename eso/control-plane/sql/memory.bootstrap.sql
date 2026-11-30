-- ESO native memory + transfer — non-destructive bootstrap for one consumer schema.
-- Closes G-74: these three tables used to live only in a Node `Map`, so every restart lost them.
-- Caller sets search_path to the consumer schema (`c_<consumerId>`). Never drops the schema.

-- F-12 / REQ-20 — an agent writes working memory freely; only a human signature makes a fact
-- *durable committed knowledge* (AC-20-2). Four independent columns keep those two questions apart
-- (operator ruling 2026-11-30):
--
--   status     'proposed' | 'approved' | 'rejected'   — the SIGNATURE. Mirrors `ApprovalStamp` and
--                                                        the unmodified `applyDecision`, which
--                                                        requires `proposed` before a decision.
--   lifecycle  'active'   | 'retired'                 — whether the fact is in play at all.
--   authority  'agent'    | 'human'                   — who signed it.
--   gated      boolean                                — this kind needs a signature before it counts
--                                                        (`decision`, `workflow`). Ungated kinds are
--                                                        `active` from creation; gated kinds are
--                                                        `retired` until a human approves.
--
-- E-1 (sdlc/05.requirements/03.eso-memory.md §2/§4) — a fact must keep every dimension agentmemory
-- keeps: typed · versioned · anchored to files · anchored to sessions · strength.
CREATE TABLE IF NOT EXISTS memory_fact (
  fact_id       text PRIMARY KEY,
  consumer_id   text NOT NULL,
  fact_key      text,
  fact_text     text NOT NULL,
  source        text NOT NULL,
  scope         text,
  status        text NOT NULL CHECK (status IN ('proposed','approved','rejected')),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL,
  approved_by   text,
  approved_at   timestamptz,
  rejected_by   text,
  rejected_at   timestamptz,
  reject_reason text
);

-- E-1 + the four ruling columns. Added with ALTER so a schema created before this change (e.g.
-- `c_fineso` on an older control plane) picks them up on the next start; `IF NOT EXISTS` keeps it
-- idempotent. Defaults describe a row written by the previous code: it was a `proposed` fact, never
-- signed, and (because `read` only ever returned approved rows) it was not in play.
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS memory_type text NOT NULL DEFAULT 'fact';
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS title text;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS is_latest boolean NOT NULL DEFAULT true;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS concepts jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS files jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS session_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS strength double precision NOT NULL DEFAULT 1.0;
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS lifecycle text NOT NULL DEFAULT 'retired';
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS authority text NOT NULL DEFAULT 'agent';
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS gated boolean NOT NULL DEFAULT false;

-- Replay guard (an offline host resends a buffered fact with the same key).
-- Partial unique index: rows written before this column existed (NULL key) must not collide with
-- each other, so only non-null keys participate.
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS memory_fact_idempotency
  ON memory_fact (consumer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- CHECK constraints. Written without a `DO $$` block on purpose: the bootstrap is split on `;` at
-- end-of-line, so a dollar-quoted body would be torn apart. A column constraint would instead be
-- re-evaluated on every start against rows written by an older default, so each one is added from
-- `pg_constraint` first and the `ALTER` is a no-op once it exists.
ALTER TABLE memory_fact DROP CONSTRAINT IF EXISTS memory_fact_memory_type_check;
ALTER TABLE memory_fact ADD CONSTRAINT memory_fact_memory_type_check
  CHECK (memory_type IN ('fact','decision','preference','pattern','bug','workflow'));
ALTER TABLE memory_fact DROP CONSTRAINT IF EXISTS memory_fact_lifecycle_check;
ALTER TABLE memory_fact ADD CONSTRAINT memory_fact_lifecycle_check
  CHECK (lifecycle IN ('active','retired'));
ALTER TABLE memory_fact DROP CONSTRAINT IF EXISTS memory_fact_authority_check;
ALTER TABLE memory_fact ADD CONSTRAINT memory_fact_authority_check
  CHECK (authority IN ('agent','human'));
-- float4 would return 0.6 as 0.6000000238418579; strength is a weight, not a bulk column.
ALTER TABLE memory_fact ALTER COLUMN strength TYPE double precision;
ALTER TABLE memory_fact DROP CONSTRAINT IF EXISTS memory_fact_strength_check;
ALTER TABLE memory_fact ADD CONSTRAINT memory_fact_strength_check
  CHECK (strength >= 0 AND strength <= 1);

-- `list` filters by consumer + status/scope; `read` filters by lifecycle + is_latest.
-- Ordering is (created_at, fact_id) — the total order both stores must agree on (the G-30 lesson).
CREATE INDEX IF NOT EXISTS memory_fact_list ON memory_fact (consumer_id, created_at, fact_id);
CREATE INDEX IF NOT EXISTS memory_fact_live ON memory_fact (consumer_id, lifecycle, is_latest);

-- F-16 / REQ-24 — an agent proposes, a human approves, and only the approval writes the destination KB.
CREATE TABLE IF NOT EXISTS transfer_proposal (
  proposal_id   text PRIMARY KEY,
  consumer_id   text NOT NULL,
  from_kb       text NOT NULL,
  to_kb         text NOT NULL,
  kind          text NOT NULL,
  content       text NOT NULL,
  source        text,
  status        text NOT NULL CHECK (status IN ('proposed','approved','rejected')),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL,
  approved_by   text,
  approved_at   timestamptz,
  rejected_by   text,
  rejected_at   timestamptz,
  reject_reason text,
  entry_id      text
);

CREATE INDEX IF NOT EXISTS transfer_proposal_list ON transfer_proposal (consumer_id, created_at, proposal_id);

-- Destination knowledge base. `transfer_id` is the proposal it came from, kept for audit.
CREATE TABLE IF NOT EXISTS knowledge_entry (
  entry_id    text PRIMARY KEY,
  consumer_id text NOT NULL,
  from_kb     text NOT NULL,
  to_kb       text NOT NULL,
  kind        text NOT NULL,
  content     text NOT NULL,
  source      text NOT NULL,
  transfer_id text NOT NULL,
  approved_by text,
  approved_at timestamptz
);

CREATE INDEX IF NOT EXISTS knowledge_entry_list ON knowledge_entry (consumer_id, to_kb, entry_id);
