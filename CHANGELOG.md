# Changelog

## 0.4.0

- Loads on DSH 0.4 while keeping DSH 0.2.2-rc.3 through 0.3.x working:
  `engines.dsh` is now `>=0.2.2-rc.3 <0.5.0-0`. DSH 0.4 removed
  `agent/request-error` and reports every finished attempt through
  `agent/request-finish`; context-overflow recovery listens to
  `agent/request-finish` there and keeps its `agent/request-error` listener
  for 0.2.2-0.3.x. For context overflow it retries only a
  `CONTEXT_WINDOW_EXCEEDED` failure (an `error` or `aborted` finish kind
  carrying that code), never a plain abort or any other finish. An overflow
  retry requires durable surface progress within the one-per-agent budget
  and is dropped when the turn is cancelled while compaction runs.
- DSH 0.4 recovery parity for replies cut at a lowered output cap: when the
  LLM runtime lowers a request's output cap to fit the context window and
  the reply stops at that cap, `agent/request-finish` reports a `max-tokens`
  finish carrying `maxTokens`. Hippocampus now resends such a reply once
  when the engine has a range to fold (or pending compartments to commit),
  running the overflow compaction in the retry's `beforeResend` so the
  discarded attempt stays ahead of the compaction in the log. Like the
  stock backend, the resend happens whether or not that compaction
  succeeds; nothing is retried when the cap was the one the request asked
  for, when nothing is compactable, or once the budget is spent. Lowered-cap
  recovery and context-overflow recovery share the same one-per-agent
  budget, and the other `agent/request-finish` outcomes pass to `next()`.

## 0.3.0

- Loads on DSH 0.3: `engines.dsh` is now `>=0.2.2-rc.3 <0.4.0-0`. The
  context panel reads live token projections through `getProjections`
  where the host has it (0.3 keeps `snapshot` only as a deprecated
  forwarder) and through `snapshot` on 0.2. The host-contract tests build
  their Session from the Session Store and array-backed data, since
  `Session.create` is gone from the host packages.
- `ctx_reduce`: the agent can mark tool outputs it no longer needs, by tool
  name and an argument fragment or by seq. Marks only queue; the outputs
  become placeholders on the next pass that rewrites the prefix anyway, so a
  call never costs a cache bust of its own. Compartment engine only.
- Tiered pressure reclaim: at the force band, at 95% and on overflow, tool
  output that is still current is reclaimed by tool kind (shell and web
  first, file reads, plans and sub-agent reports last), oldest first; the
  newest round's results always stay.
- The historian also returns durable project facts, stored as
  `source_type = historian` memories at importance 40. A fact that matches
  any stored row only counts as seen, so archived memories stay archived.
  `HIPPOCAMPUS_HISTORIAN_FACTS=off` turns it off.
- The Web API works on DSH 0.2.3, where the login and Host/Origin checks
  moved into the web server's route admission (the routes answered 500
  there before). DSH 0.2.2 keeps the in-handler checks.
- The dreamer's curate task rotates through the five categories. The
  schedule update after every run reset the rotation, so curate only ever
  handled PROJECT_RULES; the position now comes from the last run record
  that names its category and survives restarts. A failed run moves on
  too, so a category that keeps failing cannot hold the rotation.
- curate sends a category in batches of similar memories (at most 40 rows
  / 12 000 characters) instead of the whole category in one request. A few
  hundred memories made a reasoning model use its whole output cap on
  thinking and return no text, so curate failed on every run for large
  pools. A batch cut off at the cap is split in half once; a failed batch
  is skipped (the panel shows how many and why), two failures in a row end
  the run, and each turn of a category starts at a different batch.
- A dreamer run keeps its lease for as long as it runs, and an overlapping
  tick does nothing, so a long curate run cannot start a second one on the
  same memories.
- The default `HIPPOCAMPUS_DREAMER_MAX_TOKENS` is 16000 (was 4000), and a
  dreamer reply cut off at the token cap is reported as truncated instead
  of "produced no text".
- A dreamer task that keeps failing stops after 3 attempts per daily slot.
  Before, once the last success was a day old, every 15-minute tick
  retried it.

## 0.2.0

First public release.

- Ships as a DSH bundle: `dsh plugin --profile web add github:Edison-A-N/dsh-hippocampus`
  installs it in one step. The bundle patch disables the host-level
  `compaction-basic` row and inserts the `hippocampus` row.
- `ctx_memory` get/update/archive only reach memories of the current
  project; ids from another project read as not found.
- The baseline and search-hint text injected into sessions is in English,
  and tags inside memory text are escaped so a memory cannot close the
  `<project-memory>` block.
- Full-text search indexes Japanese and Korean like Chinese (bigrams) and
  keeps accented and non-Latin words whole. Existing stores rebuild their
  full-text index once on open.
- The store directory is `0700` and the database files `0600`.
- The Web API routes check Host/Origin before the login cookie, the write
  routes require a JSON body, and unexpected errors answer a generic 500.
- `ctx_search` reports `sessionSearch: "disabled"` or `"unavailable"` when
  the session-history lane is off.
