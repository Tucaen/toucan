import { strict as assert } from 'node:assert'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { WebContents } from 'electron'
import { afterEach, describe, test } from 'vitest'
import { WebSocket } from 'ws'
import { applyServerFrame, initialChatConnectionState, type ChatConnectionState } from '../mobile/src/chat-connection'
import { createAcpSessionManager, type AcpSessionManager } from '../src/main/acp-session-manager'
import { createAgentEventBroker, type AgentEventBroker } from '../src/main/agent-event-broker'
import { createRemoteAccessStore } from '../src/main/remote/remote-access-store'
import { createRemoteAccessServer, type RemoteAccessServer } from '../src/main/remote/remote-server'
import { REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol } from '../src/shared/remote-chat'
import { installAdapterStub } from './helpers/scripted-adapter'

/**
 * The phone's queue over the whole host path: the phone's own reducer, a real socket, the remote
 * server, the broker and the real session manager, with only the adapter process scripted. The
 * seam between the last two is the point. `tests/remote-server.test.ts` drives the queue with a
 * fake session that takes a prompt the moment `ready` is published, and the real one does not:
 * it publishes `ready` while the turn it is settling still holds the session.
 */

type Provider = 'claude' | 'codex'

/** An in-process adapter whose turns stay open until the test ends them. */
function heldAdapter() {
  let stdout: PassThrough | undefined
  let open: number | null = null
  const prompts: string[] = []
  const violations: string[] = []
  const send = (message: Record<string, unknown>): void => {
    stdout?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
  const settle = (outcome: Record<string, unknown>): void => {
    assert.notEqual(open, null, 'no turn is open')
    const id = open
    open = null
    send({ id, ...outcome })
  }
  return {
    prompts,
    /** Prompts that reached the adapter inside a turn, however they got there. */
    violations,
    endTurn: (stopReason = 'end_turn') => settle({ result: { stopReason } }),
    // Not -32000: that is ACP's auth-required, which ends in a sign-in rather than a `ready`.
    failTurn: () => settle({ error: { code: -32603, message: 'overloaded' } }),
    askPermission: () =>
      send({
        id: 900,
        method: 'session/request_permission',
        params: {
          sessionId: 'live-session',
          toolCall: { toolCallId: 'c1', title: 'npm test' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
        }
      }),
    backgroundTasks: (count: number) =>
      send({
        method: '_claude/sdkMessage',
        params: {
          sessionId: 'live-session',
          message: {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: Array.from({ length: count }, (_, index) => ({ task_id: `b${index}`, task_type: 'local_bash' }))
          }
        }
      }),
    spawnAgent: (): ChildProcessWithoutNullStreams => {
      const child = new PassThrough() as unknown as ChildProcessWithoutNullStreams
      const stdin = new PassThrough()
      stdout = new PassThrough()
      open = null
      stdin.setEncoding('utf8')
      let pending = ''
      stdin.on('data', (data: string) => {
        const lines = (pending + data).split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines.filter(Boolean)) {
          const request = JSON.parse(line) as {
            id?: number
            method?: string
            params?: { prompt?: { text?: string }[] }
          }
          const text = request.params?.prompt?.[0]?.text ?? ''
          if (request.method === 'initialize') {
            send({
              id: request.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
                authMethods: [],
                _meta: { steering: { supported: true } }
              }
            })
          } else if (request.method === 'session/new' || request.method === 'session/load') {
            send({ id: request.id, result: { sessionId: 'live-session' } })
          } else if (request.method === 'session/prompt') {
            if (open !== null) violations.push(text)
            open = request.id!
            prompts.push(text)
          } else if (request.method === '_session/steering') {
            violations.push(text)
            send({ id: request.id, result: { outcome: 'injected' } })
          }
        }
      })
      Object.assign(child, { stdin, stdout, stderr: new PassThrough(), kill: () => true })
      return child
    }
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`never happened: ${what}`)
}

/** Long enough for a delivery that must not happen to have happened. */
const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
}

interface Phone {
  state(): ChatConnectionState
  /** Sends one message and waits for the host's verdict on it. */
  say(text: string): Promise<void>
  allow(approvalId: string): void
  /** The user messages the phone shows in the transcript. */
  sent(): string[]
  waiting(): string[]
  hangUp(): Promise<void>
}

