import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'

test('main only kills a session without a word when its node has just gone to sleep', () => {
  // `index.ts` is wiring no test can mount, and `kill` where `stop` belongs leaves a node on
  // "Working" for good.
  const wiring = readFileSync('src/main/index.ts', 'utf8')
  const kills = wiring.split('\n').filter((line) => line.includes('agentManager.kill('))
  assert.equal(kills.length, 1)
  assert.match(kills[0], /request\.phase === 'retire'/)
})
