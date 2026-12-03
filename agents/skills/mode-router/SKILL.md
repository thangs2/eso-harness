---
name: mode-router
description: Routes a prompt that begins with mode=A or mode=B to the configured host executor. Use when the user writes "mode=A ..." or "mode=B ..." — this is host placement, not SLP.
---

# mode-router — prompt-controlled Mode A/B

When the user prompt **begins with** `mode=A` or `mode=B`:

1. Do **not** perform the task yourself and do **not** start SLP unless the prompt also contains `slp g`.
2. Run this exact command from the consumer root, passing the original prompt:

```bash
node .harness/hooks/eso-mode-router.mjs --prompt "<the full original prompt>"
```

3. Read the JSON result:
   - `ok: true` → report the plan/report. Do not re-run the task.
   - `ok: false` → show `error` and stop. Do not fall back to local chat or SLP.
4. `mode=A` runs one worker on this host; `mode=B` dispatches one worker to the remote host from `worker-placement`.
   A target behind NAT is reached through the ESO mailbox (`ESO_VIA_MAILBOX=1` with `ESO_HOST_TOKEN`);
   when `ESO_REMOTE_URL` is absent and a host token is present, the router switches to the mailbox itself.
5. Never add `to=` to the prompt; target comes from config.
6. If the script is missing, say so; do not invent a mode.

## SLP + mode (`P5`)

`mode=B impl <KEY> slp g <task>` is supported: the router dispatches the SLP request to the remote
host and the pack runs there. Two refusals stay in force:

- `mode=A` + SLP — rejected. Locally the SLP skill runs the pack itself; routing it would duplicate.
- `swarm` + `mode=B` — always rejected. Native `swarm` keeps its subagents on one host (`D-131` §2.1).

So `mode=B impl <KEY> slp g swarm` is an error, not a cross-host swarm. Drop `swarm` to run SLP
cross-host, or drop `mode=B` to run a swarm locally.
