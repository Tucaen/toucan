import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceState } from '../../shared/workspace'

export type WorkspaceSaveStatus = 'saving' | 'saved' | 'error'

interface WorkspacePersistenceOptions {
  snapshot: WorkspaceState
  restore(saved: WorkspaceState): void
  saveDelayMs?: number
}

interface WorkspacePersistence {
  ready: boolean
  recovered: boolean
  unrecoverable: boolean
  saveStatus: WorkspaceSaveStatus
  acknowledgeUnrecoverable(): void
}

/**
 * Coordinates the load-before-save lifecycle and keeps damaged snapshots protected until the user
 * explicitly chooses to replace them.
 */
export function useWorkspacePersistence({
  snapshot,
  restore,
  saveDelayMs = 180
}: WorkspacePersistenceOptions): WorkspacePersistence {
  const [ready, setReady] = useState(false)
  const [recovered, setRecovered] = useState(false)
  const [unrecoverable, setUnrecoverable] = useState(false)
  const [saveStatus, setSaveStatus] = useState<WorkspaceSaveStatus>('saving')
  const restoreRef = useRef(restore)
  restoreRef.current = restore
  // The serialized content of the last save dispatched to main. Saves reach main in order, so a
  // revert after an unacknowledged change is dispatched rather than matched against the older
  // acknowledged content. A failed save forgets its content so the next identical snapshot retries.
  const lastDispatchedRef = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    void (async () => {
      const loaded = await window.workspaceApi.loadWorkspace()
      if (!active) return
      setRecovered(loaded.recovered)
      if (loaded.state && loaded.state.projects.length > 0) {
        restoreRef.current(loaded.state)
      } else if (loaded.unrecoverable) {
        setUnrecoverable(true)
        return
      }
      // Nothing saved yet is a first launch, and a first launch opens on an empty sidebar: the
      // app has no business guessing which folder the user wants, and the directory it happened
      // to be started from - its own install folder, for a shortcut - is never that folder.
      setReady(true)
    })()
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    setSaveStatus('saving')
    const timeout = setTimeout(() => {
      // Serialized once per settled debounce; the string comparison is what lets identical content
      // skip the write. It is an extra pass over the snapshot, not the one the IPC clone makes.
      const serialized = JSON.stringify(snapshot)
      if (serialized === lastDispatchedRef.current) {
        setSaveStatus('saved')
        return
      }
      lastDispatchedRef.current = serialized
      const forgetIfStillLatest = (): void => {
        if (lastDispatchedRef.current === serialized) lastDispatchedRef.current = null
      }
      void window.workspaceApi
        .saveWorkspace(snapshot)
        .then((result) => {
          if (!result.ok) forgetIfStillLatest()
          setSaveStatus(result.ok ? 'saved' : 'error')
        })
        // A rejected save is the same news as a refused one: without this the status sat on
        // 'saving' for the rest of the session and the header never reported unsaved work.
        .catch(() => {
          forgetIfStillLatest()
          setSaveStatus('error')
        })
    }, saveDelayMs)
    return () => clearTimeout(timeout)
  }, [ready, saveDelayMs, snapshot])

  const acknowledgeUnrecoverable = useCallback((): void => {
    setUnrecoverable(false)
    setReady(true)
  }, [])

  return { ready, recovered, unrecoverable, saveStatus, acknowledgeUnrecoverable }
}
