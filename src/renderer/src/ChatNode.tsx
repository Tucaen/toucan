import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import {
  BrainCircuit,
  CircleAlert,
  GitBranch,
  ListChecks,
  ListPlus,
  LockKeyhole,
  Network,
  Pencil,
  SendHorizontal,
  Square,
  X
} from 'lucide-react'
import MarkdownMessage from './MarkdownMessage'
import { ImageAttachments } from './ImageAttachments'
import WorktreeBadge from './WorktreeBadge'
import JevReachabilityNote from './JevReachabilityNote'
import OrchestrationControls from './OrchestrationControls'
import OrchestrationQuestionsStrip from './OrchestrationQuestionsStrip'
import {
  LINEAGE_SOURCE_HANDLE,
  LINEAGE_TARGET_HANDLE,
  branchBlockedReason,
  offersBranchAction
} from './conversation-lineage'
import {
  type AgentActivity,
  type AgentAuthMethod,
  type AgentCommand,
  type AgentDecisionRequest,
  type AgentDecisionResponseContent,
  type AgentEffortState,
  type AgentModeState,
  type AgentModelState,
  type AgentPlanEntry,
  type AgentTurnOutcome
} from '../../shared/agent'
import { isNearScrollBottom } from './chat-scroll-follow'
import FindBar, { useMutationContentKey } from './FindBar'
import { useNodeSearchRequest } from './node-search-context'
import {
  formatToolDuration,
  resolveToolCardExpanded,
  toolCardElapsed,
  toolCardIsTiming,
  toolCardStatusLabel,
  type ToolCardChoice
} from './tool-card'
import { TOOL_CARD_LINE_BUDGET, toolCardFamilyFor } from './tool-card-families'
import { FileOperationBody, fileOperationCard } from './FileOperationCard'
import { ShellLaunchesContext } from './ShellExecutionCard'
import { indexShellLaunches } from './shell-execution'
import { SessionCommandsContext } from './skill-invocation'
import { SubagentActivitiesContext, indexSubagentActivities } from './subagent-task'
import { worklogActivities } from './worklog-activities'
import { formatReasoningSize, mergeReasoningEntries, reasoningTailLine, type ReasoningBlock } from './reasoning-blocks'
import { WorkspaceRootsContext } from './workspace-root'
import type { TerminalCanvasNode } from './canvas-workspace'
import NodeFitAction from './NodeFitAction'
import { SessionConnectionsButton } from './SessionConnections'
import { imageAttachmentSource, imageFilesFromClipboard, type AgentImageAttachment } from './image-attachment'
import { classifyAssistantMessage } from './decision-message'
import { SelectorPicker, pickerCopy } from './SelectorPicker'
import ComposerSettingsMenu, { type ComposerCommandGuard } from './ComposerSettingsMenu'
import NodeBorderResizer from './NodeBorderResizer'
import { CHAT_NODE_MIN_HEIGHT, CHAT_NODE_MIN_WIDTH } from './node-size-limits'
import UnreadToggle from './UnreadToggle'
import SessionUsageBar from './SessionUsageBar'
import CheckoutBranchChip from './CheckoutBranchChip'
import { useCheckoutBranch } from './use-checkout-branch'
import { describeGitBranch } from '../../shared/git-branch'
import { ProviderRateLimitsContext } from './provider-rate-limits'
import { SessionMessagingContext } from './session-messaging-context'
import {
  PendingSessionMessages,
  SessionMessageCard,
  SessionMessagingNoticeCard,
  type ChatMessagingProps
} from './SessionMessagingEntries'
import { messagingCliOutput, placeSessionMessages } from './session-messaging-placement'
import { messagingEntriesFor, messagingNoticesFor } from './session-messaging-view'
import { describeSessionUsage } from '../../shared/session-usage'
import VoiceInput from './VoiceInput'
import { dictationContext } from './voice-transcript'
import { recentMentionPaths } from './file-mention-completion'
import { composerSendKeyLabels } from './composer-keys'
import { useComposerSendKey } from './composer-send-key-context'
import { useCommandGuardGloballyOff } from './command-guard-context'
import { useRoutineDelegation } from './routine-delegation-context'
import { routineDelegationRequest, type AgentRoutineDelegation } from '../../shared/routine-delegation'
import { ORCHESTRATOR_ROLE } from '../../shared/orchestration'
import { isToucanOriginText } from '../../shared/toucan-origin'
import { parseSessionMessagePrompt } from '../../shared/session-messaging'
import { usePromptEditor, type ComposerFileMentions } from './use-prompt-editor'
import PromptTextarea from './PromptTextarea'
import ComposerQueue from './ComposerQueue'
import { ScheduledMessageList, ScheduleMessageControl, type ComposerScheduleProps } from './ComposerSchedule'
import { useScheduledMessages } from './use-scheduled-messages'
import ChatSessionControls from './ChatSessionControls'
import StructuredDecisionPanel from './StructuredDecisionPanel'
import { useConversationReporting } from './use-conversation-reporting'
import { useOrchestrationWaiting } from './useOrchestrationWaiting'
import SessionKindIcon from './SessionKindIcon'
import type { QueuedPrompt } from './prompt-outbox'
import {
  agentTranscriptEntryKey,
  isDeliveredPrompt,
  placeOutcomesByTurn,
  useAgentConversation,
  type AgentApprovalState,
  type AgentChatMessage,
  type AgentTranscriptEntry
} from './use-agent-conversation'
import type { AgentProvider } from '../../shared/agent-provider'
import type { ScheduledMessage } from '../../shared/scheduled-message'

interface FlatChatViewProps {
  provider: AgentProvider
  messages: AgentChatMessage[]
  activities: AgentActivity[]
  outcomes?: AgentTurnOutcome[]
  transcript?: AgentTranscriptEntry[]
  plan: AgentPlanEntry[]
  approval: AgentApprovalState | null
  decisionRequest?: AgentDecisionRequest | null
  authMethods: AgentAuthMethod[]
  authLink: string | null
  reauthenticating: boolean
  status: string
  detail?: string
  draft: string
  imageSupport: boolean
  attachments: AgentImageAttachment[]
  /** Follow-ups still held in the renderer while a turn runs; see prompt-outbox.ts. */
  queued: QueuedPrompt[]
  /**
   * The slash commands and skills the connected session advertises over ACP. Optional because a
   * chat view renders perfectly well before an agent has published any - the completion simply
   * has nothing to offer until then.
   */
  commands?: AgentCommand[]
  /**
   * Where the composer's `@` picker reads its files from. Optional because a chat view renders
   * perfectly well without one - the completion simply has nothing to offer.
   */
  fileMentions?: ComposerFileMentions
  /**
   * The directories tool cards shorten absolute paths against: the one the agent runs in (the
   * worktree when the node has one) and the project checkout. A path under none of them keeps
   * its full form rather than a relative one that would point at the wrong tree.
   */
  workspaceRoots?: readonly string[]
  addImages(files: File[] | FileList): Promise<void>
  removeAttachment(id: string): void
  submit(event: FormEvent, prompt: string, onPrepared?: () => void): void
  sendMessage(text: string): void
  editQueued(id: string, text: string): void
  withdrawQueued(id: string): void
  sendQueuedNow(id: string): void
  cancel(): void
  authenticate(methodId: string): void
  submitAuthCode(code: string): Promise<boolean>
  openAuthLink(url: string): void
  resolveApproval(approvalId: string, optionId?: string): void
  resolveElicitation?(requestId: string, content?: AgentDecisionResponseContent): void
  /** Persists the unsent draft; debounced by the prompt editor, so it costs one write per pause. */
  onDraftChange?(draft: string): void
  /**
   * Messages set aside for a later time, and how to schedule another. Optional because a chat
   * view renders perfectly well without one - the composer simply offers no clock.
   */
  schedule?: ComposerScheduleProps
  // The agent-reported selectors, rendered as the composer's toolbar. Optional because a chat
  // view is perfectly renderable before (or without) an adapter reporting any of them.
  modes?: AgentModeState | null
  models?: AgentModelState | null
  efforts?: AgentEffortState | null
  /** What the running session's adapter actually launched with; the preference is only a request. */
  routineDelegation?: AgentRoutineDelegation | null
  /** This node's command guard switch; absent when the node cannot persist one. */
  commandGuard?: ComposerCommandGuard
  selectorsDisabled?: boolean
  /** Why the model picker alone is closed (a turn in flight), in the words `setModel` would refuse with. */
  modelChangeBlocked?: string | null
  selectMode?(modeId: string): unknown
  selectModel?(modelId: string): void
  selectEffort?(effortId: string): void
}

