# Toucan features

![Toucan features](images/toucan-features-v5.png)

The full tour of what Toucan does today. The [README](../README.md) has the short version.

## What Toucan does

- A Claude or Codex **New orchestrator** chat can break a task into dependent tickets, route them to
  models, start ticket sessions in worktrees, and merge tested results in order. Its workflow
  writes progress back to a supplied tracker and ends with a review list. Its `cleanup` command
  removes published, merged ticket worktrees and local branches; unmerged or unsafe-to-remove
  work stays for review. Conversations remain in History. Its final answer carries a routing
  report: how each provider's tiers and models did across the project's orchestrations, with
  changes to that provider's tier mapping proposed once enough tickets have settled. Toucan never
  applies them itself. Ticket sessions always run on the orchestrator's own provider. The
  header's **Orchestration settings** button edits separate Claude and Codex tier mappings and
  implementation skills at user and per-project scope. Each provider uses only its own advertised
  model and effort catalogue. Models its picker no longer offers are shown as missing, and the
  ticket contract sits beside the skill. The files stay the source of truth, and an edit an agent
  makes shows up in an open panel. See the [orchestrator plan](plans/orchestrator-mode.md).

- Clears old files of finished sessions. A minute after an installed Toucan starts, it looks through
  each project's `.toucan-scratch` folder in the background and deletes files of ticket and
  orchestrator sessions that are at least 14 days old and that no chat, orchestration record or
  tracked file refers to. It leaves a folder alone while its session is open, its ticket is not
  settled, a pinned question or answer is open, or a git checkout in it holds unpublished work.
  Files directly in the folder and folders with other names are never touched. What was deleted
  and what was kept, with the reason, is in `main.log`.

- Asks before a scratch file worth keeping is lost. A session that finishes with something of
  lasting value only in `.toucan-scratch`, such as approved artwork or a research report, proposes
  where in the project it could go. A chat asks you directly and copies what you approve. An
  orchestrator pins the proposals as a question, and a ticket session commits the approved files.
  Nothing is copied without your approval. The original is left to the cleanup, so links in the
  chat keep working.

- Guards every Claude and Codex session, whether chat, orchestrator or ticket, with a command
  guard: a per-session `PreToolUse` hook checks every Bash and PowerShell command against a list
  of dangerous patterns and blocks a match before it runs, showing the reason on the failed tool
  call. The header's **Command guard** button turns it off everywhere or edits the pattern list,
  one regex per line, with line-level errors and **Reset to defaults**. A chat node's composer
  settings turn it off for that node alone. Changes apply to sessions started afterwards, and
  the guard never touches the user's own Claude or Codex configuration.

- Gives agents memory across sessions. After every turn Toucan records what the conversation set out to do, which files it touched, how it ended and what failed, without spending any model tokens. Later Claude and Codex sessions check those records before starting, so they build on earlier work instead of redoing it. Ask an agent "what did we try for X last week?" to look something up.
- Keeps multiple projects, terminals, and coding-agent conversations visible on one
  zoomable canvas. Every node can temporarily fit the visible canvas and then restore its
  exact previous position and size from the header.
- Creates every canvas node type from the context menu or from the keyboard: `Ctrl+T` terminal,
  `Ctrl+N` Claude, `Ctrl+Shift+N` Codex, `Ctrl+Shift+G` worktree, `Ctrl+H` history browser and
  `Ctrl+P` file. A shortcut drops its node at the viewport centre and yields inside a terminal.
  Selecting or clicking a node makes its project the active one in the sidebar, so a shortcut
  opens in the project of the node being worked in.
- Lists each project's open sessions, files and worktrees in the sidebar; clicking a row goes
  to its node. Files that share a name also show the folder that tells them apart.
- Runs Claude and Codex through provider-neutral ACP chat nodes with sign-in, approvals,
  model and effort controls, slash commands, Markdown, file attachments, and local voice
  dictation.
- Interleaves plans, reasoning, commands, edits, delegation, and other tool activity with
  the conversation transcript. **Focus** mode hides that detail without discarding it.
