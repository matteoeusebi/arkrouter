// The periodic report (`arkrouter report`) and the shadow-mode summary (`arkrouter shadow`), in
// English or Italian Markdown. Pure functions over a snapshot: nothing is sent anywhere.
import { formatUntil } from './limits.mjs'
import { startOf } from './link.mjs'
import { creditAlerts } from './quota.mjs'
import { describeExtraUsage, describeReset } from './subscriptions.mjs'
import { CODES } from './router.mjs'
import { DAY, isId } from './util.mjs'

const OUTCOME_KEYS = ['success', 'failure', 'cancellation', 'interruption', 'open']

const TEXT = {
  en: {
    title: (from, to, days) => `# Arkrouter report: ${from} to ${to} (${days} ${days === 1 ? 'day' : 'days'})`,
    routes: '## Routes',
    policies: (before, after) => `Pace rule: ${before} routes before, ${after} under policy 2 or later.`,
    routesCount: (n, bots) => `${n} ${n === 1 ? 'route' : 'routes'} (dry runs are not logged). ${bots} attributed to a bot.`,
    none: 'None.',
    pool: 'Pool',
    arm: 'Arm',
    count: 'Routes',
    codes: '## Reason codes',
    code: 'Code',
    meaning: 'Meaning',
    codeNames: {
      pinned: 'pinned by a rule',
      best: 'best score',
      exploring: 'exploring',
      escalated: 'escalated',
      'last-resort': 'last resort',
      'quota-unknown': 'quota unknown',
      'chosen-open': 'chosen among available pools (older route)',
      drawn: 'won the draw',
      'exhausted-fallback': 'every pool used up: launched anyway',
      'forbidden-fallback': 'only forbidden arms left',
      unknown: 'no code (older route)'
    },
    pools: '## Pools used up or paused',
    limit: (pool, until, at) => `${pool}: usage limit recorded ${at}, paused until ${until}`,
    unlock: (pool, at) => `${pool}: pause ended ${at}`,
    fellBack: (n) => `${n} ${n === 1 ? 'route' : 'routes'} launched on a used-up or paused pool.`,
    skipped: (n) => `${n} ${n === 1 ? 'route' : 'routes'} skipped a used-up or paused pool.`,
    nowState: (pool, state) => `${pool} now: ${state}`,
    states: { blocked: 'used up', paused: 'paused' },
    overrides: '## Overrides',
    launchLinks: (linked, unlinked) => `${linked} linked launches, ${unlinked} unlinked.`,
    otherArm: (proposed, used) => `A worker ran ${used} instead of the proposed ${proposed}.`,
    reason: (text) => `Reason: ${text}.`,
    verdicts: (approve, correct) => `Owner verdicts: ${approve} approved, ${correct} corrected.`,
    retries: '## Retries and escalations',
    retryCount: (retries, reworks, escalated) => `${retries} ${retries === 1 ? 'retry' : 'retries'}, ${reworks} rework ${reworks === 1 ? 'route' : 'routes'}, ${escalated} escalated.`,
    escalation: (from, to) => `Escalated: ${from} to ${to}.`,
    outcomes: '## Outcomes',
    outcomesNote: 'Real jobs completed in the period, plus live jobs still open.',
    outcomeNames: { success: 'success', failure: 'failure', cancellation: 'cancelled', interruption: 'interrupted', open: 'no outcome yet' },
    runs: 'Runs',
    role: 'Role',
    objective: 'Objective score',
    finishedOnly: 'Finished only',
    other: 'Other outcomes without score',
    quality: '## Scoring coverage',
    credits: '## Monthly API credits',
    benefits: '## Subscription credits and free resets',
    provider: 'Provider',
    spent: 'Spent',
    budget: 'Budget',
    used: 'Used',
    monthGone: 'Month gone',
    alert80: (p, used, day) => `Warning: ${p} API credits are at about ${used}% of the monthly budget, ${day ? `balance read on ${day}, then estimated from local logs` : 'an estimate from local logs'}.`,
    alert100: (p, used, day) => `Warning: ${p} API credits passed the monthly budget by estimate${day ? ` (${used}%): balance read on ${day}, then estimated from local logs` : ` from local logs (${used}%)`}.`,
    noCredits: 'No monthly budget set, or no spend read yet.',
    shadow: '## Shadow mode',
    shadowOff: 'Off: no route in the period was compared.',
    shadowCount: (n, d, pct) => `${n} ${n === 1 ? 'route' : 'routes'} compared, ${d} would have picked another arm (${pct}%).`,
    real: 'Real pick',
    alt: 'Shadow pick',
    same: 'Same pick',
    different: 'Different pick',
    realOutcomes: 'Outcomes of the real picks:'
  },
  it: {
    title: (from, to, days) => `# Rapporto di Arkrouter: dal ${from} al ${to} (${days} ${days === 1 ? 'giorno' : 'giorni'})`,
    routes: '## Scelte',
    policies: (before, after) => `Regola sul ritmo: ${before} scelte precedenti, ${after} con policy 2 o successiva.`,
    routesCount: (n, bots) => `${n} ${n === 1 ? 'scelta' : 'scelte'} (le prove a vuoto non sono registrate). ${bots} attribuite a un bot.`,
    none: 'Nessuna.',
    pool: 'Abbonamento',
    arm: 'Combinazione',
    count: 'Scelte',
    codes: '## Codici dei motivi',
    code: 'Codice',
    meaning: 'Significato',
    codeNames: {
      pinned: 'fissata da una regola',
      best: 'voto migliore',
      exploring: 'in prova',
      escalated: 'rinforzata',
      'last-resort': 'ultima scelta',
      'quota-unknown': 'consumi sconosciuti',
      'chosen-open': 'scelta tra gli abbonamenti disponibili (storico)',
      drawn: 'scelto dal sorteggio',
      'exhausted-fallback': 'tutto esaurito: avviata lo stesso',
      'forbidden-fallback': 'rimaste solo combinazioni vietate',
      unknown: 'senza codice (scelta più vecchia)'
    },
    pools: '## Abbonamenti esauriti o in pausa',
    limit: (pool, until, at) => `${pool}: limite di utilizzo segnato il ${at}, in pausa fino a ${until}`,
    unlock: (pool, at) => `${pool}: pausa tolta il ${at}`,
    fellBack: (n) => `${n} ${n === 1 ? 'scelta avviata' : 'scelte avviate'} su un abbonamento esaurito o in pausa.`,
    skipped: (n) => `${n} ${n === 1 ? 'scelta ha saltato' : 'scelte hanno saltato'} un abbonamento esaurito o in pausa.`,
    nowState: (pool, state) => `${pool} adesso: ${state}`,
    states: { blocked: 'esaurito', paused: 'in pausa' },
    overrides: '## Cambi di scelta',
    launchLinks: (linked, unlinked) => `${linked} avvii collegati, ${unlinked} senza collegamento.`,
    otherArm: (proposed, used) => `Un worker ha usato ${used} invece di ${proposed}, che era stata proposta.`,
    reason: (text) => `Motivo: ${text}.`,
    verdicts: (approve, correct) => `Giudizi dell'owner: ${approve} approvati, ${correct} corretti.`,
    retries: '## Ripetizioni e rinforzi',
    retryCount: (retries, reworks, escalated) => `${retries} ${retries === 1 ? 'ripetizione' : 'ripetizioni'}, ${reworks} ${reworks === 1 ? 'scelta' : 'scelte'} per rifare il lavoro, ${escalated} ${escalated === 1 ? 'rinforzata' : 'rinforzate'}.`,
    escalation: (from, to) => `Rinforzata: da ${from} a ${to}.`,
    outcomes: '## Esiti',
    outcomesNote: 'Lavori reali conclusi nel periodo e lavori live ancora aperti.',
    outcomeNames: { success: 'riuscito', failure: 'fallito', cancellation: 'annullato', interruption: 'interrotto', open: 'ancora senza esito' },
    runs: 'Lavori',
    role: 'Ruolo',
    objective: 'Voto oggettivo',
    finishedOnly: 'Solo conclusi',
    other: 'Altri esiti senza voto',
    quality: '## Copertura dei voti',
    credits: '## Crediti API del mese',
    benefits: '## Crediti extra e reset gratuiti degli abbonamenti',
    provider: 'Fornitore',
    spent: 'Spesi',
    budget: 'Budget',
    used: 'Usato',
    monthGone: 'Mese trascorso',
    alert80: (p, used, day) => `Attenzione: i crediti API ${p} sono a circa ${used}% del budget del mese, ${day ? `saldo letto il ${day}, poi stimato dai log locali` : 'stima dai log locali'}.`,
    alert100: (p, used, day) => `Attenzione: i crediti API ${p} hanno superato il budget del mese secondo la stima${day ? ` (${used}%): saldo letto il ${day}, poi stimato dai log locali` : ` dai log locali (${used}%)`}.`,
    noCredits: 'Nessun budget mensile impostato, o nessuna spesa ancora letta.',
    shadow: '## Modalità ombra',
    shadowOff: 'Spenta: nessuna scelta del periodo è stata confrontata.',
    shadowCount: (n, d, pct) => `${n} ${n === 1 ? 'scelta confrontata' : 'scelte confrontate'}, in ${d} l'ombra avrebbe scelto un'altra combinazione (${pct}%).`,
    real: 'Scelta vera',
    alt: "Scelta dell'ombra",
    same: 'Stessa scelta',
    different: 'Scelta diversa',
    realOutcomes: 'Esiti delle scelte vere:'
  }
}

