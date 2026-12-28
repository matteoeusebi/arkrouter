// The sampler: Beta draws, decay, back-off, the cold-start list, the pace term and ties.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { aggregate, choose, decayWeight, posterior, priorFor, tieBreak } from '../src/core/bandit.mjs'
import { betaSample, DAY, seededRandom } from '../src/core/util.mjs'
import { NOW, testConfig } from './helpers.mjs'

const learning = testConfig().learning
const obs = (arm, r, { role = 'writer', level = 'M', age = DAY, imported = false, w = 1 } = {}) => ({ arm, role, level, r, t: NOW - age, w, imported })

describe('Beta sampling', () => {
  test('draws average to alpha / (alpha + beta)', () => {
    const rand = seededRandom(7)
    for (const [a, b] of [[1, 1], [3, 1], [2, 8], [0.5, 0.5]]) {
      let sum = 0
      const n = 20000
      for (let i = 0; i < n; i++) sum += betaSample(a, b, rand)
      assert.ok(Math.abs(sum / n - a / (a + b)) < 0.01, `Beta(${a},${b}) mean ${sum / n}`)
    }
  })
  test('every draw is inside 0..1', () => {
    const rand = seededRandom(1)
    for (let i = 0; i < 2000; i++) {
      const x = betaSample(0.3, 5, rand)
      assert.ok(x >= 0 && x <= 1)
    }
  })
})

describe('decay', () => {
  test('halves every 14 days and stops after 30', () => {
    assert.equal(decayWeight(0, learning), 1)
    assert.ok(Math.abs(decayWeight(14 * DAY, learning) - 0.5) < 1e-9)
    assert.ok(decayWeight(29 * DAY, learning) > 0)
    assert.equal(decayWeight(31 * DAY, learning), 0)
  })
})

describe('prior from the ordered list', () => {
  test('first arm Beta(3,1), last Beta(1,1), unlisted neutral', () => {
    const order = ['a/x/high', 'b/y/high', 'c/z/high']
    assert.deepEqual(priorFor('a/x/high', order), { alpha: 3, beta: 1, source: 'order' })
    assert.deepEqual(priorFor('b/y/high', order), { alpha: 2, beta: 1, source: 'order' })
    assert.deepEqual(priorFor('c/z/high', order), { alpha: 1, beta: 1, source: 'order' })
    assert.deepEqual(priorFor('d/w/high', order), { alpha: 1, beta: 1, source: 'neutral' })
  })
})

describe('posterior and back-off', () => {
  const arm = 'codex/gpt-test-1/high'
  test('one result adds r to alpha and 1 - r to beta', () => {
    const stats = aggregate([obs(arm, 0.8, { age: 0 }), ...[1, 1, 1, 1].map((r) => obs(arm, r, { age: 0 }))], learning, NOW)
    const post = posterior(stats, arm, 'writer', 'M', learning, [])
    assert.equal(post.runs, 5)
    assert.equal(post.borrowed, null)
    assert.ok(Math.abs(post.alpha - (1 + 4.8)) < 1e-9)
    assert.ok(Math.abs(post.beta - (1 + 0.2)) < 1e-9)
  })
  test('a cell under 5 runs borrows its role mean as 2 runs', () => {
    const list = [obs(arm, 1, { level: 'L', age: 0 }), obs(arm, 1, { level: 'L', age: 0 }), obs(arm, 0, { level: 'M', age: 0 })]
    const stats = aggregate(list, learning, NOW)
    const post = posterior(stats, arm, 'writer', 'M', learning, [])
    assert.equal(post.runs, 1)
    assert.equal(post.borrowed, 'role')
    // Cell: 0 success, 1 failure. Borrowed from the other two runs (mean 1) as 2 runs.
    assert.ok(Math.abs(post.alpha - (1 + 0 + 2)) < 1e-9)
    assert.ok(Math.abs(post.beta - (1 + 1 + 0)) < 1e-9)
  })
  test('evidence from another role does not affect the cell', () => {
    const stats = aggregate([obs(arm, 0.5, { role: 'reviewer', level: 'S', age: 0 })], learning, NOW)
    const post = posterior(stats, arm, 'writer', 'M', learning, [])
    assert.equal(post.borrowed, null)
    assert.equal(post.alpha + post.beta, 2)
  })
  test('imported history weighs at most 4 runs per arm', () => {
    const list = Array.from({ length: 40 }, () => obs(arm, 1, { level: null, age: 0, imported: true }))
    const stats = aggregate(list, learning, NOW)
    const global = stats.get(`${arm}|*|*`)
    assert.ok(Math.abs(global.n - 4) < 1e-9)
    assert.equal(global.runs, 40)
  })
  test('runs older than 30 days are gone', () => {
    const stats = aggregate([obs(arm, 1, { age: 40 * DAY })], learning, NOW)
    assert.equal(stats.size, 0)
  })
})

describe('choose', () => {
  const arms = [
    { id: 'a/good/high', cost: 2 },
    { id: 'b/bad/high', cost: 1 }
  ]
  const many = (arm, r, n) => Array.from({ length: n }, () => obs(arm, r, { age: 0 }))
  test('the better arm wins most draws', () => {
    const stats = aggregate([...many('a/good/high', 1, 10), ...many('b/bad/high', 0.2, 10)], learning, NOW)
    const rand = seededRandom(3)
    let wins = 0
    for (let i = 0; i < 500; i++) if (choose({ arms, role: 'writer', level: 'M', stats, learning, order: [], rand, explore: false }).pick.arm.id === 'a/good/high') wins++
    assert.ok(wins > 480, `wins ${wins}`)
  })
  test('the pace term can turn the choice', () => {
    const stats = aggregate([...many('a/good/high', 1, 10), ...many('b/bad/high', 0.95, 10)], learning, NOW)
    const rand = seededRandom(5)
    let wins = 0
    for (let i = 0; i < 300; i++) {
      const result = choose({ arms, role: 'writer', level: 'M', stats, learning, order: [], rand, explore: false, penalty: (arm) => (arm.id === 'a/good/high' ? 0.002 * 60 : 0) })
      if (result.pick.arm.id === 'b/bad/high') wins++
    }
    assert.ok(wins > 200, `wins ${wins}`)
  })
  test('within 0.03 the cheaper arm wins, beyond it the better one', () => {
    const close = [
      { arm: arms[0], adjusted: 0.9 },
      { arm: arms[1], adjusted: 0.88 }
    ]
    assert.equal(tieBreak(close, learning.tieMargin).arm.id, 'b/bad/high')
    const far = [
      { arm: arms[0], adjusted: 0.9 },
      { arm: arms[1], adjusted: 0.85 }
    ]
    assert.equal(tieBreak(far, learning.tieMargin).arm.id, 'a/good/high')
  })
  test('exploration tries an arm with fewer than 3 runs', () => {
    const stats = aggregate(many('a/good/high', 1, 10), learning, NOW)
    let explored = 0
    const rand = seededRandom(11)
    for (let i = 0; i < 2000; i++) {
      const result = choose({ arms, role: 'writer', level: 'M', stats, learning, order: [], rand })
      if (result.explored) {
        explored++
        assert.equal(result.pick.arm.id, 'b/bad/high')
      }
    }
    assert.ok(explored > 50 && explored < 160, `explored ${explored}`)
  })
})
