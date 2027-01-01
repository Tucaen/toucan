import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import {
  ProjectSidebar,
  type ProjectSidebarIntents,
  type ProjectSidebarProps
} from '../src/renderer/src/ProjectSidebar'
import type { SidebarProjectSummary } from '../src/renderer/src/project-sidebar'
import type { ProjectGroup, WorkspaceProject } from '../src/shared/workspace'

/**
 * The sidebar module on its own: it renders a projection and raises intents, so these tests mount
 * `ProjectSidebar` directly - no React Flow, no canvas, no app harness. Drag reorder and grouping
 * prove the one piece of state the module owns (the drag in flight) commits the right drop, and
 * the unread pill proves the counts come from the selectors it was handed, never re-derived.
 */

const alpha: WorkspaceProject = { id: 'alpha', name: 'Alpha', path: 'D:\\Alpha', color: '#71a9ff' }
const beta: WorkspaceProject = { id: 'beta', name: 'Beta', path: 'D:\\Beta', color: '#e69a71' }

function intentsSpy(): ProjectSidebarIntents {
  return {
    selectProject: vi.fn(),
    toggleCollapsed: vi.fn(),
    addProject: vi.fn(),
    addGroup: vi.fn(),
    removeProject: vi.fn(),
    locateProject: vi.fn(),
    focusNode: vi.fn(),
    openProjectSettings: vi.fn(),
    openMenu: vi.fn(),
    toggleGroup: vi.fn(),
    commitGroupRename: vi.fn(),
    cancelGroupRename: vi.fn(),
    moveProject: vi.fn(),
    moveGroup: vi.fn(),
    dragStarted: vi.fn(),
    toggleTicketBoard: vi.fn(),
    toggleWorktreeConcealed: vi.fn()
  }
}

function renderSidebar(overrides: Partial<ProjectSidebarProps> = {}): ProjectSidebarIntents {
  const intents = overrides.intents ?? intentsSpy()
  render(
    <ProjectSidebar
      projects={[alpha, beta]}
      groups={[]}
      collapsed={false}
      activeProjectId={alpha.id}
      summaries={new Map()}
      avatars={{}}
      branchRevision={0}
      renamingGroupId={null}
      unreadByNode={{}}
      countUnread={() => 0}
      describeUnread={() => ''}
      ticketBoardOpen={false}
      canvasControls={<div data-testid="canvas-controls" />}
      {...overrides}
      intents={intents}
    />
  )
  return intents
}

const ROW_HEIGHT = 40

/** jsdom measures nothing, so the drag maths is given the layout the sidebar would have had. */
function layoutSidebarRows(): void {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('.project-group-header, .project-row'))
  rows.forEach((row, index) => {
    row.getBoundingClientRect = (): DOMRect =>
      ({
        top: index * ROW_HEIGHT,
        bottom: index * ROW_HEIGHT + ROW_HEIGHT,
        left: 0,
        right: 200,
        width: 200,
        height: ROW_HEIGHT,
        x: 0,
        y: index * ROW_HEIGHT,
        toJSON: () => ({})
      }) as DOMRect
  })
}

/** jsdom has no `PointerEvent`, and the sidebar only ever reads `clientY` off one. */
function pointer(type: string, target: EventTarget, clientY: number): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  act(() => {
    target.dispatchEvent(event)
  })
}

function dragRow(handleTitle: string, toClientY: number, options: { cancel?: boolean } = {}): void {
  layoutSidebarRows()
  pointer('pointerdown', screen.getByTitle(handleTitle), 0)
  pointer('pointermove', window, toClientY)
  if (options.cancel) {
    fireEvent.keyDown(window, { key: 'Escape' })
    return
  }
  pointer('pointerup', window, toClientY)
}