const pad = (n) => String(n).padStart(2, '0')
/** A local date, "2026-12-10". */
const day = (t) => {
  const date = new Date(t)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
/** A local date and time, "2026-12-10 15:30". */
const stamp = (t) => `${day(t)} ${formatUntil(t, t)}`

function table(header, rows) {
  if (!rows.length) return []
  return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.join(' | ')} |`)]
}

function emptyOutcomes() {
  return Object.fromEntries(OUTCOME_KEYS.map((key) => [key, 0]))
}

/** Routes in the window that carry a shadow pick, and how the real picks ended. */
export function shadowSummary(snap, since) {
  const runByRoute = new Map()
  for (const run of snap.jobs.values()) if (run.route) runByRoute.set(run.route, run)
  const compared = snap.events.filter((event) => event.type === 'route' && event.t >= since && event.shadowArm)
  const pairs = new Map()
  const outcomes = { same: emptyOutcomes(), different: emptyOutcomes() }
  let differ = 0
  for (const event of compared) {
    const different = event.shadowArm !== event.arm
    if (different) {
      differ++
      const key = `${event.arm}|${event.shadowArm}`
      pairs.set(key, (pairs.get(key) ?? 0) + 1)
    }
    const run = runByRoute.get(event.route)
    const outcome = OUTCOME_KEYS.includes(run?.outcome) ? run.outcome : 'open'
    outcomes[different ? 'different' : 'same'][outcome]++
  }
  return {
    compared: compared.length,
    differ,
    pairs: [...pairs.entries()].map(([key, count]) => ({ real: key.split('|')[0], shadow: key.split('|')[1], count })).sort((a, b) => b.count - a.count),
    outcomes
  }
}

/** Everything the report shows, as data (also the `--json` output). */
export function buildReport(snap, { days = 7 } = {}) {
  const now = snap.now
  const since = now - days * DAY
  const inWindow = snap.events.filter((event) => event.t >= since && event.t <= now + DAY)
  const routes = inWindow.filter((event) => event.type === 'route' && event.arm)
  const policy2 = routes.filter((event) => event.policy >= 2).length
  const byArm = new Map()
  for (const event of routes) {
    const key = `${event.pool ?? '?'}|${event.arm}`
    byArm.set(key, (byArm.get(key) ?? 0) + 1)
  }
  const codes = {}
  const skippedByPool = {}
  for (const event of routes) {
    let code = CODES.includes(event.code) ? event.code : 'unknown'
    if (code === 'best' || code === 'paused-skip') {
      if (event.verdict === 'trying') code = 'exploring'
      else if (event.verdict === 'drawn' || event.verdict === 'best') code = event.verdict
      else if (code === 'paused-skip') code = 'chosen-open'
    }
    for (const pool of Array.isArray(event.skippedPools) ? event.skippedPools : []) {
      if (isId(pool)) skippedByPool[pool] = (Object.hasOwn(skippedByPool, pool) ? skippedByPool[pool] : 0) + 1
    }
    codes[code] = (codes[code] ?? 0) + 1
  }
  const limits = inWindow
    .filter((event) => event.type === 'record' && event.kind === 'limit' && event.pool && Number.isFinite(event.until))
    // A record whose end is not after it (`--limit-until 0`) ended a pause; it set none.
    .map((event) => ({ pool: event.pool, at: event.t, until: event.until, ended: event.until <= event.t }))
  const pausedNow = snap.states.filter((state) => state.state === 'blocked' || state.state === 'paused').map((state) => ({ pool: state.pool, state: state.state, pausedUntil: state.pausedUntil ?? null }))
  const linkedRuns = new Set(snap.events.filter((event) => event.type === 'link').map((event) => event.run))
  const launches = inWindow.filter((event) => event.type === 'launch')
  const linkedLaunches = launches.filter((event) => linkedRuns.has(event.run)).length
  const links = inWindow.filter((event) => event.type === 'link' && event.same === false && event.proposed && event.arm)
  const linkedRoutes = new Set(links.map((event) => event.route))
  const overrides = [...links, ...inWindow.filter((event) => event.type === 'start' && event.override && event.proposed && !linkedRoutes.has(event.route))]
    .map((event) => {
      const reason = startOf(snap.events, event.route)?.reason
      return { proposed: event.proposed, used: event.arm, ...(reason ? { reason } : {}) }
    })
  const verdicts = { approve: 0, correct: 0 }
  for (const event of inWindow) if (event.type === 'record' && (event.kind === 'approve' || event.kind === 'correct')) verdicts[event.kind]++
  const escalations = routes.filter((event) => event.code === 'escalated' && event.escalatedFrom).map((event) => ({ from: event.escalatedFrom, to: event.arm }))
  const outcomes = emptyOutcomes()
  const perArm = new Map()
  const quality = new Map()
  for (const job of snap.jobs.values()) {
    const at = job.completed ?? job.t
    if (at < since || at > now) continue
    const outcome = OUTCOME_KEYS.includes(job.outcome) ? job.outcome : 'open'
    outcomes[outcome]++
    const arm = job.arm ?? (job.agent && job.model ? `${job.agent}/${job.model}/?` : '?')
    if (!perArm.has(arm)) perArm.set(arm, emptyOutcomes())
    perArm.get(arm)[outcome]++
    const role = job.role ?? '?'
    const key = `${arm}|${role}`
    if (!quality.has(key)) quality.set(key, { arm, role, objective: 0, finishedOnly: 0, other: 0 })
    const row = quality.get(key)
    if (job.objective !== null) row.objective++
    else if (job.outcome === 'success') row.finishedOnly++
    else row.other++
  }
  const credits = snap.states
    .filter((state) => state.credits)
    .map((state) => {
      const w = state.windows.find((item) => item.window === 'monthly')
      return {
        provider: state.pool.slice('credits:'.length),
        spent: w?.extra?.spent ?? null,
        budget: w?.extra?.budget ?? null,
        used: w ? Math.round(w.rawUsed ?? w.used) : null,
        elapsed: w?.elapsed === null || w?.elapsed === undefined ? null : Math.round(w.elapsed),
        state: state.state
      }
    })
  return {
    days,
    from: since,
    to: now,
    routes: routes.length,
    policies: { before: routes.length - policy2, after: policy2 },
    launches: { linked: linkedLaunches, unlinked: launches.length - linkedLaunches },
    attributedRoutes: routes.filter((event) => event.bot).length,
    byArm: [...byArm.entries()].map(([key, count]) => ({ pool: key.split('|')[0], arm: key.split('|').slice(1).join('|'), count })).sort((a, b) => b.count - a.count || a.arm.localeCompare(b.arm)),
    codes,
    skippedByPool,
    limits,
    pausedNow,
    // From the tier and the skip flag, not the code, which another reason may have won. Routes
    // logged before the flag existed count by their code.
    fellBack: routes.filter((event) => event.tier === 'exhausted' || event.code === 'exhausted-fallback').length,
    skipped: routes.filter((event) => (typeof event.skipped === 'boolean' ? event.skipped : event.code === 'paused-skip')).length,
    overrides,
    verdicts,
    retries: routes.filter((event) => event.retryOf).length,
    reworks: routes.filter((event) => event.reworkOf).length,
    escalations,
    outcomes,
    quality: [...quality.values()].sort((a, b) => a.role.localeCompare(b.role) || a.arm.localeCompare(b.arm)),
    perArm: [...perArm.entries()].map(([arm, counts]) => ({ arm, ...counts })).sort((a, b) => a.arm.localeCompare(b.arm)),
    credits,
    extraUsage: snap.states.filter((state) => state.state === 'extra').map(({ pool, extraBalance }) => ({ pool, balance: extraBalance })),
    resets: snap.states.filter((state) => state.reset).map(({ pool, reset, pausedUntil }) => ({ pool, ...reset, ...(pausedUntil ? { pausedUntil } : {}) })),
    alerts: creditAlerts(snap.states, snap.config.quota.creditWarnAt),
    shadow: shadowSummary(snap, since)
  }
}

function shadowLines(shadow, t) {
  const lines = [t.shadow, '']
  if (!shadow.compared) return [...lines, t.shadowOff]
  lines.push(t.shadowCount(shadow.compared, shadow.differ, Math.round((100 * shadow.differ) / shadow.compared)))
  if (shadow.pairs.length) lines.push('', ...table([t.real, t.alt, t.count], shadow.pairs.map((pair) => [pair.real, pair.shadow, pair.count])))
  lines.push('', t.realOutcomes, '')
  lines.push(...table(['', ...OUTCOME_KEYS.map((key) => t.outcomeNames[key])], [
    [t.same, ...OUTCOME_KEYS.map((key) => shadow.outcomes.same[key])],
    [t.different, ...OUTCOME_KEYS.map((key) => shadow.outcomes.different[key])]
  ]))
  return lines
}

/** The shadow section alone, for `arkrouter shadow`. */
export function formatShadow(report, locale = 'en') {
  const t = TEXT[locale] ?? TEXT.en
  return shadowLines(report.shadow, t).join('\n')
}

export function formatReport(report, locale = 'en') {
  const t = TEXT[locale] ?? TEXT.en
  const out = [t.title(day(report.from), day(report.to), report.days), '']
  out.push(t.routes, '', t.routesCount(report.routes, report.attributedRoutes), t.policies(report.policies.before, report.policies.after))
  if (report.byArm.length) out.push('', ...table([t.pool, t.arm, t.count], report.byArm.map((row) => [row.pool, row.arm, row.count])))
  out.push('', t.codes, '')
  const codeRows = Object.entries(report.codes).sort((a, b) => b[1] - a[1])
  out.push(...(codeRows.length ? table([t.code, t.meaning, t.count], codeRows.map(([code, count]) => [code, t.codeNames[code] ?? code, count])) : [t.none]))
  out.push('', t.pools, '')
  const poolLines = [
    ...report.limits.map((item) => `- ${item.ended ? t.unlock(item.pool, stamp(item.at)) : t.limit(item.pool, stamp(item.until), stamp(item.at))}`),
    ...report.pausedNow.map((item) => `- ${t.nowState(item.pool, item.pausedUntil ? `${t.states.paused} (${stamp(item.pausedUntil)})` : t.states[item.state] ?? item.state)}`)
  ]
  if (report.fellBack) poolLines.push(`- ${t.fellBack(report.fellBack)}`)
  if (report.skipped) poolLines.push(`- ${t.skipped(report.skipped)}`)
  for (const [pool, count] of Object.entries(report.skippedByPool ?? {})) poolLines.push(`  - ${pool} (${count})`)
  out.push(...(poolLines.length ? poolLines : [t.none]))
  out.push('', t.overrides, '', t.launchLinks(report.launches.linked, report.launches.unlinked), '')
  const overrideLines = report.overrides.map((item) => `- ${t.otherArm(item.proposed, item.used)}${item.reason ? ` ${t.reason(item.reason)}` : ''}`)
  overrideLines.push(`- ${t.verdicts(report.verdicts.approve, report.verdicts.correct)}`)
  out.push(...overrideLines)
  out.push('', t.retries, '', t.retryCount(report.retries, report.reworks, report.escalations.length))
  for (const item of report.escalations) out.push(`- ${t.escalation(item.from, item.to)}`)
  out.push('', t.outcomes, '', t.outcomesNote, '')
  out.push(...table(OUTCOME_KEYS.map((key) => t.outcomeNames[key]), [OUTCOME_KEYS.map((key) => report.outcomes[key])]))
  if (report.perArm.length) out.push('', ...table([t.arm, ...OUTCOME_KEYS.map((key) => t.outcomeNames[key])], report.perArm.map((row) => [row.arm, ...OUTCOME_KEYS.map((key) => row[key])])))
  out.push('', t.quality, '')
  out.push(...(report.quality.length ? table([t.role, t.arm, t.objective, t.finishedOnly, t.other],
    report.quality.map((row) => [row.role, row.arm, row.objective, row.finishedOnly, row.other])) : [t.none]))
  out.push('', t.credits, '')
  if (report.credits.length) {
    out.push(...table([t.provider, t.spent, t.budget, t.used, t.monthGone], report.credits.map((row) => [row.provider, row.spent ?? '?', row.budget ?? '?', row.used === null ? '?' : `${row.used}%`, row.elapsed === null ? '?' : `${row.elapsed}%`])))
  } else out.push(t.noCredits)
  for (const alert of report.alerts) {
    const day = alert.balanceAt === undefined ? null : new Date(alert.balanceAt).toISOString().slice(0, 10)
    out.push('', (alert.level >= 100 ? t.alert100 : t.alert80)(alert.provider, alert.used, day))
  }
  if (report.extraUsage?.length || report.resets?.length) {
    out.push('', t.benefits, '')
    for (const { pool, balance } of report.extraUsage ?? []) out.push(`- ${pool}: ${describeExtraUsage(balance, locale)}`)
    for (const reset of report.resets ?? []) out.push(`- ${reset.pool}: ${describeReset(reset, locale, reset.pausedUntil ? reset.pool : null)}`)
  }
  out.push('', ...shadowLines(report.shadow, t))
  return out.join('\n')
}
