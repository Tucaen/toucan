import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { TestChatView as ChatView, type TestChatViewProps as ChatViewProps } from './dom/chat-view-fixture'

/*
 * The transcript's find bar (issue #171): the shared FindBar over a chat node's rendered
 * conversation. What is chat-specific and under test here is the wiring - the bar appears only
 * when the node asked for one, it searches the transcript's DOM text, and a transcript that grows
 * under an open bar (an agent still answering) is recounted via the MutationObserver-driven
 * content key rather than any prop change. The bar's own counting and navigation are covered by
 * node-find-bar.dom.test.tsx.
 */

const baseChatViewProps: ChatViewProps = {
  provider: 'claude',
  messages: [],
  activities: [],
  plan: [],
  approval: null,
  authMethods: [],
  authLink: null,
  reauthenticating: false,
  status: 'ready',
  draft: '',
  imageSupport: false,
  attachments: [],
  addImages: vi.fn(),
  removeAttachment: vi.fn(),
  submit: vi.fn(),
  cancel: vi.fn(),
  authenticate: vi.fn(),
  openAuthLink: vi.fn(),
  resolveApproval: vi.fn(),
  sendMessage: vi.fn(),
  queued: [],
  editQueued: vi.fn(),
  withdrawQueued: vi.fn(),
  sendQueuedNow: vi.fn(),
  focusMode: false,
  setFocusMode: vi.fn()
}

function renderChatView(overrides: Partial<ChatViewProps>): {
  onClose: ReturnType<typeof vi.fn>
  rerender(next: Partial<ChatViewProps>): void
} {
  const onClose = vi.fn()
  const props: ChatViewProps = {
    ...baseChatViewProps,
    search: { open: true, openSignal: 1, label: 'Find in conversation', onClose },
    ...overrides
  }
  const { rerender } = render(<ChatView {...props} />)
  return { onClose, rerender: (next) => rerender(<ChatView {...props} {...next} />) }
}

const messages = [
  { id: '1', role: 'user' as const, text: 'where does the alpha flag live?' },
  { id: '2', role: 'assistant' as const, text: 'The alpha flag lives in config.ts beside the beta flag.' }
]

const input = (): HTMLElement => screen.getByLabelText('Find in conversation')
const count = (): string => screen.getByRole('status').textContent ?? ''

test('without a search request the transcript renders no find bar', () => {
  renderChatView({ messages, search: undefined })
  expect(screen.queryByRole('search')).toBeNull()
})

test('the find bar counts matches across user and assistant messages', () => {
  renderChatView({ messages })
  fireEvent.change(input(), { target: { value: 'alpha' } })
  expect(count()).toBe('1 of 2')
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(count()).toBe('2 of 2')
})

test('a message arriving under an open find bar is searched without any prop reaching the bar', async () => {
  const { rerender } = renderChatView({ messages })
  fireEvent.change(input(), { target: { value: 'alpha' } })
  expect(count()).toBe('1 of 2')
  rerender({
    messages: [...messages, { id: '3', role: 'assistant' as const, text: 'One more alpha, streamed late.' }]
  })
  // The recount rides on a MutationObserver, which reports after the microtask queue drains.
  await waitFor(() => expect(count()).toBe('1 of 3'))
})

test('Escape hands the close back to the node', () => {
  const { onClose } = renderChatView({ messages })
  fireEvent.keyDown(input(), { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(1)
})

/*
 * Pinned content (the orchestrator's open questions) sits at the top of the scroll area and is
 * sticky there, so the bar floats below it, following the pinned area's measured bottom. jsdom lays
 * nothing out, so the measurement is stubbed and the observer's callback is driven by hand.
 */
describe('with something pinned at the top of the transcript', () => {
  let observers: Array<() => void> = []

  beforeEach(() => {
    observers = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: () => void) {}
        observe(): void {
          observers.push(this.callback)
        }
        unobserve(): void {}
        disconnect(): void {
          observers = observers.filter((callback) => callback !== this.callback)
        }
      }
    )
  })

  afterEach(() => vi.unstubAllGlobals())

  const pinnedArea = (): HTMLElement => document.querySelector<HTMLElement>('.chat-pinned') as HTMLElement
  const barTop = (): string =>
    document.querySelector<HTMLElement>('.agent-chat')?.style.getPropertyValue('--find-bar-top') ?? ''

  /** Makes the pinned area's bottom edge `bottom` px below the chat, then reports the resize the way a browser would. */
  function layOutPinnedBottomAt(bottom: number): void {
    pinnedArea().getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom, width: 0, height: bottom, toJSON: () => ({}) }) as DOMRect
    observers.forEach((callback) => callback())
  }

  test('the bar starts 8px below the pinned area', () => {
    renderChatView({ messages, pinned: <div>Q1: Ship it?</div> })
    layOutPinnedBottomAt(96)
    expect(barTop()).toBe('104px')
  })

  test('the bar follows the pinned area as it grows and shrinks', () => {
    renderChatView({ messages, pinned: <div>Q1: Ship it?</div> })
    layOutPinnedBottomAt(96)
    layOutPinnedBottomAt(220)
    expect(barTop()).toBe('228px')
    layOutPinnedBottomAt(30)
    expect(barTop()).toBe('40px')
  })

  test('find navigation still counts with something pinned', () => {
    renderChatView({ messages, pinned: <div>Q1: Ship it?</div> })
    layOutPinnedBottomAt(96)
    fireEvent.change(input(), { target: { value: 'alpha' } })
    expect(count()).toBe('1 of 2')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(count()).toBe('2 of 2')
  })

  test('with nothing pinned the bar keeps its default place', () => {
    renderChatView({ messages })
    expect(document.querySelector('.chat-pinned')).toBeNull()
    expect(barTop()).toBe('')
  })

  test('the offset is dropped when the pinned area goes away', () => {
    const { rerender } = renderChatView({ messages, pinned: <div>Q1: Ship it?</div> })
    layOutPinnedBottomAt(96)
    expect(barTop()).toBe('104px')
    rerender({ messages, pinned: undefined })
    expect(barTop()).toBe('')
  })

  test('a pinned area that holds nothing yet leaves the bar in its default place', () => {
    renderChatView({ messages, pinned: <div /> })
    layOutPinnedBottomAt(0)
    expect(barTop()).toBe('')
  })

  test('the bar follows the pinned area when the transcript scrolls under it', () => {
    renderChatView({ messages, pinned: <div>Q1: Ship it?</div> })
    layOutPinnedBottomAt(96)
    // Sticking moves the area to the top of the scrollport, so its bottom edge rises without any resize.
    pinnedArea().getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 52, width: 0, height: 52, toJSON: () => ({}) }) as DOMRect
    fireEvent.scroll(document.querySelector('.chat-scroll') as HTMLElement)
    expect(barTop()).toBe('60px')
  })
})
