# Toucan

A desktop workspace for hosting and steering coding-agent sessions (Claude, Codex) on a canvas. This glossary pins the terms the codebase and its issues use for session-scoped agent policies.

## Language

### Delegation policies

**Routine delegation**:
Offloading routine work — bounded searches, extraction, prescribed checks and recipe-driven mechanical edits — from the main model onto an economical worker model.
_Avoid_: cheap delegation, subagent mode

### Orchestration

**Orchestrator**:
A dedicated Claude or Codex chat node kind that splits one large task into tickets, spawns a ticket session per ticket and merges the results into the branch it was launched on. Orchestrations are provider-homogeneous: every ticket session runs on the orchestrator's own provider. Being an orchestrator belongs to the conversation as well as the node: reopened from History, it is an orchestrator again. Plan in `docs/plans/orchestrator-mode.md`.
_Avoid_: orchestrator mode toggle, manager agent

**Ticket session**:
A Toucan-launched chat an orchestrator spawned for one ticket, in its own worktree, bound by the ticket contract.
_Avoid_: subagent (that is the provider's in-turn worker, not a canvas session)

**Ticket contract**:
The rules appended to every ticket session's prompt after the implementation skill: stay in the given worktree, commit, never push, merge or open a PR, end with a final report. A ticket that only asks a question is answered in the final report with nothing committed. It wins over the skill. A ticket with `kind: "answer"` is not given the skill at all: its prompt is the ticket followed by a slim answer-only contract (worktree, change and commit nothing, the answer with files and lines as the final report, and the tool-interruption, file-link, own-files and keep-files rules).

**Answer-only ticket**:
A ticket that only asks a question. Its session answers in its final report and commits nothing; the orchestrator records it `answered`, which Toucan accepts only when Git shows nothing to merge, and cleans it up like a merged ticket. A follow-up question is a new ticket carrying the previous answer.

**Wake**:
A follow-up prompt Toucan starts an orchestrator's turn with, because something happened that it can act on: a ticket session completed, failed, was cancelled or waits on an answer, a start failed or came up on another model or effort than requested, or pacing, Continue and resolved questions. A normal start and a turn that left background work running are not wakes; `status` shows them.

**Stall wake**:
The wake for something that did not happen: a ticket session that still owes its result has shown no activity for about 10 minutes. Sent once per silence, never while the session waits on the human, a usage limit or review.
_Avoid_: timeout (nothing is stopped or failed)

**Orchestration record**:
Toucan's tracker-independent state for one orchestration: the task, and per ticket its blockers, route, session, attempts and merge status.

**Scratch folder**:
`.toucan-scratch` in a project's main checkout, ignored by git, where sessions save files for the human and their own helper files.

**Session folder**:
The subfolder of the scratch folder Toucan assigned to one session: `ticket-<scope>-<slug>` or `orchestrator-<node id>`. Only session folders are ever cleaned up by Toucan.

**Difficulty tier**:
Jev's verdict on how hard a ticket is (`low`, `medium`, `high`, `frontier`). Jev never sees models. Toucan's main process asks Jev for it directly.

**Tier mapping**:
The user's configuration turning a difficulty tier into a model from the chat node's model picker.

**Requested, not confirmed**:
The honesty stance for every session-launch policy: a session carries the configuration, but nothing verifies the agent honours it, so every surface words the policy as requested rather than enforced.
_Avoid_: enabled (implies enforcement), active

### Plugins

**Plugin**:
An optional agent-side capability - skills, the scripts they call, MCP servers and (Claude only) hooks - kept in a folder in Claude's plugin layout, identified by its manifest's `name` and `version`, and enabled per project; a worktree inherits its project's plugins. Enabling is the user's choice recorded for the project, not a claim about any session: what a session carries is still requested, not confirmed. Toucan's own shipped skills are not plugins. Plan in `docs/plans/plugins.md`.
_Avoid_: extension, add-on, UI plugin (plugins contribute nothing to the canvas)
