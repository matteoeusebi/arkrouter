import { SUITE, TASKS } from './suite.mjs'

const TEXT = {
  en: {
    title: 'Objective benchmarks', headings: 'Arm | Score | n | Time avg. (s) | Cost total (USD) | Tokens in/out',
    none: 'No scored runs.', skipped: 'Skipped arms', errors: 'Runs without a score',
    roles: { writer: 'Writer', reviewer: 'Reviewer', translator: 'Translator', researcher: 'Researcher' },
    reasons: { 'quota-unknown': 'missing or stale quota', paused: 'pool paused', exhausted: 'pool exhausted', 'pi-anthropic': 'Anthropic credits disabled', 'model-unavailable': 'model unavailable', 'model-pin': 'model pin conflicts with arm', 'worker-error': 'worker error', 'worker-failed': 'worker failed', 'effective-arm-mismatch': 'effective arm differs from requested arm' }
  },
  it: {
    title: 'Benchmark oggettivi', headings: 'Configurazione | Punteggio | n | Tempo medio (s) | Costo totale (USD) | Token in/out',
    none: 'Nessuna prova valutata.', skipped: 'Configurazioni saltate', errors: 'Prove senza punteggio',
    roles: { writer: 'Scrittura codice', reviewer: 'Revisione', translator: 'Traduzione', researcher: 'Ricerca' },
    reasons: { 'quota-unknown': 'quota assente o scaduta', paused: 'abbonamento o crediti in pausa', exhausted: 'quota esaurita', 'pi-anthropic': 'crediti Anthropic disabilitati', 'model-unavailable': 'modello non disponibile', 'model-pin': 'modello fissato diverso da quello richiesto', 'worker-error': 'errore del worker', 'worker-failed': 'worker fallito', 'effective-arm-mismatch': 'configurazione avviata diversa da quella richiesta' }
  }
}

export function formatBenchReport(events, locale) {
  const t = TEXT[locale] ?? TEXT.en
  const fmt = (n, digits) => n.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })
  const attempts = events.filter((event) => event.type === 'benchmark' && event.suite === SUITE)
  const scored = new Map(attempts.filter((event) => event.status === 'scored' && event.dispatch && Number.isFinite(event.score)).map((event) => [event.dispatch, event]))
  const lines = [`# ${t.title} (${SUITE})`]
  for (const role of new Set(TASKS.map((task) => task.role))) {
    lines.push('', `## ${t.roles[role]}`, '')
    const byArm = new Map()
    for (const event of scored.values()) {
      if (event.role !== role) continue
      if (!byArm.has(event.arm)) byArm.set(event.arm, [])
      byArm.get(event.arm).push(event)
    }
    const rows = [...byArm].map(([arm, results]) => {
      const n = results.length
      const sum = (field) => results.every((r) => Number.isFinite(r[field])) ? results.reduce((total, r) => total + r[field], 0) : null
      const cost = sum('costUsd')
      const inTokens = sum('inputTokens')
      const outTokens = sum('outputTokens')
      const time = sum('wallMs')
      return { arm, score: sum('score') / n, n, time: time === null ? '?' : fmt(time / n / 1000, 1),
        cost: cost === null ? '?' : fmt(cost, 4), tokens: inTokens === null || outTokens === null ? '?' : `${inTokens}/${outTokens}` }
    }).sort((a, b) => b.score - a.score || b.n - a.n || a.arm.localeCompare(b.arm))
    if (!rows.length) lines.push(t.none)
    else {
      lines.push(`| ${t.headings} |`, '| --- | ---: | ---: | ---: | ---: | ---: |')
      for (const row of rows) lines.push(`| ${row.arm} | ${fmt(row.score, 3)} | ${row.n} | ${row.time} | ${row.cost} | ${row.tokens} |`)
    }
  }
  for (const [status, title] of [['skipped', t.skipped], ['error', t.errors]]) {
    const labels = new Set(attempts.filter((event) => event.status === status).map((event) =>
      `- ${event.arm} (${event.task ?? event.pool}) — ${t.reasons[event.reason] ?? event.reason}`))
    if (labels.size) lines.push('', `## ${title}`, '', ...labels)
  }
  return lines.join('\n')
}
