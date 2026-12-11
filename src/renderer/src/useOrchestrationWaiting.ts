import { useEffect, useState } from 'react'
import { orchestrationWaitingCount, type OrchestrationControlRequest } from '../../shared/ticket-session-spawn'

/**
 * How many open pinned questions (plus the spawn checkpoint) an orchestrator is waiting on the
 * human for; 0 without a request. The node reports 'attention' while this is above zero.
 */
export function useOrchestrationWaiting(request: OrchestrationControlRequest | undefined): number {
  const [waiting, setWaiting] = useState(0)
  const provider = request?.provider
  const conversationId = request?.conversationId
  const nodeId = request?.nodeId

  useEffect(() => {
    if (!provider || !conversationId || !nodeId) {
      setWaiting(0)
      return
    }
    let current = true
    let pushed = false
    const identity = `${provider}:${conversationId}`
    void window.orchestratorApi
      .orchestrationState({ provider, conversationId, nodeId })
      .then((next) => {
        if (current && !pushed) setWaiting(orchestrationWaitingCount(next))
      })
      .catch(() => undefined)
    const unsubscribe = window.orchestratorApi.onOrchestrationState((next) => {
      if (current && `${next.provider}:${next.conversationId}` === identity) {
        pushed = true
        setWaiting(orchestrationWaitingCount(next))
      }
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [provider, conversationId, nodeId])

  return waiting
}
