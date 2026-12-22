---
title: Orchestrator mode plan
created: 2026-09-30
updated: 2026-09-30
status: planned (from a grilling session, 2026-09-30)
---

# Orchestrator mode plan

An **orchestrator** is a chat node that takes one large task, splits it into tickets and drives
each ticket to a merge on its own: it spawns one **ticket session** per ticket in its own
worktree, lets Jev choose each ticket's model through a **tier mapping**, merges the results in
dependency order and finishes with a list of what needs human review. It runs fully
autonomously; the human steers through the canvas, the configuration and the review list.

Builds on: the Jev router experiment (`docs/research/jev-model-routing.md`,
`.agents/skills/route-claude-ticket/`), worktrees as first-class canvas entities, the session
outcome index, and the terminal-context server's lazy local listener with per-agent tokens
(`src/main/terminal-context-mcp.ts`).

## Decisions

### Shape

- **Toucan spawns the ticket sessions, not the agent's own subagent tool.** Only a
  Toucan-launched ACP session gets an exact model and effort at launch, appears on the canvas,
  can be steered or taken over, and leaves a session outcome record. With the provider's
  subagent tool the route would be requested, not confirmed, and invisible.
- **A CLI, not an MCP server.** The orchestrator drives Toucan through a node script shipped
  with its skill (the `settle-worktree.mjs` / `route-ticket.mjs` pattern). It costs no tool
  definition tokens in sessions that never orchestrate and works identically for any provider
  that has a shell. The CLI is a thin client: Toucan's main process owns the ACP sessions, so
  the CLI calls a local endpoint in main (plain JSON over 127.0.0.1, bound lazily, like the
  terminal-context listener).