- Queues prompts submitted while an agent is busy, with controls to edit, withdraw, or
  explicitly send a queued prompt into the running turn.
- Creates and discovers Git worktrees as persistent canvas nodes. Each worktree holds its
  own canvas of ordinary chats, which can be Codex or Claude side by side, with its own
  pan, zoom and Fit chats. Fit, snap and tile act on the canvas the selection is on, focus
  expands a worktree onto the main canvas and restore returns it and its viewport, and a
  collapsed worktree is its header and row with every chat still running. Sessions opened
  from a worktree share its working directory, and removal is blocked or confirmed
  according to the work that would be lost.
- Browses locally recorded Claude and Codex conversation history across a project checkout
  and its worktrees, then resumes a selected conversation as a new canvas node.
- Restores saved canvas state, conversation nodes, drafts, attention, and recently closed
  sessions. `Ctrl+Shift+T` reopens the most recently closed session node.
- Shows retained display-only output for dormant plain terminals and provider account or
  session usage when the provider exposes it.
- Serves a mobile companion to your phone over your own tailnet. The remote server is off
  until you turn it on, pairing is one long token, and the phone shows the workspace's active
  agent chats with status, unread badges and a distinct "needs approval" state. Open one to
  read its transcript live, send a message, and answer what the agent is waiting on - tool
  permissions and structured questions alike. Answering is race-safe: whether you answer on
  the phone or on the desktop, exactly one answer reaches the agent and the other client's
  card resolves. Tap an image an agent linked to by its absolute path and the phone fetches it
  from the desktop and shows it full-screen. Start a new chat for a project from the phone, and keep several PCs in one
  installed app, switching between them. The chat list also shows how much of each provider's
  plan is left and when each window resets - waiting out a limit is something you do away from
  the desk - and a conversation shows its own context fill, cost and nearest limit. Put
  `tailscale serve` in front of a host and the client installs to the Android home screen as a
  standalone app.

Live shell processes still end when Toucan exits, and live PTY process restoration is not
implemented.

## Agent adapter versions

Open **Agent adapters** using the gear button in the top bar to update Claude or Codex
without updating Toucan. **Bundled with Toucan** is the factory choice and follows the
version shipped with each application release. **Check for updates** lists published
versions, including labelled prereleases; choose one and click **Install and use**.
Downloaded versions remain pinned across Toucan updates. **Use bundled** restores the
factory choice without a download, and previously installed versions can be selected offline.

Running conversations keep their existing adapter process. Start a new session or restart
a session to use the selected version. Installation and an initial ACP compatibility check
must succeed before the selection changes; a failed update leaves the previous selection
in place. A successful check does not guarantee every model or history-resume feature works
with every version. The bundled version remains available if an update causes problems.

Toucan stores downloaded adapters and their dependency lockfiles in its application-data
directory, separately from the app and your projects. It includes its own npm installer;
installed users do not need to install Node or npm. Updates are manual and require access
to the public npm registry. See [adapter management](adapter-management.md) for the
implementation and compatibility limits.

## Use Toucan from your phone

Remote access is off in a fresh install. Open it from the phone icon in the header, enable it,
and note the port and pairing token.

Reachability is deliberately not Toucan's problem: install [Tailscale](https://tailscale.com)
on the PC and the phone, join both to the same tailnet, then open `http://<tailnet-address>:<port>`
in the phone's browser and paste the pairing token once. The dialog lists the addresses to try
and labels the tailnet one. A device on your tailnet is _reachable_, not _trusted_ - the token is
what authorizes it, so **Regenerate** locks out every phone holding the old one.

To install the client to the home screen, put HTTPS in front of that port with
`tailscale serve` - a browser will not register a service worker over plain HTTP, so installing
needs a secure origin, and Toucan deliberately owns no certificates. Over plain HTTP the app
still works as an ordinary web page; it just never offers to install.

**[Mobile companion setup](mobile-companion-setup.md)** walks the whole path
end to end, including adding a second PC and what the tailnet and the token each protect.

The desktop has to be running: the server lives in Toucan's main process, and the phone shows the
canvas that desktop has open. Plain terminals are never listed.