describe('drag reorder', () => {
  test('a drag by the handle commits a project drop on pointerup', () => {
    const intents = renderSidebar()

    dragRow('Drag to re-order Beta', 5)

    expect(intents.dragStarted).toHaveBeenCalledTimes(1)
    expect(intents.moveProject).toHaveBeenCalledWith('beta', expect.objectContaining({ beforeProjectId: 'alpha' }))
    expect(intents.moveGroup).not.toHaveBeenCalled()
  })

  test('the drop indicator follows the pointer and Escape cancels without committing', () => {
    const intents = renderSidebar()
    layoutSidebarRows()
    pointer('pointerdown', screen.getByTitle('Drag to re-order Beta'), 0)
    pointer('pointermove', window, 5)
    expect(document.querySelector('.project-drop-indicator')).not.toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('.project-drop-indicator')).toBeNull()
    expect(intents.moveProject).not.toHaveBeenCalled()
  })

  test('group headers commit a group drop, never a project one', () => {
    const intents = renderSidebar({
      projects: [
        { ...alpha, groupId: 'group-1' },
        { ...beta, groupId: 'group-2' }
      ],
      groups: [
        { id: 'group-1', name: 'First', collapsed: true },
        { id: 'group-2', name: 'Second', collapsed: true }
      ]
    })

    dragRow('Drag to re-order Second', 5)

    expect(intents.moveGroup).toHaveBeenCalledWith('group-2', expect.objectContaining({ beforeGroupId: 'group-1' }))
    expect(intents.moveProject).not.toHaveBeenCalled()
  })
})

describe('grouping', () => {
  const groups: ProjectGroup[] = [{ id: 'group-1', name: 'Work', collapsed: false }]
  const grouped = [{ ...alpha, groupId: 'group-1' }, beta]

  test('dragging a project onto a group header commits a drop naming the group', () => {
    const intents = renderSidebar({ projects: grouped, groups })

    dragRow('Drag to re-order Beta', 20)

    expect(intents.moveProject).toHaveBeenCalledWith('beta', expect.objectContaining({ groupId: 'group-1' }))
  })

  test('a collapsed group hides its members and the toggle raises the intent', () => {
    const intents = renderSidebar({
      projects: grouped,
      groups: [{ id: 'group-1', name: 'Work', collapsed: true }]
    })

    const rows = Array.from(document.querySelectorAll('.project-row .project-copy strong')).map(
      (row) => row.textContent
    )
    expect(rows).toEqual(['Beta'])

    const header = screen.getByTitle('Work · 1 project')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(header)
    expect(intents.toggleGroup).toHaveBeenCalledWith('group-1')
  })

  test('the inline rename field commits on Enter and cancels on Escape', () => {
    const intents = renderSidebar({ projects: grouped, groups, renamingGroupId: 'group-1' })

    const rename = screen.getByLabelText('Rename Work')
    fireEvent.change(rename, { target: { value: 'Deep Work' } })
    fireEvent.keyDown(rename, { key: 'Enter' })
    expect(intents.commitGroupRename).toHaveBeenCalledWith('group-1', 'Deep Work')

    fireEvent.keyDown(rename, { key: 'Escape' })
    expect(intents.cancelGroupRename).toHaveBeenCalled()
  })
})