export type ChatTranscriptProps = Pick<
  FlatChatViewProps,
  'provider' | 'messages' | 'activities' | 'outcomes' | 'transcript' | 'plan' | 'workspaceRoots' | 'commands'
>

export type ChatComposerProps = Pick<
  FlatChatViewProps,
  | 'draft'
  | 'imageSupport'
  | 'attachments'
  | 'queued'
  | 'addImages'
  | 'removeAttachment'
  | 'submit'
  | 'editQueued'
  | 'withdrawQueued'
  | 'sendQueuedNow'
  | 'cancel'
  | 'onDraftChange'
  | 'schedule'
  | 'fileMentions'
  | 'modes'
  | 'models'
  | 'efforts'
  | 'routineDelegation'
  | 'commandGuard'
  | 'selectorsDisabled'
  | 'modelChangeBlocked'
  | 'selectMode'
  | 'selectModel'
  | 'selectEffort'
>

export type ChatPendingProps = Pick<
  FlatChatViewProps,
  | 'approval'
  | 'decisionRequest'
  | 'resolveApproval'
  | 'resolveElicitation'
  | 'authMethods'
  | 'authLink'
  | 'reauthenticating'
  | 'authenticate'
  | 'submitAuthCode'
  | 'openAuthLink'
>

/**
 * The session group of the ChatView contract: live status plus the view choices ChatNode owns.
 * Distinct from `ChatSessionControlsProps` in ChatSessionControls.tsx, which is that component's
 * own (Focus-toggle) contract.
 */
export type ChatSessionProps = Pick<FlatChatViewProps, 'status' | 'detail'> & {
  focusMode: boolean
  /** An orchestrator's chat: user-role text Toucan wrote (wakes, notices) renders dimmed. */
  orchestrator?: boolean
  setFocusMode(enabled: boolean): void
  focusShortcutEnabled?: boolean
  empty?: { icon: ReactNode; title: string; description: string }
  statusBar?: ReactNode
  /** Pinned at the top of the transcript's scroll area, outside the messages (the orchestrator's open questions). */
  pinned?: ReactNode
  /** Relaunches an `exited` session in place; absent where the view has no session to relaunch. */
  relaunch?(): void
}

/**
 * The transcript's find bar, as ChatNode drives it: whether it is open, a signal that re-focuses
 * an already-open bar on a repeated Ctrl+F, and how it closes. Optional because a chat view
 * renders perfectly well without a search - a dormant node's resume panel, for one, has none.
 */
export interface ChatSearchProps {
  open: boolean
  openSignal: number
  label: string
  onClose(): void
}

/** Cohesive boundaries assembled by ChatNode; feature components receive only their own contract. */
export interface ChatViewProps {
  transcript: ChatTranscriptProps
  composer: ChatComposerProps
  pending: ChatPendingProps
  session: ChatSessionProps
  search?: ChatSearchProps
  /** Sibling-session messages (#3): the labelled entries and refusal notices of this session. */
  messaging?: ChatMessagingProps
}

const providerNames = { claude: 'Claude', codex: 'Codex' } as const

/** One stable empty list, so a node with nothing scheduled does not hand the hook a new one each render. */
const noScheduledMessages: readonly ScheduledMessage[] = []

const ProviderChipIcon = pickerCopy.provider.icon

/** Mirrors `dispatchText`'s guard in use-agent-conversation.ts so a click can't silently no-op. */
function isSendDisabled(status: FlatChatViewProps['status']): boolean {
  return status === 'starting' || status === 'auth_required' || status === 'exited'
}

/**
 * Whether the composer itself refuses input, which is a narrower thing than refusing to send. A
 * session that is still `starting` will take a prompt the moment it is ready, so the captain may
 * type - and be focused - while it comes up; only the send is held back. `auth_required` and
 * `exited` are the states where typing leads nowhere, because no amount of waiting turns the
 * draft into a sent prompt.
 */
function isTypingDisabled(status: FlatChatViewProps['status']): boolean {
  return status === 'auth_required' || status === 'exited'
}

function EmptyConversation({ provider }: Pick<FlatChatViewProps, 'provider'>): JSX.Element {
  return (
    <div className="chat-empty">
      <span>
        <SessionKindIcon kind={provider} />
      </span>
      <strong>Start a conversation</strong>
      <p>Ask {providerNames[provider]} to explore, explain, or change this project.</p>
    </div>
  )
}

