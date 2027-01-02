import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type {
  AgentDecisionQuestion,
  AgentDecisionRequest,
  AgentDecisionResponseContent,
  ProviderUsageEntry,
  ProviderUsageReport
} from '../../src/shared/agent'
import { describeSessionUsage, describeUsageFreshness, type SessionUsageReadout } from '../../src/shared/session-usage'
import {
  pinnedHeading,
  pinnedQuestionDecision,
  pinnedQuestionNote
} from '../../src/shared/orchestration-question-answer'
import type { RemoteChatSummary } from '../../src/shared/remote-access'
import { promptTextProblem } from '../../src/shared/remote-chat'
import type { OrchestrationOpenQuestion } from '../../src/shared/ticket-session-spawn'
import { decisionContext } from '../../src/shared/decision-context'
import { isToucanOriginText } from '../../src/shared/toucan-origin'
import {
  activityBodyStale,
  answerFailure,
  answerInFlight,
  canSendDraft,
  chatModels,
  composerHidden,
  currentModel,
  historyAvailable,
  modelChangeFailure,
  modelPickerBlockedReason,
  pendingRequest,
  queueWaitReason,
  sendBlockedReason,
  sendWillQueue,
  visibleTranscript
} from './chat-connection'
import {
  activityBodyText,
  activitySummaryLine,
  chatStatusSummary,
  deriveChatViewItems,
  focusChatViewItems,
  type ChatViewItem,
  type PendingRequest
} from './chat-view'
import {
  advancesOnAnswer,
  answeredCount,
  answerSummary,
  answerFieldText,
  chooseOption,
  customAnswerText,
  initialDecisionAnswers,
  isBooleanAnswer,
  isOptionSelected,
  isQuestionAnswered,
  setBooleanAnswer,
  setCustomAnswer,
  setNumberAnswer,
  setTextAnswer,
  submitDecisionProblem
} from './decision-answers'
import ChatKindBadge from './ChatKindBadge'
import ChatMarkdown from './ChatMarkdown'
import type { SavedHost } from './hosts'
import MobileVoiceInput from './MobileVoiceInput'
import ProviderSignIn from './ProviderSignIn'
import { useSlashCompletion } from './SlashCommandCompletion'
import { orchestratorTicketWorktrees, questionTabLabel, selectedQuestion, visibleQuestions } from './open-questions'
import {
  closeChat,
  continueSpawns,
  fetchWorkspace,
  rememberFocusMode,
  resolveQuestion,
  storedFocusMode
} from './remote-client'
import { appendDictation, voiceStatusLine, type MobileVoiceStatus } from './voice-input'
import { useChatConnection, type ChatConnection } from './use-chat-connection'
import { useWorkspace } from './use-workspace'

/**
 * One chat, read live and written to. The transcript is the shared reducer state the connection
 * hook maintains; this component only renders what `chat-view.ts` derived from it, and the
 * composer only renders what `chat-connection.ts` decided - whether a send is possible, why not,
 * and what happened to the last one. Nothing here pretends a stale transcript is live, and nothing
 * here renders a sent message: that arrives as the provider's echo like every other message - and
 * nor does anything here render a model the session has not reported running on.
 *
 * An unsent draft is retained on this device (see `rememberDraft`), which is what carries the
 * typed text through the one failure that unmounts this screen - a revoked token, on its way back
 * to pairing. It is retention, not drafts sync: the desktop never sees it.
 */
