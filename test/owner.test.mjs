// Workspace owner from a public worktree list. Scratch objects only.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { ownerFromWorktrees } from '../src/core/owner.mjs'

const row = (worktreeId, bot, extra = {}) => ({ worktreeId, bot, ...extra })

describe('workspace owner', () => {
  test('one matching row names the bot, whether or not it is that bot home', () => {
    const id = 'wt_sample'
    assert.equal(ownerFromWorktrees([row(id, 'Builder 5', { botHome: true }), row('wt_other', 'Planner')], id), 'Builder 5')
    assert.equal(ownerFromWorktrees([row(id, 'Team 6')], id), 'Team 6')
  })

  test('a shared row, two rows, or a bad name stay unknown', () => {
    const id = 'wt_shared'
    assert.equal(ownerFromWorktrees([row(id)], id), null)
    assert.equal(ownerFromWorktrees([row(id, 'Builder 5'), row(id, 'Team 6')], id), null)
    assert.equal(ownerFromWorktrees([row(id, 'owner@example.com')], id), null)
    assert.equal(ownerFromWorktrees([row(id, '/home/x/project')], id), null)
    assert.equal(ownerFromWorktrees([], id), null)
    assert.equal(ownerFromWorktrees(null, id), null)
    assert.equal(ownerFromWorktrees([row(id, 'Builder 5')], id, { truncated: true }), null)
  })
})
