import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentDecisionResponseContent } from '../../src/shared/agent'
import {
  REMOTE_CHAT_PROTOCOL,
  remoteChatBearerProtocol,
  remoteChatSocketPath,
  type RemoteChatClientMessage
} from '../../src/shared/remote-chat'
import {
  activityBodyClosed,
  activityBodyFailed,
  answerFailed,
  applyServerFrame,
  awaitingVerdict,
  commandAccepted,
  chatGone,
  connectionChecking,
  connectionConfirmed,
  connectionLost,
  draftChanged,
  historyFailed,
  modelChangeFailed,
  pendingRequest,
  plannedActivityBody,
  plannedAnswer,
  plannedHistory,
  plannedModelChange,
  plannedSend,
  readReportKey,
  restoredChatConnectionState,
  sendFailed,
  withActivityBody,
  withAnswer,
  withHistoryRequest,
  withModelChange,
  withSend,
  type ChatConnectionState
} from './chat-connection'
import { hostSocketUrl, type SavedHost } from './hosts'
import { openLiveSocket, type LiveSocket } from './live-socket'
import { newLocalId } from './local-id'
import { fetchWorkspace, rememberDraft, storedDraft, storedDraftCommand } from './remote-client'

/**
 * Owns the WebSocket for one chat on one host; every decision about what frames and drops *mean*
 * lives in `chat-connection.ts`. The token rides in the subprotocol list because a browser cannot
 * put an `Authorization` header on an upgrade request.
 *
 * The socket's URL is the *host's*, not the page's: this client may be served by one host while
 * reading a chat on another, so the scheme follows the host's own origin. A browser applies no CORS
 * to a WebSocket, so the token in the subprotocol is the whole gate cross-host as well - but it
 * does refuse `ws:` from an HTTPS page, which surfaces here as an ordinary failure to connect and
 * is named for what it is by `hostBlockedByPageScheme` where the reader can act on it.
 *
 * Keeping the socket alive - noticing a dead one, rejoining, pacing - is `live-socket.ts`'s. A lost
 * one is ambiguous on purpose - the browser will not say whether the handshake was refused with 401,
 * refused with 404, or the network blinked - so every loss is classified through one authenticated
 * HTTP probe: a revoked token unpaired this host, a chat the desktop no longer lists is gone, and
 * anything else is a blip. The rejoin never waits for that probe: right after a phone wakes, the
 * probe is the slower of the two.
 */
export interface ChatConnection extends ChatConnectionState {
  onDraftChange(draft: string): void
  /** Puts a command picked from the composer's list into the draft. */
  onAcceptCommand(draft: string, command: string): void
  /** Sends the current draft, if the state allows it. Ignored otherwise, so a stale tap is inert. */
  onSend(): void
  /**
   * Answers the pending tool permission; an omitted option cancels it. Every guard is the state's,
   * so a tap on a card the desktop answered a moment ago is inert here rather than a second answer
   * on the wire - and if it does reach the host, the host refuses it on the request id anyway.
   */
  onApprove(optionId?: string): void
  /** Answers the pending question set, or skips it when `content` is omitted. */
  onAnswerDecision(content?: AgentDecisionResponseContent): void
  /**
   * Runs the rest of this conversation on another model. Inert unless the state allows it, so a
   * tap on a stale list cannot reach the socket; the host refuses independently anyway.
   */
  onSelectModel(modelId: string): void
  /**
   * Opens a tool card: asks the host for the call's whole body, since the transcript only carries a
   * slim copy. Inert unless the state allows it, and a failed card is reopened the same way.
   */
  onOpenActivity(activityId: string): void
  /** Closes a card and forgets its body, so the next open is a fresh read. */
  onCloseActivity(activityId: string): void
  /**
   * Asks the host for the page of transcript before the oldest entry held. Inert unless the state
   * allows it - nothing older, not live, or a page already on the wire - so the loader at the top
   * can call it whenever it comes into view.
   */
  onLoadHistory(): void
  /** Rewrites a message waiting in the host's queue. */
  onQueueEdit(id: string, text: string): void
  /** Takes a waiting message back. */
  onQueueWithdraw(id: string): void
}