describe('the unread pill', () => {
  const summaries = new Map<string, SidebarProjectSummary>([
    [
      alpha.id,
      {
        sessions: [
          {
            id: 'node-1',
            label: 'Fix the tests',
            kind: 'claude',
            selected: false,
            status: 'idle',
            terminalLiveness: undefined,
            ticketWorktrees: []
          },
          {
            id: 'node-2',
            label: 'Quiet chat',
            kind: 'codex',
            selected: false,
            status: 'idle',
            terminalLiveness: undefined,
            ticketWorktrees: []
          }
        ],
        files: [],
        worktrees: [],
        nodeCount: 2,
        sessionNodeIds: ['node-1', 'node-2']
      }
    ]
  ])

  test('the project pill and the node badge come from the selectors, with the description as tooltip', () => {
    renderSidebar({
      summaries,
      unreadByNode: { 'node-1': 2 },
      countUnread: (nodeIds) => (nodeIds?.includes('node-1') ? 3 : 0),
      describeUnread: (nodeIds) => (nodeIds?.length === 1 ? '2 unread on this chat' : '3 unread in Alpha')
      // The pill describes the whole project's nodes, the badge only its own row's.
    })

    const pill = document.querySelector('.project-unread')
    expect(pill?.textContent).toBe('3')
    expect(pill).toHaveAttribute('title', '3 unread in Alpha')

    const row = screen.getByText('Fix the tests').closest('.project-node-row')
    expect(row).toHaveAttribute('data-unread', 'true')
    expect(within(row as HTMLElement).getByText('2', { selector: '.unread-badge' })).toBeTruthy()
    expect(row?.getAttribute('title')).toContain('2 unread on this chat')
  })

  test('no unread records means no pill and no badge', () => {
    renderSidebar({ summaries })

    expect(document.querySelector('.project-unread')).toBeNull()
    expect(document.querySelector('.unread-badge')).toBeNull()
    expect(document.querySelector('.project-node-row')).toHaveAttribute('title', 'Focus Fix the tests · Idle')
  })

  test('a focus click on a session row raises the focus intent', () => {
    const intents = renderSidebar({ summaries })

    fireEvent.click(screen.getByText('Fix the tests'))
    expect(intents.focusNode).toHaveBeenCalledWith('node-1')
  })
})

