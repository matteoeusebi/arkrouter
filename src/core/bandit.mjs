// Each arm keeps a discounted Beta score per role and level. Sparse cells borrow from the
// same role across levels. The production router uses the posterior mean and explicit exploration.
import { parseArmId } from './arms.mjs'
import { betaSample, DAY } from './util.mjs'

export function decayWeight(ageMs, learning) {
  if (ageMs > learning.cutoffDays * DAY) return 0
  return Math.pow(0.5, Math.max(0, ageMs) / (learning.halfLifeDays * DAY))
}

const modelKey = (model, role) => `${model}|${role}|model`
const key = (arm, role, level) => `${arm}|${role ?? '*'}|${level ?? '*'}`

/**
 * Sums decayed rewards per arm, per arm and role, and per arm, role and level. Imported history
 * per arm weighs at most `priorWeight` runs in total, so a few real runs outweigh it.
 */
export function aggregate(observations, learning, now) {
  // The cap counts only imports still inside the window, so expired ones do not dilute recent ones.
  const importedTotal = new Map()
  for (const obs of observations) {
    if (obs.imported && !obs.objective && decayWeight(now - obs.t, learning) > 0) importedTotal.set(obs.arm, (importedTotal.get(obs.arm) ?? 0) + obs.w)
  }
  const stats = new Map()
  // `imported` counts history entries inside the window, so the panel can show the seed.
  const add = (k, w, r, imported) => {
    let entry = stats.get(k)
    if (!entry) stats.set(k, (entry = { s: 0, f: 0, n: 0, runs: 0, imported: 0 }))
    entry.s += w * r
    entry.f += w * (1 - r)
    entry.n += w
    entry.runs += 1
    if (imported) entry.imported += 1
  }
  for (const obs of observations) {
    const decayed = decayWeight(now - obs.t, learning)
    if (decayed <= 0) continue
    const cap = obs.imported && !obs.objective ? Math.min(1, learning.priorWeight / importedTotal.get(obs.arm)) : 1
    const w = obs.w * decayed * cap
    // Every run also counts for its model, so an effort missing from the catalog still informs
    // the model's other efforts (posterior subtracts an arm's own runs before borrowing).
    if (obs.model && obs.role) add(modelKey(obs.model, obs.role), w, obs.r, obs.imported)
    if (!obs.arm) continue
    add(key(obs.arm, null, null), w, obs.r, obs.imported)
    if (obs.role) {
      add(key(obs.arm, obs.role, null), w, obs.r, obs.imported)
      if (obs.level) add(key(obs.arm, obs.role, obs.level), w, obs.r, obs.imported)
    }
  }
  return stats
}

/** The cold-start prior: rank k of n in the ordered list starts at Beta(1 + 2(n - 1 - k)/(n - 1), 1). */
export function priorFor(armId, order) {
  const rank = order.indexOf(armId)
  if (rank < 0) return { alpha: 1, beta: 1, source: 'neutral' }
  const n = order.length
  const alpha = n === 1 ? 3 : 1 + (2 * (n - 1 - rank)) / (n - 1)
  return { alpha, beta: 1, source: 'order' }
}

const EMPTY = { s: 0, f: 0, n: 0, runs: 0 }

/**
 * `previous` lists the older versions this arm replaced, newest first. Their runs in the same role
 * and level give a sparse arm a weak start. They stay the older versions' own runs: nothing here
 * writes to `stats`, and only raw runs are read, so a borrowed start is never borrowed again.
 */
