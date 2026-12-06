import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, test } from 'vitest'

const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
const chatNode = readFileSync('src/renderer/src/ChatNode.tsx', 'utf8')
const rendererSource = readdirSync('src/renderer/src')
  .filter((path) => path.endsWith('.tsx'))
  .map((path) => readFileSync(`src/renderer/src/${path}`, 'utf8'))
  .join('\n')

function rootBlock(): string {
  const match = /:root \{([^}]*)\}/.exec(styles)
  if (!match) throw new Error('styles.css must declare a :root rule')
  return match[1]
}

const neutralTokens = new Map([
  ['--neutral-050', '#e4e9f1'],
  ['--neutral-100', '#cbd2dc'],
  ['--neutral-300', '#9aa4b2'],
  ['--neutral-400', '#8a94a2'],
  ['--neutral-500', '#6f7a89'],
  ['--neutral-600', '#687280'],
  ['--neutral-700', '#3a4350'],
  ['--neutral-750', '#2b323d'],
  ['--neutral-800', '#222832'],
  ['--neutral-850', '#1c222b'],
  ['--neutral-900', '#171b22'],
  ['--neutral-925', '#161a21']
])

test('the repeated neutral palette has one token source', () => {
  const root = rootBlock()
  const componentStyles = styles.replace(root, '')

  for (const [token, color] of neutralTokens) {
    assert.match(root, new RegExp(`${token}: ${color};`), `${token} must declare ${color}`)
    assert.doesNotMatch(componentStyles, new RegExp(color, 'i'), `${color} must be consumed through ${token}`)
  }
})