export default function ChatScreen({
  host,
  chatId,
  view,
  summary: initialSummary,
  rateLimits,
  onBack,
  onOpenQuestions,
  onCloseQuestions,
  onClosed,
  onUnauthorized
}: {
  /** The host this chat lives on; every request and the socket are addressed to it. */
  host: SavedHost
  chatId: string
  /**
   * The transcript, or an orchestrator's open questions in its place. One screen for both, so the
   * socket and the draft carry on while the questions are open and Answer lands in the composer.
   */
  view: 'chat' | 'questions'
  /** What the chat list knew when it navigated here; null on a reloaded deep link. */
  summary: RemoteChatSummary | null
  /**
   * This host's account usage, from the shell's single poll. Only this chat's provider is read
   * from it: the window that will stop *this* conversation is the only one worth a line here, and
   * the whole set is the chat list's business.
   */
  rateLimits: ProviderUsageReport
  onBack(): void
  onOpenQuestions(chatId: string): void
  onCloseQuestions(chatId: string): void
  /** The chat was closed on the desktop; the screen has nothing left to show. */
  onClosed(): void
  onUnauthorized(): void
}): JSX.Element {
  const connection = useChatConnection(host, chatId, onUnauthorized)
  const [summary, setSummary] = useState(initialSummary)

  // A reloaded deep link arrives without the list's knowledge of the chat, so the workspace is read
  // until it names it. An orchestrator's chat keeps reading: its spawn checkpoint and its pinned
  // questions are orchestration state the host folds into the workspace. No other chat has anything
  // more to learn from it.
  const { snapshot: workspace, current: workspaceCurrent } = useWorkspace(
    summary === null || summary.orchestrator ? host : null,
    {
      onUnauthorized
    }
  )
  useEffect(() => {
    const fresh = workspace?.chats.find((chat) => chat.id === chatId)
    if (fresh) setSummary(fresh)
  }, [workspace, chatId])

  // Closing asks first, and an orchestrator's ask names the ticket worktrees it would leave behind -
  // read fresh from the workspace at the tap, since the list may have changed since it was opened.
  const [closing, setClosing] = useState<ClosingState | null>(null)
  const askToClose = async (): Promise<void> => {
    setClosing({ stage: 'loading', worktrees: [] })
    const result = await fetchWorkspace(host)
    if (!result.ok && result.kind === 'unauthorized') {
      onUnauthorized()
      return
    }
    const worktrees = result.ok ? orchestratorTicketWorktrees(result.value.chats, chatId) : []
    setClosing((current) => (current ? { stage: 'confirming', worktrees } : current))
  }
  const confirmClose = async (): Promise<void> => {
    if (!closing) return
    const worktrees = closing.worktrees
    setClosing({ stage: 'closing', worktrees })
    const result = await closeChat(host, chatId)
    if (result.ok) {
      onClosed()
      return
    }
    if (result.kind === 'unauthorized') onUnauthorized()
    else setClosing({ stage: 'confirming', worktrees, problem: result.message })
  }

  const [focusMode, setFocusMode] = useState(storedFocusMode)
  const toggleFocusMode = (): void => {
    const next = !focusMode
    setFocusMode(next)
    rememberFocusMode(next)
  }
  // The loaded pages and the window, read as one transcript (#54); everything else reads the window,
  // which is where the session-level state lives.
  const { transcript: recentWindow, history } = connection
  const items = useMemo(() => {
    const visible = visibleTranscript({ transcript: recentWindow, history })
    const derived = visible ? deriveChatViewItems(visible) : []
    return focusMode ? focusChatViewItems(derived) : derived
  }, [recentWindow, history, focusMode])
  const status = connection.transcript ? chatStatusSummary(connection.transcript) : null
  const pending = pendingRequest(connection)

  /**
   * How full this conversation's context is, what it has cost, and the account window closest to
   * biting - the same three answers the desktop's chat node gives, derived by the same shared
   * module (issue #195). Nothing on the wire had to change for the first two: `usage` is already
   * folded into the transcript state by the shared reducer this screen was already reading.
   *
   * The account half needs this chat's *provider*, which the list's summary carries; a reloaded
   * deep link has none until the workspace read lands, and until then the row simply has one fewer
   * thing to say rather than showing the wrong plan's numbers.
   */
  const usage = connection.transcript?.usage ?? null
  const providerUsage = summary ? (rateLimits[summary.kind] ?? null) : null
  const usageReadout = useMemo(
    () => describeSessionUsage({ usage, rateLimits: providerUsage?.status ?? null }),
    [usage, providerUsage]
  )

  // Follow the tail the way a chat should: stick to the bottom while the reader is there, and
  // stop following the moment they scroll up to read history.
  const endRef = useRef<HTMLDivElement | null>(null)
  const following = useRef(true)
  useEffect(() => {
    const onScroll = (): void => {
      const root = document.documentElement
      following.current = root.scrollHeight - root.scrollTop - root.clientHeight < 120
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  // The checkpoint card makes the sticky header taller, which would push the newest message under
  // the composer, so its coming and going follows the tail like a new message does.
  const atCheckpoint = summary?.spawnCheckpoint !== undefined
  useEffect(() => {
    if (following.current) endRef.current?.scrollIntoView()
  }, [items, atCheckpoint])

  // Older entries land *above* what the reader is looking at, so keep that still: remember where the
  // first item sits, and when a page has been put in front of it, scroll by however far it moved.
  // Done by hand rather than left to the browser's scroll anchoring, which not every phone has.
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const firstItem = useRef<{ key: string; top: number } | null>(null)
  useLayoutEffect(() => {
    const root = transcriptRef.current
    const previous = firstItem.current
    const first = root?.querySelector<HTMLElement>('[data-item-key]') ?? null
    if (root && previous && first && first.dataset.itemKey !== previous.key) {
      const moved = Array.from(root.querySelectorAll<HTMLElement>('[data-item-key]')).find(
        (element) => element.dataset.itemKey === previous.key
      )
      const shift = moved ? moved.getBoundingClientRect().top - previous.top : 0
      if (shift !== 0) window.scrollBy(0, shift)
    }
    const remember = (): void => {
      const element = transcriptRef.current?.querySelector<HTMLElement>('[data-item-key]')
      firstItem.current = element?.dataset.itemKey
        ? { key: element.dataset.itemKey, top: element.getBoundingClientRect().top }
        : null
    }
    remember()
    window.addEventListener('scroll', remember, { passive: true })
    return () => window.removeEventListener('scroll', remember)
  }, [items])

  const openQuestions = summary?.openQuestions ?? []
  if (view === 'questions') {
    return (
      <QuestionsView
        host={host}
        chatId={chatId}
        title={summary?.title ?? 'Orchestrator'}
        questions={openQuestions}
        current={workspaceCurrent}
        onAnswer={(id) => {
          connection.onDraftChange(answerDraft(connection.draft, id))
          onCloseQuestions(chatId)
        }}
        onClose={() => onCloseQuestions(chatId)}
        onUnauthorized={onUnauthorized}
      />
    )
  }

  return (
    <main className="screen chat-screen">
      <header className="chat-head">
        <button type="button" className="back" onClick={onBack} aria-label="Back to chats">
          ‹
        </button>
        <div className="chat-head-copy">
          <h1>{summary?.title ?? 'Chat'}</h1>
          {status && (
            <span className="chat-status" data-tone={status.tone}>
              {status.label}
            </span>
          )}
          {/* In the sticky header so it stays in reach: pinned above the transcript, the questions
              sat under a page that always scrolls to its newest message. */}
          {openQuestions.length > 0 && (
            <button type="button" className="chat-questions-link" onClick={() => onOpenQuestions(chatId)}>
              {openQuestions.length} {pinnedHeading(openQuestions).replace(/^./, (first) => first.toLowerCase())} ›
            </button>
          )}
        </div>
        <button
          type="button"
          className="chat-focus-toggle"
          aria-pressed={focusMode}
          title="Hide reasoning, tool activity and progress notes"
          onClick={toggleFocusMode}
        >
          Focus
        </button>
        {summary && <ChatKindBadge kind={summary.kind} />}
        <button
          type="button"
          className="chat-close"
          aria-label="Close session"
          title="Close this session on the desktop"
          aria-expanded={closing !== null}
          onClick={() => void askToClose()}
        >
          <X aria-hidden="true" />
        </button>
        {/* Inside the sticky header: in the flow below it, a long chat left the button screens away. */}
        {summary?.spawnCheckpoint && (
          <SpawnCheckpoint
            host={host}
            chatId={chatId}
            checkpoint={summary.spawnCheckpoint}
            onUnauthorized={onUnauthorized}
          />
        )}
      </header>

      {closing && (
        <CloseConfirmation
          closing={closing}
          orchestrator={summary?.orchestrator === true}
          onConfirm={() => void confirmClose()}
          onCancel={() => setClosing(null)}
        />
      )}

      <ModelBar connection={connection} />
      <ProviderSignIn
        host={host}
        chatId={chatId}
        needed={
          connection.transcript?.status === 'auth_required' || (connection.transcript?.authMethods.length ?? 0) > 0
        }
        online={connection.phase === 'live'}
        onUnauthorized={onUnauthorized}
      />
      <SessionUsageRow readout={usageReadout} limitFreshness={providerUsage} />

      {/* A transcript that is not live must say so; a silently stale one is the failure mode.
          `role="status"` makes the change of phase announced, not just painted. */}
      {connection.phase === 'connecting' && (
        <p className="connection-banner" role="status">
          Connecting…
        </p>
      )}
      {connection.phase === 'reconnecting' && (
        <p className="connection-banner stale" role="status">
          Disconnected — reconnecting…
        </p>
      )}
      {connection.phase === 'gone' && (
        <p className="connection-banner gone" role="status">
          This chat is no longer open on the desktop.
        </p>
      )}

      <div ref={transcriptRef} className="transcript" data-stale={connection.phase === 'reconnecting' || undefined}>
        <HistoryLoader connection={connection} />
        {items.map((item) => (
          <TranscriptItem
            key={item.key}
            item={item}
            connection={connection}
            host={host}
            orchestrator={summary?.orchestrator === true}
          />
        ))}
        {connection.phase === 'live' && items.length === 0 && (
          <p className="empty">Nothing in this conversation yet.</p>
        )}
        <div ref={endRef} />
      </div>

      {/* One decision at a time, and while it stands the plain composer is gone rather than
          disabled: free text must not be able to bypass the channel the agent is waiting on. */}
      {pending && <PendingRequestCard key={pending.id} pending={pending} connection={connection} host={host} />}
      <QueuedMessages connection={connection} />
      {!composerHidden(connection) && <Composer connection={connection} host={host} />}
    </main>
  )
}

/**
 * An orchestration at its spawn budget refuses further spawns until the human continues. Wording
 * and effect match the desktop node: Continue (+20) raises the budget by 20 and wakes the
 * orchestrator. The card goes away when the next workspace read no longer reports the checkpoint.
 */
function SpawnCheckpoint({
  host,
  chatId,
  checkpoint,
  onUnauthorized
}: {
  host: SavedHost
  chatId: string
  checkpoint: { used: number; budget: number }
  onUnauthorized(): void
}): JSX.Element {
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const press = async (): Promise<void> => {
    setPending(true)
    setProblem(null)
    const result = await continueSpawns(host, chatId)
    setPending(false)
    if (result.ok) return
    if (result.kind === 'unauthorized') onUnauthorized()
    else setProblem(result.message)
  }
  return (
    <section className="chat-checkpoint">
      <p role="status">
        Spawn budget reached ({checkpoint.used}/{checkpoint.budget}) — waiting for you
      </p>
      <button
        type="button"
        className="chat-checkpoint-continue"
        disabled={pending}
        title="Raise the spawn budget by 20 and wake the orchestrator to retry"
        onClick={() => void press()}
      >
        Continue (+20)
      </button>
      {problem && <p role="alert">{problem}</p>}
    </section>
  )
}

/** The composer text after Answer: a `Re Q<n>: ` lead-in, ahead of whatever is already typed. */
function answerDraft(draft: string, questionId: string): string {
  const lead = `Re ${questionId}: `
  return draft.startsWith(lead) ? draft : `${lead}${draft}`
}

/** Where a close stands: reading what it would orphan, waiting for the reader, or on the wire. */
interface ClosingState {
  stage: 'loading' | 'confirming' | 'closing'
  /** Branches of the ticket worktrees closing this orchestrator leaves behind. */
  worktrees: string[]
  problem?: string
}

/**
 * Asked before a session is closed from the phone. Closing stops the agent on the desktop, so it
 * is never one tap; an orchestrator with ticket worktrees says which ones it would orphan, the same
 * warning the desktop canvas gives.
 */
function CloseConfirmation({
  closing,
  orchestrator,
  onConfirm,
  onCancel
}: {
  closing: ClosingState
  orchestrator: boolean
  onConfirm(): void
  onCancel(): void
}): JSX.Element {
  const { stage, worktrees, problem } = closing
  // A floating modal over the transcript, not a block in the page: the page always sits at its
  // newest message, so anything placed above the transcript is out of view when it appears.
  return (
    <div
      className="chat-close-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && stage !== 'closing') onCancel()
      }}
    >
      <section className="chat-close-confirm" role="alertdialog" aria-modal="true" aria-label="Close session">
        <p>
          {orchestrator ? 'Close this orchestrator?' : 'Close this session?'} It stops on the desktop and moves to
          recently closed there.
        </p>
        {worktrees.length > 0 && (
          <>
            <p>
              {worktrees.length === 1
                ? 'This worktree still holds a ticket session of the orchestrator. It stays behind with no orchestrator to merge or clean it up:'
                : `These ${worktrees.length} worktrees still hold ticket sessions of the orchestrator. They stay behind with no orchestrator to merge or clean them up:`}
            </p>
            <ul>
              {worktrees.map((branch) => (
                <li key={branch}>{branch}</li>
              ))}
            </ul>
          </>
        )}
        {problem && <p role="alert">{problem}</p>}
        <div className="chat-close-actions">
          <button type="button" onClick={onCancel} disabled={stage === 'closing'}>
            Cancel
          </button>
          <button type="button" className="danger" onClick={onConfirm} disabled={stage !== 'confirming'}>
            {stage === 'loading' ? 'Checking…' : stage === 'closing' ? 'Closing…' : 'Close session'}
          </button>
        </div>
      </section>
    </div>
  )
}

/**
 * An orchestrator's open questions, one tab each, in place of its transcript. Each is stored once,
 * verbatim, so its links and context are all here. Done resolves one on the host; Answer
 * returns to the chat with the composer started as `Re Q<n>: `. Closing returns to the
 * orchestrator; a question leaves when the next workspace read no longer lists it.
 */
function QuestionsView({
  host,
  chatId,
  title,
  questions,
  current,
  onAnswer,
  onClose,
  onUnauthorized
}: {
  host: SavedHost
  chatId: string
  title: string
  questions: OrchestrationOpenQuestion[]
  /** Whether these are the questions open now; false while the phone is still finding out. */
  current: boolean
  onAnswer(questionId: string): void
  onClose(): void
  onUnauthorized(): void
}): JSX.Element {
  const [picked, setPicked] = useState<string | null>(null)
  const [resolved, setResolved] = useState<ReadonlySet<string>>(new Set())
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  // The answer panel is tall with 4+ options; collapsing it hands the room back to the question text.
  const [collapsed, setCollapsed] = useState(false)
  const shown = visibleQuestions(questions, resolved)
  const question = selectedQuestion(shown, picked)
  const resolve = async (id: string, note?: string): Promise<void> => {
    setPendingId(id)
    setProblem(null)
    const result = await resolveQuestion(host, chatId, id, note)
    setPendingId(null)
    if (result.ok) {
      setResolved((current) => new Set(current).add(id))
      return
    }
    if (result.kind === 'unauthorized') onUnauthorized()
    else setProblem(result.message)
  }
  const decision = question ? pinnedQuestionDecision(question) : null
  return (
    <main className="screen questions-screen">
      <header className="chat-head">
        <button type="button" className="back" onClick={onClose} aria-label="Back to the orchestrator">
          ‹
        </button>
        <div className="chat-head-copy">
          <h1>{pinnedHeading(questions, 'plural')}</h1>
          <span className="chat-status">{title}</span>
        </div>
      </header>
      {!current && (
        <p className="connection-banner stale" role="status">
          Updating…
        </p>
      )}
      {!question ? (
        <p className="empty">No open questions.</p>
      ) : (
        <>
          <div className="question-tabs" role="tablist" aria-label={pinnedHeading(questions, 'plural')}>
            {shown.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                role="tab"
                id={`question-tab-${candidate.id}`}
                aria-selected={candidate.id === question.id}
                aria-controls="question-panel"
                onClick={() => setPicked(candidate.id)}
              >
                {questionTabLabel(candidate)}
              </button>
            ))}
          </div>
          <article
            key={question.id}
            id="question-panel"
            className="open-question"
            role="tabpanel"
            aria-labelledby={`question-tab-${question.id}`}
          >
            <ChatMarkdown host={host} text={question.markdown} />
            {decision && (
              <section
                className="pending-request"
                data-kind="decision"
                data-collapsed={collapsed || undefined}
                aria-label={`Answer ${question.id}`}
              >
                <DecisionCard
                  request={decision}
                  host={host}
                  busy={pendingId === question.id}
                  collapsed={collapsed}
                  onToggleCollapsed={() => setCollapsed((current) => !current)}
                  contextOutside
                  onAnswer={(content) => void resolve(question.id, pinnedQuestionNote(content))}
                />
              </section>
            )}
            <div className="open-question-actions">
              {question.kind !== 'answer' && (
                <button type="button" onClick={() => onAnswer(question.id)}>
                  Answer
                </button>
              )}
              <button type="button" disabled={pendingId === question.id} onClick={() => void resolve(question.id)}>
                {question.kind === 'answer' ? 'Read' : 'Done'}
              </button>
            </div>
          </article>
        </>
      )}
      {problem && <p role="alert">{problem}</p>}
    </main>
  )
}