describe('orchestrator-owned worktrees', () => {
  const ticketWorktree = {
    id: 'worktree:1',
    branch: 'ticket/1',
    path: 'D:/Worktrees/1',
    selected: false,
    collapsed: false,
    concealed: true,
    ticket: true,
    files: [],
    attachedNodeCount: 1,
    sessions: [
      {
        id: 'ticket-chat',
        label: '#1 Ticket chat',
        kind: 'claude' as const,
        selected: false,
        status: 'idle' as const,
        terminalLiveness: undefined,
        ticketWorktrees: []
      }
    ]
  }
  const orchestrator = {
    id: 'orch',
    label: 'Orchestrator',
    kind: 'claude' as const,
    selected: false,
    status: 'idle' as const,
    terminalLiveness: undefined,
    ticketWorktrees: [ticketWorktree]
  }
  const summaries = new Map<string, SidebarProjectSummary>([
    [
      alpha.id,
      { sessions: [orchestrator], files: [], worktrees: [], nodeCount: 3, sessionNodeIds: ['orch', 'ticket-chat'] }
    ]
  ])

  /** The orchestrator owning one ticket worktree, varied per test. */
  const withTicketWorktree = (row: typeof ticketWorktree): Map<string, SidebarProjectSummary> =>
    new Map([
      [
        alpha.id,
        {
          sessions: [{ ...orchestrator, ticketWorktrees: [row] }],
          files: [],
          worktrees: [],
          nodeCount: 3,
          sessionNodeIds: ['orch', 'ticket-chat']
        }
      ]
    ])

  test('a ticket worktree is listed as a child of its orchestrator, not under the project worktrees', () => {
    const intents = renderSidebar({ summaries })

    const orchestratorRow = screen.getByText('Orchestrator').closest('.project-orchestrator-row') as HTMLElement
    const children = orchestratorRow.nextElementSibling as HTMLElement
    expect(children).toHaveClass('project-ticket-worktrees')
    expect(within(children).getByText('ticket/1')).toBeTruthy()
    expect(within(children).getByText('#1 Ticket chat')).toBeTruthy()
    // No top-level Worktrees section for a project whose only worktree is owned.
    expect(screen.queryByText('Worktrees')).toBeNull()

    fireEvent.click(within(children).getByText('ticket/1'))
    expect(intents.focusNode).toHaveBeenCalledWith('worktree:1')
  })

  test('the orchestrator chevron hides and shows its ticket worktrees', () => {
    renderSidebar({ summaries })

    const toggle = screen.getByRole('button', { name: /Hide Orchestrator worktrees/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('ticket/1')).toBeTruthy()

    fireEvent.click(toggle)
    expect(screen.queryByText('ticket/1')).toBeNull()
    expect(screen.queryByText('#1 Ticket chat')).toBeNull()
    // The orchestrator itself stays.
    expect(screen.getByText('Orchestrator')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Show Orchestrator worktrees/ })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    fireEvent.click(screen.getByRole('button', { name: /Show Orchestrator worktrees/ }))
    expect(screen.getByText('ticket/1')).toBeTruthy()
  })

  test('a ticket worktree carries an eye instead of its count, and the eye raises the show/hide intent', () => {
    const intents = renderSidebar({ summaries })

    const entry = screen.getByText('ticket/1').closest('.project-worktree-entry') as HTMLElement
    // The count is gone; the eye is at the row's right end, off while the worktree is concealed.
    expect(entry.querySelector('.project-node-state[data-status="worktree"]')).toBeNull()
    const eye = within(entry).getByRole('button', { name: 'Show ticket/1 on the canvas' })
    expect(eye).toHaveAttribute('aria-pressed', 'false')
    expect(eye.querySelector('.lucide-eye-off')).not.toBeNull()

    fireEvent.click(eye)
    expect(intents.toggleWorktreeConcealed).toHaveBeenCalledWith('worktree:1')
    // The eye is its own control: it neither focuses the worktree nor the orchestrator.
    expect(intents.focusNode).not.toHaveBeenCalled()
  })

  test('a shown ticket worktree has its eye pressed, and the eye offers to hide it', () => {
    renderSidebar({ summaries: withTicketWorktree({ ...ticketWorktree, concealed: false }) })
    const eye = screen.getByRole('button', { name: 'Hide ticket/1 from the canvas' })
    expect(eye).toHaveAttribute('aria-pressed', 'true')
    expect(eye.querySelector('.lucide-eye')).not.toBeNull()
  })

  test('a session that needs the human lights up the eye of its concealed worktree', () => {
    const needsYou = {
      ...ticketWorktree,
      sessions: [{ ...ticketWorktree.sessions[0], status: 'attention' as const }]
    }
    renderSidebar({ summaries: withTicketWorktree(needsYou) })
    const eye = screen.getByRole('button', { name: 'Show ticket/1 on the canvas' })
    expect(eye).toHaveAttribute('data-attention', 'true')
    expect(eye.title).toMatch(/needs you/)
  })

  test('folded away, the orchestrator chevron carries the attention of its ticket sessions', () => {
    const needsYou = {
      ...ticketWorktree,
      sessions: [{ ...ticketWorktree.sessions[0], status: 'attention' as const }]
    }
    renderSidebar({ summaries: withTicketWorktree(needsYou) })
    const open = screen.getByRole('button', { name: /Hide Orchestrator worktrees/ })
    // Unfolded, the eye says it; the chevron stays quiet.
    expect(open).not.toHaveAttribute('data-attention')
    fireEvent.click(open)
    const folded = screen.getByRole('button', { name: /Show Orchestrator worktrees/ })
    expect(folded).toHaveAttribute('data-attention', 'true')
    expect(folded.title).toMatch(/needs you/)
  })

  test('a worktree no orchestrator owns keeps its count and has no eye', () => {
    renderSidebar({
      summaries: new Map([
        [
          alpha.id,
          {
            sessions: [],
            files: [],
            worktrees: [{ ...ticketWorktree, branch: 'feature/x', concealed: false, ticket: false }],
            nodeCount: 2,
            sessionNodeIds: ['ticket-chat']
          }
        ]
      ])
    })
    const entry = screen.getByText('feature/x').closest('.project-worktree-entry') as HTMLElement
    expect(entry.querySelector('.project-node-state[data-status="worktree"]')?.textContent).toBe('1')
    expect(entry.querySelector('.project-worktree-eye')).toBeNull()
  })

  test('the chevron does not focus the orchestrator', () => {
    const intents = renderSidebar({ summaries })
    fireEvent.click(screen.getByRole('button', { name: /Hide Orchestrator worktrees/ }))
    expect(intents.focusNode).not.toHaveBeenCalled()
  })

  test('an orchestrator row shows the orchestrator glyph, a plain chat keeps its kind icon', () => {
    renderSidebar({
      summaries: new Map([
        [
          alpha.id,
          {
            sessions: [
              { ...orchestrator, ticketWorktrees: [], orchestrator: true },
              { ...orchestrator, id: 'plain', label: 'Plain chat', orchestrator: false, ticketWorktrees: [] }
            ],
            files: [],
            worktrees: [],
            nodeCount: 2,
            sessionNodeIds: ['orch', 'plain']
          }
        ]
      ])
    })

    const kindSlot = (label: string): HTMLElement =>
      screen.getByText(label).closest('.project-node-row')!.querySelector('.project-node-kind') as HTMLElement
    expect(kindSlot('Orchestrator').querySelector('.claude-glyph')).not.toBeNull()
    expect(kindSlot('Orchestrator').querySelector('.lucide-network')).not.toBeNull()
    expect(kindSlot('Plain chat').querySelector('.claude-glyph')).not.toBeNull()
    expect(kindSlot('Plain chat').querySelector('.lucide-network')).toBeNull()
  })

  test('an orchestrator without ticket worktrees renders as a plain session row', () => {
    renderSidebar({
      summaries: new Map([
        [
          alpha.id,
          {
            sessions: [{ ...orchestrator, ticketWorktrees: [] }],
            files: [],
            worktrees: [],
            nodeCount: 1,
            sessionNodeIds: ['orch']
          }
        ]
      ])
    })

    expect(document.querySelector('.project-ticket-worktrees')).toBeNull()
  })
})