export function posterior(stats, armId, role, level, learning, order, previous = []) {
  const prior = priorFor(armId, order)
  const cell = (role && level ? stats.get(key(armId, role, level)) : null) ?? EMPTY
  const roleStats = (role ? stats.get(key(armId, role, null)) : null) ?? EMPTY
  const global = stats.get(key(armId, null, null)) ?? EMPTY
  let alpha = prior.alpha + cell.s
  let beta = prior.beta + cell.f
  let borrowed = null
  if (cell.runs < learning.backoffRuns) {
    const source = roleStats.n > cell.n ? ['role', roleStats] : null
    if (source) {
      const [name, from] = source
      // Borrow only what the cell does not already hold, so a run is not counted twice.
      const n = from.n - cell.n
      const mean = (from.s - cell.s) / n
      if (n > 0 && Number.isFinite(mean)) {
        const weight = Math.min(learning.borrowedWeight, n)
        alpha += weight * mean
        beta += weight * (1 - mean)
        borrowed = name
      }
    }
  }
  const model = armId.slice(0, armId.lastIndexOf('/'))
  const modelStats = (role ? stats.get(modelKey(model, role)) : null) ?? EMPTY
  // An arm with little evidence of its own borrows from the same model's runs at other efforts
  // (in the catalog or not), up to `modelBorrowWeight` runs. Its own runs are not counted twice.
  const otherN = modelStats.n - roleStats.n
  const otherS = modelStats.s - roleStats.s
  const modelWeight = roleStats.runs < learning.backoffRuns && otherN > 1e-9
    ? Math.min(learning.modelBorrowWeight ?? 2, otherN) : 0
  if (modelWeight > 0) {
    const mean = Math.min(1, Math.max(0, otherS / otherN))
    alpha += modelWeight * mean
    beta += modelWeight * (1 - mean)
  }
  // Older versions share the same cap with the model's other efforts, whatever their number.
  let left = role && level && roleStats.runs < learning.backoffRuns ? Math.min(2, learning.modelBorrowWeight ?? 2) - modelWeight : 0
  const start = { from: [], runs: 0, weight: 0 }
  for (const id of previous) {
    const old = stats.get(key(id, role, level)) ?? EMPTY
    const weight = Math.min(left, old.n)
    if (weight <= 1e-9) continue
    alpha += (weight * old.s) / old.n
    beta += (weight * old.f) / old.n
    left -= weight
    start.from.push(parseArmId(id).model)
    start.runs += old.runs
    start.weight += weight
  }
  return {
    alpha,
    beta,
    mean: alpha / (alpha + beta),
    runs: cell.runs,
    roleRuns: roleStats.runs,
    modelRuns: Math.max(0, modelStats.runs - roleStats.runs),
    modelWeight,
    borrowedStart: start.weight ? { ...start, from: start.from.join(', ') } : null,
    imported: cell.imported ?? 0,
    globalRuns: global.runs,
    benchmarks: 0,
    borrowed,
    prior: prior.source
  }
}

/**
 * From draws sorted best first, among those within `margin` of the best: of the arms with a
 * `replacedScore`, only the highest stay; then the cheapest wins.
 */
export function tieBreak(sorted, margin) {
  const near = sorted.filter((item) => sorted[0].adjusted - item.adjusted <= margin)
  const highest = Math.max(...near.map((item) => item.replacedScore ?? -Infinity))
  return near.filter((item) => (item.replacedScore ?? highest) === highest)
    .reduce((best, item) => (item.arm.cost < best.arm.cost ? item : best))
}

/** The score of the newest version an arm replaced, while the arm has few runs of its own in the role. */
function replacedScore(post, previous, stats, role, level, learning, order) {
  if (post.roleRuns >= learning.backoffRuns) return null
  for (const id of previous ?? []) {
    const old = posterior(stats, id, role, level, learning, order)
    if (old.roleRuns > 0) return old.mean
  }
  return null
}

/**
 * Picks one arm by mean or draw after subtracting `penalty(arm)`. Within `tieMargin`, the
 * score of the replaced version and then cost break ties. `previous` maps an arm id to the versions it replaced. When exploration is allowed, prefer fewer scored jobs in the requested role.
 */
export function choose({ arms, role, level, stats, learning, order, rand, penalty = () => 0, explore = true, sample = true, previous }) {
  if (!arms.length) return null
  const scored = arms.map((arm) => {
    const post = posterior(stats, arm.id, role, level, learning, order, previous?.get(arm.id))
    const draw = sample ? betaSample(post.alpha, post.beta, rand) : post.mean
    return { arm, post, draw, adjusted: draw - penalty(arm), replacedScore: replacedScore(post, previous?.get(arm.id), stats, role, level, learning, order) }
  })
  const sorted = [...scored].sort((a, b) => b.adjusted - a.adjusted)
  const best = tieBreak(sorted, learning.tieMargin)
  if (explore && learning.explore > 0 && rand() < learning.explore) {
    const fresh = scored.filter((item) => item.post.roleRuns < best.post.roleRuns &&
      (item.post.roleRuns < learning.exploreBelowRuns || Math.abs(item.post.mean - best.post.mean) <= learning.tieMargin) &&
      (typeof explore !== 'function' || explore(item.arm)))
      .sort((a, b) => a.post.roleRuns - b.post.roleRuns || b.adjusted - a.adjusted)
    if (fresh.length) return { pick: fresh[0], scored: sorted, explored: true }
  }
  return { pick: best, scored: sorted, explored: false }
}