/**
 * What this conversation runs on, and the one control that changes it.
 *
 * It sits above the transcript rather than in the composer, because the composer is *taken away*
 * while a request is pending and the model is exactly the thing a reader wants to see when nothing
 * else is moving. It is a native `<select>` on purpose: a phone renders one as the platform's own
 * picker, which beats anything hand-rolled here, and it keeps the whole control one element.
 *
 * The selection rendered is always the session's, never the tap's: a change in flight disables the
 * control and says so, and the new value appears when the session's `models` event folds - the
 * same moment the desktop's picker learns of it. A session that advertises no model choice renders
 * nothing at all rather than an empty picker.
 */
function ModelBar({ connection }: { connection: ChatConnection }): JSX.Element | null {
  const models = chatModels(connection)
  if (!models) return null
  const blocked = modelPickerBlockedReason(connection)
  const failure = modelChangeFailure(connection)
  const selected = currentModel(connection)
  return (
    <section className="chat-model">
      {/* The wrapping label is the control's whole accessible name; no second aria-label above it,
          or "the model control" and "the model row" become two things a reader has to tell apart. */}
      <label className="chat-model-row">
        <span className="chat-model-label">Model</span>
        <select
          className="chat-model-select"
          disabled={blocked !== null}
          // A `currentModelId` with no entry in the advertised list must not silently read as the
          // first option, so it becomes a real, unselectable entry naming the id itself.
          value={selected ? selected.id : ''}
          onChange={(event) => connection.onSelectModel(event.target.value)}
        >
          {!selected && (
            <option value="" disabled>
              {models.currentModelId || 'Unknown'}
            </option>
          )}
          {models.availableModels.map((model) => (
            <option key={model.id} value={model.id}>
              {model.name}
            </option>
          ))}
        </select>
      </label>
      {/* Why the control is dead, in the words the rule itself uses - but only for the reasons that
          are about the *session*: a dropped connection already has its own banner below, and saying
          it twice would read as two different problems. Outside the label on purpose, since text
          inside one becomes part of the control's accessible name. */}
      {blocked && connection.phase === 'live' && <p className="chat-model-note">{blocked}</p>}
      {failure && (
        <p className="send-error" role="alert">
          {failure}
        </p>
      )}
    </section>
  )
}