function AttachmentPreview(props: {
  attachments: AgentImageAttachment[]
  removeAttachment(id: string): void
}): JSX.Element | null {
  if (props.attachments.length === 0) return null
  return (
    <div className="composer-attachments">
      {props.attachments.map((attachment) => (
        <div className="composer-attachment" key={attachment.id}>
          <img src={imageAttachmentSource(attachment)} alt="Pasted attachment" />
          <button
            type="button"
            className="composer-attachment-remove"
            aria-label="Remove attached image"
            onClick={() => props.removeAttachment(attachment.id)}
          >
            <X aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}

/**
 * The three pickers a conversation is steered with turn by turn - model, thinking effort and
 * permission mode - plus the gear that holds everything set once and then left alone. The
 * one-time settings moved into `ComposerSettingsMenu` once the row had grown to seven chips and
 * buried the three that matter; the provider moved up into the node header, where the rest of the
 * session's identity already lives.
 */
function ComposerToolbar(
  props: Pick<
    FlatChatViewProps,
    | 'provider'
    | 'modes'
    | 'models'
    | 'efforts'
    | 'routineDelegation'
    | 'commandGuard'
    | 'selectorsDisabled'
    | 'modelChangeBlocked'
    | 'selectMode'
    | 'selectModel'
    | 'selectEffort'
  >
): JSX.Element {
  const disabled = props.selectorsDisabled ?? false
  return (
    <div className="composer-toolbar" role="group" aria-label="Conversation settings">
      {props.models && props.selectModel && (
        <SelectorPicker
          kind="model"
          options={props.models.availableModels}
          selectedId={props.models.currentModelId}
          // Closed for a turn in flight on top of the shared rule: a conversation keeps one model
          // for a whole turn, which is not true of the selectors either side of it.
          disabled={disabled || Boolean(props.modelChangeBlocked)}
          disabledHint={props.modelChangeBlocked ?? undefined}
          select={props.selectModel}
        />
      )}
      {props.efforts && props.selectEffort && (
        <SelectorPicker
          kind="effort"
          options={props.efforts.availableEfforts}
          selectedId={props.efforts.currentEffortId}
          disabled={disabled}
          select={props.selectEffort}
        />
      )}
      {props.modes && props.selectMode && (
        <SelectorPicker
          kind="permission"
          options={props.modes.availableModes}
          selectedId={props.modes.currentModeId}
          disabled={disabled}
          select={props.selectMode}
        />
      )}
      <ComposerSettingsMenu
        provider={props.provider}
        routineDelegation={props.routineDelegation}
        commandGuard={props.commandGuard}
      />
    </div>
  )
}

type ComposerProps = ChatComposerProps &
  Pick<ChatTranscriptProps, 'provider' | 'messages' | 'commands'> &
  Pick<ChatSessionProps, 'status' | 'detail'>

/**
 * Rendering only: the queue chips, the attachment strip, the notices and the footer around one
 * prompt editor. Everything about the text - draft, caret, history, both completion pickers and
 * the keys - belongs to `usePromptEditor`, and `PromptTextarea` renders it.
 */
export function Composer(props: ComposerProps): JSX.Element {
  const busy = props.status === 'working'
  const sendDisabled = isSendDisabled(props.status)
  const typingDisabled = isTypingDisabled(props.status)
  const { sendKey } = useComposerSendKey()
  // A conversation loaded from disk already shows what was asked; ArrowUp should be able to walk
  // back through it too, rather than starting blank above a full transcript.
  const sentPrompts = useMemo(
    () => props.messages.filter((message) => message.role === 'user').map((message) => message.text),
    [props.messages]
  )
  const editor = usePromptEditor({
    draft: props.draft,
    onDraftChange: props.onDraftChange,
    commands: props.commands ?? [],
    fileMentions: props.fileMentions,
    sentPrompts,
    sendKey,
    disabled: typingDisabled,
    submit: props.submit
  })
  const [pasteBlocked, setPasteBlocked] = useState(false)
  const schedule = props.schedule

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = imageFilesFromClipboard(event.clipboardData?.items)
    if (files.length === 0) return
    event.preventDefault()
    if (!props.imageSupport) {
      setPasteBlocked(true)
      return
    }
    setPasteBlocked(false)
    void props.addImages(files)
  }

  return (
    <form className="chat-composer nodrag" onSubmit={editor.submit}>
      {props.schedule && <ScheduledMessageList schedule={props.schedule} canSendNow={!sendDisabled} />}
      <ComposerQueue
        queued={props.queued}
        stranded={sendDisabled}
        editQueued={props.editQueued}
        withdrawQueued={props.withdrawQueued}
        sendQueuedNow={props.sendQueuedNow}
      />
      <AttachmentPreview attachments={props.attachments} removeAttachment={props.removeAttachment} />
      {pasteBlocked && <small className="composer-paste-blocked">This agent doesn't support image attachments.</small>}
      {(props.detail || busy) && (
        <div className="composer-notices" role="status" aria-live="polite">
          {props.detail && <small className="composer-status">{props.detail}</small>}
          {busy && <small className="composer-queue-hint">Agent is working... your message will be queued</small>}
        </div>
      )}
      <div className="chat-composer-row">
        <PromptTextarea
          editor={editor}
          placeholder="Message the agent..."
          onPaste={handlePaste}
          onEdit={() => setPasteBlocked(false)}
        />
      </div>
      {/* Dictation, stop, and send sit in the footer rather than beside the textarea: stretched
          alongside a growing input they ballooned with it. */}
      <div className="composer-footer">
        <ComposerToolbar
          provider={props.provider}
          modes={props.modes}
          models={props.models}
          efforts={props.efforts}
          routineDelegation={props.routineDelegation}
          commandGuard={props.commandGuard}
          selectorsDisabled={props.selectorsDisabled}
          modelChangeBlocked={props.modelChangeBlocked}
          selectMode={props.selectMode}
          selectModel={props.selectModel}
          selectEffort={props.selectEffort}
        />
        <div className="composer-actions">
          <VoiceInput
            draft={editor.draft}
            disabled={typingDisabled}
            textareaRef={editor.textareaRef}
            setDraft={editor.setDraft}
            context={dictationContext(editor.draft, props.messages)}
          />
          {schedule && (
            <ScheduleMessageControl
              disabled={(editor.blank && props.attachments.length === 0) || typingDisabled}
              onSchedule={(deliverAt) => editor.take((prompt) => schedule.schedule(prompt, deliverAt))}
            />
          )}
          {busy && (
            <button
              type="button"
              className="stop-agent"
              aria-label="Stop"
              title="Stop the agent"
              onClick={props.cancel}
            >
              <Square aria-hidden="true" />
            </button>
          )}
          <button
            type="submit"
            className="composer-send"
            aria-label={busy ? 'Queue' : 'Send'}
            title={composerSendKeyLabels[sendKey].description}
            disabled={(editor.blank && props.attachments.length === 0) || sendDisabled}
          >
            {busy ? <ListPlus aria-hidden="true" /> : <SendHorizontal aria-hidden="true" />}
          </button>
        </div>
      </div>
    </form>
  )
}
function AuthPanel(
  props: Pick<
    FlatChatViewProps,
    'provider' | 'authMethods' | 'authLink' | 'reauthenticating' | 'authenticate' | 'submitAuthCode' | 'openAuthLink'
  >
): JSX.Element {
  const titleId = useId()
  const descriptionId = useId()
  const codeInputId = useId()
  const [authCode, setAuthCode] = useState('')
  const [submittingCode, setSubmittingCode] = useState(false)
  const [codeError, setCodeError] = useState<string>()
  // Deliberately not a dialog: the panel sits inline in the node and the canvas around it stays
  // usable, so `aria-modal` would promise a modality (focus containment, background inertness)
  // nothing here delivers (#231). A labelled region announces itself without lying about it.
  const dialogProps = {
    className: 'chat-auth-panel nodrag nopan',
    'aria-labelledby': titleId,
    'aria-describedby': descriptionId
  } as const

  // Even with no auth methods to offer (shouldn't happen, but silently rendering nothing would
  // strand the user with only the transient error text below the composer and no visible
  // affordance at all), keep the panel itself always present while auth is required.
  if (props.authMethods.length === 0) {
    return (
      <section {...dialogProps}>
        <div className="chat-auth-card">
          <LockKeyhole className="auth-lock" aria-hidden="true" />
          <div>
            <strong id={titleId}>Sign in to {providerNames[props.provider]}</strong>
            <p id={descriptionId}>
              No sign-in method is available for this session. Restart the conversation to try again.
            </p>
          </div>
        </div>
      </section>
    )
  }
  const subscriptionMethods = props.authMethods.filter(
    (method) =>
      method.name.toLocaleLowerCase().includes('chatgpt') ||
      method.name.toLocaleLowerCase().includes('subscription') ||
      method.name.toLocaleLowerCase().includes('claude')
  )
  const method = subscriptionMethods[0] ?? props.authMethods[0]
  return (
    <section {...dialogProps}>
      <div className="chat-auth-card">
        <LockKeyhole className="auth-lock" aria-hidden="true" />
        <div>
          <strong id={titleId}>Sign in to {providerNames[props.provider]}</strong>
          <p id={descriptionId}>Connect your existing subscription to enable messages and voice input.</p>
          <button type="button" disabled={props.reauthenticating} onClick={() => props.authenticate(method.id)}>
            {props.reauthenticating ? 'Signing in…' : method.name}
          </button>
          {props.authLink && (
            <>
              <p className="auth-link">
                Finish signing in in your browser.{' '}
                <button type="button" className="auth-link-button" onClick={() => props.openAuthLink(props.authLink!)}>
                  Open the sign-in link again
                </button>
              </p>
              {method.type === 'terminal' && props.reauthenticating && (
                <form
                  className="auth-code-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const code = authCode.trim()
                    if (!code || submittingCode) return
                    setCodeError(undefined)
                    setSubmittingCode(true)
                    void props.submitAuthCode(code).then((sent) => {
                      if (sent) setAuthCode('')
                      else setCodeError('Toucan could not send the code. Start sign-in again and retry.')
                      setSubmittingCode(false)
                    })
                  }}
                >
                  <label htmlFor={codeInputId}>Paste the code shown in your browser</label>
                  <small>Only needed if the browser asks you to paste a code back into Toucan.</small>
                  <div>
                    <input
                      id={codeInputId}
                      type="text"
                      autoComplete="one-time-code"
                      spellCheck="false"
                      autoFocus
                      value={authCode}
                      onChange={(event) => setAuthCode(event.target.value)}
                    />
                    <button type="submit" disabled={submittingCode || !authCode.trim()}>
                      {submittingCode ? 'Submitting…' : 'Submit code'}
                    </button>
                  </div>
                  {codeError && (
                    <small className="auth-code-error" role="alert">
                      {codeError}
                    </small>
                  )}
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}

function ApprovalPanel(props: Pick<FlatChatViewProps, 'approval' | 'resolveApproval'>): JSX.Element | null {
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(null)
  if (!props.approval) return null
  const showAll = expandedApprovalId === props.approval.id
  const diff = props.approval.activity
    ? fileOperationCard(props.approval.activity, showAll ? null : TOOL_CARD_LINE_BUDGET)
    : null
  return (
    <section className="chat-approval-panel">
      <span>Permission requested</span>
      <strong>{props.approval.title}</strong>
      {diff && (
        <div className="chat-approval-diff">
          <FileOperationBody operation={diff.operation} blocks={diff.blocks} />
          {diff.hiddenLines > 0 && (
            <button
              type="button"
              className="activity-show-more"
              onClick={() => setExpandedApprovalId(props.approval!.id)}
            >
              Show {diff.hiddenLines} more lines
            </button>
          )}
          {showAll && (
            <button type="button" className="activity-show-more" onClick={() => setExpandedApprovalId(null)}>
              Show less
            </button>
          )}
        </div>
      )}
      <div>
        {props.approval.options.map((option) => (
          <button
            type="button"
            data-kind={option.kind}
            key={option.id}
            onClick={() => props.resolveApproval(props.approval!.id, option.id)}
          >
            {option.label}
          </button>
        ))}
        <button type="button" onClick={() => props.resolveApproval(props.approval!.id)}>
          Cancel
        </button>
      </div>
    </section>
  )
}

/**
 * Classifies assistant replies for visual tone (see decision-message.ts). Memoized because the
 * transcript re-renders per streaming chunk while only the streaming entry's props change.
 */
const ChatMessageCard = memo(function ChatMessageCard(props: {
  message: AgentChatMessage
  /** An orchestrator's chat: user-role text Toucan wrote (wakes, notices) renders dimmed. */
  orchestrator?: boolean
}): JSX.Element {
  const { message } = props
  const fromToucan = props.orchestrator === true && message.role === 'user' && isToucanOriginText(message.text)
  const tone = message.role === 'assistant' ? classifyAssistantMessage(message.text) : 'normal'
  const images = message.images ?? []
  const timestamp =
    message.receivedAt === undefined
      ? undefined
      : new Date(message.receivedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <article
      className={`chat-message ${message.role}${message.queued ? ' queued' : ''}${message.failed ? ' failed' : ''}${fromToucan ? ' toucan-origin' : ''}`}
      data-tone={tone}
      data-presentation={message.presentation}
      title={timestamp}
    >
      <div>
        {message.presentation === 'progress' && <small className="progress-label">Progress</small>}
        {/* An image-only message is the one case that renders no markdown body: `.markdown-body`
            is emitted even for empty text, and an empty one would sit above the thumbnails as
            dead space. Every other message keeps its body, so nothing else's layout moves. */}
        {!(images.length > 0 && !message.text) && (
          <MarkdownMessage text={message.text} authored={message.role === 'user'} />
        )}
        <ImageAttachments images={images} />
        {message.failed ? (
          <small className="failed-badge">Not sent — delivery was rejected</small>
        ) : (
          message.queued && <small className="queued-badge">Queued — will send once the agent is free</small>
        )}
      </div>
    </article>
  )
})

const TurnOutcomeCard = memo(function TurnOutcomeCard({ outcome }: { outcome: AgentTurnOutcome }): JSX.Element {
  const failed = outcome.status === 'failed'
  return (
    <article className="turn-outcome" data-status={outcome.status} role={failed ? 'alert' : 'status'}>
      <strong>{failed ? 'Turn failed' : 'Turn cancelled'}</strong>
      <MarkdownMessage text={outcome.message} />
    </article>
  )
})

/**
 * Re-renders once a second, but only while something is actually being timed - a rail full of
 * finished cards must not keep a timer alive.
 */
function useElapsedClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  return now
}

/**
 * The shell every tool card sits in. It owns all the chrome - icon, one-line summary, status,
 * elapsed duration, collapse, and the bounded-height body with its "show more" - and delegates
 * only the summary and the body to the activity's family (see `tool-card-families.tsx`), so a
 * per-tool card never re-implements any of this.
 */
const ActivityCard = memo(function ActivityCard({ activity }: { activity: AgentActivity }): JSX.Element {
  const family = toolCardFamilyFor(activity)
  const [choice, setChoice] = useState<ToolCardChoice | undefined>(undefined)
  const [showAll, setShowAll] = useState(false)
  const expanded = resolveToolCardExpanded(activity.status, choice)
  const now = useElapsedClock(toolCardIsTiming(activity))
  const duration = formatToolDuration(toolCardElapsed(activity, now))
  const body = expanded ? family.body(activity, showAll ? null : TOOL_CARD_LINE_BUDGET) : null
  return (
    <article className="activity-card" data-status={activity.status} data-family={family.id} data-expanded={expanded}>
      <button
        type="button"
        className="activity-header"
        aria-expanded={expanded}
        onClick={() => setChoice({ expanded: !expanded, status: activity.status })}
      >
        <span className="activity-icon">{family.icon(activity)}</span>
        <strong className="tool-summary">{family.summary(activity)}</strong>
        {duration && <small className="activity-duration">{duration}</small>}
        <span className="activity-state">{toolCardStatusLabel(activity.status)}</span>
      </button>
      {/* Outside the collapsible body on purpose: a settled card collapses itself, and an image
          the tool produced is the output, not a detail behind a disclosure. Outside the family
          too - any tool may return an image, so the shell owns it rather than each family. */}
      {activity.images && <ImageAttachments images={activity.images} label="Generated image" />}
      {body && (
        <div className="activity-body">
          {body.content}
          {body.hiddenLines > 0 && (
            <button type="button" className="activity-show-more" onClick={() => setShowAll(true)}>
              Show {body.hiddenLines} more lines
            </button>
          )}
          {showAll && (
            <button type="button" className="activity-show-more" onClick={() => setShowAll(false)}>
              Show less
            </button>
          )}
        </div>
      )}
    </article>
  )
})

/**
 * One deliberation, however many thought messages it arrived as. Expansion is owned by `ChatView`
 * rather than by this component: Focus mode unmounts these cards, and local state would forget a
 * block the reader had deliberately opened. `onToggle` takes the block's id so `ChatView` can pass
 * one stable callback; the memo then skips these cards on non-transcript renders (blocks are
 * rebuilt whenever the transcript itself changes, so streaming still re-renders them).
 */
const ReasoningCard = memo(function ReasoningCard({
  block,
  expanded,
  onToggle
}: {
  block: ReasoningBlock
  expanded: boolean
  onToggle(id: string): void
}): JSX.Element {
  const size = formatReasoningSize(block.estimatedTokens)
  // Collapsed, a streaming block would otherwise be indistinguishable from a finished one, so the
  // newest line of reasoning stands in for progress until the block is expanded anyway.
  const preview = block.streaming && !expanded ? reasoningTailLine(block.text) : ''
  // One word for both the visible heading and the accessible name, so a screen reader is never
  // told "Reasoning" while the card reads "Thinking".
  const heading = block.streaming ? 'Thinking' : 'Reasoning'
  return (
    <article
      className="activity-card thought-card"
      data-family="reasoning"
      data-expanded={expanded}
      data-streaming={block.streaming}
    >
      <button
        type="button"
        className="activity-header"
        aria-label={heading}
        aria-expanded={expanded}
        onClick={() => onToggle(block.id)}
      >
        <span className="activity-icon">
          <BrainCircuit aria-hidden="true" />
        </span>
        <strong>{heading}</strong>
        {block.chunkIds.length > 1 && <small className="thought-count">{block.chunkIds.length} thoughts</small>}
        {size && <span className="activity-state">{size}</span>}
      </button>
      {preview && <p className="thought-preview">{preview}</p>}
      {expanded && (
        <div className="activity-body">
          <MarkdownMessage text={block.text} />
        </div>
      )}
    </article>
  )
})

const PlanCard = memo(function PlanCard({ plan }: { plan: AgentPlanEntry[] }): JSX.Element {
  const [expanded, setExpanded] = useState(true)
  return (
    <article className="activity-card plan-card" data-family="plan" data-expanded={expanded}>
      <button
        type="button"
        className="activity-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="activity-icon">
          <ListChecks aria-hidden="true" />
        </span>
        <strong>Plan</strong>
        <span className="activity-state">{plan.length} steps</span>
      </button>
      {expanded && (
        <div className="activity-body">
          <ol className="plan-list">
            {plan.map((entry, index) => (
              <li data-status={entry.status} key={`${index}-${entry.content}`}>
                {entry.content}
              </li>
            ))}
          </ol>
        </div>
      )}
    </article>
  )
})

/**
 * Keeps the chat scroll container pinned to the bottom on initial load and as new content
 * streams in, but only while the user hasn't deliberately scrolled up to read history - a
 * message arriving shouldn't yank them back down mid-read.
 */
function useStickToBottom(followDeps: readonly unknown[]): {
  ref: RefObject<HTMLDivElement>
  onScroll(): void
} {
  const ref = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)

  useLayoutEffect(() => {
    const element = ref.current
    if (element && stickToBottomRef.current) element.scrollTop = element.scrollHeight
    // The dependency list is the caller's: what "new content" means differs per chat node, and the
    // rule can only verify a list written out at the hook call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, followDeps)

  return {
    ref,
    onScroll: () => {
      const element = ref.current
      if (element) stickToBottomRef.current = isNearScrollBottom(element)
    }
  }
}

/** The find bar's default distance from the chat's top, used whenever nothing is pinned above it. */
const FIND_BAR_TOP = 40
/** The gap between pinned content's bottom edge and the find bar. */
const FIND_BAR_GAP = 8

/**
 * Keeps the find bar clear of pinned content (the orchestrator's open questions), which is sticky
 * at the top of the scroll area and grows or shrinks as questions open and close. The bar floats over
 * the chat rather than inside the scroll area, so the offset is written to the chat root as a CSS
 * variable the bar's rule reads; nothing re-renders on a resize. The pinned area is sticky at the top of the
 * scroll area, so its position only changes when its own height does. With nothing pinned, or a pinned area that holds nothing yet, the variable is removed and the bar keeps its default place.
 */
function useFindBarBelowPinned(
  rootRef: RefObject<HTMLDivElement>,
  pinnedRef: RefObject<HTMLDivElement>,
  hasPinned: boolean
): void {
  useLayoutEffect(() => {
    const root = rootRef.current
    const area = pinnedRef.current
    if (!root) return
    if (!area) {
      root.style.removeProperty('--find-bar-top')
      return
    }
    const place = (): void => {
      const rect = area.getBoundingClientRect()
      if (rect.height === 0) {
        root.style.removeProperty('--find-bar-top')
        return
      }
      const bottom = rect.bottom - root.getBoundingClientRect().top
      root.style.setProperty('--find-bar-top', `${Math.max(FIND_BAR_TOP, bottom + FIND_BAR_GAP)}px`)
    }
    place()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    observer?.observe(area)
    return () => observer?.disconnect()
    // `hasPinned` is the only thing that decides whether `pinnedRef` names an element to observe.
  }, [rootRef, pinnedRef, hasPinned])
}

export function ChatView(groups: ChatViewProps): JSX.Element {
  const { transcript, composer, pending, session, search, messaging } = groups
  // A subagent's tool calls arrive in the same flat feed as the parent's own; these two say
  // which card each one belongs to. Both are keyed on the ids the adapter reported, never on
  // ordering, so an activity always renders somewhere (see `worklog-activities.ts`).
  const subagentActivities = useMemo(() => indexSubagentActivities(transcript.activities), [transcript.activities])
  const inlineActivities = useMemo(
    () => worklogActivities(transcript.activities, subagentActivities, transcript.plan.length > 0),
    [transcript.activities, subagentActivities, transcript.plan.length]
  )
  const authVisible = session.status === 'auth_required' || pending.reauthenticating
  const { ref: scrollRef, onScroll } = useStickToBottom([
    transcript.messages,
    transcript.activities,
    transcript.outcomes,
    transcript.plan,
    messaging?.entries,
    messaging?.notices,
    session.focusMode,
    pending.approval,
    session.status
  ])
  // A BashOutput/KillShell card can only name its command by looking across the whole transcript, so
  // the index is built once here rather than per card. Only a launch's own reported shell id can
  // change it, so it is recomputed only when the activity list itself does.
  const shellLaunches = useMemo(() => indexShellLaunches(transcript.activities), [transcript.activities])
  const rootRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef<HTMLDivElement>(null)
  const hasPinned = Boolean(session.pinned)
  useFindBarBelowPinned(rootRef, pinnedRef, hasPinned)
  const searchContentKey = useMutationContentKey(scrollRef, search?.open ?? false)
  const messagingEntries = messaging?.entries
  const messagingNotices = messaging?.notices
  const { rows: transcriptEntries, pending: pendingMessages } = useMemo(() => {
    const entries = [
      ...transcript.messages.map((message) => ({
        type: 'message' as const,
        key: agentTranscriptEntryKey({ type: 'message', id: message.id, role: message.role }),
        message
      })),
      ...inlineActivities.map((activity) => ({
        type: 'activity' as const,
        key: agentTranscriptEntryKey({ type: 'activity', id: activity.id }),
        activity
      })),
      ...(transcript.outcomes ?? []).map((outcome) => ({
        type: 'outcome' as const,
        key: agentTranscriptEntryKey({ type: 'outcome', id: outcome.id }),
        outcome
      }))
    ]
    const byKey = new Map(entries.map((entry) => [entry.key, entry]))
    const ordered = (transcript.transcript ?? []).flatMap((entry) => {
      const key = agentTranscriptEntryKey(entry)
      const match = byKey.get(key)
      if (!match) return []
      byKey.delete(key)
      return [match]
    })
    const unordered = [...byKey.values()]
    const placed = placeOutcomesByTurn(
      ordered,
      unordered.flatMap((entry) => (entry.type === 'outcome' ? [{ turn: entry.outcome.turn, entry }] : [])),
      (entry) => entry.type === 'message' && isDeliveredPrompt(entry.message)
    )
    const withMessages = placeSessionMessages(
      [...placed, ...unordered.filter((entry) => entry.type !== 'outcome')],
      (entry) => {
        if (entry.type === 'activity') {
          return { seenAt: entry.activity.startedAt, cliOutput: messagingCliOutput(entry.activity) }
        }
        if (entry.type === 'outcome') return {}
        const { message } = entry
        const prompt = isDeliveredPrompt(message)
        return {
          seenAt: message.receivedAt,
          prompt,
          delivered: prompt ? parseSessionMessagePrompt(message.text) : undefined,
          answer: message.role === 'assistant' ? message.text : undefined
        }
      },
      messagingEntries ?? [],
      messagingNotices ?? []
    )
    // Merging is a transcript-order concern, not a message-list one: what separates two
    // deliberations is the tool call or the prose that landed between them.
    const rows = mergeReasoningEntries(
      withMessages.rows,
      (entry) =>
        entry.type === 'message' && entry.message.role === 'thought'
          ? { id: entry.message.id, text: entry.message.text }
          : null,
      { working: session.status === 'working' }
    )
    return { rows, pending: withMessages.pending }
  }, [
    inlineActivities,
    messagingEntries,
    messagingNotices,
    session.status,
    transcript.messages,
    transcript.outcomes,
    transcript.transcript
  ])
  // Keyed on a block's id, which is its first chunk's id and so survives the block growing.
  const [expandedReasoning, setExpandedReasoning] = useState<ReadonlySet<string>>(() => new Set())
  const toggleReasoning = useCallback((id: string) => {
    setExpandedReasoning((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])
  return (
    <div
      ref={rootRef}
      className={`agent-chat ${session.focusMode ? 'focus-mode' : ''} ${session.statusBar ? 'has-status-bar' : ''} ${pending.decisionRequest ? 'has-pending-decisions' : ''} ${pendingMessages.length > 0 ? 'has-pending-messages' : ''}`}
    >
      <ChatSessionControls
        rootRef={rootRef}
        focusMode={session.focusMode}
        setFocusMode={session.setFocusMode}
        focusShortcutEnabled={session.focusShortcutEnabled}
      />
      {/* The bar searches what the transcript currently renders - a collapsed tool card's hidden
          lines are not in the DOM and are found once the reader expands it, not before. */}
      {search?.open && (
        <FindBar
          containerRef={scrollRef}
          contentKey={searchContentKey}
          openSignal={search.openSignal}
          label={search.label}
          onClose={search.onClose}
        />
      )}
      {/* Tool cards live several components deep and every one of them shortens paths against
          these roots, so they reach the cards as context rather than as a prop chain. */}
      <WorkspaceRootsContext.Provider value={transcript.workspaceRoots ?? []}>
        <ShellLaunchesContext.Provider value={shellLaunches}>
          <SubagentActivitiesContext.Provider value={subagentActivities}>
            <SessionCommandsContext.Provider value={transcript.commands ?? []}>
              <div className="chat-scroll nodrag nopan" ref={scrollRef} onScroll={onScroll}>
                {hasPinned && (
                  <div className="chat-pinned" ref={pinnedRef}>
                    {session.pinned}
                  </div>
                )}
                {!authVisible &&
                  transcript.messages.length === 0 &&
                  (transcript.outcomes?.length ?? 0) === 0 &&
                  (session.empty ? (
                    <div className="chat-empty">
                      <span>{session.empty.icon}</span>
                      <strong>{session.empty.title}</strong>
                      <p>{session.empty.description}</p>
                    </div>
                  ) : (
                    <EmptyConversation provider={transcript.provider} />
                  ))}
                {transcriptEntries.map((item) =>
                  item.kind === 'reasoning' ? (
                    !session.focusMode && (
                      <ReasoningCard
                        key={`reasoning:${item.block.id}`}
                        block={item.block}
                        expanded={expandedReasoning.has(item.block.id)}
                        onToggle={toggleReasoning}
                      />
                    )
                  ) : item.entry.type === 'activity' ? (
                    !session.focusMode && <ActivityCard activity={item.entry.activity} key={item.entry.key} />
                  ) : item.entry.type === 'outcome' ? (
                    <TurnOutcomeCard key={item.entry.key} outcome={item.entry.outcome} />
                  ) : item.entry.type === 'session-message' ? (
                    <SessionMessageCard
                      key={item.entry.key}
                      tone={item.entry.message.tone}
                      label={item.entry.message.label}
                      text={item.entry.message.text}
                      status={item.entry.message.status}
                      at={item.entry.message.at}
                    />
                  ) : item.entry.type === 'messaging-notice' ? (
                    messaging && (
                      <SessionMessagingNoticeCard
                        key={item.entry.key}
                        notice={item.entry.notice}
                        dismissNotice={messaging.dismissNotice}
                      />
                    )
                  ) : item.entry.message.presentation === 'progress' ? (
                    !session.focusMode && <ChatMessageCard key={item.entry.key} message={item.entry.message} />
                  ) : (
                    <ChatMessageCard
                      key={item.entry.key}
                      message={item.entry.message}
                      orchestrator={session.orchestrator}
                    />
                  )
                )}
                {!session.focusMode && transcript.plan.length > 0 && <PlanCard plan={transcript.plan} />}
                <ApprovalPanel approval={pending.approval} resolveApproval={pending.resolveApproval} />
              </div>
            </SessionCommandsContext.Provider>
          </SubagentActivitiesContext.Provider>
        </ShellLaunchesContext.Provider>
      </WorkspaceRootsContext.Provider>
      {pendingMessages.length > 0 && <PendingSessionMessages pending={pendingMessages} />}
      <StructuredDecisionPanel
        key={pending.decisionRequest?.id ?? 'no-structured-decision'}
        decisionRequest={pending.decisionRequest}
        resolveElicitation={pending.resolveElicitation}
      />
      {session.statusBar && <div className="agent-chat-status-bar">{session.statusBar}</div>}
      {!pending.decisionRequest && (
        <Composer
          key={transcript.provider}
          {...composer}
          provider={transcript.provider}
          messages={transcript.messages}
          commands={transcript.commands}
          status={session.status}
          detail={authVisible || (session.focusMode && session.status === 'working') ? undefined : session.detail}
        />
      )}
      {session.status === 'exited' && session.relaunch && (
        <div className="chat-exited nodrag">
          <span>The {providerNames[transcript.provider]} session ended.</span>
          <button type="button" className="resume-session" onClick={session.relaunch}>
            Resume conversation
          </button>
        </div>
      )}
      {authVisible && (
        <AuthPanel
          provider={transcript.provider}
          authMethods={pending.authMethods}
          authLink={pending.authLink}
          reauthenticating={pending.reauthenticating}
          authenticate={pending.authenticate}
          submitAuthCode={pending.submitAuthCode}
          openAuthLink={pending.openAuthLink}
        />
      )}
    </div>
  )
}

export default function ChatNode({ id, data, selected, width }: NodeProps<TerminalCanvasNode>): JSX.Element {
  const provider = data.kind === 'claude' ? 'claude' : 'codex'
  const commandGuardGloballyOff = useCommandGuardGloballyOff()
  const routineDelegationPreference = useRoutineDelegation().preference
  const conversation = useAgentConversation({
    id,
    provider,
    cwd: data.workingDirectory,
    sessionId: data.launchMode === 'resume' ? data.conversationId : undefined,
    // A branch launches once as a fork of its parent's conversation; the moment it reports a
    // conversation of its own, `launchMode` becomes `resume` and this goes quiet for good.
    forkFromSessionId: data.launchMode === 'fork' ? data.branchedFrom?.conversationId : undefined,
    permissionMode: data.preferredPermissionMode,
    modelId: data.modelId,
    effortId: data.effortId,
    // Read at session creation, so a change applies on the next safe creation or resume and
    // never cancels a turn already running under the old policy.
    routineDelegation: routineDelegationRequest(provider, routineDelegationPreference),
    // Read at session creation for the same reason, and carried for Codex too: main records the
    // request and reports back why it was withheld, rather than the node quietly dropping it.
    // Per node and read at creation too: the switch in More settings applies on the next start.
    commandGuard: data.commandGuard,
    role: data.role,
    orchestrated: data.orchestratedBy !== undefined,
    // Bumped when a terminal-context edge is adopted mid-session: the restart resumes this same
    // conversation with the read tool included (terminal-context-edges.ts).
    // …and by the Resume action of an exited node (`relaunchNonce`). Both only ever grow, so their
    // sum changes whenever either does.
    restartKey: (data.terminalContextNonce ?? 0) + (data.relaunchNonce ?? 0),
    enabled: !data.dormant,
    onSessionId: (sessionId) => data.onConversationId(id, sessionId),
    onTerminalContext: (carried) => data.onTerminalContext?.(id, carried),
    onForkSupport: (supported) => data.onForkSupport?.(id, supported),
    onModel: (modelId) => data.onModelChange(id, modelId)
  })
  const { status, messages, usage } = conversation
  // Only the fact that turns exist travels upward: it decides whether a terminal-context adoption
  // may resume this conversation or has to start it new (terminal-context-edges.ts). Unknown is
  // never reported - it is what keeps a conversation mid-replay from reading as empty.
  const { transcriptPresence } = conversation
  const onTranscriptPresence = data.onTranscriptPresence
  useEffect(() => {
    if (transcriptPresence !== undefined) onTranscriptPresence?.(id, transcriptPresence)
  }, [transcriptPresence, id, onTranscriptPresence])
  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState(data.label)
  const [titleError, setTitleError] = useState(false)
  const outcomes = useMemo(() => {
    const byId = new Map((data.turnOutcomes ?? []).map((outcome) => [outcome.id, outcome]))
    for (const outcome of conversation.outcomes) byId.set(outcome.id, outcome)
    return [...byId.values()]
  }, [conversation.outcomes, data.turnOutcomes])

  // Everything this node reports upward - attention records, sidebar status, the stall verdict,
  // the generated title, persisted outcomes, ticket activity - lives in the reporting hook; the
  // rules themselves are pure functions in conversation-reporting.ts.
  const orchestrationWaiting = useOrchestrationWaiting(
    data.role === ORCHESTRATOR_ROLE && data.conversationId
      ? { provider, conversationId: data.conversationId, nodeId: id }
      : undefined
  )
  const reporting = useConversationReporting({
    orchestrationWaiting,
    id,
    label: data.label,
    selected: selected ?? false,
    dormant: data.dormant,
    unread: data.unread ?? 0,
    unreadKind: data.unreadKind,
    // The ACP conversation once there is one; until then the node's durable session id, so an
    // early approval or failure is never persisted without any source identity at all.
    sourceId: data.conversationId ?? data.sessionId,
    conversationId: data.conversationId,
    titleSource: data.titleSource,
    orchestrator: data.role === ORCHESTRATOR_ROLE,
    persistedOutcomes: data.turnOutcomes,
    conversation,
    onAttention: data.onAttention,
    onStatusChange: data.onStatusChange,
    onTicketActivity: data.onTicketActivity,
    onTurnOutcome: data.onTurnOutcome,
    onTitleChange: data.onTitleChange
  })
  const stalled = reporting.stalled
  /**
   * The Branch action. It is absent - not disabled - where a fork cannot work at all, and disabled
   * with a reason only while the transcript it would copy is mid-turn. The rules themselves are
   * pure (conversation-lineage.ts); this node only supplies its data.
   */
  const branchable = offersBranchAction({ data })
  const branchBlocked = branchBlockedReason(reporting.nodeStatus)

  const commitTitle = (): void => {
    const title = titleDraft.trim()
    setRenaming(false)
    if (title && title !== data.label) {
      void data.onTitleChange(id, title, 'manual').then((saved) => setTitleError(!saved))
    } else setTitleDraft(data.label)
  }
  // Account usage belongs to the provider, so it arrives from App's single poll rather than from
  // this node asking for it (see provider-rate-limits.ts).
  const rateLimits = useContext(ProviderRateLimitsContext)[provider] ?? null
  const sessionMessaging = useContext(SessionMessagingContext)
  const messaging = useMemo(
    () => ({
      entries: messagingEntriesFor(sessionMessaging.view, id),
      notices: messagingNoticesFor(sessionMessaging.view, id),
      dismissNotice: sessionMessaging.dismissNotice
    }),
    [sessionMessaging, id]
  )
  // Recomputed only when a turn reports new usage or the account poll returns, never per chunk.
  const usageReadout = useMemo(() => describeSessionUsage({ usage, rateLimits }), [usage, rateLimits])
  // The branch of the checkout this node actually runs in - the project's, or its worktree's if
  // it has one. Polled here rather than carried on the node's data: it changes from outside
  // Toucan, and only the node that shows it needs to know. Off screen, it is polled less often.
  const nodeRef = useRef<HTMLElement>(null)
  const checkoutBranch = useCheckoutBranch(data.workingDirectory, 0, nodeRef)
  // One status row is shared by the usage readout and the branch, so it is reserved only when at
  // least one of them has something to say - an empty row would otherwise steal a grid track.
  const statusBar =
    usageReadout.empty && !describeGitBranch(checkoutBranch, data.workingDirectory) ? undefined : (
      <>
        <SessionUsageBar readout={usageReadout} />
        <CheckoutBranchChip state={checkoutBranch} directory={data.workingDirectory} />
      </>
    )
  /**
   * Scheduled messages (issue #21) are the node's, persisted with it like the draft. One that
   * comes due is submitted as Send would submit it at that moment - queued behind a running turn -
   * except that it never touches the draft being typed now.
   */
  const deliverScheduled = (entry: ScheduledMessage): void => {
    conversation.submitContent(entry.text, entry.images)
  }
  const onScheduledMessagesChange = data.onScheduledMessagesChange
  const scheduler = useScheduledMessages({
    messages: data.scheduledMessages ?? noScheduledMessages,
    onChange: (next) => onScheduledMessagesChange?.(id, next),
    canDeliver: status === 'ready' || status === 'working',
    deliver: deliverScheduled
  })
  const schedule: ComposerScheduleProps | undefined = onScheduledMessagesChange
    ? {
        messages: scheduler.messages,
        schedule: (prompt, deliverAt) => {
          const result = scheduler.schedule({ text: prompt, images: conversation.attachments, deliverAt })
          if (result.ok) conversation.takeAttachments()
          return result
        },
        edit: scheduler.edit,
        cancel: scheduler.cancel,
        sendNow: scheduler.sendNow
      }
    : undefined

  const initialInputWithdrawn = data.initialInputWithdrawn
  /**
   * A session started to carry a prompt sends it once, as soon as it can. Agent nodes have no
   * shell to write into, so the prompt has to be delivered as a first turn rather than typed.
   */
  // Tracks the value, not merely that one was sent: a node rehomed into a worktree is handed a
  // fresh prompt without ever remounting, so a boolean latch would swallow it.
  const sentInitialInputRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const pending = data.initialInput
    if (!pending || sentInitialInputRef.current === pending || status !== 'ready') return
    if (initialInputWithdrawn?.(id)) return
    sentInitialInputRef.current = pending
    conversation.sendMessage(pending)
  }, [conversation, data.initialInput, id, initialInputWithdrawn, status])

  // Which files the agent has already opened is the only thing the composer knows about what it
  // can see, so it becomes the top band of the `@` picker. Newest first, which for a transcript
  // read front to back means walking the activities backwards.
  const mentionRecent = useMemo(
    () =>
      recentMentionPaths(
        [...conversation.activities].reverse().flatMap((activity) => activity.locations ?? []),
        data.workingDirectory
      ),
    [conversation.activities, data.workingDirectory]
  )
  const fileMentions = useMemo(
    (): ComposerFileMentions => ({
      root: data.workingDirectory,
      recent: mentionRecent,
      read: (root) => window.workspaceFilesApi.index(root)
    }),
    [data.workingDirectory, mentionRecent]
  )

  const [findBar, setFindBar] = useState<{ open: boolean; signal: number }>({ open: false, signal: 0 })
  const dormant = data.dormant
  useNodeSearchRequest(
    id,
    useCallback(() => {
      if (dormant) return
      setFindBar((current) => ({ open: true, signal: current.signal + 1 }))
    }, [dormant])
  )
  const closeFindBar = useCallback((): void => setFindBar((current) => ({ ...current, open: false })), [])

  /**
   * A node the captain just opened - created, reopened from the closed list, or resumed from its
   * saved panel - starts with the caret in its composer, so a conversation can be typed without a
   * click. Two things decide when that can happen:
   *
   * - The composer takes input as soon as it mounts, `starting` included, so the caret lands with
   *   the node rather than waiting on the session handshake; only the send is held back until the
   *   session can carry a prompt. It waits only for the states a disabled textarea cannot take
   *   focus in, where typing would lead nowhere anyway.
   * - Only a selected node claims the focus. An open acts on one node and selects it, while
   *   workspace hydration mounts every saved conversation and selects none, so keying on the
   *   mount alone would have them all race for the caret on startup.
   * - The attempt only counts once the caret actually lands. React Flow renders a node
   *   `visibility: hidden` until it has measured it, and focusing a hidden element is a silent
   *   no-op - so a request that fires on the mount, before the measuring pass, would otherwise
   *   spend itself on nothing and leave the composer unfocused for good. `width` is what React
   *   Flow reports from that measurement, so the effect runs again on the render that makes the
   *   node visible.
   */
  const wasDormant = useRef(dormant)
  const composerFocusPending = useRef(selected && !dormant)
  useEffect(() => {
    if (wasDormant.current && !dormant && selected) composerFocusPending.current = true
    wasDormant.current = dormant
    if (!composerFocusPending.current || dormant || isTypingDisabled(status)) return
    const textarea = nodeRef.current?.querySelector<HTMLTextAreaElement>('.chat-composer-row textarea')
    textarea?.focus()
    if (document.activeElement !== textarea) return
    composerFocusPending.current = false
  }, [dormant, selected, status, width])

  // The directory the agent was launched in (its worktree, or the checkout) plus the project
  // checkout itself, so a worktree session still shortens a path it read from the main tree.
  // Display only - `workingDirectory` remains the sole value that may be sent as a cwd.
  const workspaceRoots = [data.workingDirectory, data.projectPath].filter((root): root is string => !!root)

  return (
    <article
      ref={nodeRef}
      className={`terminal-node chat-node ${selected ? 'selected' : ''}`}
      style={
        {
          '--node-accent': provider === 'claude' ? 'var(--claude)' : 'var(--codex)',
          '--project-color': data.projectColor
        } as React.CSSProperties
      }
    >
      <NodeBorderResizer
        minWidth={CHAT_NODE_MIN_WIDTH}
        minHeight={CHAT_NODE_MIN_HEIGHT}
        selected={selected}
        color={data.projectColor}
      />
      {/* The terminal-context edge's target: a connected terminal's output becomes readable to
          this node's agent. Several terminals may feed one chat. */}
      <Handle
        type="target"
        position={Position.Left}
        className="terminal-context-handle"
        title="Connect a terminal to let this agent read its output"
      />
      {/* The lineage edge's anchors. Deliberately unconnectable: lineage is derived from the
          child's `branchedFrom` record, never drawn, so these are attachment points for a
          projection rather than ports the user can start a drag from. */}
      <Handle
        type="source"
        id={LINEAGE_SOURCE_HANDLE}
        position={Position.Right}
        className="lineage-handle"
        isConnectable={false}
      />
      <Handle
        type="target"
        id={LINEAGE_TARGET_HANDLE}
        position={Position.Left}
        className="lineage-handle lineage-handle-target"
        isConnectable={false}
      />
      <header className="node-header chat-node-header">
        <span
          className="status-dot"
          data-status={status}
          data-stalled={stalled}
          data-background={reporting.nodeStatus === 'background'}
          title={
            stalled
              ? 'No progress for a while — this session may be stuck'
              : reporting.nodeStatus === 'background'
                ? 'Has tasks running in the background'
                : undefined
          }
        />
        {renaming ? (
          <input
            className="node-title-input nodrag"
            aria-label="Conversation title"
            autoFocus
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitTitle()
              if (event.key === 'Escape') {
                setTitleDraft(data.label)
                setRenaming(false)
              }
            }}
          />
        ) : (
          <strong title="Automatic titles are generated locally and cost no model tokens or account budget.">
            {data.label}
          </strong>
        )}
        <button
          type="button"
          className="node-title-rename nodrag"
          aria-label="Rename conversation"
          title="Rename conversation (manual names override automatic titles)"
          onClick={() => {
            setTitleDraft(data.label)
            setRenaming(true)
          }}
        >
          <Pencil aria-hidden="true" />
        </button>
        {(titleError || reporting.generatedTitleError) && (
          <CircleAlert
            className="node-title-error"
            role="alert"
            aria-label="The conversation title could not be saved."
          />
        )}
        <span className="node-project" title={data.projectPath}>
          <span className="project-color-dot" />
          {data.projectName}
        </span>
        <WorktreeBadge data={data} />
        {data.role === ORCHESTRATOR_ROLE && (
          <span
            className="node-orchestrator-badge"
            title="An orchestrator: it splits its task into tickets and drives them through Toucan"
          >
            <Network aria-hidden="true" />
            Orchestrator
          </span>
        )}
        {data.role === ORCHESTRATOR_ROLE && messages.length === 0 && <JevReachabilityNote />}
        {data.role === ORCHESTRATOR_ROLE && data.conversationId && (
          <OrchestrationControls request={{ provider, conversationId: data.conversationId, nodeId: id }} />
        )}
        {/* Which agent this conversation runs on is identity, not a setting: it is fixed for the
            session's life, so it belongs here rather than among the composer's pickers. Model,
            effort and permission stay in ComposerToolbar, where they are changed. */}
        <span className="node-provider" title={`This conversation runs on ${providerNames[provider]}`}>
          <ProviderChipIcon aria-hidden="true" />
          {providerNames[provider]}
        </span>
        <UnreadToggle unread={data.unread ?? 0} onToggle={reporting.toggleUnread} />
        <span className="node-status">{status.replace('_', ' ')}</span>
        {branchable && (
          <button
            type="button"
            className="node-branch-action nodrag"
            aria-label="Branch conversation"
            title={branchBlocked ?? 'Branch this conversation into a new node that inherits its history'}
            disabled={Boolean(branchBlocked)}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              data.onBranch?.(id)
            }}
          >
            <GitBranch aria-hidden="true" />
          </button>
        )}
        <NodeFitAction nodeId={id} fitted={data.fittedToCanvas ?? false} />
        <SessionConnectionsButton nodeId={id} label={data.label} />
      </header>
      {data.dormant ? (
        <div className="dormant-session chat-dormant nodrag">
          <span className="dormant-session-icon">
            <SessionKindIcon kind={provider} />
          </span>
          <strong>Saved {providerNames[provider]} conversation</strong>
          <small>
            {data.conversationId
              ? 'Load its ACP history and continue where you left off.'
              : 'Start a new ACP conversation.'}
          </small>
          <button type="button" className="resume-session" onClick={() => data.onResume(id)}>
            {data.conversationId ? 'Open conversation' : 'Start conversation'}
          </button>
        </div>
      ) : (
        <>
          <ChatView
            messaging={messaging}
            transcript={{
              provider,
              messages: conversation.messages,
              activities: conversation.activities,
              outcomes,
              transcript: conversation.transcript,
              plan: conversation.plan,
              workspaceRoots,
              commands: conversation.commands
            }}
            composer={{
              // The draft belongs to the node, not to the conversation: it has to outlive resize,
              // collapse and a workspace reload, none of which the ACP session knows anything about.
              draft: data.draft ?? '',
              onDraftChange: (text) => data.onDraftChange(id, text),
              schedule,
              imageSupport: conversation.imageSupport,
              attachments: conversation.attachments,
              queued: conversation.queued,
              addImages: conversation.addImages,
              removeAttachment: conversation.removeAttachment,
              submit: conversation.submit,
              editQueued: conversation.editQueued,
              withdrawQueued: conversation.withdrawQueued,
              sendQueuedNow: conversation.sendQueuedNow,
              cancel: conversation.cancel,
              fileMentions,
              modes: conversation.modes,
              models: conversation.models,
              efforts: conversation.efforts,
              routineDelegation: conversation.routineDelegation,
              commandGuard: data.onCommandGuardChange
                ? {
                    enabled: data.commandGuard !== false,
                    globallyOff: commandGuardGloballyOff,
                    onChange: (enabled) => data.onCommandGuardChange?.(id, enabled)
                  }
                : undefined,
              selectorsDisabled: conversation.selectorsDisabled,
              modelChangeBlocked: conversation.modelChangeBlocked,
              selectMode: conversation.selectMode,
              selectModel: conversation.selectModel,
              selectEffort: conversation.selectEffort
            }}
            pending={{
              approval: conversation.approval,
              decisionRequest: conversation.decisionRequest,
              resolveApproval: conversation.resolveApproval,
              resolveElicitation: conversation.resolveElicitation,
              authMethods: conversation.authMethods,
              authLink: conversation.authLink,
              reauthenticating: conversation.reauthenticating,
              authenticate: conversation.authenticate,
              submitAuthCode: conversation.submitAuthCode,
              openAuthLink: conversation.openAuthLink
            }}
            session={{
              status,
              detail: conversation.detail,
              focusMode: data.focusMode,
              orchestrator: data.role === ORCHESTRATOR_ROLE,
              setFocusMode: (enabled) => data.onFocusModeChange(id, enabled),
              focusShortcutEnabled: selected,
              statusBar,
              pinned:
                data.role === ORCHESTRATOR_ROLE && data.conversationId ? (
                  <OrchestrationQuestionsStrip
                    request={{ provider, conversationId: data.conversationId, nodeId: id }}
                  />
                ) : undefined,
              relaunch: () => data.onResume(id)
            }}
            search={{
              open: findBar.open,
              openSignal: findBar.signal,
              label: `Find in ${data.label}`,
              onClose: closeFindBar
            }}
          />
        </>
      )}
    </article>
  )
}
