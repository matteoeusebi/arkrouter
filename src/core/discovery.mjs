// Ask the local Orca host, not the provider. Never probe a model by starting a job.
import { orcaCommand } from './paths.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { EFFORTS } from './arms.mjs'
import { normalizeConfig } from './config.mjs'

export async function installedAgents() {
  const { stdout } = await promisify(execFile)(orcaCommand(),
    ['agent', 'installed', '--json'], { timeout: 3000, windowsHide: true })
  return JSON.parse(stdout).result.agents.map(({ id }) => id)
}

export async function discover(installed, list) {
  const agents = ['claude', 'codex'].filter((agent) => installed.includes(agent))
  const groups = await Promise.all(agents.map(async (agent) => {
    let rows
    try { rows = (await list(agent)).models } catch { return [] }
    if (!Array.isArray(rows)) return []
    const choices = rows.filter((row) => row?.id && row.efforts?.some?.((e) => EFFORTS.includes(e?.value)))
    const model = choices.find((row) => row.isDefault) ?? choices[0]
    if (!model) return []
    const supported = model.efforts.map((e) => e?.value)
    const efforts = ['medium', 'high', 'low', 'minimal', 'xhigh', 'max'].filter((e) => supported.includes(e))
    return efforts.slice(0, 2).map((effort) => ({ agent, model: model.id, effort }))
  }))
  return normalizeConfig({
    arms: groups.flat(), rules: { differentFamily: groups.filter((g) => g.length).length > 1, rollouts: false },
    sources: { agyUsage: false, claudeCache: false, codexLogs: false, piLogs: false }
  }).config
}

export function setupText(config, locale) {
  const it = locale === 'it'
  if (!config.arms.length) return it
    ? 'Nessun modello disponibile. Verifica che Orca sia in esecuzione. Installa Claude Code o Codex, accedi e riprova con arkrouter setup.'
    : 'No models available. Check that Orca is running. Install Claude Code or Codex, sign in and retry arkrouter setup.'
  return [it ? 'Opzioni disponibili:' : 'Available choices:', ...config.arms.map(({ id }) => '  ' + id),
    it ? 'Controlla la quota: arkrouter status' : 'Check quota: arkrouter status',
    (it ? 'Prova senza avviare un agente: ' : 'Try without starting a worker: ') + 'arkrouter route --role writer --level M --dry-run'
  ].join('\n')
}