/**
 * This conversation's own usage: context fill, what it has cost, and the account window nearest to
 * stopping it.
 *
 * Every decision here was already made by `describeSessionUsage`, the same shared module the
 * desktop's `SessionUsageBar` renders - which is the point. Two surfaces deriving "75% is a
 * warning" separately is how one device comes to say `warning` and the other `critical` about the
 * same window, and the reader who is looking at the phone *because* they are away from the desk
 * has no way to tell which one is lying.
 *
 * Sat beside the model row rather than in the header: both answer "what is this conversation
 * running on, and how much of it is left", both are worth a glance rather than constant presence,
 * and keeping them together means whatever #194 decides about that band covers both at once.
 *
 * Two things live in a `title` on the desktop and cannot here, because a phone does not hover -
 * and both are the reason someone opened this at all. The context warning is text. And the account
 * window carries *when it resets* and *when it was last read*: with no refresh button anywhere on
 * this device, a dead host's percentage would otherwise sit here looking like the present.
 */
function SessionUsageRow({
  readout,
  limitFreshness
}: {
  readout: SessionUsageReadout
  /** The reading the account window came from, so the row can date it. Null before one lands. */
  limitFreshness: ProviderUsageEntry | null
}): JSX.Element | null {
  if (readout.empty) return null
  const { context, tokens, cost, limit } = readout
  return (
    <section className="chat-usage" aria-label="Usage">
      <div className="chat-usage-row">
        {context && (
          <span className="usage-window" data-level={context.level}>
            <span className="usage-window-label">Context</span>
            <span className="usage-window-bar">
              <span className="usage-window-fill" style={{ width: `${context.percent}%` }} />
            </span>
            <span className="usage-window-pct">{context.percent}%</span>
            <small className="chat-usage-tokens">{context.label}</small>
          </span>
        )}
        {/* A session that reported tokens before it knew its window still has something to say. */}
        {tokens && <span className="chat-usage-tokens">{tokens.label}</span>}
        {cost && <span className="chat-usage-cost">{cost.label}</span>}
        {limit && (
          <span
            className="usage-window chat-usage-limit"
            data-level={limit.level}
            data-rejected={limit.rejected ? 'true' : undefined}
            data-stale={limitFreshness?.stale ? 'true' : undefined}
          >
            <span className="usage-window-label">{limit.label}</span>
            <span className="usage-window-pct">{limit.displayPercent}%</span>
          </span>
        )}
      </div>
      {/* The account window's own two lines, which the desktop hides in a tooltip. Both are about
          trusting the number above: when it stops being a problem, and when it was last true. */}
      {limit && (limit.resets || limitFreshness) && (
        <p className="chat-usage-limit-note" data-stale={limitFreshness?.stale ? 'true' : undefined}>
          {[
            limit.rejected ? 'Limit reached' : null,
            limit.resets ? `${limit.label} resets in ${limit.resets}` : null,
            limitFreshness ? describeUsageFreshness(limitFreshness) : null
          ]
            .filter((part): part is string => part !== null)
            .join(' · ')}
        </p>
      )}
      {context?.warning && (
        <p className="chat-usage-warning" data-level={context.level} role="status">
          {context.warning}
        </p>
      )}
    </section>
  )
}

