import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Eye,
  EyeOff,
  FileText,
  FolderPlus,
  GitBranch,
  GripVertical,
  Network,
  Plus,
  Settings,
  X
} from 'lucide-react'
import { Fragment, useCallback, useRef, useState, type ReactNode } from 'react'
import type { ProjectGroup, WorkspaceProject } from '../../shared/workspace'
import type { TerminalNodeStatus } from './canvas-workspace'
import ProjectBranchChip from './ProjectBranchChip'
import { ProjectAvatar } from './ProjectAvatar'
import type { ProjectMenuPage, ProjectMenuTarget } from './ProjectRowMenu'
import { projectSettingsTitle } from './WorkspaceDialogs'
import SessionKindIcon from './SessionKindIcon'
import { SidebarTerminalLiveness } from './TerminalLivenessPresentation'
import { terminalLivenessLabels } from './terminal-liveness'
import { groupDropTarget, projectDropTarget, sidebarRegions, type MeasuredRow } from './project-order'
import {
  sidebarSummaryFor,
  type SidebarFileRow,
  type SidebarProjectSummary,
  type SidebarSessionRow,
  type SidebarWorktreeRow
} from './project-sidebar'

/** Hover text for the states whose label alone does not say what they mean. */
const statusTooltips: Partial<Record<TerminalNodeStatus, string>> = {
  background: 'Has tasks running in the background'
}

const statusLabels: Record<TerminalNodeStatus, string> = {
  dormant: 'Saved',
  starting: 'Starting',
  idle: 'Idle',
  working: 'Working',
  background: 'Background',
  result: 'Result',
  attention: 'Attention',
  stalled: 'Stalled',
  exited: terminalLivenessLabels.exited
}

export type ProjectDrop = NonNullable<ReturnType<typeof projectDropTarget>>
export type GroupDrop = NonNullable<ReturnType<typeof groupDropTarget>>

/**
 * What the sidebar may ask of the workspace. Every gesture is an intent; the sidebar owns only
 * its drag and holds no workspace state, so closing the canvas context menu, re-ordering
 * `projects`, and everything else these reach stays the canvas's business.
 */
export interface ProjectSidebarIntents {
  selectProject: (projectId: string) => void
  toggleCollapsed: () => void
  addProject: () => void
  addGroup: () => void
  removeProject: (projectId: string) => void
  locateProject: (projectId: string) => void
  focusNode: (nodeId: string) => void
  /** The eye on a ticket worktree: shows it on the canvas (and goes to it), or takes it off again. */
  toggleWorktreeConcealed: (nodeId: string) => void
  openProjectSettings: (projectId: string) => void
  /** The row menu at a pointer or anchor position; `page` jumps straight to a submenu. */
  openMenu: (anchor: { x: number; y: number }, target: ProjectMenuTarget, page?: ProjectMenuPage) => void
  toggleGroup: (groupId: string) => void
  commitGroupRename: (groupId: string, name: string) => void
  cancelGroupRename: () => void
  moveProject: (projectId: string, drop: ProjectDrop) => void
  moveGroup: (groupId: string, drop: GroupDrop) => void
  /** A drag is starting: anything floating (the row menu) should close. */
  dragStarted: () => void
  toggleTicketBoard: () => void
}

export interface ProjectSidebarProps {
  projects: readonly WorkspaceProject[]
  groups: readonly ProjectGroup[]
  collapsed: boolean
  activeProjectId: string | undefined
  /** Per-project canvas summaries; see `project-sidebar.ts` for how they are derived. */
  summaries: ReadonlyMap<string, SidebarProjectSummary>
  avatars: Readonly<Record<string, string>>
  /** Bumped after Toucan itself checks a branch out, so the rows re-read at once. */
  branchRevision: number
  /** The group whose name is being edited inline, owned by the workspace - the row menu sets it too. */
  renamingGroupId: string | null
  unreadByNode: Readonly<Record<string, number>>
  countUnread: (nodeIds?: readonly string[]) => number
  describeUnread: (nodeIds?: readonly string[]) => string
  ticketBoardOpen: boolean
  intents: ProjectSidebarIntents
  /** The canvas zoom/tile controls: they steer React Flow, so the canvas supplies them. */
  canvasControls: ReactNode
}