- **Provider-homogeneous orchestrations.** A Claude orchestrator spawns Claude ticket sessions
  and a Codex orchestrator Codex ones (#43, #44); a spawn naming another provider is refused.
  Codex instructions append through `CODEX_CONFIG.developer_instructions`; both providers
  receive the shipped workflow path and a launch-scoped endpoint grant. Each provider routes
  through its own tier mapping (#45), and the routing report keeps each provider's evidence and
  proposals apart (#47): a run records the provider that ran it, and one recorded before that
  field existed was a Claude session.

### The orchestrator node

- A dedicated node kind, created from the canvas context menu (**New orchestrator** for Claude,
  **New Codex orchestrator** for Codex) - not a
  launch toggle, which is easy to forget and hides the capability. It is a chat node with
  `role: 'orchestrator'` and a distinct header badge; an ordinary chat can never become one.
- Its first prompt is the task. The orchestration instructions are on its system prompt, so no
  slash command is needed.
- Its model is the user's choice in the node's model picker, defaulting to the model the tier
  mapping gives `frontier`. Breaking a task down and resolving merge trouble is architecture
  work and is never routed.
- The header carries **Stop orchestration** (stops every ticket session), while paused
  **Resume now**, and at the spawn checkpoint **Continue (+20)**.

### Authority of the spawn token

The token is minted when the orchestrator node launches and passed to the session in its
environment, like `TOUCAN_NODE_ID`. Every call is checked in main at call time:

- only ticket sessions of the orchestrator's own provider, only in the orchestrator's own
  project, only into worktrees the orchestration created;
- ticket sessions get no token, so orchestrators never nest;
- ticket sessions always start in the provider's default mode (Claude's Auto), never the
  orchestrator's (#3);
- a spawn budget of 20 per checkpoint (retries and escalations count): at the budget `spawn` is
  refused with `budgetReached` and the orchestration waits on the human, whose **Continue (+20)**
  on the orchestrator node raises the budget for the same orchestration and wakes the
  orchestrator to retry - a runaway-loop safeguard that never forces the user to abandon an
  orchestration. `--force` does not bypass it, and the budget survives a re-plan;
- closing the orchestrator node revokes the token.

There is deliberately **no concurrency cap**: how many sessions run at once is the human's
responsibility. Only the dependency graph limits it - a ticket starts when none of its blockers
is unmerged.

### Plan and state: the orchestration record

State is not tied to any ticket system. Toucan keeps one **orchestration record** per
orchestrator conversation in userData (a `durable-json-store`): the task, and per ticket its id,
title, body or source reference, `blocked_by`, route, spawned session, attempts and merge
status. The orchestrator writes it through the CLI; a resumed orchestrator (or a restarted
Toucan) rebuilds its picture from it, never from memory.

Being an orchestrator belongs to the conversation, not only to the node holding it
(Tucaen/toucan#1). Main keeps it in `src/main/orchestrator-conversations.ts`: a marker written
when an orchestrator session opens its conversation, or the record itself. History reopens such a
conversation as an orchestrator and points its ticket sessions at the new node, and a saved chat
holding one without its role gets the role back when the canvas loads. A live orchestrator is
answered from its grant rather than from the saved canvas, so its controls, pinned questions and
wakes do not wait for the next debounced save.

- Input is either free text, which becomes a plan held only in the record, or a reference to a
  tracker item, which the orchestrator reads with whatever tools its session has (`gh`, a
  connector, files).
- **Tracker write-back is required, not optional**, but done by the orchestrator with its own
  tools, so no tracker is built in: mark a ticket in progress on spawn, close it with the commit
  link on merge, comment the reason when it fails or stays unmerged. Every write-back that
  failed is listed in the final answer. Toucan's `TicketSource` seam can list and set status
  but cannot create or comment, so it is not the write path.

### Routing: difficulty tiers

- **Jev judges the task, the human judges the models.** Jev is shown the tickets, never the
  model list: it returns a **difficulty tier** (`low` / `medium` / `high` / `frontier`) and a
  reasoning-depth score per ticket, all tickets in one call. Passing models to Jev would make it
  route on the pickers' one-line marketing descriptions ("For your toughest challenges").
- The provider's **tier mapping** in the configuration turns a tier into a model from that
  provider's chat-node picker, optionally with an effort. Toucan maps the depth score to the
  nearest effort that model's picker offers. Claude defaults: low → Haiku, medium → Sonnet 5.5,
  high → Opus 5.5, frontier → Opus 5.5 at max effort. Codex has no invented defaults: its
  mapping must be configured before a Codex orchestrator can route or spawn.
- A mapped model that the picker no longer lists falls back to the next tier up, reported.
- Jev's confidence gates the route: below the threshold the ticket still runs on its tier and
  is marked for review.
- **Jev unavailable** (no `TYPESAFE_API_KEY`, timeout, error): the orchestrator picks the tier
  itself with the same criteria. Such routes are tagged `routedBy: orchestrator`, kept out of
  Jev's statistics and named in the final answer. Toucan shows before launch whether Jev is
  reachable.
- **Escalation** after a failed ticket: one tier up, at most up to `frontier`; a failure there
  goes to the review list.
- Every route is recorded as `route:` fields (tier, model, effort, confidence, routedBy,
  escalated) in the ticket session's outcome record and in the orchestration record.
- After each orchestration Toucan reports success and escalation rates per tier and model and
  proposes mapping changes when the evidence supports one ("high → Sonnet 5.5: 9/10 without
  escalation"). It never changes the mapping itself; the human applies it, or asks an agent to.

### Ticket sessions

- `spawn` creates the worktree through Toucan (including the project's setup command), starts a
  provider-matched chat in it with the resolved model and effort, and draws it on the worktree's canvas,
  titled `#<id> <title>`. An **orchestrated-by** edge links it to the orchestrator: a
  projection of persisted node data like the lineage edge, never drawn or removed by hand, and
  it grants nothing.
- The prompt is the configured **implementation skill** (default `/implement`) with the ticket
  body, followed by the **ticket contract**: stay in the given worktree, commit to its branch,
  never push, merge or open a PR, and end with a final report of verification commands,
  unresolved review findings and open questions. The contract wins over the skill. A ticket with
  `kind: "answer"` (answer-only) gets no skill: its prompt is the ticket body followed by a slim
  contract - stay in the worktree, change and commit nothing, answer from the code with files and
  lines as the final report, plus the shared interrupted-tool-call, file-link, own-files and keep-files rules.
- The no-push rule is enforced, not only requested: the spawned worktree gets a `pre-push` hook
  that refuses. Ticket branches are never pushed; only the target branch is (see Merging).
- The orchestrator may answer a ticket session's _questions_ with a follow-up. It never answers
  _permission_ prompts: one agent granting another rights the human did not grant is
  escalation. Those wait for the human and are listed in the orchestrator's status and final
  answer.

### Waking the orchestrator

The orchestrator does not wait inside Bash (10-minute tool timeout; a ticket can take an hour).
Background Bash plus the CLI's own task-notification wake-up does work under the pinned
adapter, but Toucan sees no turn for that cycle, so the node would look idle while working.
Instead the orchestrator ends its turn after spawning, and **Toucan sends it a follow-up
prompt** through `promptWhenIdle` whenever a ticket session completes, fails or asks
something ("#12 completed, 4 files, outcome record <path>"). Toucan owns the turn, so the node
shows real working state, and this carries over to other providers unchanged.

Only what the orchestrator can act on wakes it. Over 65 measured orchestrations, 1,157 of 2,876
orchestrator turns were woken by a normal start or by a turn that left background work running, and
1,011 of those called no tool. Neither wakes any more: `status` shows what a session came up with
(`start`) and what it still has running (`backgroundTasks`). In their place one **stall wake** covers
the session that then never reports back: a session that still owes its result and shows no activity
for 10 minutes (`TICKET_STALL_MS`) is reported once. This reverses the choice made in Tucaen/toucan#42
to label the premature completion instead of holding it back; its reason, a dev server that would
hide the turn's end forever, is what the stall wake answers.

### Merging

- The target is the branch the orchestrator was launched on. The orchestrator refuses to start
  on a dirty working tree, and creates the upstream (`git push -u origin <branch>`) at start
  when there is none.
- Per ticket, one at a time, in dependency order: the orchestrator rebases a settled ticket
  branch onto the target when it lags (aborting on a conflict), the ticket's own session runs
  what the orchestrator's risk call asks for runs in its worktree (the full test suite or an affected subset,
  once, having been deferred from its final report; nothing more for a change that cannot plausibly break a
  test, since CI runs the full suite anyway) - then the orchestrator runs
  `git merge --ff-only` in its checkout and pushes. A rejected push means fetch, then the ticket
  session rebases and re-tests, then retry. No PRs. The orchestrator never implements or runs a
  suite itself: its turns stay short so wakes and the human's messages do not queue behind them.
- A rebase conflict goes back to the ticket's own session, which knows what the change was for.
  After two failed attempts the ticket stays unmerged, goes to the review list, and its
  dependents stay blocked.
- After each published merge, the settled ticket session is retired and its worktree and local
  branch are removed immediately (its canvas group goes with them; the transcript stays in
  History). A final sweep retries retained cleanup. Unmerged worktrees stay for the human.

### Usage limits

Every session shares the account's quota, so the orchestrator cannot handle its own limit.
Toucan owns the pause: on a usage-limit error from any session of the orchestration it marks
the orchestration `paused`, spawns nothing and does not wake the orchestrator. At the reset
time (`claude-usage.ts` already reads `resets_at`) it resumes the affected ticket sessions and
wakes the orchestrator with "limit reset". A pause never counts as an attempt.

### Provider-wide pacing

[`orchestration-pacing.ts`](../../src/shared/orchestration-pacing.ts) makes the provider-neutral
policy decision; [`orchestration-pacing-coordinator.ts`](../../src/main/orchestration-pacing-coordinator.ts)
enforces it at the authenticated `spawn` boundary. Concurrent calls start the same forced
`ProviderUsage` read so its in-flight cache coalesces them, then enter one provider-specific
admission queue. An admitted spawn occupies a provisional active slot until its session has reached
the canvas, closing the gap before the session broker can count it. The gate runs before
`reserveSpawn`, worktree creation, setup or canvas mutation, so a structured `deferred` refusal
consumes no attempt and leaves no artifact. Providers have independent queues.

The initial curve is unrestricted below 70% of the fresh five-hour window, drain from 70% through
below 85% while ticket work is active, and pause until the reported reset at 85% or above. A stale
or unavailable reading keeps a one-active-ticket reserve; weekly and model-scoped windows stay
reported but do not drive the curve. `<userData>/orchestration-pacing.json` is the global policy
seam. Enforcement ships enabled; setting `enabled` to `false` explicitly disables it without
changing provider, model, effort or billing selection, while `fiveHour` and `unavailableUsage`
adjust the two thresholds and reserve. Toucan writes the defaults on first start and reads the file
at startup; edits apply after restart. An invalid file is logged and safely disables proactive
enforcement rather than silently substituting thresholds the user did not choose. The file
also carries `maxActiveTicketSessions`, a machine-wide cap on live ticket sessions (all providers
and projects) that is applied even when `enabled` is `false`, is not bypassed by `spawn --force`, and
defaults to `max(2, cores - 1)` when absent or `null`. The file
deliberately has no project override because projects sharing one provider must not contend under
different policies.

`drain` rechecks when provider-wide active work changes. `pause` arms a Toucan timer for the
reported reset. Both paths force a fresh/coalesced usage read before reopening; repeated activity
signals and reset callbacks share one recheck. A fresh reading still above the pause threshold never
reopens merely because its reported reset is in the past: Toucan records a future 30-second retry
and checks again, so a failed or missing refresh also cannot release that established pause through
the unavailable-usage reserve. Repeated `spawn` calls while that orchestration is already deferred
return its stored structured refusal without another usage read, timer or wake. A durable
per-orchestration `pacing` record restores the timer and recheck after restart. Once reopened, Toucan
wakes the orchestrator once with instructions to read `usage`, `status` and `plan show` before
retrying. Proactive pacing stays separate from the reactive provider-rejection lifecycle pause, and
it does not suppress ticket completion wakes or outcome records.

The coordinator preserves already-running work and never changes provider, model, effort or billing.
Its admission queues, provisional counts and wake coalescing are in memory across every project in
one running Toucan process. Separate Toucan processes and other machines do not share that state;
their calls can race until a future cross-process coordinator exists. Pacing therefore reduces the
likelihood of an unexpected billed fallback rather than guaranteeing that no provider limit is hit.

### The review list

The orchestrator's final answer, since it is not tied to a ticket system. It lists: low-confidence
routes, escalations, orchestrator-routed tickets, unresolved blocking review findings, skipped or
deleted tests, ticket sessions' open questions, pending permission prompts, unmerged tickets and
failed tracker write-backs - each with its commit or worktree. It opens with a ticket-state table
(Open | In Progress | Test / Background task | Finished | Needs you | Merged, one row per ticket),
which every interim status carries too. The routing tables appear only when a ticket was escalated;
when none was and `report` has proposals, one line names each; otherwise routing is left out.

### Configuration

One file per user in userData with an optional per-project override. Each file may hold separate
`claude` and `codex` entries, each with `tiers` and `implementationSkill`. The former top-level
`tiers`/`implementationSkill` shape is read as Claude configuration, so upgrading never treats a
Claude model id as a Codex model. The files are the source of truth, so an agent can edit the
mapping. A settings panel selects provider and scope explicitly; its tier pickers use only that
provider's advertised model and effort catalogue, with missing models marked, and the
implementation-skill field has the ticket contract beside it.

## Live verification (#37)

Run `npm run build:test-out`, then `node scripts/verify-orchestration.mjs [--provider codex]`
outside `npm test`. The harness uses real ACP sessions of one provider, the shipped workflow,
endpoint, spawner, wake handling, outcome records and cleanup, with a headless canvas transport.
Two dependent changes exercise a fresh upstream on a **local bare remote**, deliberate
Jev-unavailable fallback routing, ticket commits, rebase/full-suite/fast-forward/push, and final
cleanup. It retains the temporary fixture
and evidence and stops at permission prompts rather than granting them. No tracker or external
remote is involved, so tracker write-back, real Jev routing and conflict retries are not covered
by this smoke; the desktop cleanup path is covered by the DOM suite.

2026-09-30 run: **not yet an end-to-end pass**. The first networked run opened an orchestrator but
requested permission to read its shipped skill. That exposed a launch omission: orchestrator
sessions now receive the specific `orchestrate` skill directory as an additional directory;
ordinary sessions do not. The next run read all three workflow files successfully and stopped
on Claude's tool-permission prompt for the initial Git/CLI inspection command, as intended by
the harness. Fixture: `toucan-orchestration-smoke-LyGYw5` under the OS temporary directory;
conversation `2de569fa-1baa-4ba0-9ba2-3f8f13101320`; evidence in `evidence.txt`. No ticket was
spawned or merged in that run. Completing this acceptance criterion requires a human-approved
run that can execute those fixture commands; it remains pending.

2026-10-04 Codex runs (#47), all in codex-acp's ordinary `agent` mode with no permission prompt:
the orchestrator read the shipped skill outside its checkout and reached the loopback endpoint
with no provider-specific transport change. The first run failed at `spawn` because the harness
lacked the spawner's `offeredEfforts`; fixed in the harness. The second
(`toucan-orchestration-smoke-codex-fAjhnt`) completed the whole workflow: plan set, orchestrator
fallback routing, two dependent Codex ticket sessions, a completion wake and `outcome` for each,
rebase, `npm test`, `merge --ff-only`, push to the local bare remote, a cleanup that removed both
worktrees and branches, and `report` with Codex-only rows. It was marked failed only by a too
strict step pattern in the harness, since corrected; its retained fixture satisfies every
post-run assertion. Two later runs hit the account's Codex usage limit, which codex-acp surfaced
as a generic `Internal error` turn failure rather than a usage-limit error.

2026-10-05 run: **PASS** (`toucan-orchestration-smoke-codex-EqgvvW`, orchestrator conversation
`01a10ad8-399f-7430-813e-c853b73529d9`), again in ordinary `agent` mode with no permission prompt.
Every harness assertion held: all eleven workflow steps from the orchestrator's own commands, a
completion wake per ticket, Codex-tagged runs, a merge-free target equal to the local remote's
`main`, no ticket branches left, and a final answer whose routing report has one `codex` row. The
default Codex model answered "Selected model is at capacity" that day, so the run pinned
`--model gpt-6-astra`; an unpinned run the same morning ended its first turn without a tool call
for that reason.

## Open facts to settle during implementation

- Whether the chat node's model list and effort options are available to main at spawn time
  for a node that has never launched (the catalogue is written from ACP session configuration).
- `package.json` pins `@agentclientprotocol/claude-agent-acp` 0.84.0 while `node_modules` held
  0.81.0 on 2026-09-30; the notification and steering behavior relied on above was read from
  0.81.0.

## Tickets

Sub-issues of #32.

| Issue | Slice                                                                                       | Blocked by |
| ----- | ------------------------------------------------------------------------------------------- | ---------- |
| #33   | Orchestrator node, spawn token, local endpoint and orchestration record                     | —          |
| #34   | `spawn`: ticket worktree and Claude ticket session, orchestrated-by edge, `pre-push` guard  | #33        |
| #35   | Wake the orchestrator on ticket session events; `status`, `outcome`, `followup`             | #34        |
| #36   | Difficulty-tier routing through Jev and the tier mapping configuration                      | #34        |
| #37   | Orchestrator instructions: breakdown, merging, escalation, write-back, review list, cleanup | #35, #36   |
| #38   | Usage-limit pause and resume; Stop orchestration                                            | #35        |
| #39   | Orchestration settings panel                                                                | #36        |
| #40   | Routing report with tier mapping proposals                                                  | #36        |