/**
 * The pending request, as the phone's answer surface. Both shapes route through the connection's
 * answer path rather than through the composer, and both are inert while an answer is on the wire
 * or once the request has been resolved elsewhere - the state decides that, not this component.
 */
function PendingRequestCard({
  pending,
  connection,
  host
}: {
  pending: PendingRequest
  connection: ChatConnection
  host: SavedHost
}): JSX.Element {
  const failure = answerFailure(connection)
  const busy = answerInFlight(connection)
  // Open to begin with: a short question stays one tap. Held here so it outlives a change of question.
  const [collapsed, setCollapsed] = useState(false)
  return (
    <section
      className="pending-request"
      data-kind={pending.kind}
      data-collapsed={collapsed || undefined}
      aria-label="Pending request"
    >
      {failure && (
        <p className="send-error" role="alert">
          {failure}
        </p>
      )}
      {pending.kind === 'approval' ? (
        <ApprovalCard pending={pending} busy={busy} onApprove={connection.onApprove} />
      ) : (
        <DecisionCard
          request={pending.request}
          host={host}
          busy={busy}
          collapsed={collapsed}
          onToggleCollapsed={() => setCollapsed((current) => !current)}
          onAnswer={connection.onAnswerDecision}
        />
      )}
    </section>
  )
}

