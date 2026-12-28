// Made-up data for the panel's tests and `orca plugin check` scenarios. Not used at run time.
import type { View } from './model'

const meta = {
  dataDir: '~/arkrouter-data',
  configPath: '~/arkrouter-data/config.json',
  configExists: true,
  configErrors: [],
  armCount: 3,
  quotaAt: Date.UTC(2026, 0, 15, 9, 30),
  quotaErrors: [],
  history: { imported: 12, total: 20, reason: null },
  warning: null
}

export const emptyView: View = {
  role: 'writer',
  level: 'M',
  roles: ['writer', 'reviewer', 'researcher', 'architect', 'translator', 'verifier'],
  levels: ['S', 'M', 'L'],
  arms: [],
  pools: [],
  runs: 0,
  finished: 0,
  observations: 0,
  imported: 0,
  pins: [],
  lastResort: [],
  alerts: [],
  recent: [],
  meta: { ...meta, configExists: false, armCount: 0, quotaAt: null, history: null }
}

export const sampleView: View = {
  ...emptyView,
  arms: [
    { arm: 'codex/model-a/high', agent: 'codex', model: 'model-a', effort: 'high', score: 0.82, runs: 11, roleRuns: 14, totalRuns: 20, imported: 8, borrowed: null, status: 'best', pool: 'codex' },
    { arm: 'claude/model-b/medium', agent: 'claude', model: 'model-b', effort: 'medium', score: 0.74, runs: 6, roleRuns: 9, totalRuns: 15, imported: 4, borrowed: null, status: 'ok', pool: 'claude' },
    { arm: 'gemini/model-c/low', agent: 'gemini', model: 'model-c', effort: 'low', score: 0.5, runs: 0, roleRuns: 0, totalRuns: 1, imported: 0, borrowed: 'global', status: 'last resort', pool: 'gemini' }
  ],
  pools: [
    {
      pool: 'codex',
      state: 'behind',
      pace: -16,
      reserved: 1.5,
      reason: null,
      credits: false,
      line: 'codex week 4% used / 20% elapsed (−16): behind pace, use first',
      windows: [{ window: 'weekly', used: 4, elapsed: 20, pace: -16, current: true, ageMinutes: 2, source: 'orca' }]
    },
    {
      pool: 'claude',
      state: 'blocked',
      pace: 30,
      reserved: 0,
      reason: null,
      credits: false,
      line: 'claude week 96% used / 66% elapsed (+30): used up',
      windows: [{ window: 'weekly', used: 96, elapsed: 66, pace: 30, current: true, ageMinutes: 2, source: 'orca' }]
    },
    {
      pool: 'grok',
      state: 'paused',
      pace: null,
      reserved: 0,
      reason: 'usage limit',
      credits: false,
      pausedUntil: Date.UTC(2026, 0, 15, 11, 0),
      line: 'grok paused by a usage limit until 11:00',
      windows: []
    },
    {
      pool: 'gemini',
      state: 'unknown',
      pace: null,
      reserved: 0,
      reason: 'no reading',
      credits: false,
      line: 'gemini quota unknown (no reading)',
      windows: []
    }
  ],
  runs: 20,
  finished: 18,
  imported: 12,
  observations: 18,
  pins: ['codex: model-a'],
  lastResort: ['gemini'],
  alerts: [{ pool: 'credits:openai', provider: 'openai', used: 85, level: 80, spent: 85, budget: 100, elapsed: 47 }],
  recent: [
    {
      kind: 'launch',
      t: Date.UTC(2026, 0, 15, 9, 25),
      route: 'run_000000000003',
      run: 'run_000000000003',
      arm: 'codex/model-a/high',
      role: null,
      level: null,
      code: null,
      escalatedFrom: null,
      shadowArm: null,
      bot: 'Builder 5',
      owner: 'Team 6',
      chat: '00000000-0000-4000-8000-000000000001',
      dispatch: 'ctx_000000000102',
      via: 'status',
      unrouted: true
    },
    {
      kind: 'route',
      t: Date.UTC(2026, 0, 15, 9, 20),
      route: 'route_000000000002',
      arm: 'codex/model-a/high',
      role: 'writer',
      level: 'M',
      code: 'escalated',
      escalatedFrom: 'codex/model-a/medium',
      shadowArm: 'claude/model-b/medium',
      bot: 'Reviewer 4',
      chat: '00000000-0000-4000-8000-000000000003',
      dispatch: 'task_000000000104'
    },
    {
      kind: 'route',
      t: Date.UTC(2026, 0, 15, 9, 0),
      route: 'route_000000000001',
      arm: 'claude/model-b/medium',
      role: 'reviewer',
      level: 'S',
      code: 'paused-skip',
      escalatedFrom: null,
      shadowArm: 'claude/model-b/medium',
      bot: null,
      chat: null,
      dispatch: null
    }
  ],
  bots: ['Builder 5', 'Team 6', 'Reviewer 4'],
  meta: { ...meta, warning: { en: 'Pool claude is used up: the launch went ahead anyway.', it: 'Il pool claude è esaurito: l’avvio è andato avanti lo stesso.' } }
}

/** Rows that show a known model, an unknown model, and a drawn pick with a skip note. */
export const choicesShot: View = {
  ...emptyView,
  meta,
  runs: 4,
  finished: 2,
  bots: ['Builder 5', 'Reviewer 4'],
  recent: [
    {
      kind: 'launch',
      t: Date.UTC(2026, 11, 11, 14, 5),
      route: 'run_status_grok',
      run: 'run_status_grok',
      arm: 'grok',
      model: null,
      effort: null,
      role: null,
      level: null,
      code: null,
      verdict: null,
      skipped: false,
      escalatedFrom: null,
      shadowArm: null,
      bot: 'Builder 5',
      owner: 'Team 6',
      via: 'status',
      unrouted: true
    },
    {
      kind: 'route',
      t: Date.UTC(2026, 11, 11, 14, 2),
      route: 'route_writer_drawn',
      arm: 'grok/grok-4.7/medium',
      role: 'writer',
      level: 'M',
      code: 'paused-skip',
      verdict: 'drawn',
      skipped: true,
      escalatedFrom: null,
      shadowArm: null,
      bot: 'Reviewer 4',
      chat: '00000000-0000-4000-8000-000000000003',
      dispatch: 'ctx_000000000102'
    },
    {
      kind: 'route',
      t: Date.UTC(2026, 11, 11, 13, 40),
      route: 'route_codex_pin',
      arm: 'codex/gpt-6.2-sol/high',
      role: 'writer',
      level: 'M',
      code: 'pinned',
      verdict: 'best',
      skipped: true,
      escalatedFrom: null,
      shadowArm: null,
      bot: 'Reviewer 4'
    },
    {
      kind: 'launch',
      t: Date.UTC(2026, 11, 11, 13, 10),
      route: 'run_hook_claude',
      run: 'run_hook_claude',
      arm: 'claude/claude-opus-5-5/high',
      role: null,
      level: null,
      code: null,
      escalatedFrom: null,
      shadowArm: null,
      bot: 'Builder 5',
      via: 'hook',
      unrouted: true
    }
  ]
}