/** A session-local set of folded ids and the toggle that flips one of them. */
function useFoldSet(): [ReadonlySet<string>, (id: string) => void] {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = useCallback((id: string): void => {
    setFolded((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])
  return [folded, toggle]
}

/**
 * The project sidebar: grouped, draggable project rows with their per-project node lists, the
 * global panel entries and the footer chrome. It renders a projection of the workspace and raises
 * intents; the one piece of state it owns is the drag in flight.
 */
export function ProjectSidebar({
  projects,
  groups,
  collapsed,
  activeProjectId,
  summaries,
  avatars,
  branchRevision,
  renamingGroupId,
  unreadByNode,
  countUnread,
  describeUnread,
  ticketBoardOpen,
  intents,
  canvasControls
}: ProjectSidebarProps): JSX.Element {
  /**
   * A drag in flight on a sidebar row. Rows are measured once at `pointerdown` - nothing in the
   * list moves until the drop - and the new order is committed on `pointerup` only, because every
   * change to `projects` re-serialises the whole workspace.
   */
  const [sidebarDrag, setSidebarDrag] = useState<{
    kind: 'project' | 'group'
    id: string
    indicator: { top: number; left: number; width: number } | null
  } | null>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const sidebarRowsRef = useRef(new Map<string, HTMLElement>())

  const registerSidebarRow = useCallback((key: string, element: HTMLElement | null): void => {
    if (element) sidebarRowsRef.current.set(key, element)
    else sidebarRowsRef.current.delete(key)
  }, [])

  const measureSidebarRows = useCallback((): MeasuredRow[] => {
    const measured: MeasuredRow[] = []
    const push = (kind: MeasuredRow['kind'], id: string, groupId?: string): void => {
      const element = sidebarRowsRef.current.get(`${kind}:${id}`)
      if (!element) return
      const rect = element.getBoundingClientRect()
      measured.push({ kind, id, ...(groupId ? { groupId } : {}), top: rect.top, bottom: rect.bottom })
    }
    for (const region of sidebarRegions(projects, groups)) {
      if (region.group) push('group-header', region.group.id)
      if (region.group?.collapsed) continue
      for (const project of region.projects) push('project', project.id, region.group?.id)
    }
    return measured
  }, [groups, projects])

  /**
   * The one drag gesture, shared by project rows and group headers. It only ever starts on the
   * grab handle, so clicking a row or one of its action buttons still does what it always did.
   */
  const startSidebarDrag = useCallback(
    (kind: 'project' | 'group', id: string, event: React.PointerEvent<HTMLElement>): void => {
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      intents.dragStarted()

      const rows = measureSidebarRows()
      const sidebar = sidebarRef.current?.getBoundingClientRect()
      const frame = { left: sidebar?.left ?? 0, width: sidebar?.width ?? 0 }
      let target: ReturnType<typeof projectDropTarget> | ReturnType<typeof groupDropTarget> = null
      setSidebarDrag({ kind, id, indicator: null })

      const move = (pointer: PointerEvent): void => {
        target =
          kind === 'project' ? projectDropTarget(rows, pointer.clientY, id) : groupDropTarget(rows, pointer.clientY, id)
        setSidebarDrag({
          kind,
          id,
          indicator: target ? { top: target.indicatorY, ...frame } : null
        })
      }
      const finish = (commit: boolean): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', release)
        window.removeEventListener('keydown', cancel)
        setSidebarDrag(null)
        if (!commit || !target) return
        if (kind === 'project' && 'beforeProjectId' in target) {
          intents.moveProject(id, target)
        } else if (kind === 'group' && 'beforeGroupId' in target) {
          intents.moveGroup(id, target)
        }
      }
      const release = (): void => finish(true)
      const cancel = (key: KeyboardEvent): void => {
        if (key.key === 'Escape') finish(false)
      }

      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', release)
      window.addEventListener('keydown', cancel)
    },
    [intents, measureSidebarRows]
  )

  /** Which projects have their worktree list folded away; session-local, never saved. */
  const [foldedWorktreeLists, toggleWorktreeList] = useFoldSet()
  /** Which orchestrators have their ticket worktrees folded away; session-local, never saved. */
  const [foldedOrchestrators, toggleOrchestrator] = useFoldSet()

  /**
   * One session row, the same under a worktree as directly under its project. An orchestrator
   * carries the worktrees of its ticket sessions one step in beneath it.
   */
  const renderSessionRow = (session: SidebarSessionRow): JSX.Element => {
    const nodeUnread = unreadByNode[session.id] ?? 0
    const button = (
      <button
        type="button"
        className={`project-node-row ${session.selected ? 'selected' : ''}`}
        key={session.id}
        data-kind={session.kind}
        data-unread={nodeUnread > 0 ? 'true' : undefined}
        title={[
          `Focus ${session.label} · ${statusLabels[session.status]}`,
          statusTooltips[session.status] ?? null,
          nodeUnread > 0 ? describeUnread([session.id]) : null
        ]
          .filter(Boolean)
          .join('\n')}
        onClick={(event) => {
          event.stopPropagation()
          intents.focusNode(session.id)
        }}
      >
        <span className="project-node-kind">
          <SessionKindIcon kind={session.kind} />
          {session.orchestrator && <Network aria-hidden="true" className="project-node-orchestrator-badge" />}
        </span>
        <span className="project-node-name">{session.label}</span>
        {nodeUnread > 0 && <span className="unread-badge">{nodeUnread}</span>}
        {session.kind === 'terminal' && session.terminalLiveness !== undefined && (
          <SidebarTerminalLiveness liveness={session.terminalLiveness} />
        )}
        <span className="project-node-state" data-status={session.status} title={statusTooltips[session.status]}>
          <span className="node-status-indicator" />
          {statusLabels[session.status]}
        </span>
      </button>
    )
    if (session.ticketWorktrees.length === 0) return button
    const folded = foldedOrchestrators.has(session.id)
    // Folded, the ticket worktrees' eyes are out of sight, so the chevron says one of them needs you.
    const ticketNeedsYou =
      folded && session.ticketWorktrees.some((row) => row.sessions.some((ticket) => ticket.status === 'attention'))
    return (
      <Fragment key={session.id}>
        <div className="project-orchestrator-row">
          <button
            type="button"
            className="project-orchestrator-toggle"
            aria-expanded={!folded}
            data-attention={ticketNeedsYou ? 'true' : undefined}
            title={[
              folded ? `Show ${session.label} worktrees` : `Hide ${session.label} worktrees`,
              ticketNeedsYou ? 'A ticket session needs you' : null
            ]
              .filter(Boolean)
              .join(' · ')}
            onClick={(event) => {
              event.stopPropagation()
              toggleOrchestrator(session.id)
            }}
          >
            <span className="project-group-chevron" aria-hidden="true">
              <ChevronDown />
            </span>
          </button>
          {button}
        </div>
        {!folded && (
          <div className="project-node-list project-worktree-sessions project-ticket-worktrees">
            {session.ticketWorktrees.map(renderWorktreeEntry)}
          </div>
        )}
      </Fragment>
    )
  }

  /** One open file, listed after the sessions of the project or worktree whose canvas shows it. */
  const renderFileRow = (file: SidebarFileRow): JSX.Element => (
    <button
      type="button"
      className={`project-node-row ${file.selected ? 'selected' : ''}`}
      key={file.id}
      data-kind="file"
      title={`Focus ${file.name}\n${file.path}`}
      onClick={(event) => {
        event.stopPropagation()
        intents.focusNode(file.id)
      }}
    >
      <span className="project-node-kind">
        <FileText aria-hidden="true" />
      </span>
      <span className="project-node-name">{file.name}</span>
      {file.hint !== undefined && <span className="project-node-file-hint">{file.hint}</span>}
    </button>
  )

  /**
   * One worktree row and its sessions and files, the same whether top-level or nested under an orchestrator.
   * A ticket worktree - or any kept off the canvas - carries an eye where the count would be: the
   * row is where it lives, and the eye brings it onto the canvas or takes it off again. A session
   * in it that needs the human lights the eye up, so a prompt is not lost with the node out of view.
   */
  const renderWorktreeEntry = (worktree: SidebarWorktreeRow): JSX.Element => {
    const worktreeUnread = countUnread(worktree.sessions.map((session) => session.id))
    const eye = worktree.ticket || worktree.concealed
    const needsYou = worktree.sessions.some((session) => session.status === 'attention')
    const row = (
      <button
        type="button"
        className={`project-node-row project-worktree-row ${worktree.selected ? 'selected' : ''}`}
        data-collapsed={worktree.collapsed ? 'true' : undefined}
        data-concealed={worktree.concealed ? 'true' : undefined}
        title={[
          worktree.concealed ? `Show and focus worktree ${worktree.branch}` : `Focus worktree ${worktree.branch}`,
          worktree.path,
          worktree.concealed ? 'Not on the canvas; its chats keep running' : null,
          worktree.collapsed ? 'Collapsed; its chats keep running' : null
        ]
          .filter(Boolean)
          .join('\n')}
        onClick={(event) => {
          event.stopPropagation()
          intents.focusNode(worktree.id)
        }}
      >
        <span className="project-node-kind">
          <GitBranch aria-hidden="true" />
        </span>
        <span className="project-node-name">{worktree.branch}</span>
        {worktreeUnread > 0 && <span className="unread-badge">{worktreeUnread}</span>}
        {!eye && (
          <span className="project-node-state" data-status="worktree">
            {worktree.attachedNodeCount}
          </span>
        )}
      </button>
    )
    return (
      <div className="project-worktree-entry" key={worktree.id}>
        {eye ? (
          <div className="project-worktree-line">
            {row}
            <button
              type="button"
              className="project-worktree-eye"
              aria-pressed={!worktree.concealed}
              aria-label={
                worktree.concealed ? `Show ${worktree.branch} on the canvas` : `Hide ${worktree.branch} from the canvas`
              }
              data-attention={needsYou ? 'true' : undefined}
              title={[
                needsYou ? 'A session here needs you' : null,
                worktree.concealed ? 'Show on the canvas' : 'Hide from the canvas; its chats keep running'
              ]
                .filter(Boolean)
                .join(' · ')}
              onClick={(event) => {
                event.stopPropagation()
                intents.toggleWorktreeConcealed(worktree.id)
              }}
            >
              {worktree.concealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </button>
          </div>
        ) : (
          row
        )}
        {(worktree.sessions.length > 0 || worktree.files.length > 0) && (
          <div className="project-node-list project-worktree-sessions">
            {worktree.sessions.map(renderSessionRow)}
            {worktree.files.map(renderFileRow)}
          </div>
        )}
      </div>
    )
  }

  return (
    <aside ref={sidebarRef} className={`project-sidebar ${collapsed ? 'collapsed' : ''}`}>
      <div className="sidebar-heading">
        {!collapsed && <span>Projects</span>}
        <button
          type="button"
          className="sidebar-toggle"
          title={collapsed ? 'Expand projects' : 'Collapse projects'}
          onClick={(event) => {
            event.stopPropagation()
            intents.toggleCollapsed()
          }}
        >
          {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronLeft aria-hidden="true" />}
        </button>
      </div>

      <div className="project-list" data-dragging={sidebarDrag ? 'true' : undefined}>
        {sidebarRegions(projects, groups).map((region) => {
          const group = region.group
          return (
            <div className="project-region" key={group?.id ?? 'ungrouped'} data-group={group?.id}>
              {group && (
                <div
                  className="project-group-header"
                  ref={(element) => registerSidebarRow(`group-header:${group.id}`, element)}
                  data-expanded={group.collapsed ? undefined : 'true'}
                  data-dragging={sidebarDrag?.kind === 'group' && sidebarDrag.id === group.id ? 'true' : undefined}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    intents.openMenu({ x: event.clientX, y: event.clientY }, { kind: 'group', group })
                  }}
                >
                  <span
                    className="project-drag-handle"
                    title={`Drag to re-order ${group.name}`}
                    onPointerDown={(event) => startSidebarDrag('group', group.id, event)}
                  >
                    <GripVertical aria-hidden="true" />
                  </span>
                  {renamingGroupId === group.id ? (
                    <input
                      className="project-group-rename"
                      autoFocus
                      defaultValue={group.name}
                      aria-label={`Rename ${group.name}`}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') intents.commitGroupRename(group.id, event.currentTarget.value)
                        if (event.key === 'Escape') {
                          event.stopPropagation()
                          intents.cancelGroupRename()
                        }
                      }}
                      onBlur={(event) => intents.commitGroupRename(group.id, event.currentTarget.value)}
                    />
                  ) : (
                    <button
                      type="button"
                      className="project-group-toggle"
                      aria-expanded={!group.collapsed}
                      title={`${group.name} · ${region.projects.length} project${
                        region.projects.length === 1 ? '' : 's'
                      }`}
                      onClick={(event) => {
                        event.stopPropagation()
                        intents.toggleGroup(group.id)
                      }}
                    >
                      <span className="project-group-chevron" aria-hidden="true">
                        <ChevronDown />
                      </span>
                      {collapsed ? (
                        <span className="project-avatar project-group-avatar">
                          {group.name.slice(0, 1).toUpperCase()}
                        </span>
                      ) : (
                        <>
                          <strong>{group.name}</strong>
                          <span className="project-group-count">{region.projects.length}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              )}
              {!group?.collapsed &&
                region.projects.map((project) => {
                  const summary = sidebarSummaryFor(summaries, project.id)
                  // Summed from the same records as the header chip and the nodes, never re-derived.
                  const projectUnread = countUnread(summary.sessionNodeIds)
                  const selected = project.id === activeProjectId
                  return (
                    <div className="project-section" key={project.id}>
                      <div
                        className={`project-row ${selected ? 'active' : ''}`}
                        ref={(element) => registerSidebarRow(`project:${project.id}`, element)}
                        data-dragging={
                          sidebarDrag?.kind === 'project' && sidebarDrag.id === project.id ? 'true' : undefined
                        }
                        onContextMenu={(event) => {
                          event.preventDefault()
                          intents.openMenu({ x: event.clientX, y: event.clientY }, { kind: 'project', project })
                        }}
                      >
                        <span
                          className="project-drag-handle"
                          title={`Drag to re-order ${project.name}`}
                          onPointerDown={(event) => startSidebarDrag('project', project.id, event)}
                        >
                          <GripVertical aria-hidden="true" />
                        </span>
                        <button
                          type="button"
                          className="project-select"
                          title={collapsed ? `${project.name}\n${project.path}` : undefined}
                          onClick={(event) => {
                            event.stopPropagation()
                            intents.selectProject(project.id)
                          }}
                        >
                          <ProjectAvatar project={project} avatarUrl={avatars[project.id] ?? null}>
                            {projectUnread > 0 && (
                              <span
                                className="unread-badge project-unread"
                                title={describeUnread(summary.sessionNodeIds)}
                              >
                                {projectUnread}
                              </span>
                            )}
                          </ProjectAvatar>
                          {!collapsed && (
                            <span className="project-copy">
                              <strong title={project.path}>{project.name}</strong>
                            </span>
                          )}
                        </button>
                        {!collapsed && (
                          <div className="project-actions">
                            <button
                              type="button"
                              className="project-setup"
                              title={projectSettingsTitle(project)}
                              data-configured={
                                project.setupCommand || project.ticketsDirectory || project.runCommands?.length
                                  ? 'true'
                                  : undefined
                              }
                              onClick={(event) => {
                                event.stopPropagation()
                                intents.openProjectSettings(project.id)
                              }}
                            >
                              <Settings aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="project-locate"
                              title={
                                summary.nodeCount > 0 ? `Show ${project.name} nodes` : 'No nodes on the canvas yet'
                              }
                              disabled={summary.nodeCount === 0}
                              onClick={(event) => {
                                event.stopPropagation()
                                intents.locateProject(project.id)
                              }}
                            >
                              {summary.nodeCount}
                            </button>
                            <button
                              type="button"
                              className="project-remove"
                              title={
                                summary.nodeCount > 0 ? 'Delete this project’s nodes first' : `Remove ${project.name}`
                              }
                              disabled={summary.nodeCount > 0}
                              onClick={(event) => {
                                event.stopPropagation()
                                intents.removeProject(project.id)
                              }}
                            >
                              <X aria-hidden="true" />
                            </button>
                          </div>
                        )}
                        {!collapsed && (
                          <div className="project-branch-line">
                            <ProjectBranchChip
                              directory={project.path}
                              revision={branchRevision}
                              onOpen={(anchor) =>
                                intents.openMenu(
                                  { x: anchor.left, y: anchor.bottom + 4 },
                                  { kind: 'project', project },
                                  'branches'
                                )
                              }
                            />
                          </div>
                        )}
                      </div>

                      {!collapsed && summary.worktrees.length > 0 && (
                        <div className="project-node-list project-worktree-list">
                          <button
                            type="button"
                            className="project-worktree-toggle"
                            aria-expanded={!foldedWorktreeLists.has(project.id)}
                            title={
                              foldedWorktreeLists.has(project.id)
                                ? `Show ${project.name} worktrees`
                                : `Hide ${project.name} worktrees`
                            }
                            onClick={(event) => {
                              event.stopPropagation()
                              toggleWorktreeList(project.id)
                            }}
                          >
                            <span className="project-group-chevron" aria-hidden="true">
                              <ChevronDown />
                            </span>
                            <GitBranch aria-hidden="true" />
                            <span className="project-node-name">Worktrees</span>
                            <span className="project-group-count">{summary.worktrees.length}</span>
                          </button>
                          {!foldedWorktreeLists.has(project.id) && summary.worktrees.map(renderWorktreeEntry)}
                        </div>
                      )}

                      {!collapsed && (summary.sessions.length > 0 || summary.files.length > 0) && (
                        <div className="project-node-list">
                          {summary.sessions.map(renderSessionRow)}
                          {summary.files.map(renderFileRow)}
                        </div>
                      )}
                    </div>
                  )
                })}
            </div>
          )
        })}
      </div>

      {sidebarDrag?.indicator && (
        <div
          className="project-drop-indicator"
          aria-hidden="true"
          style={{
            position: 'fixed',
            top: sidebarDrag.indicator.top,
            left: sidebarDrag.indicator.left,
            width: sidebarDrag.indicator.width
          }}
        />
      )}

      {/* The sidebar's chrome, below the scrolling project list: global destinations,
      the create actions, and the canvas controls. One block with one alignment and one
      border language so the footer reads as chrome rather than as four loose widgets.
      The canvas controls live here rather than floating on the canvas because a
      floating group overlaps auto-laid-out nodes. */}
      <div className="sidebar-footer">
        <div className="sidebar-footer-group">
          <button
            type="button"
            className="sidebar-global-entry"
            aria-pressed={ticketBoardOpen}
            title={collapsed ? 'Open the ticket board' : 'Tickets (Ctrl+Shift+K)'}
            onClick={(event) => {
              event.stopPropagation()
              intents.toggleTicketBoard()
            }}
          >
            <span className="sidebar-global-icon" aria-hidden="true">
              <ClipboardList />
            </span>
            {!collapsed && <span>Tickets</span>}
            {collapsed && <span className="visually-hidden">Open the ticket board</span>}
          </button>
        </div>

        <div className="sidebar-add-row">
          <button
            type="button"
            className="add-project"
            title="Add project folder"
            onClick={(event) => {
              event.stopPropagation()
              intents.addProject()
            }}
          >
            <Plus aria-hidden="true" />
            {!collapsed && 'Add project'}
          </button>
          <button
            type="button"
            className="add-project add-project-group"
            title="New group"
            aria-label="New group"
            onClick={(event) => {
              event.stopPropagation()
              intents.addGroup()
            }}
          >
            <FolderPlus aria-hidden="true" />
          </button>
        </div>

        {canvasControls}
      </div>
    </aside>
  )
}