function ApprovalCard({
  pending,
  busy,
  onApprove
}: {
  pending: Extract<PendingRequest, { kind: 'approval' }>
  busy: boolean
  onApprove(optionId?: string): void
}): JSX.Element {
  return (
    <>
      <header className="pending-request-head">
        <strong>{pending.title}</strong>
        {/* What the agent is about to do, in the same one-line form the transcript uses. */}
        {pending.activity && <small>{activitySummaryLine(pending.activity)}</small>}
      </header>
      <div className="pending-request-options">
        {pending.options.map((option) => (
          <button
            type="button"
            key={option.id}
            data-kind={option.kind}
            disabled={busy}
            onClick={() => onApprove(option.id)}
          >
            {option.label}
          </button>
        ))}
        {/* The agent's own option set may not contain a refusal, so dismissing stays available. */}
        <button type="button" className="pending-request-dismiss" disabled={busy} onClick={() => onApprove()}>
          Dismiss
        </button>
      </div>
    </>
  )
}

/**
 * A question set, one question on screen at a time - the desktop's rule, and on a phone the only
 * readable one. Answers accumulate locally and are submitted as a single response, because that is
 * what the elicitation is: one form, not a question per turn.
 *
 * The message and the question are Markdown like the transcript, so a screenshot gate's file links
 * open the shot from the desktop here too; `decisionContext` drops a message that only repeats them.
 *
 * On a phone a long question and long options do not fit one screen, so the question and the answers
 * scroll on their own and the answers fold away behind one bar. Folded means hidden, never
 * unmounted: nothing chosen or typed is lost, and the bar's line below names it.
 */
function DecisionCard({
  request,
  host,
  busy,
  collapsed,
  onToggleCollapsed,
  contextOutside = false,
  onAnswer
}: {
  request: AgentDecisionRequest
  host: SavedHost
  busy: boolean
  collapsed: boolean
  onToggleCollapsed(): void
  /** The question is already on the screen above the form: no heading of its own, and folding leaves only the bar. */
  contextOutside?: boolean
  onAnswer(content?: AgentDecisionResponseContent): void
}): JSX.Element {
  const [active, setActive] = useState(0)
  const [answers, setAnswers] = useState<AgentDecisionResponseContent>(initialDecisionAnswers)
  // The controls are named by the rendered question, not its Markdown source with link targets.
  const questionId = useId()
  const answersId = useId()
  const promptRef = useRef<HTMLDivElement | null>(null)
  // On a short screen the whole card scrolls, and the next question has to start at its top.
  useLayoutEffect(() => {
    const card = promptRef.current?.parentElement
    if (card) card.scrollTop = 0
  }, [active])
  const question = request.questions[Math.min(active, request.questions.length - 1)]
  const problem = submitDecisionProblem(request, answers)
  const last = request.questions.length - 1

  // Choosing a single-value option is also an answer to "what next", so it advances. A
  // multi-select must not: the reader is still adding to it.
  const advanceAfter = (item: AgentDecisionQuestion): void => {
    if (advancesOnAnswer(item) && active < last) setActive(active + 1)
  }

  if (!question) return <p className="empty">This question set is empty.</p>
  const context = decisionContext(request)
  const summary = collapsed ? answerSummary(answers, question) : ''
  const formHidden = collapsed && contextOutside

  return (
    <>
      {/* Keyed by the question, so the next one starts scrolled to its beginning. */}
      <div key={`prompt-${question.id}`} ref={promptRef} className="decision-prompt" hidden={contextOutside}>
        <header className="pending-request-head">
          <strong>{question.title ?? 'Decision questions'}</strong>
          {context && (
            <div className="decision-context">
              <ChatMarkdown host={host} text={context} />
            </div>
          )}
        </header>
        <p className="decision-progress">
          Question {active + 1} of {request.questions.length} · {answeredCount(request, answers)} answered
          {question.required && <span className="decision-required">Required</span>}
        </p>
        <div id={questionId} className="decision-question">
          <ChatMarkdown host={host} text={question.question} />
        </div>
      </div>

      <button
        type="button"
        className="pending-request-toggle"
        aria-expanded={!collapsed}
        aria-controls={answersId}
        onClick={onToggleCollapsed}
      >
        <span>{collapsed ? 'Show answers' : 'Hide answers'}</span>
        <span aria-hidden="true">{collapsed ? '▲' : '▼'}</span>
      </button>
      {summary && <p className="decision-selection">{summary}</p>}

      <div key={`answers-${question.id}`} id={answersId} className="decision-answers" hidden={collapsed}>
        {question.input === 'select' && (
          <div className="pending-request-options" role="group" aria-labelledby={questionId}>
            {question.options.map((option) => (
              <button
                type="button"
                key={option.value}
                aria-pressed={isOptionSelected(answers, question, option.value)}
                disabled={busy}
                onClick={() => {
                  setAnswers((current) => chooseOption(current, question, option.value))
                  advanceAfter(question)
                }}
              >
                <span>{option.label}</span>
                {option.description && <small>{option.description}</small>}
              </button>
            ))}
          </div>
        )}
        {question.input === 'boolean' && (
          <div className="pending-request-options" role="group" aria-labelledby={questionId}>
            {[true, false].map((value) => (
              <button
                type="button"
                key={String(value)}
                aria-pressed={isBooleanAnswer(answers, question, value)}
                disabled={busy}
                onClick={() => {
                  setAnswers((current) => setBooleanAnswer(current, question, value))
                  advanceAfter(question)
                }}
              >
                {value ? 'Yes' : 'No'}
              </button>
            ))}
          </div>
        )}
        {question.input === 'text' && (
          <input
            className="decision-value"
            type="text"
            aria-labelledby={questionId}
            disabled={busy}
            value={answerFieldText(answers, question)}
            onChange={(event) => setAnswers((current) => setTextAnswer(current, question, event.target.value))}
          />
        )}
        {question.input === 'number' && (
          <input
            className="decision-value"
            type="number"
            aria-labelledby={questionId}
            disabled={busy}
            value={answerFieldText(answers, question)}
            onChange={(event) => setAnswers((current) => setNumberAnswer(current, question, event.target.value))}
          />
        )}
        {question.customAnswerId && (
          <label className="decision-other">
            <span>Other answer</span>
            <input
              type="text"
              disabled={busy}
              placeholder={question.customAnswerHint}
              value={customAnswerText(answers, question)}
              onChange={(event) => setAnswers((current) => setCustomAnswer(current, question, event.target.value))}
            />
          </label>
        )}
      </div>

      {request.questions.length > 1 && (
        <nav className="decision-navigation" aria-label="Question navigation" hidden={formHidden}>
          <button type="button" disabled={active === 0} onClick={() => setActive(active - 1)}>
            Previous
          </button>
          <span>{request.questions.map((item) => (isQuestionAnswered(answers, item) ? '●' : '○')).join(' ')}</span>
          <button type="button" disabled={active >= last} onClick={() => setActive(active + 1)}>
            Next
          </button>
        </nav>
      )}

      <footer className="decision-actions" hidden={formHidden}>
        <button type="button" className="decision-skip" disabled={busy} onClick={() => onAnswer()}>
          Skip
        </button>
        <button type="button" disabled={busy || problem !== null} onClick={() => onAnswer(answers)}>
          {busy ? 'Answering…' : 'Submit answers'}
        </button>
      </footer>
      {problem && !formHidden && <p className="composer-hint">{problem}</p>}
    </>
  )
}