export function useChatConnection(host: SavedHost, chatId: string, onUnauthorized: () => void): ChatConnection {
  const [state, setState] = useState<ChatConnectionState>(() =>
    restoredChatConnectionState(storedDraft(host.id, chatId), storedDraftCommand(host.id, chatId))
  )
  const unauthorized = useRef(onUnauthorized)
  unauthorized.current = onUnauthorized
  // The connection, readable by the send path. It only ever writes to the socket that is open right
  // now; a superseded one is never written to.
  const live = useRef<LiveSocket | null>(null)
  // The send path reads state outside a render, and it must read the newest committed one.
  const stateRef = useRef(state)
  stateRef.current = state

  /** The last read this connection reported, so an unchanged one is not sent twice. */
  const reportedRead = useRef<string | null>(null)

  useEffect(() => {
    setState(restoredChatConnectionState(storedDraft(host.id, chatId), storedDraftCommand(host.id, chatId)))
    reportedRead.current = null
    let disposed = false
    let frames = 0
    let classifying = false

    const classifyLoss = async (): Promise<void> => {
      if (classifying) return
      classifying = true
      const before = frames
      const workspace = await fetchWorkspace(host)
      classifying = false
      if (disposed) return
      if (!workspace.ok) {
        // An unreachable host teaches nothing until it is back; the rejoin keeps trying meanwhile.
        if (workspace.kind === 'unauthorized') {
          socket.close()
          unauthorized.current()
        }
        return
      }
      // The rejoin landed while this was asked: the socket's own answer outranks the probe's.
      if (frames !== before) return
      if (workspace.value.updatedAt > 0 && !workspace.value.chats.some((chat) => chat.id === chatId)) {
        // The desktop has reported and this chat is not in it. Said out loud, but not terminal:
        // a restarted desktop re-lists its chats moments later, so the rejoin keeps running and a
        // successful one's snapshot flips the state back to live. An `updatedAt` of zero means
        // the desktop has not reported *anything* yet - that is a restart window, not a closure.
        setState(chatGone)
      }
    }

    const socket = openLiveSocket({
      open: () =>
        new WebSocket(hostSocketUrl(host.origin, remoteChatSocketPath(chatId)), [
          REMOTE_CHAT_PROTOCOL,
          remoteChatBearerProtocol(host.token)
        ]),
      onFrame: (data) => {
        frames += 1
        setState((current) => applyServerFrame(current, data, Date.now()))
      },
      onChecking: () => setState(connectionChecking),
      onConfirmed: () => setState(connectionConfirmed),
      onLost: () => {
        setState(connectionLost)
        void classifyLoss()
      },
      awaitingVerdict: () => awaitingVerdict(stateRef.current)
    })
    live.current = socket
    return () => {
      disposed = true
      live.current = null
      socket.close()
    }
    // Re-addressing or re-pairing the host is a different connection, so it tears this one down and
    // starts over rather than leaving a socket authorized by a token that is gone. The three fields
    // are listed rather than `host`, which the caller rebuilds on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host.id, host.origin, host.token, chatId])

  /**
   * Reading is reported from an effect rather than from a gesture, because on a phone it *is* not a
   * gesture: having the chat on screen is the reading, exactly as having the node selected is on the
   * desktop. `readReportKey` names the moments worth reporting; a frame that never reached the
   * socket is simply not recorded, so the next key change retries it. There is nothing to await -
   * the badge it retires comes back in the host's next workspace projection.
   */
  const readKey = readReportKey(state)
  useEffect(() => {
    if (readKey === null || reportedRead.current === readKey) return
    if (writeToSocket(live.current, { type: 'read' })) reportedRead.current = readKey
  }, [readKey])

  // Retention mirrors the state rather than the keystrokes, so every path that changes the draft -
  // typing, a cleared send, a recovered refusal - is covered by one write.
  useEffect(() => {
    rememberDraft(host.id, chatId, state.draft, state.acceptedCommand)
  }, [host.id, chatId, state.draft, state.acceptedCommand])

  const onDraftChange = useCallback((draft: string) => {
    setState((current) => draftChanged(current, draft))
  }, [])

  const onAcceptCommand = useCallback((draft: string, command: string) => {
    setState((current) => commandAccepted(current, draft, command))
  }, [])

  const onSend = useCallback(() => {
    // `plannedSend` is the gate: null means the composer had nothing to offer or the session was
    // not a send target, and nothing must reach the socket in that case.
    const planned = plannedSend(stateRef.current, newLocalId())
    if (!planned) return
    const message: RemoteChatClientMessage = { type: 'prompt', requestId: planned.requestId, text: planned.text }
    const delivered = writeToSocket(live.current, message)
    // The socket write happens exactly once, out here. The updater then *applies* that one
    // decision rather than re-deciding it: the frame is already on the wire, so the composer has
    // to clear and the slot has to hold the verdict, whatever else landed in the same tick.
    setState((current) => {
      const applied = withSend(current, planned)
      return delivered ? applied : sendFailed(applied, 'Not connected — your message was not sent.')
    })
  }, [])

  /**
   * The two answer paths share everything but the frame they build, so they share the write too:
   * plan against the newest committed state, write once, then apply the decision already made.
   */
  const answerPending = useCallback(
    (build: (requestId: string, target: string) => RemoteChatClientMessage | null): void => {
      const target = pendingRequest(stateRef.current)
      if (!target) return
      const requestId = newLocalId()
      const planned = plannedAnswer(stateRef.current, requestId, target.id)
      if (!planned) return
      const message = build(requestId, target.id)
      if (!message) return
      const delivered = writeToSocket(live.current, message)
      setState((current) => {
        const applied = withAnswer(current, planned)
        return delivered ? applied : answerFailed(applied, 'Not connected — your answer was not sent.')
      })
    },
    []
  )

  const onApprove = useCallback(
    (optionId?: string) => {
      answerPending((requestId, target) => {
        if (pendingRequest(stateRef.current)?.kind !== 'approval') return null
        return { type: 'approval', requestId, approvalId: target, ...(optionId ? { optionId } : {}) }
      })
    },
    [answerPending]
  )

  const onAnswerDecision = useCallback(
    (content?: AgentDecisionResponseContent) => {
      answerPending((requestId, target) => {
        if (pendingRequest(stateRef.current)?.kind !== 'decision') return null
        return { type: 'decision', requestId, decisionId: target, ...(content ? { content } : {}) }
      })
    },
    [answerPending]
  )

  const onSelectModel = useCallback((modelId: string) => {
    // Same shape as a send: plan against the newest committed state, write once, then apply the
    // decision already made rather than re-deciding it against whatever landed in the same tick.
    const planned = plannedModelChange(stateRef.current, newLocalId(), modelId)
    if (!planned) return
    const delivered = writeToSocket(live.current, {
      type: 'set_model',
      requestId: planned.requestId,
      modelId: planned.modelId
    })
    setState((current) => {
      const applied = withModelChange(current, planned)
      return delivered ? applied : modelChangeFailed(applied, 'Not connected — the model was not changed.')
    })
  }, [])

  const onOpenActivity = useCallback((activityId: string) => {
    // Same shape as a model pick: plan against the newest committed state, write once, then apply
    // the decision already made. A frame that never left is reported on the card that asked.
    const planned = plannedActivityBody(stateRef.current, newLocalId(), activityId)
    if (!planned) return
    const delivered = writeToSocket(live.current, {
      type: 'activity',
      requestId: planned.requestId,
      activityId: planned.activityId
    })
    setState((current) => {
      const applied = withActivityBody(current, planned)
      return delivered
        ? applied
        : activityBodyFailed(applied, activityId, 'Not connected — try again once reconnected.')
    })
  }, [])

  const onCloseActivity = useCallback((activityId: string) => {
    setState((current) => activityBodyClosed(current, activityId))
  }, [])

  const onLoadHistory = useCallback(() => {
    // Same shape as opening a card: plan against the newest committed state, write once, apply.
    const planned = plannedHistory(stateRef.current, newLocalId())
    if (!planned) return
    const delivered = writeToSocket(live.current, {
      type: 'history',
      requestId: planned.requestId,
      before: planned.before
    })
    setState((current) => {
      const applied = withHistoryRequest(current, planned)
      return delivered ? applied : historyFailed(applied, 'Not connected — try again once reconnected.')
    })
  }, [])

  const onQueueEdit = useCallback((id: string, text: string) => {
    if (!writeToSocket(live.current, { type: 'queue_edit', requestId: newLocalId(), id, text })) {
      setState((current) => ({ ...current, queueFailure: 'Not connected — the message was not changed.' }))
    }
  }, [])

  const onQueueWithdraw = useCallback((id: string) => {
    if (!writeToSocket(live.current, { type: 'queue_withdraw', requestId: newLocalId(), id })) {
      setState((current) => ({ ...current, queueFailure: 'Not connected — the message was not withdrawn.' }))
    }
  }, [])

  return {
    ...state,
    onQueueEdit,
    onQueueWithdraw,
    onDraftChange,
    onAcceptCommand,
    onSend,
    onApprove,
    onAnswerDecision,
    onSelectModel,
    onOpenActivity,
    onCloseActivity,
    onLoadHistory
  }
}

/** True only if the frame actually went out; a closed or throwing socket is a failed send. */
function writeToSocket(socket: LiveSocket | null, message: RemoteChatClientMessage): boolean {
  return socket?.send(message) ?? false
}
