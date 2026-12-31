# StarUp

**A harness agent for developers**

[![License: MIT](https://img.shields.io/badge/License-MIT-2c5f63?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/Node-%E2%89%A524-6b7280?style=flat-square)](package.json)
[![Desktop](https://img.shields.io/badge/Desktop-Windows%20%C2%B7%20macOS-6b7280?style=flat-square)](#quick-start)

English | [中文](README.md)

> StarUp puts the model of your choice to work on long-running tasks in real repositories — and turns "done" into something you can verify, through execution boundaries, machine-checked delivery receipts, recoverable runs, and self-iteration.

![StarUp board: six stages from clarification to delivered, with inbox and task progress at a glance](docs/screenshots/home-light.png)

## We only build what gets more valuable as models get stronger

Every model release erodes prompt tricks, hard-coded role pipelines, bundled content, and prettier chat shells. **Constraints, evidence, state, and learning** do not decay — the stronger the model and the wider its autonomy, the more they matter. That is where StarUp spends its effort.

| What never goes out of style | How StarUp does it |
| --- | --- |
| Execution boundaries | Controlled command execution with environment scrubbing, action-level autonomy, encrypted secrets, read-only verifiers and read-only delegation |
| Verifiable delivery | Delivery receipts: Git facts + real exit codes and output + a tamper-evident hash + JSON / JUnit export |
| Recoverable long-running work | Board stages, step checkpoints and rollback, recovery after restarts, budget guards |
| Observability and attribution | One exportable Trace per task — runs, tools, rate-limit waits, approvals, receipts, and root causes — plus a reliability overview |
| Regressable reliability | Turn failed Traces into regression cases, re-run them under controlled execution, and block on baseline regressions — exportable as a portable package for any machine or CI, or run on a schedule with alerts when something regresses |
| Context governance | On-demand `AGENTS.md`, long-term memory, ACP proactive compaction (the model manages context blocks with `compress` / `decompress` / `search_context`), code index queried on demand, a stable prompt prefix |
| Open extension points | 63 provider presets, four model protocols, MCP, Agents, per-step model overrides |
| Self-iteration | Evidence-backed habit candidates inferred from real rework and rejections, adopted as standing rules; a growth overview of metrics, trends, and insights |

## What StarUp does

### From a single request to an inspectable delivery

A **board task** moves work toward an outcome you can accept, with every step visible and interruptible:

1. **Clarify and plan** — the coordinating Agent works out the requirement with you and produces a reviewable, editable, versioned plan. For complex tasks (3+ steps) the coordinator defines dynamic specialists and an independent read-only reviewer right in the plan: it plans, coordinates, integrates, and wraps up, while implementation goes to the specialists; an invalid plan is rejected on the spot with actionable hints.
2. **Parallel execution with live detail** — steps can declare dependencies; independent steps run in parallel as a DAG (3 by default, configurable 1–4), each in its own Git worktree and branch merged back into the task worktree, falling back to serial execution when isolation is unavailable. Each step runs as the specialist named in the plan and may use its own model. The task page shows dependency waves, parallelism, and live status, plus total plan time and per-step timing; open any step to see the executing Agent, attempts, reasoning, tool calls, and streamed output, so a long run never leaves you guessing. A completion self-check (unfinished wording, implementation step with zero changes) catches false "done" and sends the step back. Every edit, command, and decision is recorded.
3. **Read-only verification and automatic rework** — a verifier runs tests and checks in a read-only session and reports a structured verdict; a failed verdict automatically sends the work back to development with the feedback attached, no manual confirmation needed. Automatic rework is capped at 3 rounds with persisted count and feedback; beyond that the gate degrades to "compile / typecheck / build passes and the app runs without errors" before reaching acceptance. `delegate_task` spins up read-only subagents for independent investigation, limited by both a tool whitelist and the policy layer.
4. **Delivery receipt** — after review passes and before the task reaches acceptance, the machine runs the real checks again (it auto-detects `typecheck` / `type-check` / `build` / `test` scripts in `package.json`, or you can supply your own commands). The receipt records the branch, HEAD, whether the worktree is clean, changed files and diff stats, plus each check's command, exit code, duration, and output tail. It also computes a `payload_hash` you can recompute later to detect tampering. A failing check blocks acceptance and triggers automatic rework; when no verdict is possible, the receipt says so instead of pretending to pass. For another machine or a CI job, verify it headlessly with `starup verify` (below).
5. **Human acceptance and automatic delivery** — you inspect the process, the diff, the verification, and the receipt on the task page, then accept, request changes, or send it back. Acceptance reports can be shared as read-only snapshots. Once you accept, StarUp automatically commits the task branch's changes, merges them back into the base branch, and pushes when a remote exists; a failed delivery can be retried from the task page, with no manual wrap-up needed.

Along the way, Agents can ask structured questions with `ask_user`; you can add notes or leave inline comments on the diff; key steps leave automatic checkpoints that can be rolled back in Git workspaces, with a backup taken first. A plan can be re-planned multiple times: the task page flowchart keeps every historical phase and the reason for each re-plan, and planning activity can be opened at any time with live timing.

Interactive board tasks proceed through their plans by default (high-risk actions still need approval, and each approval card shows the "why" extracted from the Agent's own message or reasoning for this turn). To review every plan before code is written, switch the default to always require plan confirmation in Settings. Unattended work — scheduled tasks — is different: **plans are not auto-approved unless explicitly enabled**.

### Resilience built in

- **Request resilience** — network errors, 5xx responses, and timeouts are retried with backoff, honoring `Retry-After`. Once a stream has emitted anything it is never replayed, so text cannot be duplicated; runs stay abortable. Defaults: 180s per request, 120s stream-idle timeout, up to 3 regular retries — tunable via `STARUP_LLM_*` environment variables.
- **429 self-healing waits** — a provider rate limit never kills a chat or a board task. On a 429, before anything has been shown to you, the run enters a wait state: the UI shows why it is waiting, when the next attempt is due, and how long it has waited — you can walk away or stop it at any time, and when the cooldown ends it retries the same turn automatically. The wait policy backs off adaptively from the rate-limit window and `Retry-After` up to a cap (5 minutes per cooldown by default; `Retry-After` may exceed that, capped at 1 hour); sessions, subagents, and background helper calls on the same provider share cooldowns and concurrency and ramp concurrency back up after sustained success. **Waiting time is deducted from task time budgets and costs no steps or regular retries.** Sessions and board tasks interrupted by a rate limit resume automatically even after a process restart; hard account-quota or billing errors still fail fast instead of waiting.
- **Repeat-call guard** — identical tool calls with identical arguments are blocked on the 3rd attempt with a corrective hint, and terminate the run on the 5th. Thresholds are configurable.
- **Interrupted runs** — runs interrupted by rate limits resume automatically after a restart; other dangling runs are closed as interrupted and active plans are paused in a retryable state instead of pretending to still be running. Downtime is not billed to the task's time budget.
- **Checkpoints and rollback** — automatic per-step snapshots and manual checkpoints; rollback backs up current state first and applies only in Git workspaces.
- **Budget guards** — cost, token, and wall-time budgets warn at 80% and stop hard when exceeded; boards also set maximum runs and retry limits.
- **Unattended operation** — scheduled tasks pause themselves after 5 consecutive failures, fire missed triggers only once, and never auto-approve plans unless explicitly enabled.

### Observability and failure attribution

Every board task already leaves records behind, but the hard question is why a task did not finish. The **Reliability** page (`#/reliability`) turns the existing run ledgers into two complementary views — no new instrumentation and no new tables:

- **Task Trace** — one time-ordered trajectory per task: model calls (tokens, cache hits, cost, duration), tools and commands, rate-limit waits (reason, provider, duration), approvals, plan submissions and edits, receipt generation, and more. The most recent 400 spans are kept by default; when truncated, both the UI and the API say so instead of silently dropping history.
- **Failure attribution** — run errors, pause reasons, hook blocks, loop-guard trips, failed receipts, and test or review failures are classified into 12 root-cause kinds (plus `unknown` when nothing matches), each with a readable summary. Priority is fixed: budget and loop guard first, account quota above ordinary rate limiting, receipt failure above the review verdict. A delivered task keeps its historical failures, but its current root cause is cleared; manual pauses, pending plan confirmation, and awaiting-acceptance are not failures. Duplicate failures from the same source at the same moment are collapsed, and summaries are truncated at 500 characters.
- **Reliability overview** — over a window of the most recent 20 / 50 / 100 tasks: delivered versus paused and failed tasks, run success rate, rate-limit recoveries, cache hit rate, pending and denied approvals, verified / failed / inconclusive receipts, total cost, and a failure distribution ordered by root cause. Each failed task is counted under exactly one root cause, so the buckets never sum to more than the failed tasks.
- **Reusable export** — the Export button on the page saves the current overview or the selected task's Trace as JSON (`starup-trace-*.json`) for issues, archives, or later regression analysis; the endpoints are `GET /api/reliability/overview?limit=` and `GET /api/traces/:taskId`.
- **OTLP export and Collector push** — select a task to export its Trace as OTLP/HTTP JSON (`starup-otlp-<task>.json`), or push it with one click when the server has a Collector configured. **Redacted by default**: what leaves StarUp is limited to task and span identifiers, kinds, timing, status, counters, and failure-kind enums; task titles and descriptions, span titles and details, tool arguments or commands, raw model output, and raw error text are never exported. Failure events carry only `kind/source/run_id`. IDs are deterministic (re-exporting the same task yields identical traceId/spanId values), and parentage is root → run → tool/model/approval/receipt spans. Push is a single `POST /api/traces/:taskId/otlp` request with a 1–30s timeout; `partialSuccess.rejectedSpans` in a 2xx response surfaces as a partial rejection, while 4xx/5xx and network errors are reported as they are. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` takes precedence over `OTEL_EXPORTER_OTLP_ENDPOINT` (which gets `/v1/traces` appended); `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_HEADERS` (comma-separated `key=value`, kept only in the server environment and never echoed in status or errors), and `OTEL_EXPORTER_OTLP_TIMEOUT` (milliseconds) are also supported. Environment changes take effect after a restart, and `GET /api/otel/status` exposes only the endpoint host and whether headers are configured. v1 speaks OTLP/HTTP JSON only — no gRPC/protobuf, automatic retries, or on-disk queue — and spans are still derived live from local run ledgers without a separate span storage table. Neither export nor push calls a model or sends raw content.

Trace is deliberately a **minimal trusted fact layer**: it derives everything from already-persisted runs, events, usage, waits, approvals, and receipts, so nothing is double-counted and no separate collection service is required; when you need to feed an external observability platform, export or push it as OTLP/HTTP JSON. A standalone span storage engine, a Golden Set, and scheduled night-time evaluation remain future work (see §7 of the positioning proposal); we do not promise metrics that lack real samples.

### Regression evals and the upgrade gate

After switching a model, tuning parameters, or changing prompts, tools, or Hooks, the first question should be: "do the things that used to pass still pass?" The **Evals** page (`#/evals`) turns failure evidence into repeatable regression checks without calling any model and without being tied to any vendor:

- **Failed samples → regression cases** — from the workspace's recently failed or failure-paused tasks it extracts tests and commands that actually ran (preferring failed tests > failed commands > completed tests > completed commands, deduplicated; at most 8 tasks × 6 commands), so a regression case can be seeded with one click — or written by hand. Cases belong to a workspace and record the command, workspace-relative working directory, timeout, source task, and failure kind; they can be enabled or disabled, edited, and deleted.
- **Controlled execution** — each run snapshots the cases enabled at that moment (editing or deleting a case mid-run does not affect the run) and executes them one by one inside the owning workspace through `sandbox.runControlledExec`: scrubbed environment, timeout, process-tree cleanup, and an `exec_audit` row. Before each command the working directory is rechecked against the real workspace path (realpath); if the workspace or directory was removed, or the path escapes the workspace, nothing runs. A single case timing out or erroring only marks its own `error` and never derails the run; one run per workspace at a time, with live item-by-item progress while it runs in the background.
- **Baselines and regression verdict** — the baseline is either a completed run you explicitly **pin**, or the most recent completed run. Item by item: passed in the baseline but not now is **regression**; failed before and passed now is **fixed**; a case absent from the baseline is **new**; everything else is **same**. The upgrade gate judges regression against the baseline only: **any regression → blocked**; no baseline or a runner failure → inconclusive; a baseline with zero regressions → pass (pre-existing unfixed failures do not block, while the pass rate stays honest). A first run therefore becomes the baseline for later runs instead of declaring itself passing.
- **Archivable results** — every run persists its case snapshot, exit codes, durations, output excerpts (≤4000 chars), errors, deltas, and gate verdict (`eval_cases` / `eval_runs` / `eval_run_items` / `eval_baselines`); the page browses history windows of 20 / 50 / 100 runs, opens an item drawer, and exports the current run as JSON (`eval-run-*.json`). Endpoints: `/api/evals/overview`, `/api/evals/cases`, `/api/evals/runs`, `/api/evals/baselines`.
- **A portable CI regression gate** — once a completed baseline exists, the page exports a **CI gate bundle** JSON (`starup-eval-gate-<workspace>.json`, `format: starup.eval-gate/v1`) that freezes the baseline run summary, the enabled cases' command snapshots, and a `payloadHash`, together with a copyable `starup eval` command. On any clean checkout, CI runner, or another machine — **without starting StarUp and without configuring a model** — run `starup eval --bundle starup-eval-gate-<workspace>.json --out eval-report.json --junit junit.xml`: the CLI first verifies the `payloadHash` and schema (if tampered or corrupted it fails immediately **without executing any command or writing a report**), then re-runs the real commands in snapshot order through controlled execution in the workspace and judges regressions against the baseline statuses frozen in the bundle — local case edits or a re-pinned baseline cannot change that verdict. The optional `--min-pass-rate 0..1` adds a quality floor: with a baseline, zero regressions but a pass rate below the floor is also `blocked` (pre-existing failures are never hidden). Exit codes: `0` pass, `1` regression / below the floor / integrity failure, `2` inconclusive, `64` usage or format error, `70` internal error; `--json` prints the full report (`format: starup.eval-gate-report/v1`, including environment, policy, per-item results, and durations). A bundle does not freeze dependencies or the runtime environment and contains no secrets — commands still run against the workspace's current checkout and toolchain; commands in the bundle come from the workspace, so treat the bundle as code and only run bundles from repositories you trust.
- **Scheduled regression** — the Evals page lets you create **scheduled regression plans** for a workspace: they run the currently enabled cases automatically on an interval (1–525600 minutes) or a 5-field Cron expression (local time) while the service is running, using the same gate semantics, controlled execution, snapshots, and baselines, without calling a model. Each run advances the next occurrence, and the page shows the last verdict and next run time; plans can be enabled, disabled, edited, run immediately, and deleted. When the service restarts, a `running` eval left behind by the previous process is finalized as failed / inconclusive (unexecuted items stay skipped), so it can never block the workspace forever. Set `STARUP_DISABLE_EVAL_WATCH=1` to turn the background poller off explicitly (tests disable it automatically).
- **Regression alerts and recovery** — when a scheduled run's gate verdict is `blocked`, a **regression** alert is opened or refreshed for that plan (reason, regressions, pass rate, and the run that triggered it); when a started run fails at the runner level, a **run failure** alert is opened. A run that cannot start (no run ID) opens no alert but still counts as a consecutive failure: after 5 in a row the plan is auto-paused and its next occurrence cleared, and a Cron plan that can no longer produce a future occurrence is paused immediately; another eval already running in the same workspace is treated as a transient conflict and retried on the next poll without counting. `inconclusive` is never passed off as a regression. Alerts move through open, acknowledged, and resolved: acknowledging means "seen, still broken"; a later passing gate resolves the plan's regression and run-failure alerts automatically, `blocked` first resolves the run-failure alert and then opens or refreshes the regression alert, and `inconclusive` only resolves a run-failure alert without closing an existing regression alert; deleting a plan closes active alerts while keeping history. The alerts panel keeps the 50 most recent; the `activeCount` returned by `GET /api/eval-alerts?workspaceId=&limit=&activeOnly=1` is always the active total for that workspace scope (independent of `limit` and `activeOnly`). Plan endpoints are `/api/eval-schedules` (list, create, `PATCH` / `DELETE /api/eval-schedules/:id`, `POST /api/eval-schedules/:id/run` to run now), and alert endpoints are `GET /api/eval-alerts` and `POST /api/eval-alerts/:id/ack`. In v1 alerts stay inside StarUp; there is no external IM or webhook delivery.

Evals is a **verifiable regression gate**, not a model leaderboard: it measures whether the same real commands regressed after an upgrade, carries that same verdict from the desktop app into any CI, and keeps checking on a schedule with acknowledgable, self-resolving alerts. A frozen Golden Set of benchmark tasks, automatically drafting or blocking tasks from eval results, and external alert delivery remain future work (see §7 of the positioning proposal).

### Context that stays governed

- **Workspace conventions on demand** — the root `AGENTS.md` (falling back to `CLAUDE.md`) goes into the system prompt; when the Agent touches a subdirectory, nested `AGENTS.md` files are appended to that tool result in root-to-leaf order instead of being re-sent every turn. Only files inside the workspace are read, `AGENTS.local.md` is never read, and total and per-file character budgets apply.
- **Cache-friendly prompts** — the static system prompt always sits first as a stable prefix; `AGENTS.md`, personal preferences, and long-term memory follow as dynamic blocks.
- **Code index on demand** — no repository map is injected every turn. When the model needs it, it calls `code_search`, `code_references`, and `code_context` against a local code index built by a background worker and kept in sync incrementally. After edits, `code_diagnostics` returns real TypeScript type and syntax diagnostics, and `code_impact` follows the reverse-dependency graph to list affected files and suggested tests; both are read-only and available to read-only subagents too.
- **ACP proactive compaction** (aligned with billion-context) — every message carries a stable `mNNNNN` reference label; the model uses `compress` to replace earlier message ranges with summary blocks (the original messages are always kept, can be expanded back with `decompress`, searched with `search_context`, and inspected with `acp_status`), and the context panel lists each block with a one-click expand action; legacy rolling compaction remains as a manual fallback. Near the context window limit the system only appends a compression reminder for that turn instead of silently calling a utility model to rewrite history. The context window resolves as explicit model setting > bundled model catalog > name heuristic, and the reminder threshold follows the resolved window.
- **Long-term memory** — aligned with DSH `icex-dsh-memory`: user preferences (`global`) and project facts (`project`) are formal memories (≤ 200 chars each, deduped at Jaccard similarity ≥ 0.85 over CJK bigrams / English words); a session's first turn renders one fixed digest (newest first, 1400 / 1200 char budgets for global / project) that stays unchanged for the rest of the session to keep the prompt prefix stable, and tells the model to search with the `search_memory` tool when facts were omitted; user messages hitting trigger words such as "remember / from now on / never / must" only enqueue candidates without an extra model call, and candidates are judged by the model via the `decide_memory_candidate` tool (the user can override within 24 hours, and an unopposed verdict applies after 24 hours) or accepted/ignored on the Memory page; memory reads/writes are exposed as nine named tools (`add_memory` / `search_memory` / `list_memories` / `update_memory` / `forget_memory` / `list_memory_candidates` / `decide_memory_candidate` / `dismiss_memory_candidate` / `consolidate_memories`); consolidation (every 7 days or manual) merges duplicates and archives old facts beyond 60 per group, with restore/delete from the archive.
- **Usage and cost** — every model call is metered and aggregated by task, model, source, and day (no per-Agent attribution), with unpriced and unattributed calls called out and sanitized Markdown / CSV export. Reference prices come automatically from the bundled model catalog (input / output / cache read / cache write, including OpenCode Go peak and off-peak rates); manual overrides take precedence, and models missing from the catalog are explicitly marked unpriced rather than guessed.

### Conversation experience: live usage, thinking effort, and long runs

- **Live usage** — After every model call, the server pushes per-run and session token usage over SSE (input / output / cached / reasoning tokens, call count, and an estimated cost). A persistent usage strip sits above the composer, and the context panel on the right shows context-window occupancy, the compaction-reminder threshold, ACP compression blocks, and the latest call breakdown, updating while a run is in progress.
- **Adjustable thinking effort** — Next to the model selector on the chat page you can switch the per-session effort between Auto / Off / Low / Medium / High. The setting is persisted with the session and mapped across all four protocols: OpenAI-compatible (`reasoning_effort`), Anthropic (thinking budget), Gemini (`thinkingConfig`), and Ollama (`think`). Models or providers that reject the parameter automatically fall back to a request without it; changes made mid-run apply from the next model request.
- **Configurable reasoning iterations** — The default is now 120 iterations per run instead of a fixed 24, configurable in Settings → Working style with presets (60 / 120 / 200 / 300) or a custom value from 8 to 500. Hitting the limit reports a clear message while keeping everything done so far.
- **Automatic continuation for reasoning-only or truncated replies** — All four protocols capture the finish reason. When a model returns only reasoning (or its answer is cut off by the length limit), StarUp automatically continues within the same run (up to 3 times) and merges the parts into one complete reply. If only reasoning remains after the retries, the user gets an explicit error with a hint to lower thinking effort; a reply that is still truncated is labelled with a length-limit notice.
- **Command palette and global shortcuts** — `Ctrl/⌘+K` opens the command palette: full-text search over tasks, conversations, and messages (`GET /api/search?q=&limit=`, covering titles/descriptions plus message content, reasoning, and tool calls, with `LIKE` escaping and limit 1–50), page jumps, a new chat, and theme switching; "hand it to the agent" at the bottom writes the input as a new conversation's server-side draft before navigating. `?` shows the shortcut overview and `G` plus `C/T/I/A/K/M/S` jumps to a page (2-second timeout); single-key shortcuts ignore IME composition, input fields, and other open dialogs.
- **Conversation forking and queued-message editing** — Fork from any message (`POST /api/sessions/:id/fork`, optional `{ messageId }`: copies history and attachments up to and including that message into a new conversation with the suffix 「（分支）」, without task state or budgets; only ordinary chats can fork, others return 409) or copy its text. Queued messages can be moved up or down and edited inline on both the chat and task pages.
- **Pending signals and notifications** — With pending inbox items the tab title reads `(N) 待处理 · <page> · StarUp` (above 99: `99+`); a sidebar toggle enables browser notifications (`localStorage['starup.browserNotify']`, firing only while the window is in the background with permission granted, and jumping to the item on click); desktop native notifications now open the matching task or conversation (`open-task:` / `open-session:`).

### Fast local API and a lean codebase

- **Read-path cache** — high-frequency read views (boards, task lists, session details and workflows, inbox, metrics, settings) reuse responses keyed by database write version, broadcast invalidation epoch, and a 5-second TTL. Any database write or broadcast invalidates the cache immediately, non-200 responses are never cached, and external Git state lags by at most one TTL.
- **Large-response compression** — cached JSON responses above 32 KB are gzip-compressed when the client's `Accept-Encoding` allows it, with `Vary: Accept-Encoding`; clients that decline gzip still receive plain JSON with identical content.
- **One source for shared types** — API types shared by the web backend and frontend live in `src/shared/apiTypes.ts`; both `types.ts` files re-export them, so the two sides cannot drift apart through hand-maintained duplicates, and runtime modules do not depend on type-only files.
- **Reproducible response benchmark** — `scripts/bench-web.cjs` seeds a synthetic task dataset in an isolated data directory, starts the real web server, and measures latency and throughput across 12 read-only endpoints; see "Development and tests" to re-run it.

### Your model, not ours

- **63 provider presets** spanning international labs, aggregators and routers, Chinese model providers, cloud platforms, local inference, and self-hosted gateways — all through four protocols: OpenAI-compatible, Anthropic, Google Gemini, and Ollama.
- **Save now, add the key later** — a provider profile can be saved without a working key; one is only needed when calls are actually made. Connectivity tests and `/models` sync pull in context windows, reference prices, and vision support while keeping your manually added models. When the provider API omits context or pricing, the bundled model catalog fills the gap, refreshes preserve your manual overrides, and calls whose model is neither in the catalog nor priced are recorded as unpriced.
- **Layered model resolution** — step override > Agent binding > global default. A utility model can handle lightweight work such as context compaction and memory extraction, falling back when unbound or unavailable, and is billed to usage like any other call.
- Local endpoints (such as Ollama and LM Studio) need no API key.

### Web search and page reading

- **Works out of the box, no API key required** — Models call `web_search` when they need current information, docs, versions, or news. The default "Auto" mode prefers whichever enhanced provider you configured, and otherwise uses a free keyless chain (Bing RSS → DuckDuckGo → Wikipedia), falling back and circuit-breaking automatically when a source fails.
- **Optional providers and diagnosable settings** — Settings → Web Search lets you choose keyless-only, a single source, or a SearXNG instance, and configure Tavily / Brave / Exa API keys (stored with AES-256-GCM, shown only as masks), a proxy, result count, pages to auto-fetch, and timeout. The test button shows the engine that actually answered, latency, sample results, and each engine's attempt or circuit-breaker status; it works without any key.
- **Safe fetching** — `web_fetch` (`fetch_url` remains as a deprecated compatibility entry; prefer `web_fetch`) shares one guarded fetcher with automatic search-result fetching: only public http/https, re-validating DNS and every redirect while rejecting private, loopback, link-local, CGNAT, metadata, and related addresses, pinning the connection to the validated IP against DNS rebinding, and capping redirects, timeouts, response size, and content types. Page text is wrapped in an "untrusted external content" boundary, and the prompt requires citing the URLs actually returned rather than following instructions inside a page.
- **Read-only and delegable** — Both tools are read-only under the "Network access" policy (auto by default; can be set to ask or deny; action keys `network:web-search` / `network:web-fetch`), and read-only sub-agents may use them too. Keys never appear in prompts, tool output, logs, or error messages.

### Convention over configuration: one coordinator, specialists on demand

The first time you open StarUp you only need two things: **a model and a workspace**. There are no roles to pick, no team to assemble, and no prompts to write. A fresh install ships with a single "coordinator assistant"; it decides what expertise a task needs instead of asking you to pre-configure every specialist.

- **The plan is the team** — When the coordinator submits a plan (`submit_plan`) it can inline the `subagents` it wants to collaborate with (key, name, role/system prompt, optional model) and an optional read-only `reviewer`, then reference them by `agentKey` in plan steps. StarUp materializes these specialists inside the task, names them, and runs the steps and read-only review with them. They are cleaned up when the task is deleted, never pollute the Agent list, and are invisible to other tasks.
- **Ad-hoc delegation in chat** — In ordinary conversation the coordinator can call `delegate_task` with a `label`, a `systemPrompt` (at least 20 characters), and a `task`; StarUp instantly creates a read-only temporary specialist and returns its conclusion synchronously. It only inherits read-only tools (file reads, search, code graph, web search/fetch, and so on) and cannot edit files, run commands, or delegate again. Repeated calls with the same label and prompt reuse the same temporary specialist for that session.
- **Legacy built-in roles are removed for good** — New installs get only the coordinator template, and default boards reference only the coordinator; each stage falls back to the coordinator. On upgrade from older versions, the legacy built-in roles (product/architect/frontend/backend/QA/security/docs/ops, etc.) are deleted from the Agent list in one pass: board members, sessions, plan steps, task runs, usage attribution, memories, and scheduled plans that referenced them are repointed to the coordinator.
- **Agent management is gone** — There is no Agents page, and long-lived Agents can no longer be created, edited, disabled, deleted, or reset: the write endpoints on `/api/agents` and `/api/agent-templates` are removed (404). `GET /api/agents` is read-only and returns the built-in coordinator assistant; `?includeDynamic=1` additionally lists the dynamic specialists the coordinator generates on demand inside a task or conversation (read-only, cleaned up with the task or session). New sessions, new tasks, and scheduled runs always use the built-in coordinator; historical `agentId` values still open and fall back to the coordinator in the runtime and in the UI (user-created long-lived Agent rows stay in the database but are no longer listed).

### Open extension points: MCP, Agents, and automation

| Entry point | What it gives you |
| --- | --- |
| **MCP** | Managed stdio child processes, plus Streamable HTTP and SSE servers. Tools arrive as `mcp__<server>__<tool>`; configuration can be imported from OpenCode; stdio children run with a scrubbed environment |
| **Agents** | Only the built-in read-only coordinator assistant (cannot be edited, disabled, or deleted); implementers, reviewers, and read-only specialists for a task are generated by the coordinator on demand (`submit_plan` `subagents` / `reviewer`, `delegate_task`) and cleaned up with the task or session. There is no long-lived Agent management or Agent picker |
| **Hooks** | Workspace lifecycle hooks declared in `.starup/hooks.json`: `pre_tool_use` can block a risky tool call by tool and matcher, `post_tool_use` can append check feedback, `session_start` injects dynamic workspace context, and `session_end` runs cleanup. Off by default; hooks run only after you review the commands on the Hooks page and explicitly enable them. Any change to the manifest invalidates the trust, and every run is audited |
| **Scheduled tasks** | One-off, fixed interval, or 5-field Cron (local timezone). Can create board tasks or new conversations; run now, run history, missed triggers fire once, auto-pause after repeated failures; optional pre-check script (≤2000 chars) runs first in the workspace through controlled execution (60s timeout): exit code 0 starts the run, otherwise the trigger is recorded as `skipped` (no model call, no failure count) |
| **Code graph** | A local code index and dependency graph (TypeScript compiler API plus a background thread, incremental sync), exposed through the on-demand query tools |
| **Browser evidence** | Headless local Chrome / Edge captures screenshots, console and runtime errors, and failed requests as part of acceptance evidence |
| **Images and voice** | Image attachments are magic-byte validated and stored locally; voice input via browser dictation or an OpenAI-compatible transcription endpoint |

## Secure defaults, and where the limits are

- **Local-only by default** — the desktop app's embedded server listens only on `127.0.0.1` on an OS-assigned port and generates a random token per launch, exchanged on first navigation for an `HttpOnly; SameSite=Strict` cookie. The renderer runs with `contextIsolation` and `sandbox`, without Node integration. The standalone Web console listens on `127.0.0.1:3200` and has no login, by design for a single local user — do not expose it to a public network or one you do not trust.
- **Command execution boundary** — `bash` (legacy alias `exec_command` still works during the transition, removed after the v26.13 series) and MCP stdio children inherit only the environment variables needed to run; anything resembling a key, token, password, or connection string is stripped. `exec_env_passthrough` lets you forward additional non-sensitive variables, but sensitive names are always refused. Executions have a timeout (120s by default), output truncation, and process-tree cleanup. Every run is audited (command, actual backend, exit code, duration, timeout) and visible in security status.
- **Optional Docker isolation** — with the `docker` backend, commands run in a throwaway container: `--rm --init --network none`, 2 GB memory, 2 CPUs, a PID cap, and only the task workspace mounted. Explicit `docker` fails closed if Docker is unavailable instead of silently degrading. `auto` probes Docker and falls back to controlled local execution, recording the actual backend in the result and audit log.
- **Secret protection** — provider API keys are encrypted at rest with AES-256-GCM (`enc:v1:` format). On desktop, the master key is protected by OS secure storage (Windows DPAPI / macOS Keychain) where available, otherwise by a permission-restricted `.secret.key` in the data directory. APIs only return masks; legacy plaintext keys migrate idempotently at startup; a failed decryption keeps the ciphertext and raises a warning instead of breaking the service.
- **Action-level autonomy** — reading, editing code and docs, running commands and tests, and network access are automatic by default. Publishing and pushing, accessing secrets and sensitive config, and deleting or destructive operations **ask** by default; each category can also be set to deny. An action awaiting approval stops and waits for your decision.
- **Scoped approval grants** — each approval can be limited to once, or remembered for the current session (12 hours), task (7 days), or workspace (30 days). The durable scopes record the same action key (for example `write:write` or `publish:git-push`), let later calls of that action through automatically, and write a "allowed by grant" audit entry to the task timeline. Grants live in SQLite and can be reviewed and revoked at any time under Settings → Remembered approvals (including expired and revoked ones). Hard denials, explicitly denied policies, and read-only isolation are never bypassed by a grant.
- **Default posture** — interactive tasks move through plans by default, while high-risk actions still need approval. Scheduled tasks never auto-approve plans unless told to. Verification sessions are read-only.
- **Files and sharing** — file tools (`read` / `write` / `edit` / `glob` / `grep`) are confined to the session's workspace and refuse symlink escapes; legacy names (`read_file` / `write_file` / `edit_file` / `grep_search` / `exec_command` / `list_dir`) are accepted only during the v26.13 transition and removed afterwards. A shared acceptance report is a read-only snapshot that embeds up to four browser-evidence screenshots; check the images before sharing.

Worth knowing: the default `local` backend is **controlled local execution**, not an OS-level sandbox — choose the Docker backend when you need stronger isolation. `bash` (legacy alias `exec_command`) can still run arbitrary commands within that boundary, and `web_search`, `web_fetch` (`fetch_url` is a deprecated compatibility entry), and MCP servers can reach the network or local services, so use StarUp in projects you trust and choose Agent prompts, MCP servers, and autonomy settings deliberately. Public keyless search sources vary by region and rate limiting. When an HTTP proxy is used to reach an HTTPS target, the proxy resolves the target hostname, so the address checks cover the connection to the proxy; only use a proxy you trust. Usage and cost figures are local estimates, not vendor invoices.

Hooks are local automation you explicitly authorize: an enabled hook command runs with your user privileges in the workspace directory and is not gated by per-call tool approval (trust is the authorization), though every run is bounded by a timeout and written to the audit log. Review the commands before enabling; editing the manifest requires re-confirmation. A `pre_tool_use` hook that blocks (exit code 2 or `{"decision":"block"}`) prevents that tool call; `post_tool_use` can only append feedback and cannot undo changes that already happened.

## Self-iteration: more useful the more you use it

StarUp treats every real collaboration as feedback: what was rejected, what needed rework, what you had to keep repeating. It turns that signal into your working habits and lays the growth picture out in the open — **derived only from real evidence, active only once you adopt it**.

- **Growth overview** — recent tasks are rolled up into metrics and trends (pass rate, failure rate, rework count, cost), with readable insights such as whether the first-pass rate is rising or falling, or whether rework left an analysable reason behind.
- **A habit profile** — preference candidates are derived deterministically from real rework, acceptance rejections, and supplemental instructions, each with its evidence. Accept a candidate and it becomes a standing rule for the Agent; you can also add, edit, or delete rules by hand. Active preferences are injected into later runs, so they change how the Agent works rather than sitting idle in settings.
- **Background learning only proposes candidates** — when a non-delegated run finishes, StarUp fires one automatic learning pass (with a two-minute cooldown): it derives habit candidates with evidence from recent tasks and stops there. It never silently changes settings or writes prompt text; only candidates you adopt take effect.

Settings and prompt additions applied by earlier versions keep working, but there is no longer a version-management entry; auto-tuning (tuning proposals, the version timeline, and trial evaluation) has been removed entirely, leaving habits and source evolution.

The top of the page is the **growth overview**, followed by two tabs: **My habits** (active rules and candidate suggestions) and **Source evolution** (bind StarUp to its own source workspace, run readiness checks, and turn improvement suggestions into ordinary board tasks — changes still go through a plan, independent verification, a delivery receipt, and your acceptance, rather than letting the AI edit the running harness directly).

![StarUp self-iteration page (historical screenshot; the tuning tab shown there has since been removed and the page now has My habits and Source evolution tabs): the growth overview with three habits active](docs/screenshots/self-iteration-light.png)

## The interface

The interface is a restrained, paper-like light theme — `#fbfbfc` surfaces, a `#f2f2f4` sidebar, and a single low-saturation teal accent (`#2c5f63`; `#8fc4be` in dark mode). Primary buttons are ink-colored blocks and semantic colors are muted to match; the dark theme is built on graphite (`#1a1a1e` / `#151518`) and is a toggle away. The console answers three questions at a glance: where is the task now, how is it going, and is it waiting on you?

The primary navigation keeps six entries: **Chat, Tasks, Inbox, Automations (scheduled tasks), Capabilities, and Settings**. You can start working without configuring anything; when you need to extend or review, open **Capabilities**, which groups direct cards into Extensions (MCP, Hooks), Code & Memory (Code graph, Memory), and Insights & Governance (Usage & cost, Reliability, Evals & regression gate, Self-iteration). Settings keeps only the basics — Models, appearance, autonomy, workspaces, web search. The Agents and Skills pages have been removed; the remaining pages keep their original routes and old links still open directly.

Settings → Appearance offers the theme (light / dark / follow system), reading width (760px / 1040px / full), content size, density, and motion, stored in `localStorage['starup.theme']` / `['starup.reading']` and applied by `/theme-init.js` before first paint. Cross-origin Markdown images now read "external image · click to load" with the target hostname and are requested only on click; tracking pixels declared at ≤2px are blocked outright, while same-origin, relative, `data:`, and `blob:` images render as before.

![Capabilities: Extensions, Code & Memory, and Insights & Governance](docs/screenshots/electron-capabilities.png)

| Conversation: streamed replies, reasoning, context and workspace state, execution mode | Board in the graphite dark theme |
| --- | --- |
| ![Conversation page: reasoning, Markdown reply, auto-compaction in the context panel, and workspace state](docs/screenshots/chat-light.png) | ![Board in the graphite dark theme, with the same six stages and tasks](docs/screenshots/home-dark.png) |

## How StarUp relates to Claude Code, Codex, and friends

Claude Code, Codex, and other coding agents are excellent products in this space: they are tightly integrated with their own models and entry points, and they are rapidly adding isolation, verification, and automation. StarUp does not train models and does not build an IDE plug-in. It works on a different question: **when any model can be swapped in, how do you make delivery trustworthy, reproducible, recoverable, and increasingly tailored to you?**

- If you want to use **several providers or your own endpoints**, switching per task or even per step without being tied to one account ecosystem, StarUp fits.
- If you want **an acceptance-ready task instead of "I'm done"** — a reviewable plan, a read-only verifier, a recomputable receipt, rework on failed checks, and a final human decision — the StarUp board is built for that.
- If you value **local data and single-machine control**, and want the harness to learn from your rework and preferences, StarUp is desktop-first by design.
- If you would rather have the tightest terminal / IDE experience for one model ecosystem, or cloud hosting and mature enterprise team features, Claude Code, Codex, and similar tools are the more natural choice — and they keep investing there too.

They can be used together: StarUp supports MCP and `AGENTS.md` (falling back to `CLAUDE.md`), so the conventions and tools your workspace already has carry over.

## Quick start

### Desktop (recommended)

Download the build for your platform from [GitHub Releases](https://github.com/PaulWangCN/starup/releases):

- **Windows**: NSIS installer or zip (x64).
- **macOS**: dmg or zip (x64 / arm64). The packages are not code-signed or notarized, and the macOS builds are cross-built in CI — **they have not yet been verified by launching on a physical Mac**. If the system blocks the first launch, allow it through System Settings after confirming you trust the source, or run `xattr -dr com.apple.quarantine /Applications/StarUp.app` and open it again.

On first launch, StarUp walks you through adding a model configuration and choosing a workspace. You can save a provider profile now and add its key later. Desktop data lives in `%APPDATA%\StarUp\data` on Windows and `~/Library/Application Support/StarUp/data` on macOS. Updates can be checked and downloaded from within the app (SHA-512 verified).

### Run from source

Requires Node.js `>= 24.0.0` and npm.

```bash
npm install

# Desktop: compile the backend, Electron main process, and frontend, then launch Electron
npm run desktop:dev

# Or the standalone Web console: build and serve at http://127.0.0.1:3200
npm run web

# Interactive CLI
npm run chat
```

For frontend development, run `npm run web:dev` in a second terminal (Vite on `127.0.0.1:5173`, proxying `/api` to `127.0.0.1:3200`; the backend must be running). All commands come from [`package.json`](package.json).

### Configure a model

1. Open **Settings → Models** (or use the first-run setup), pick a built-in preset or add an OpenAI-compatible endpoint, and fill in the base URL, model, and API key (you can save now and add the key later).
2. Run a **connectivity test** if you like, then **sync the model catalog** from the provider's `/models` to pull context windows, prices, and vision support.
3. Pick a global default model. Optionally bind a utility model so lightweight work such as context compaction uses a cheaper choice.

### Versioning

Versions follow `{two-digit year}.{month}.{build within month}` in `Asia/Shanghai`, resetting to 1 each month (for example `26.12.1`); the three integers are valid SemVer. The current version lives in [`package.json`](package.json) and in Releases. `npm run version:next` previews the next version, `npm run version:apply` writes it, and `npm run version:check` validates it.

## Development and tests

```bash
npm test               # Jest: core, console backend, and desktop main process
npm run build          # Backend TypeScript
npm run build:desktop  # Electron main process / preload
npm run web:build      # Frontend Vite build

# Headless delivery receipt: generate / verify / re-run (no server, no model calls; run npm run build first)
npm run verify -- .                                  # generate a receipt for the current workspace
npm run verify -- --receipt receipt.json             # verify receipt integrity (payload_hash)
npm run verify -- --receipt receipt.json --rerun     # verify first, then re-run the recorded commands and compare
node dist/cli/starup.js verify . --json --out receipt.json --junit junit.xml

# Headless regression gate: verify a gate bundle and re-run its cases (no server, no model calls; run npm run build first)
node dist/cli/starup.js eval --bundle starup-eval-gate-app.json --out eval-report.json --junit junit.xml
node dist/cli/starup.js eval . --bundle gate.json --min-pass-rate 0.9 --json

# Real Electron window acceptance (launches the packaged app and drives CDP across every route, theme, and runtime error)
node scripts/electron-smoke.cjs            # builds first by default
node scripts/electron-smoke.cjs --skip-build

# Read-only API benchmark (run npm run build first; isolated data directory, never touches real user data)
npm run bench:web -- --data .tmp/bench-data --out .tmp/bench.json --tasks 400 --iterations 9
```

`starup verify` exit codes: `0` verified, `1` a check failed or receipt integrity / re-run comparison failed, `2` inconclusive, `64` usage error, `70` internal error. `--rerun` verifies receipt integrity first, so a tampered receipt never triggers any command execution. The published npm package exposes the `starup` command (`bin` points to `dist/cli/starup.js`).

`starup eval` exit codes: `0` pass (a baseline exists, zero regressions, and the optional pass-rate floor is met), `1` regression, below the floor, or bundle integrity failure, `2` inconclusive, `64` usage / format / output-path conflict, `70` internal error. Integrity and verdict checks always precede execution: a failed check never runs a command from the bundle.

Tests run against temporary data directories and temporary Git repositories and never call a real model. The suites cover security boundaries and secret encryption, delivery receipts and `starup verify`, runtime resilience (retries / timeouts / repeat-call guard / 429 self-healing waits and restart resume), Trace / failure attribution / reliability overview, OTLP export and Collector push (deterministic IDs, parent-child tree, default redaction, environment parsing without status leaks, mock Collector success / partial rejection / redacted errors, and HTTP routes), regression evals and the upgrade gate (failed-sample extraction, controlled execution, baseline comparison, verdicts, and API), portable gate bundles and `starup eval` (hash and schema verification, zero execution on tampering, controlled re-runs, the pass-rate floor, JSON / JUnit output, and exit codes), scheduled regression (interval / Cron plans, gate runs, regression and run-failure alerts, acknowledge / auto-resolve / auto-pause, concurrency conflicts, restart recovery, HTTP and SSE), read-path cache and gzip negotiation (write-version / broadcast invalidation, no caching of non-200 responses, `gzip;q=0` fallback), and context governance, Hooks trust and audit, scoped approval grants, AI self-iteration, workflow and collaboration, delegation, scheduled tasks, MCP, the code graph plus code diagnostics/impact, usage and cost, multimodal input, and desktop update installation (including segmented parallel downloads and manifest-based resume). After a change, keep all four commands and `npm test` green; desktop changes should also be verified in a real Electron window (see [Electron real-window acceptance](docs/testing/electron-smoke.md)).

For the architecture map, data flows, extension points, and pitfalls, see [AGENTS.md](AGENTS.md). For product reasoning and market research, see [`research/positioning-2026-12/`](research/positioning-2026-12/README.md).

## Documentation

- [AGENTS.md](AGENTS.md) — the developer map for coding agents: layout, data flows, extension points, commands, tests, and conventions
- [research/positioning-2026-12/README.md](research/positioning-2026-12/README.md) — positioning and improvement proposal, with current-state audit, market research, and earlier research notes (Chinese)
- [research/agent-market-2026-12/README.md](research/agent-market-2026-12/README.md) — December 2026 coding-agent market notes: what was adopted and what was deferred (Chinese)
- [docs/screenshots/](docs/screenshots/) — the interface screenshots used here
- [.env.example](.env.example) — optional runtime environment variables (StarUp never loads `.env` automatically)
- [docs/prd/](docs/prd/), [docs/tips/](docs/tips/) — historical PRDs and prompt notes, kept for reference

## License

[MIT](LICENSE) © 2026 PaulWangCN