test('provider accents are consumed through their CSS tokens', () => {
  const componentStyles = styles.replace(rootBlock(), '')
  assert.doesNotMatch(componentStyles, /#71a9ff|#74d8a2/i)
  assert.doesNotMatch(chatNode, /#71a9ff/i)
  assert.match(chatNode, /provider === 'claude' \? 'var\(--claude\)' : 'var\(--codex\)'/)
})

test('every modal uses the shared dialog shell without specificity overrides', () => {
  for (const selector of ['.dialog-overlay {', '.dialog {', '.dialog-actions {', '.dialog-error {']) {
    assert.ok(styles.includes(selector), `${selector} must define the shared shell`)
  }
  assert.doesNotMatch(styles, /\.(?:unrecoverable-workspace|worktree|app)-dialog(?:\b|-)/)
  assert.doesNotMatch(rendererSource, /(?:unrecoverable-workspace|worktree|app)-dialog(?:\b|-)/)
  assert.doesNotMatch(styles, /!important/)
  assert.match(styles, /\.dialog :where\(p\)/)
  assert.match(styles, /\.dialog-compact :where\(p\)/)
})

test('tool cards emit one shared chrome vocabulary', () => {
  for (const selector of [
    '.tool-summary {',
    '.tool-block-label {',
    '.tool-inline-button {',
    '.tool-line-number {',
    '.eyebrow-label {'
  ]) {
    assert.ok(styles.includes(selector), `${selector} must define shared chrome`)
    assert.ok(rendererSource.includes(`className="${selector.slice(1, -2)}"`), `${selector} must be emitted`)
  }

  assert.doesNotMatch(
    styles,
    /\.(?:file-op-summary|shell-summary|search-navigation-summary|subagent-summary|mcp-summary|skill-summary)\s*[,\{]/
  )
  assert.doesNotMatch(styles, /\.(?:file-op|shell)-block-label\b/)
  assert.doesNotMatch(styles, /\.(?:file-op|search-result)-line-number\b/)
  assert.doesNotMatch(styles, /\.(?:file-op-path|shell-command) button/)
})

test('every stacking context uses the five-step z-index scale', () => {
  const root = rootBlock()
  const zTokens = new Map([
    ['--z-base', '1'],
    ['--z-control', '2'],
    ['--z-chrome', '10'],
    ['--z-popover', '20'],
    ['--z-dialog', '30']
  ])

  assert.equal([...root.matchAll(/--z-[\w-]+:/g)].length, zTokens.size)
  for (const [token, value] of zTokens) assert.match(root, new RegExp(`${token}: ${value};`))

  const declarations = [...styles.matchAll(/z-index:\s*([^;]+);/g)].map((match) => match[1])
  assert.ok(declarations.length > 0)
  assert.deepEqual(new Set(declarations), new Set([...zTokens.keys()].map((token) => `var(${token})`)))
})

/**
 * Any running animation keeps the renderer producing frames at the display's refresh rate, and one
 * that never ends kept an idle, visible window at a full core. So repetition is decided in one
 * place: a waiting state pulses `--attention-pulses` times and rests, running work pulses for
 * `--activity-pulses` (as long as it runs), and both drop to zero where nobody can see the
 * animation or nobody wants it.
 */
describe('repeating animations', () => {
  const PULSES = /var\(--(?:attention|activity)-pulses\)/

  function block(selector: string): string {
    const start = styles.indexOf(`${selector} {`)
    assert.ok(start >= 0, `${selector} must exist`)
    return styles.slice(start, styles.indexOf('}', start))
  }

  function keyframes(name: string): string {
    const start = styles.indexOf(`@keyframes ${name} {`)
    assert.ok(start >= 0, `@keyframes ${name} must exist`)
    let depth = 0
    for (let index = styles.indexOf('{', start); index < styles.length; index++) {
      if (styles[index] === '{') depth++
      if (styles[index] === '}' && --depth === 0) return styles.slice(start, index)
    }
    throw new Error(`@keyframes ${name} is unterminated`)
  }

  test('nothing repeats forever except through --activity-pulses, and waiting states rest after a few pulses', () => {
    const root = rootBlock()
    assert.match(root, /--activity-pulses: infinite;/)
    const attention = /--attention-pulses: (\d+);/.exec(root)
    assert.ok(attention, ':root must declare a finite --attention-pulses')
    assert.ok(Number(attention[1]) > 0 && Number(attention[1]) <= 6)
    assert.deepEqual(
      [...styles.matchAll(/^.*\binfinite\b.*$/gm)].map((match) => match[0].trim()),
      ['--activity-pulses: infinite;']
    )
    // A bare number in an animation is an iteration count: repetition goes through the tokens.
    assert.doesNotMatch(styles, /animation-iteration-count:/)
    for (const [, declaration] of styles.matchAll(/animation:\s*([^;]+);/g)) {
      const counts = declaration.split(/\s+/).filter((token) => /^\d+(?:\.\d+)?$/.test(token))
      assert.deepEqual(counts, [], declaration)
    }
  })

  test('a repeating animation runs on the compositor: opacity and transform only', () => {
    const names = new Set(
      [...styles.matchAll(/animation:\s*([\w-]+)[^;]*;/g)]
        .filter((match) => PULSES.test(match[0]))
        .map((match) => match[1])
    )
    assert.ok(names.has('global-attention-glow'))
    for (const name of names) {
      const properties = [...keyframes(name).matchAll(/^\s*([\w-]+):/gm)].map((match) => match[1])
      assert.ok(properties.length > 0, `${name} must animate something`)
      assert.deepEqual(
        properties.filter((property) => property !== 'opacity' && property !== 'transform'),
        [],
        `${name} repaints on the main thread every frame`
      )
    }
  })

  test('no canvas edge is animated: React Flow animates one forever, outside these tokens', () => {
    const scripts = readdirSync('src/renderer/src', { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.tsx?$/.test(path))
      .map((path) => [path, readFileSync(`src/renderer/src/${path}`, 'utf8')] as const)
    assert.ok(scripts.length > 0)
    assert.deepEqual(
      scripts.filter(([, source]) => /\banimated(?::\s*true\b|=\{true\})/.test(source)).map(([path]) => path),
      []
    )
  })

  test('the unread chip glows on a pseudo-element, never through an animated box-shadow', () => {
    assert.doesNotMatch(block(".global-status-chip[data-kind='attention']"), /animation/)
    assert.match(block(".global-status-chip[data-kind='attention']::after"), /animation: global-attention-glow\b/)
  })

  test('concealed and collapsed canvases, and reduced motion, stop every pulse', () => {
    for (const scope of [
      block('.react-flow__node.worktree-concealed'),
      block('.worktree-node.collapsed .worktree-canvas'),
      /@media \(prefers-reduced-motion: reduce\) \{\s*:root \{([^}]*)\}/.exec(styles)?.[1] ?? ''
    ]) {
      assert.match(scope, /--attention-pulses: 0;/)
      assert.match(scope, /--activity-pulses: 0;/)
    }
  })
})
