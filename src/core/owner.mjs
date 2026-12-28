// Which bot owns a workspace, from `orca worktree ps --json` only.
// A public row has `worktreeId`, `bot` (the bot it is under) and `botHome` (true when it is that bot's home).
// No match, no bot, or two rows for the same id: unknown. Nothing from an Orca bundle is read.
import { isLabel } from './caller.mjs'

/** The bot name for one workspace id, or null when the row is missing, shared, truncated or ambiguous. */
export function ownerFromWorktrees(rows, workspaceId, options) {
  if (options?.truncated) return null
  if (typeof workspaceId !== 'string' || !workspaceId || !Array.isArray(rows)) return null
  const matches = rows.filter((row) => row && typeof row === 'object' && row.worktreeId === workspaceId)
  if (matches.length !== 1) return null
  const bot = matches[0].bot
  return isLabel(bot) ? bot : null
}