describe('open files', () => {
  const row = { id: 'file-1', name: 'index.ts', path: 'D:\\Alpha\\src\\index.ts', hint: 'src', selected: true }
  const summaries = new Map<string, SidebarProjectSummary>([
    [
      alpha.id,
      {
        sessions: [],
        files: [row],
        worktrees: [
          {
            id: 'worktree:1',
            branch: 'feature',
            path: 'D:\\Worktrees\\feature',
            selected: false,
            collapsed: false,
            concealed: false,
            ticket: false,
            attachedNodeCount: 0,
            sessions: [],
            files: [{ id: 'file-2', name: 'notes.md', path: 'D:\\Worktrees\\feature\\notes.md', selected: false }]
          }
        ],
        nodeCount: 3,
        sessionNodeIds: []
      }
    ]
  ])

  test('a file row names the file, its telling folder and its full path, and focuses its node', () => {
    const intents = renderSidebar({ summaries })

    const button = screen.getByText('index.ts').closest('button') as HTMLButtonElement
    expect(button).toHaveClass('project-node-row', 'selected')
    expect(button).toHaveAttribute('title', 'Focus index.ts\nD:\\Alpha\\src\\index.ts')
    expect(within(button).getByText('src')).toBeInTheDocument()
    expect(button.querySelector('.project-node-kind svg')).not.toBeNull()

    fireEvent.click(button)
    expect(intents.focusNode).toHaveBeenCalledWith('file-1')
  })

  test('a worktree lists its files under its own row, and the collapsed sidebar lists none', () => {
    renderSidebar({ summaries })
    const entry = screen.getByText('feature').closest('.project-worktree-entry') as HTMLElement
    expect(within(entry).getByText('notes.md')).toBeInTheDocument()
    cleanup()

    renderSidebar({ summaries, collapsed: true })
    expect(screen.queryByText('index.ts')).toBeNull()
  })
})