/**
 * The messages waiting for the turn to end, as in the desktop's composer queue: each can be edited
 * or withdrawn until the host hands it to the session. The list is the host's (a `queue` frame), so
 * it survives a dropped socket. "Send now" is the desktop's steering and is deliberately absent:
 * the phone never injects into a turn in flight.
 */
function QueuedMessages({ connection }: { connection: ChatConnection }): JSX.Element | null {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  if (connection.queue.length === 0 && !connection.queueFailure) return null
  const count = connection.queue.length
  return (
    <div className="composer-queue">
      {count > 0 && (
        <small>
          {count} message{count === 1 ? '' : 's'} waiting {queueWaitReason(connection)}
        </small>
      )}
      {connection.queueFailure && (
        <p className="send-error" role="alert">
          {connection.queueFailure}
        </p>
      )}
      <ul aria-label="Queued messages">
        {connection.queue.map((entry) =>
          editing?.id === entry.id ? (
            <li key={entry.id} className="queued-prompt" data-editing="true">
              <textarea
                aria-label="Edit queued message"
                value={editing.text}
                onChange={(event) => setEditing({ id: entry.id, text: event.target.value })}
              />
              <div className="queued-prompt-actions">
                <button
                  type="button"
                  disabled={promptTextProblem(editing.text) !== null}
                  onClick={() => {
                    connection.onQueueEdit(entry.id, editing.text)
                    setEditing(null)
                  }}
                >
                  Save
                </button>
                <button type="button" onClick={() => setEditing(null)}>
                  Cancel
                </button>
              </div>
            </li>
          ) : (
            <li key={entry.id} className="queued-prompt">
              <span className="queued-prompt-text">{entry.text}</span>
              {entry.failure && (
                <p className="send-error" role="alert">
                  Not sent yet: {entry.failure}
                </p>
              )}
              <div className="queued-prompt-actions">
                <button type="button" onClick={() => setEditing({ id: entry.id, text: entry.text })}>
                  Edit
                </button>
                <button
                  type="button"
                  className="queued-prompt-withdraw"
                  onClick={() => connection.onQueueWithdraw(entry.id)}
                >
                  Withdraw
                </button>
              </div>
            </li>
          )
        )}
      </ul>
    </div>
  )
}

/**
 * Multiline text, a microphone and a send button, with the desktop's slash-command list above them;
 * no mentions, no drafts sync.
 * While a turn is working the button says Queue: the host holds the message and delivers it when
 * the turn ends, never steering it into a turn in flight. A refused or unconfirmed send puts the
 * text straight back and reports the reason.
 *
 * Dictation lands in the draft, after whatever is already there, and never sends: on a phone the
 * transcript needs reading at least as much as on the desktop.
 */
function Composer({ connection, host }: { connection: ChatConnection; host: SavedHost }): JSX.Element {
  const blocked = sendBlockedReason(connection)
  const canSend = canSendDraft(connection)
  const failure = connection.send.status === 'failed' ? connection.send.message : null
  const [voice, setVoice] = useState<MobileVoiceStatus | null>(null)
  const voiceLine = voice ? voiceStatusLine(voice) : null
  const completion = useSlashCompletion(
    connection.draft,
    connection.transcript?.commands ?? [],
    connection.onDraftChange,
    connection.onAcceptCommand
  )

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault()
        connection.onSend()
      }}
    >
      {failure && (
        <p className="send-error" role="alert">
          {failure}
        </p>
      )}
      {completion.list}
      <div className="composer-row">
        <MobileVoiceInput
          host={host}
          onTranscript={(text) => connection.onDraftChange(appendDictation(connection.draft, text))}
          onStatus={setVoice}
        />
        <textarea
          {...completion.textarea}
          className="composer-input"
          value={connection.draft}
          rows={1}
          // The phone keyboard's Enter inserts a newline: on a touch composer the button is the
          // only send, so a stray return can never fire a prompt.
          placeholder={blocked ?? 'Message…'}
          aria-label="Message"
        />
        <button type="submit" className="composer-send" disabled={!canSend}>
          {connection.send.status === 'sending' ? '…' : sendWillQueue(connection) ? 'Queue' : 'Send'}
        </button>
      </div>
      {/* What the microphone heard so far, or why it stopped; the row itself stays one line. */}
      {voiceLine && (
        <p className="voice-status" data-tone={voiceLine.tone} role={voiceLine.tone === 'error' ? 'alert' : 'status'}>
          {voiceLine.text}
        </p>
      )}
      {/* Only reasons that are about the session, not about an empty box, are worth stating. */}
      {blocked && connection.send.status !== 'sending' && <p className="composer-hint">{blocked}</p>}
    </form>
  )
}

