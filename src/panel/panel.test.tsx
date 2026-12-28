import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

/** The cells of one column of a drawn table, in row order. */
const column = (table: { props: Readonly<Record<string, unknown>> } | null, key: string) =>
  ((table?.props.rows ?? []) as { cells: Record<string, unknown> }[]).map((row) => row.cells[key])
import { choicesShot, emptyView, sampleView } from './sample'
import { strings } from './strings'

const host = (view = sampleView) =>
  mockHost({
    requests: {
      'arkrouter.view': view,
      'arkrouter.refresh': view,
      'arkrouter.locale': (input: { locale: 'en' | 'it' }) => ({ locale: input.locale })
    }
  })

describe('panel', () => {
  test('empty catalog shows the setup hint', async () => {
    const p = await mount(panel, { host: host(emptyView) })
    assert.ok(p.find({ label: 'No arms yet' }), JSON.stringify(p.summary()))
    assert.equal(p.errors.length, 0)
    assert.equal(p.refusals.length, 0)
  })

  test('scores table and the launch warning', async () => {
    const p = await mount(panel, { host: host() })
    const table = p.find({ type: 'Table' })
    assert.ok(table)
    assert.deepEqual(p.rowsOf(table), ['codex/model-a/high', 'claude/model-b/medium', 'gemini/model-c/low'])
    assert.ok(p.summary().includes('Callout warning "Warning"'), JSON.stringify(p.summary()))
    assert.ok(p.find({ text: /claude is used up/ }))
    assert.equal(p.warnings.length, 0)
  })

  test('arm labels are short and readable', () => {
    assert.equal(panel.armLabel('claude', 'claude-opus-5-5'), 'Claude opus-5-5')
    assert.equal(panel.armLabel('pi', 'openai/gpt-6.2-sol'), 'Pi gpt-6.2-sol')
    assert.equal(panel.armLabel('grok', 'grok-4.7'), 'Grok grok-4.7')
  })

  test('a choice says when the model moved to a newer version', () => {
    const item = { ...choicesShot.recent[1], code: 'best', verdict: 'best' as const, skipped: false, arm: 'claude/claude-opus-5-6/high', upgradedFrom: 'claude-opus-5-5' }
    assert.equal(panel.choiceReason(item, strings.en), 'Best score. claude-opus-5-5 -> claude-opus-5-6 (newer version available)')
    assert.match(panel.choiceReason(item, strings.it), /claude-opus-5-5 -> claude-opus-5-6 \(versione più recente disponibile\)/)
  })

  test('a borrowed starting score is shown in both languages', async () => {
    const item = { ...choicesShot.recent[1], code: 'best', verdict: 'best' as const, skipped: false, borrowedStart: true }
    assert.equal(panel.choiceReason(item, strings.en), 'Best score. Starting score borrowed from the older version')
    const arms = sampleView.arms.map((row, i) => i ? row : { ...row, borrowedStart: { from: 'model-0', runs: 8, weight: 2 } })
    for (const [locale, text] of [['en-US', /starting score borrowed from model-0 \(8 runs, 2\.00 weight\)/], ['it-IT', /voto iniziale preso in prestito da model-0 \(8 lavori, peso 2\.00\)/]] as const) {
      const p = await mount(panel, { host: host({ ...sampleView, arms }), locale })
      assert.ok(p.find({ text }))
    }
  })

  test('the scores tab lists upgraded models', async () => {
    const p = await mount(panel, { host: host({ ...sampleView, upgrades: [{ from: 'grok-4.7', to: 'grok-4.8' }] }) })
    assert.ok(p.find({ text: 'grok-4.7 -> grok-4.8 (newer version available)' }))
  })

  test('quota tab shows extra credits and free reset expiry in both languages', async () => {
    const pools = sampleView.pools.map((pool, i) => i === 0 ? {
      ...pool, state: 'extra' as const, extraBalance: 42457.21,
      reset: { availableCount: 1, nextExpiresAt: Date.UTC(2026, 11, 25, 7, 59), source: 'manual' as const, advice: 'expiring' as const }
    } : pool)
    for (const [locale, extra, reset] of [
      ['en-US', /extra credits \(42457 left\)/, /1 free reset available, next expires 2026-12-25 07:59 UTC, noted by hand/],
      ['it-IT', /crediti extra \(42457 rimasti\)/, /1 reset gratuito disponibile, prossima scadenza 2026-12-25 07:59 UTC, segnato a mano/]
    ] as const) {
      const p = await mount(panel, { host: host({ ...sampleView, pools }), locale })
      await p.select({ type: 'Tabs' }, 'quota')
      assert.ok(p.find({ text: extra }))
      assert.ok(p.find({ text: reset }))
      assert.equal(p.errors.length, 0)
    }
  })

  test('quota tab in Italian', async () => {
    const p = await mount(panel, { host: host(), locale: 'it-IT' })
    await p.select({ type: 'Tabs' }, 'quota')
    assert.ok(p.find({ text: /esaurito/ }))
    assert.ok(p.find({ text: 'Aggiorna i consumi' }))
    await p.press({ text: 'Aggiorna i consumi' })
    assert.ok(p.host.callsOf('plugin.request').length >= 2)
    assert.equal(p.errors.length, 0)
  })

  test('routes tab shows who asked, and a launch with no route', async () => {
    const p = await mount(panel, { host: host() })
    await p.select({ type: 'Tabs' }, 'routes')
    const table = p.find({ type: 'Table', label: 'Recent choices' })
    assert.ok(table, JSON.stringify(p.summary()))
    assert.ok(p.find({ label: 'Bot' }))
    assert.deepEqual(p.rowsOf(table), ['run_000000000003', 'route_000000000002', 'route_000000000001'])
    assert.deepEqual(column(table, 'who'), ['Builder 5', 'Reviewer 4', 'unknown'])
    assert.ok(!column(table, 'who').some((cell) => String(cell).includes('·') || String(cell).includes(',')))
    assert.deepEqual(column(table, 'reason'), [
      'No route',
      'Escalated after a retry or rework',
      'Chosen among the pools still open. A paused or used-up subscription was skipped'
    ])
    assert.deepEqual(column(table, 'task'), ['', 'Writer M', 'Reviewer S'])
    const columns = (table.props.columns ?? []) as { key: string; width?: string }[]
    assert.equal(columns.find((item) => item.key === 'when')?.width, 'sm')
    assert.equal(columns.find((item) => item.key === 'who')?.width, 'lg')
    assert.equal(columns.find((item) => item.key === 'reason')?.width, 'auto')
    assert.ok(!p.columnsOf(table, { width: 400 }).includes('shadow'))
    assert.ok(p.columnsOf(table, { width: 800 }).includes('shadow'))
    const details = p.find({ type: 'KeyValue', label: 'Recent choices' })
    assert.ok(details, JSON.stringify(p.summary()))
    const items = (details.props.items ?? []) as { label: string; value: string }[]
    assert.deepEqual(
      items.map((item) => item.label),
      ['Asked', 'Owner', 'Source', 'Chat', 'Dispatch', 'Run', 'Reason']
    )
    assert.equal(items[0].value, 'Builder 5')
    assert.equal(items[1].value, 'Team 6')
    assert.equal(items[2].value, 'Status')
    assert.equal(items[3].value, '00000000-0000-4000-8000-000000000001')
    assert.equal(items[4].value, 'ctx_000000000102')
    assert.equal(items[5].value, 'run_000000000003')
    assert.equal(items[6].value, 'Started without a route')
    await p.selectRows(table, ['route_000000000002'])
    const picked = p.find({ type: 'KeyValue', label: 'Recent choices' })
    const pickedItems = (picked?.props.items ?? []) as { label: string; value: string }[]
    assert.equal(pickedItems.find((item) => item.label === 'Asked')?.value, 'Reviewer 4')
    assert.equal(pickedItems.find((item) => item.label === 'Route')?.value, 'route_000000000002')
    assert.equal(pickedItems.find((item) => item.label === 'Reason')?.value, 'Escalated after a retry or rework')
    assert.equal(pickedItems.find((item) => item.label === 'Owner'), undefined)
    assert.equal(p.errors.length, 0)
  })

  test('credit alert and a paused pool, in Italian', async () => {
    const p = await mount(panel, { host: host(), locale: 'it-IT' })
    assert.ok(p.find({ text: /crediti API openai sono all'85%/ }), JSON.stringify(p.summary()))
    await p.select({ type: 'Tabs' }, 'quota')
    const states = column(p.find({ type: 'Table', label: 'Consumi' }), 'state')
    assert.ok(states.some((cell) => /^In pausa fino a/.test(String(cell))), JSON.stringify(states))
    await p.select({ type: 'Tabs' }, 'routes')
    const reasons = column(p.find({ type: 'Table', label: 'Ultime scelte' }), 'reason')
    assert.equal(reasons[0], 'Senza route')
    assert.equal(reasons[1], 'Rinforzata dopo un fallimento o una correzione')
    assert.equal(column(p.find({ type: 'Table', label: 'Ultime scelte' }), 'who')[2], 'sconosciuto')
  })

  test('credits show their renewal day and why they cannot be spent', async () => {
    const credits = {
      pool: 'credits:google',
      state: 'unusable' as const,
      pace: null,
      reserved: 0,
      reason: 'free-tier',
      credits: true,
      line: '',
      windows: [{ window: 'monthly', used: 0, elapsed: 50, pace: -50, current: true, ageMinutes: 0, source: 'pi', spent: 0, budget: 40, renewsAt: Date.UTC(2026, 1, 15), renewsOn: 15 as number | null }]
    }
    const p = await mount(panel, { host: host({ ...sampleView, pools: [...sampleView.pools, credits] }), locale: 'it-IT' })
    await p.select({ type: 'Tabs' }, 'quota')
    const table = p.find({ type: 'Table', label: 'Consumi' })
    assert.ok(column(table, 'used').some((cell) => /0 spesi su 40 \(stima\), rinnovo 15 feb/.test(String(cell))), JSON.stringify(column(table, 'used')))
    assert.equal(column(table, 'state').at(-1), 'Non utilizzabile ora')
    assert.ok(p.find({ text: /credits:google: la chiave è del piano gratuito/ }))
    assert.equal(p.errors.length, 0)
  })

  test('a recorded balance is said instead of the estimate from logs', async () => {
    const window = { window: 'monthly', used: 3, elapsed: 72, pace: -69, current: true, ageMinutes: 0, source: 'pi logs', spent: 3.31, budget: 109, renewsAt: Date.UTC(2027, 0, 16), renewsOn: 16, balanceAt: Date.UTC(2026, 11, 23, 12) }
    const credits = { pool: 'credits:openai', state: 'behind' as const, pace: -69, reserved: 0, reason: null, credits: true, line: '', windows: [window] }
    for (const [locale, said, old] of [
      ['en-US', /Balance read on Dec 23, then estimated from local logs/, /estimate from local logs/],
      ['it-IT', /Saldo letto il 23 dic, poi stimato dai log locali/, /stima dai log locali/]
    ] as const) {
      const p = await mount(panel, { host: host({ ...sampleView, pools: [credits], alerts: [] }), locale })
      await p.select({ type: 'Tabs' }, 'quota')
      assert.ok(p.find({ text: said }), JSON.stringify(p.summary()))
      assert.ok(!p.find({ text: old }))
    }
  })

  test('a credit alert says when the balance was read', async () => {
    const alerts = [{ pool: 'credits:openai', provider: 'openai', used: 90, level: 80, spent: 98, budget: 109, elapsed: 72, balanceAt: Date.UTC(2026, 11, 23, 12) }]
    for (const [locale, said] of [
      ['en-US', /90% of the monthly budget \(estimate\)\. Balance read on Dec 23, then estimated from local logs/],
      ['it-IT', /90% del budget del mese \(stima\)\. Saldo letto il 23 dic, poi stimato dai log locali/]
    ] as const) {
      const p = await mount(panel, { host: host({ ...sampleView, pools: [], alerts }), locale })
      assert.ok(p.find({ text: said }), JSON.stringify(p.summary()))
    }
  })

  test('credit amounts are called an estimate, and an unset renewal day is said', async () => {
    const window = { window: 'monthly', used: 110, elapsed: 72, pace: 38, current: true, ageMinutes: 0, source: 'pi', spent: 220, budget: 200, renewsAt: Date.UTC(2026, 1, 1), renewsOn: null }
    const credits = { pool: 'credits:anthropic', state: 'blocked' as const, pace: 38, reserved: 0, reason: null, credits: true, line: '', windows: [window] }
    const alerts = [{ pool: 'credits:anthropic', provider: 'anthropic', used: 110, level: 100, spent: 220, budget: 200, elapsed: 72, assumed: true }]
    for (const [locale, tabLabel, cell, state, alert, note, day] of [
      ['en-US', 'Quota', '220 of 200 spent (estimate)', 'Budget reached (estimate)', /by estimate \(110%\)\. Renewal day not set, 1st assumed\./, /estimate from local logs/, /credits:anthropic: Renewal day not set/],
      ['it-IT', 'Consumi', '220 spesi su 200 (stima)', 'Budget raggiunto (stima)', /secondo la stima \(110%\)\. Giorno di rinnovo non impostato, si assume il 1°\./, /stima dai log locali/, /credits:anthropic: Giorno di rinnovo non impostato/]
    ] as const) {
      const p = await mount(panel, { host: host({ ...sampleView, pools: [credits], alerts }), locale })
      assert.ok(p.find({ text: alert }), JSON.stringify(p.summary()))
      await p.select({ type: 'Tabs' }, 'quota')
      const table = p.find({ type: 'Table', label: tabLabel })
      assert.equal(column(table, 'used')[0], cell)
      assert.equal(column(table, 'state')[0], state)
      assert.ok(p.find({ text: note }))
      assert.ok(p.find({ text: day }))
      assert.equal(p.errors.length, 0)
    }
  })

  test('reason labels name every case their code covers', () => {
    assert.equal(strings.en.codes.escalated, 'Escalated after a retry or rework')
    assert.equal(strings.it.codes.escalated, 'Rinforzata dopo un fallimento o una correzione')
    assert.equal(strings.en.codes['paused-skip'], 'Skipped a paused or used-up pool')
    assert.equal(strings.it.codes['paused-skip'], 'Saltato un abbonamento in pausa o esaurito')
  })

  test('a pause that ends on another day shows its day', async () => {
    const until = Date.now() + 2 * 86400000
    const view = { ...sampleView, pools: sampleView.pools.map((pool, i) => (i === 0 ? { ...pool, state: 'paused', pausedUntil: until } : pool)) }
    for (const [locale, label, pattern] of [
      ['en-US', 'Quota', /^Paused until \w{3}, \w{3} \d{1,2}, \d\d:\d\d$/],
      ['it-IT', 'Consumi', /^In pausa fino a \S+ \d{1,2} \S+ alle \d\d:\d\d$/]
    ] as const) {
      const p = await mount(panel, { host: host(view as typeof sampleView), locale })
      await p.select({ type: 'Tabs' }, 'quota')
      const states = column(p.find({ type: 'Table', label }), 'state')
      assert.ok(pattern.test(String(states[0])), JSON.stringify(states))
    }
  })

  test('no routes yet: an empty state', async () => {
    const p = await mount(panel, { host: host(emptyView) })
    await p.select({ type: 'Tabs' }, 'routes')
    assert.ok(p.find({ label: 'No choices yet' }), JSON.stringify(p.summary()))
  })

  test('a launch with no model stays, and a drawn route names the skip second', async () => {
    const p = await mount(panel, { host: host(choicesShot) })
    await p.select({ type: 'Tabs' }, 'routes')
    const table = p.find({ type: 'Table', label: 'Recent choices' })
    assert.deepEqual(column(table, 'arm'), ['Grok model unknown, effort unknown', 'Grok grok-4.7 medium', 'Codex gpt-6.2-sol high', 'Claude opus-5-5 high'])
    assert.deepEqual(column(table, 'reason'), [
      'No route',
      'Drawn: another arm scored higher. A paused or used-up subscription was skipped',
      'Pinned by a rule. A paused or used-up subscription was skipped',
      'No route'
    ])
    assert.equal(panel.choiceReason(choicesShot.recent[1], strings.en), column(table, 'reason')[1])
    const it = await mount(panel, { host: host(choicesShot), locale: 'it-IT' })
    await it.select({ type: 'Tabs' }, 'routes')
    const reasons = column(it.find({ type: 'Table', label: 'Ultime scelte' }), 'reason')
    const arms = column(it.find({ type: 'Table', label: 'Ultime scelte' }), 'arm')
    assert.equal(arms[0], 'Grok modello non noto, sforzo non noto')
    assert.equal(reasons[1], 'Estratto dai voti: un altro braccio aveva un voto più alto. Un abbonamento in pausa o esaurito è stato saltato')
    assert.ok(!reasons.some((cell) => String(cell).includes('·')))
    assert.ok(!arms.some((cell) => String(cell).includes('·')))
    const bare = { ...choicesShot.recent[0], arm: '', model: 'grok-4.7', effort: 'medium' }
    assert.equal(panel.choiceArm(bare, strings.en), 'grok-4.7 medium')
    assert.equal(panel.choiceArm(bare, strings.it), 'grok-4.7 medio')
    assert.equal(panel.choiceArm({ ...bare, effort: null }, strings.en), 'grok-4.7, effort unknown')
    assert.equal(panel.choiceArm({ ...bare, model: null, effort: null }, strings.it), 'Agente sconosciuto')
    assert.ok(!panel.choiceArm(bare, strings.en).includes('·'))
  })

  test('a failed load offers a retry', async () => {
    const failing = mockHost({
      requests: {
        'arkrouter.view': () => {
          throw new Error('down')
        },
        'arkrouter.locale': { locale: 'en' }
      }
    })
    const p = await mount(panel, { host: failing })
    assert.ok(p.find({ text: 'Retry' }))
    assert.ok(p.find({ text: 'The panel could not load its data.' }))
  })
})