interface Desktop {
  adapter: ReturnType<typeof heldAdapter>
  manager: AcpSessionManager
  broker: AgentEventBroker
  server: RemoteAccessServer
  open(): Promise<void>
  phone(): Promise<Phone>
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function desktop(provider: Provider = 'claude'): Promise<Desktop> {
  const directory = mkdtempSync(join(tmpdir(), 'toucan-remote-queue-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const clientRoot = join(directory, 'mobile')
  mkdirSync(clientRoot)
  installAdapterStub(directory, provider === 'codex' ? 'codex-acp' : 'claude-agent-acp')
  const adapter = heldAdapter()
  const broker = createAgentEventBroker()
  const manager = createAcpSessionManager({ appPath: directory, broker, spawnAgent: adapter.spawnAgent })
  cleanups.push(() => manager.killAll())
  const store = createRemoteAccessStore({ path: join(directory, 'remote-access.json') })
  // Wired as `src/main/index.ts` wires it: `chats` and `sessions.prompt` are the seam under test.
  const server = createRemoteAccessServer({
    store,
    clientRoot,
    addresses: () => [{ kind: 'local', host: '127.0.0.1' }],
    chats: broker,
    sessions: {
      prompt: (id, text) => manager.startPrompt(id, text),
      approve: (id, approvalId, optionId) => manager.resolveApproval(id, approvalId, optionId),
      answerDecision: (id, decisionId, content) => manager.resolveElicitation(id, decisionId, content),
      setModel: (id, modelId) => manager.setModel(id, modelId)
    }
  })
  cleanups.push(() => server.shutdown())
  await server.applySettings({ enabled: true, port: await freePort() })
  server.publishWorkspace({
    projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
    chats: [{ id: 'chat-1', kind: provider, title: 'Chat', projectId: 'toucan', status: 'working', unread: 0 }]
  })

  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const open = async (): Promise<void> => {
    const created = await manager.create({ id: 'chat-1', provider, cwd: directory }, owner)
    assert.equal(created.status, 'ready')
  }
  await open()

  const phone = async (): Promise<Phone> => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.state().boundPort}/api/chats/chat-1`, [
      REMOTE_CHAT_PROTOCOL,
      remoteChatBearerProtocol(store.read().token)
    ])
    let state = initialChatConnectionState()
    let requests = 0
    const verdicts = new Map<string, { ok: boolean; message?: string }>()
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()))
    socket.on('error', () => {})
    socket.on('message', (data: Buffer) => {
      const raw = data.toString('utf8')
      const message = JSON.parse(raw) as { type: string; requestId: string; ok: boolean }
      if (message.type === 'prompt_result') verdicts.set(message.requestId, message)
      state = applyServerFrame(state, raw, Date.now())
    })
    await until(() => state.phase === 'live', 'the phone joined')
    return {
      state: () => state,
      async say(text) {
        const requestId = `r${++requests}`
        socket.send(JSON.stringify({ type: 'prompt', requestId, text }))
        await until(() => verdicts.has(requestId), `a verdict on "${text}"`)
        assert.equal(verdicts.get(requestId)!.ok, true, verdicts.get(requestId)!.message)
      },
      allow: (approvalId) =>
        socket.send(JSON.stringify({ type: 'approval', requestId: 'a1', approvalId, optionId: 'allow' })),
      sent: () => state.transcript?.messages.filter((m) => m.role === 'user').map((m) => m.text) ?? [],
      waiting: () => state.queue.map((entry) => entry.text),
      async hangUp() {
        socket.close()
        await closed
      }
    }
  }
  return { adapter, manager, broker, server, open, phone }
}

/** A chat mid-turn, with the phone looking at it. */
async function midTurn(provider?: Provider): Promise<Desktop & { joined: Phone }> {
  const host = await desktop(provider)
  assert.deepEqual(host.manager.startPrompt('chat-1', 'long job'), { ok: true })
  await until(() => host.adapter.prompts.length === 1, 'the first turn started')
  return { ...host, joined: await host.phone() }
}

describe('a message queued from the phone, against the real session manager', () => {
  for (const provider of ['claude', 'codex'] as const) {
    test(`is sent by itself when a ${provider} turn ends`, async () => {
      const { adapter, joined } = await midTurn(provider)
      await joined.say('and also this')
      await until(() => joined.waiting().length === 1, 'the phone shows it waiting')
      assert.deepEqual(adapter.prompts, ['long job'], 'nothing is steered into the running turn')

      adapter.endTurn()
      await until(() => adapter.prompts.length === 2, 'the queued message was sent')

      await until(() => joined.waiting().length === 0, 'the phone stops showing it as waiting')
      assert.deepEqual(joined.sent(), ['long job', 'and also this'])
      assert.equal(joined.state().transcript?.status, 'working')
      assert.deepEqual(adapter.violations, [])
    })
  }

  test('is counted for the quit warning while it waits, but not once its chat is gone', async () => {
    const { adapter, server, joined } = await midTurn()
    assert.equal(server.queuedPromptCount(), 0)
    await joined.say('one')
    await joined.say('two')
    assert.equal(server.queuedPromptCount(), 2)

    adapter.endTurn()
    await until(() => adapter.prompts.length === 2, 'the first queued message was sent')
    assert.equal(server.queuedPromptCount(), 1)

    server.publishWorkspace({ projects: [], chats: [] })
    assert.equal(server.queuedPromptCount(), 0)
  })

  test('several are sent in order, each once, with the phone gone the whole time', async () => {
    const { adapter, joined, phone } = await midTurn()
    for (const text of ['one', '/compact', 'three']) await joined.say(text)
    await joined.hangUp()

    for (const turns of [2, 3, 4]) {
      adapter.endTurn()
      await until(() => adapter.prompts.length === turns, `turn ${turns} started`)
      await aMoment()
      assert.equal(adapter.prompts.length, turns, 'one message per turn')
    }
    adapter.endTurn()
    await aMoment()
    assert.deepEqual(adapter.prompts, ['long job', 'one', '/compact', 'three'])
    assert.deepEqual(adapter.violations, [])

    const back = await phone()
    assert.deepEqual(back.sent(), ['long job', 'one', '/compact', 'three'])
    assert.deepEqual(back.waiting(), [])
  })

  for (const [ending, end] of [
    ['was stopped', (adapter: Desktop['adapter']) => adapter.endTurn('cancelled')],
    ['failed', (adapter: Desktop['adapter']) => adapter.failTurn()],
    [
      'left background tasks running',
      (adapter: Desktop['adapter']) => {
        adapter.backgroundTasks(1)
        adapter.endTurn()
      }
    ]
  ] as const) {
    test(`is sent after a turn that ${ending}`, async () => {
      const { adapter, joined } = await midTurn()
      await joined.say('carry on')
      end(adapter)
      await until(() => adapter.prompts.length === 2, 'the queued message was sent')
      assert.equal(adapter.prompts[1], 'carry on')
      assert.deepEqual(adapter.violations, [])
    })
  }

  test('waits out a pending permission prompt and never answers it', async () => {
    const { adapter, joined } = await midTurn()
    await joined.say('after that')
    adapter.askPermission()
    await until(() => Boolean(joined.state().transcript?.approval), 'the phone shows the permission prompt')
    await aMoment()
    assert.deepEqual(adapter.prompts, ['long job'])

    joined.allow(joined.state().transcript!.approval!.id)
    await until(() => !joined.state().transcript?.approval, 'the permission prompt was answered')
    assert.deepEqual(adapter.prompts, ['long job'], 'the answered turn is still running')
    adapter.endTurn()
    await until(() => adapter.prompts.length === 2, 'the queued message was sent')
  })

  test('is sent when the session is restarted, which then reads as working', async () => {
    const { adapter, manager, broker, joined, open } = await midTurn()
    await joined.say('one')
    await joined.say('two')
    manager.kill('chat-1')
    await open()
    await until(() => adapter.prompts.length === 2, 'the restarted session took the first message')
    await aMoment()
    // A turn that started before the launch had settled would be overwritten as ready.
    assert.equal(broker.snapshot('chat-1')?.status, 'working')

    adapter.endTurn()
    await until(() => adapter.prompts.length === 3, 'the second message followed')
    assert.deepEqual(adapter.prompts, ['long job', 'one', 'two'])
    assert.deepEqual(adapter.violations, [])
  })

  test('is sent when the turn ends while the listener is down', async () => {
    const { adapter, server, joined } = await midTurn()
    await joined.say('still to come')
    await server.applySettings({ enabled: false, port: server.state().settings.port })
    adapter.endTurn()
    await until(() => adapter.prompts.length === 2, 'the queued message was sent')
  })

  test('makes a desktop send that arrives just behind it wait, rather than fail or steer', async () => {
    const { adapter, manager, joined } = await midTurn()
    await joined.say('from the phone')
    adapter.endTurn()
    await until(() => adapter.prompts.length === 2, 'the queued message was sent')

    // The renderer's outbox drains on the same `ready`, and its prompt crosses the IPC a moment later.
    const fromDesktop = manager.prompt('chat-1', 'from the desktop')
    await aMoment()
    assert.deepEqual(adapter.prompts, ['long job', 'from the phone'])
    adapter.endTurn()
    await until(() => adapter.prompts.length === 3, 'the desktop message followed')
    adapter.endTurn()
    assert.deepEqual(await fromDesktop, { ok: true })
    assert.deepEqual(adapter.violations, [])
  })

  test('takes turns with everything else waiting for the same session, losing none', async () => {
    const { adapter, manager, broker, joined } = await midTurn()
    const parked = [manager.promptWhenIdle('chat-1', 'wake 1'), manager.promptWhenIdle('chat-1', 'wake 2')]
    await joined.say('from the phone')
    // A sibling session's message, delivered as `session-messenger.ts` does: a microtask after
    // `ready`, so between the end of one parked prompt's turn and the start of the next one's.
    let sibling = true
    broker.observe((id, event) => {
      if (event.type !== 'status' || event.status !== 'ready') return
      queueMicrotask(() => {
        if (sibling && manager.startPrompt(id, 'from a sibling').ok) sibling = false
      })
    })
    for (const turns of [2, 3, 4, 5]) {
      adapter.endTurn()
      await until(() => adapter.prompts.length === turns, `turn ${turns} started`)
    }
    adapter.endTurn()
    assert.deepEqual(await Promise.all(parked), [{ ok: true }, { ok: true }])
    assert.deepEqual([...adapter.prompts].sort(), ['from a sibling', 'from the phone', 'long job', 'wake 1', 'wake 2'])
    assert.deepEqual(adapter.violations, [])
  })
})