/**
 * The top of a long chat (#54): the window a snapshot carries is only the most recent part, and
 * this is where the rest is fetched, a page at a time. It loads by itself once it scrolls into view
 * - the observer is rebuilt whenever another page becomes askable, and a new observer reports at
 * once, so a reader parked at the top keeps loading until it leaves the screen - and is a button as
 * well, for a browser without `IntersectionObserver` and for retrying a refusal.
 */
function HistoryLoader({ connection }: { connection: ChatConnection }): JSX.Element | null {
  const sentinel = useRef<HTMLDivElement | null>(null)
  const available = historyAvailable(connection)
  const request = connection.historyRequest
  const askable = available && connection.phase === 'live' && request.status === 'idle'
  // What the reader holds, so the observer is rebuilt after each page lands, not only on a toggle.
  const oldest = connection.history?.start ?? connection.windowStart
  const { onLoadHistory } = connection
  useEffect(() => {
    const element = sentinel.current
    if (!askable || !element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onLoadHistory()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [askable, oldest, onLoadHistory])

  if (!available) return null
  return (
    <div ref={sentinel} className="history-loader">
      {request.status === 'loading' ? (
        <p className="activity-note" role="status">
          Loading earlier messages…
        </p>
      ) : (
        <>
          {request.status === 'failed' && (
            <p className="activity-note send-error" role="alert">
              {request.message}
            </p>
          )}
          <button type="button" className="history-load" disabled={connection.phase !== 'live'} onClick={onLoadHistory}>
            {request.status === 'failed' ? 'Try again' : 'Load earlier messages'}
          </button>
        </>
      )}
    </div>
  )
}

/**
 * One tool call: its summary line and preview always, and its whole body once the reader opens it.
 * The transcript only carries a slim copy of the call, so opening is a request over the socket
 * (`onOpenActivity`) and closing forgets the answer - whether the card is open is the connection's
 * to say, not this component's, which is why it holds no state of its own.
 */
function ActivityCard({
  item,
  connection
}: {
  item: Extract<ChatViewItem, { type: 'activity' }>
  connection: ChatConnection
}): JSX.Element {
  const body = connection.activityBodies[item.id]
  const open = body !== undefined && body.status !== 'failed'
  const text = body?.status === 'loaded' ? activityBodyText(body.activity) : null
  return (
    <div className="activity-card" data-item-key={item.key} data-state={item.state} data-open={open || undefined}>
      <button
        type="button"
        className="activity"
        data-state={item.state}
        aria-expanded={open}
        onClick={() => (open ? connection.onCloseActivity(item.id) : connection.onOpenActivity(item.id))}
      >
        <span className="activity-glyph" aria-hidden />
        <span className="activity-copy">
          <span className="activity-label">{item.label}</span>
          {!open && item.preview && <small className="activity-preview">{item.preview}</small>}
        </span>
      </button>
      {body?.status === 'loading' && <p className="activity-note">Loading…</p>}
      {body?.status === 'failed' && (
        <p className="activity-note send-error" role="alert">
          {body.message}{' '}
          <button type="button" className="activity-retry" onClick={() => connection.onOpenActivity(item.id)}>
            Try again
          </button>
        </p>
      )}
      {text !== null && activityBodyStale(connection, item.id) && (
        <p className="activity-note">This call has changed since you opened it. Close and reopen it to refresh.</p>
      )}
      {text !== null &&
        (text.length > 0 ? (
          <pre className="activity-body">{text}</pre>
        ) : (
          <p className="activity-note">This tool call produced no output.</p>
        ))}
    </div>
  )
}

function TranscriptItem({
  item,
  connection,
  host,
  orchestrator
}: {
  item: ChatViewItem
  connection: ChatConnection
  host: SavedHost
  /** An orchestrator's chat: user-role text Toucan wrote renders dimmed. */
  orchestrator: boolean
}): JSX.Element {
  if (item.type === 'reasoning') {
    return (
      <p className="reasoning" data-item-key={item.key} data-streaming={item.streaming || undefined}>
        {item.streaming ? 'Thinking…' : 'Thought for a while'}
      </p>
    )
  }
  if (item.type === 'activity') return <ActivityCard item={item} connection={connection} />
  if (item.type === 'outcome') {
    return (
      <p className="turn-outcome" data-item-key={item.key} data-status={item.status}>
        {item.status === 'failed' ? 'Turn failed' : 'Turn cancelled'} — {item.message}
      </p>
    )
  }
  if (item.role === 'user') {
    return (
      <div
        className="bubble user"
        data-item-key={item.key}
        data-toucan-origin={(orchestrator && isToucanOriginText(item.text)) || undefined}
      >
        <ChatMarkdown host={host} text={item.text} authored />
      </div>
    )
  }
  return (
    <div
      className="bubble assistant"
      data-item-key={item.key}
      data-provisional={!item.final || undefined}
      data-streaming={item.streaming || undefined}
    >
      <ChatMarkdown host={host} text={item.text} />
    </div>
  )
}
