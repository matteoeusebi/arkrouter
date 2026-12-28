import {
  atom,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  env,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import { describeExtraUsage, describeReset } from '../core/subscriptions.mjs'
import type { PoolRow, RecentRoute, View } from './model'
import { strings, type Strings } from './strings'

/**
 * A short label for an arm: the agent, then the model without a provider prefix ("openai/") and
 * without a repeat of the agent's name ("claude-opus-5-5" under claude reads "opus-5-5").
 */
export function armLabel(agent: string, model: string): string {
  let short = model.slice(model.lastIndexOf('/') + 1)
  const rest = short.startsWith(`${agent}-`) ? short.slice(agent.length + 1) : ''
  if (/^[a-z]/i.test(rest)) short = rest
  return `${agent.charAt(0).toUpperCase()}${agent.slice(1)} ${short}`
}

const view = atom<View | null>(null)
const selectedChoice = atom<string | null>('choice', null, { persist: 'plugin' })
const tab = atom('tab', 'scores', { persist: 'plugin' })
const role = atom('role', 'writer', { persist: 'plugin' })
const level = atom('level', 'M', { persist: 'plugin' })
const choiceBot = atom('choiceBot', 'all', { persist: 'plugin' })
const language = atom('language', 'auto', { persist: 'plugin' })
const busy = atom(false)
const loadFailed = atom(false)
let requestVersion = 0

function locale(): 'en' | 'it' {
  const selected = read(language)
  return (selected === 'auto' ? env.locale : selected).toLowerCase().startsWith('it') ? 'it' : 'en'
}

async function load(name: 'arkrouter.view' | 'arkrouter.refresh' = 'arkrouter.view') {
  const version = ++requestVersion
  try {
    const selected = read(choiceBot)
    const data = await plugin.request(name, { role: read(role), level: read(level), ...(selected && selected !== 'all' ? { bot: selected } : {}) })
    if (version !== requestVersion) return
    set(view, data)
    set(loadFailed, false)
  } catch {
    if (version === requestVersion) set(loadFailed, true)
  }
}

/** The worker cannot read Orca's language, so the panel tells it (for the status bar). */
function shareLocale() {
  void plugin.request('arkrouter.locale', { locale: locale() }).catch(() => {})
}

export function setup(_ctx: PanelContext) {
  shareLocale()
  void load()
  return () => {
    requestVersion++
  }
}

async function refresh() {
  if (read(busy)) return
  set(busy, true)
  try {
    await load('arkrouter.refresh')
  } finally {
    set(busy, false)
  }
}

/** A local "15:30", in the panel's language. */
function clock(t: number, loc: string) {
  return new Intl.DateTimeFormat(loc, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t)
}

/** The end of a pause: "15:30" today, else with its day ("Thu, Dec 11" or "gio 11 dic"). */
function pauseEnd(until: number, loc: string, t: Strings) {
  const today = new Date()
  const end = new Date(until)
  const sameDay = end.getFullYear() === today.getFullYear() && end.getMonth() === today.getMonth() && end.getDate() === today.getDate()
  if (sameDay) return t.pausedUntil(clock(until, loc))
  return t.pausedUntil(clock(until, loc), new Intl.DateTimeFormat(loc, { weekday: 'short', day: 'numeric', month: 'short' }).format(until))
}

const signed = (value: number | null) => (value === null ? '' : value > 0 ? `+${value}` : value < 0 ? `−${Math.abs(value)}` : '0')

function Scores({ data, t }: { data: View; t: Strings }) {
  const options = (values: string[], labels: Record<string, string>) => values.map((value) => ({ value, label: labels[value] ?? value }))
  return (
    <Stack gap="md">
      <Row gap="sm">
        <Select
          label={t.role}
          value={read(role)}
          options={options(data.roles, t.roles)}
          onChange={(value) => {
            set(role, value)
            void load()
          }}
        />
        <Select
          label={t.level}
          value={read(level)}
          options={options(data.levels, t.levels)}
          onChange={(value) => {
            set(level, value)
            void load()
          }}
        />
      </Row>
      <Text size="xs" muted>
        {t.window}
      </Text>
      {data.arms.length === 0 ? (
        <EmptyState icon="gauge" title={t.noArms} description={t.noArmsBody} />
      ) : (
        <Table
          label={t.scores}
          columns={[
            { key: 'arm', label: t.arm, minWidth: 'md' },
            { key: 'effort', label: t.effort, width: 'sm' },
            { key: 'score', label: t.score, align: 'end', width: 'xs' },
            { key: 'runs', label: t.runs, align: 'end', width: 'xs', hideBelow: 'sm' },
            { key: 'imported', label: t.imported, align: 'end', width: 'sm', hideBelow: 'md' },
            { key: 'status', label: t.status, width: 'sm' }
          ]}
          rows={data.arms.map((row) => ({
            key: row.arm,
            disabled: row.status === 'ruled out',
            cells: {
              arm: armLabel(row.agent, row.model),
              effort: t.efforts[row.effort] ?? row.effort,
              score: row.score.toFixed(2),
              runs: row.runs,
              imported: row.imported,
              status: row.status === 'exhausted' && row.pool.startsWith('credits:') ? t.reachedByEstimate : t.armStatus[row.status] ?? row.status
            }
          }))}
          maxHeight="lg"
        />
      )}
      {data.arms.some((row) => row.borrowed) && (
        <Text size="xs" muted>
          {t.borrowed(data.arms.find((row) => row.borrowed)?.borrowed ?? 'role')}
        </Text>
      )}
      {data.arms.map((row) => row.borrowedStart && (
        <Text key={row.arm} size="xs" muted>
          {t.borrowedStart(`${armLabel(row.agent, row.model)} ${t.efforts[row.effort] ?? row.effort}`, row.borrowedStart)}
        </Text>
      ))}
      <Stack gap="xs">
        <Text size="sm" weight="medium">
          {t.rules}
        </Text>
        <Text size="xs" muted>
          {t.differentFamily}
        </Text>
        {data.pins.map((pin) => (
          <Text key={pin} size="xs" muted>
            {t.pinned(pin)}
          </Text>
        ))}
        {(data.upgrades ?? []).map((move) => (
          <Text key={`${move.from} ${move.to}`} size="xs" muted>
            {t.upgraded(move.from, move.to)}
          </Text>
        ))}
        {data.lastResort.length > 0 && (
          <Text size="xs" muted>
            {t.lastResort(data.lastResort.join(', '))}
          </Text>
        )}
        {data.imported > 0 && (
          <Text size="xs" muted>
            {t.seeded(data.imported)}
          </Text>
        )}
        <Text size="xs" muted>
          {t.counts(data.runs, data.finished)}
        </Text>
      </Stack>
    </Stack>
  )
}

/** When the balance a credit pool's amounts start from was read, or null. */
const balanceAt = (pool: PoolRow) => pool.windows.find((w) => w.balanceAt)?.balanceAt ?? null
/** The UTC day of a reading, as the renewal date is shown. */
const balanceDay = (at: number) => new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(at)

function usedCell(pool: PoolRow, t: Strings) {
  const credit = pool.windows.find((w) => w.budget !== undefined)
  if (credit) {
    // The day is a UTC one, as the provider's logs.
    const renews = credit.renewsOn && credit.renewsAt ? new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(credit.renewsAt) : ''
    return t.credits(credit.spent ?? 0, credit.budget ?? 0, renews)
  }
  const tight = [...pool.windows].filter((w) => w.current).sort((a, b) => (b.pace ?? 0) - (a.pace ?? 0))[0]
  return tight ? `${tight.used}% ${(t.windows[tight.window] ?? tight.window).toLowerCase()}` : ''
}

function poolState(pool: PoolRow, loc: string, t: Strings) {
  if (pool.pausedUntil) return pauseEnd(pool.pausedUntil, loc, t)
  if (pool.extraBalance !== undefined) return describeExtraUsage(pool.extraBalance, loc)
  if (pool.credits && pool.state === 'blocked') return t.reachedByEstimate
  return t.poolState[pool.state] ?? pool.state
}

function Quota({ data, t }: { data: View; t: Strings }) {
  const loc = locale()
  return (
    <Stack gap="md">
      {data.pools.length === 0 ? (
        <EmptyState icon="gauge" title={t.noPools} description={t.noPoolsBody} />
      ) : (
        <Table
          label={t.quota}
          columns={[
            { key: 'pool', label: t.pool, minWidth: 'sm' },
            { key: 'used', label: t.used },
            { key: 'pace', label: t.pace, align: 'end' },
            { key: 'state', label: t.status }
          ]}
          rows={data.pools.map((pool) => ({
            key: pool.pool,
            cells: {
              pool: pool.pool,
              used: usedCell(pool, t),
              pace: signed(pool.pace),
              state: poolState(pool, loc, t)
            }
          }))}
          maxHeight="md"
        />
      )}
      {data.pools
        .filter((pool) => pool.reserved > 0)
        .map((pool) => (
          <Text key={pool.pool} size="xs" muted>
            {`${pool.pool}: ${t.reserved(pool.reserved)}`}
          </Text>
        ))}
      {data.pools.map((pool) => pool.reset && (
        <Text key={`${pool.pool}-reset`} size="xs" muted>
          {`${pool.pool}: ${describeReset(pool.reset, loc, pool.pausedUntil ? pool.pool : null)}`}
        </Text>
      ))}
      {data.pools.some((pool) => pool.credits && !balanceAt(pool)) && (
        <Text size="xs" muted>
          {t.creditEstimate}
        </Text>
      )}
      {data.pools
        .filter((pool) => balanceAt(pool))
        .map((pool) => (
          <Text key={`${pool.pool}-balance`} size="xs" muted>
            {`${pool.pool}: ${t.balanceRead(balanceDay(balanceAt(pool) ?? 0))}`}
          </Text>
        ))}
      {data.pools
        .filter((pool) => pool.windows.some((w) => w.budget !== undefined && !w.renewsOn))
        .map((pool) => (
          <Text key={`${pool.pool}-renewal`} size="xs" tone="warning">
            {`${pool.pool}: ${t.renewalAssumed}`}
          </Text>
        ))}
      {data.pools
        .filter((pool) => pool.state === 'unusable')
        .map((pool) => (
          <Text key={`${pool.pool}-unusable`} size="xs" tone="warning">
            {`${pool.pool}: ${t.unusable[pool.reason ?? ''] ?? t.poolState.unusable}`}
          </Text>
        ))}
      {data.meta.quotaErrors.length > 0 && (
        <Text size="xs" tone="warning">
          {t.quotaErrors}
        </Text>
      )}
      <Row justify="between" gap="sm">
        {data.meta.quotaAt ? (
          <Text size="xs" muted>
            {`${t.updated} ${new Intl.DateTimeFormat(loc, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(data.meta.quotaAt)}`}
          </Text>
        ) : (
          <Text size="xs" muted>
            {' '}
          </Text>
        )}
        <Button variant="ghost" size="sm" icon="refresh" disabled={read(busy)} onPress={refresh}>
          {t.refresh}
        </Button>
      </Row>
    </Stack>
  )
}

function whoName(item: RecentRoute, unknown: string) {
  return item.bot || unknown
}

function viaLabel(via: string | null | undefined, t: Strings) {
  if (via === 'hook') return t.viaHook
  if (via === 'status') return t.viaStatus
  if (via === 'prompt') return t.viaPrompt
  return via || ''
}

/** Why this row won, then a skip note when a paused or used-up subscription was passed over. */
export function choiceReason(item: RecentRoute, t: Strings, place: 'cell' | 'details' = 'cell'): string {
  if (item.unrouted) return place === 'details' ? t.unrouted : t.noRoute
  const skip = item.code === 'paused-skip' || item.skipped === true
  const decisive = item.code && item.code !== 'paused-skip' && item.code !== 'best'
  let main: string
  if (decisive) main = t.codes[item.code ?? ''] ?? item.code ?? ''
  else if (item.verdict === 'drawn') main = t.drawn
  else if (item.verdict === 'trying') main = t.codes.exploring
  else if (item.verdict === 'best' || item.code === 'best') main = t.codes.best
  else if (skip) main = t.chosenOpen
  else main = item.code ? (t.codes[item.code] ?? item.code) : t.unknown
  // A table row is one line. Orca puts this whole string on the cell's hover
  // title, and the selected row repeats it in the detail list, which wraps.
  const upgraded = item.upgradedFrom ? t.upgraded(item.upgradedFrom, item.arm.split('/').slice(1, -1).join('/')) : ''
  return [main, skip ? t.skippedNote : '', upgraded, item.borrowedStart ? t.borrowedChoice : ''].filter(Boolean).join('. ')
}

function choiceDetails(item: RecentRoute, t: Strings) {
  const reason = choiceReason(item, t, 'details')
  const items: { label: string; value: string }[] = []
  if (item.bot) items.push({ label: t.asked, value: item.bot })
  if (item.owner) items.push({ label: t.owner, value: item.owner })
  const source = viaLabel(item.via, t)
  if (source) items.push({ label: t.source, value: source })
  if (item.chat) items.push({ label: t.chat, value: item.chat })
  if (item.dispatch) items.push({ label: t.dispatch, value: item.dispatch })
  if (item.run) items.push({ label: t.run, value: item.run })
  if (item.kind === 'route') items.push({ label: t.routeId, value: item.route })
  if (reason) items.push({ label: t.reason, value: reason })
  return items
}

export function choiceArm(item: RecentRoute, t: Strings) {
  const parts = item.arm ? item.arm.split('/') : []
  const agent = parts[0] || ''
  const storedModel = parts.length >= 3 ? parts.slice(1, -1).join('/') : ''
  const storedEffort = parts.length >= 3 ? (parts.at(-1) ?? '') : ''
  const model = item.model || storedModel
  const effort = item.effort || storedEffort
  // An old status launch can resolve a model and still have no agent. Show both.
  if (!agent) {
    if (model && effort) return `${model} ${t.efforts[effort] ?? effort}`
    if (model) return `${model}, ${t.unknownEffort}`
    if (effort) return `${t.unknownModel}, ${t.efforts[effort] ?? effort}`
    return t.unknownAgent
  }
  if (model && effort) return `${armLabel(agent, model)} ${t.efforts[effort] ?? effort}`
  const name = `${agent.charAt(0).toUpperCase()}${agent.slice(1)}`
  const modelText = model ? armLabel(agent, model).slice(name.length).trim() || model : t.unknownModel
  const effortText = effort ? (t.efforts[effort] ?? effort) : t.unknownEffort
  return `${name} ${modelText}, ${effortText}`
}

function Routes({ data, t }: { data: View; t: Strings }) {
  const loc = locale()
  const recent: RecentRoute[] = data.recent ?? []
  const bots = data.bots ?? []
  const withShadow = recent.some((item) => item.shadowArm)
  const columns = [
    { key: 'when', label: t.when, width: 'sm' as const },
    { key: 'who', label: t.who, width: 'lg' as const },
    { key: 'arm', label: t.arm, minWidth: 'md' as const },
    { key: 'task', label: t.task, width: 'sm' as const, hideBelow: 'sm' as const },
    { key: 'reason', label: t.reason, width: 'auto' as const, minWidth: 'md' as const },
    ...(withShadow ? [{ key: 'shadow', label: t.shadow, minWidth: 'sm' as const, hideBelow: 'md' as const }] : [])
  ]
  const picked = read(selectedChoice)
  const shown = recent.find((item) => item.route === picked) ?? recent[0]
  return (
    <Stack gap="sm">
      {bots.length > 0 && (
        <Select
          label={t.bot}
          value={bots.includes(read(choiceBot)) ? read(choiceBot) : 'all'}
          options={[{ value: 'all', label: t.allBots }, ...bots.map((name) => ({ value: name, label: name }))]}
          onChange={(value) => {
            set(choiceBot, value)
            void load()
          }}
        />
      )}
      {recent.length === 0 ? (
        <EmptyState icon="activity" title={t.noRoutes} description={t.noRoutesBody} />
      ) : (
        <Table
          label={t.routes}
          columns={columns}
          selectionMode="single"
          selected={shown ? [shown.route] : []}
          onSelectionChange={(selection) => set(selectedChoice, selection.keys[0] ?? null)}
          onRowAction={(row) => set(selectedChoice, row.key)}
          rows={recent.map((item) => ({
            key: item.route,
            cells: {
              when: clock(item.t, loc),
              who: whoName(item, t.unknown),
              arm: choiceArm(item, t),
              task: item.unrouted ? '' : `${t.roles[item.role ?? ''] ?? item.role ?? ''} ${item.level ?? ''}`.trim(),
              reason: choiceReason(item, t),
              shadow: item.shadowArm ?? ''
            }
          }))}
          maxHeight="lg"
        />
      )}
      {shown && choiceDetails(shown, t).length > 0 && <KeyValue label={t.routes} items={choiceDetails(shown, t)} />}
      <Text size="xs" muted>
        {t.routesHint}
      </Text>
    </Stack>
  )
}

function Setup({ data, t }: { data: View; t: Strings }) {
  const meta = data.meta
  const history = meta.history
  return (
    <Collapsible title={t.setup} description={t.setupHint}>
      <Stack gap="sm">
        <KeyValue
          items={[
            { label: t.dataFolder, value: meta.dataDir, code: true },
            { label: t.configFile, value: meta.configExists ? meta.configPath : `${meta.configPath}`, code: true },
            {
              label: t.history,
              value: history && !history.reason ? t.historyDone(history.imported, history.total) : t.historyOff
            }
          ]}
        />
        {!meta.configExists && (
          <Text size="xs" muted>
            {t.configMissing}
          </Text>
        )}
        {meta.configErrors.length > 0 && (
          <Callout tone="warning" title={t.configErrors}>
            <Stack gap="xs">
              {meta.configErrors.map((error) => (
                <Code key={error}>{error}</Code>
              ))}
            </Stack>
          </Callout>
        )}
        <Select
          label={t.language}
          value={read(language)}
          options={[
            { value: 'auto', label: t.auto },
            { value: 'en', label: 'English' },
            { value: 'it', label: 'Italiano' }
          ]}
          onChange={(value) => {
            set(language, value)
            shareLocale()
          }}
        />
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const loc = locale()
  const t = strings[loc]
  const data = read(view)
  if (read(loadFailed))
    return (
      <Stack>
        <Text tone="warning">{t.loadError}</Text>
        <Row>
          <Button onPress={() => load()}>{t.retry}</Button>
        </Row>
      </Stack>
    )
  if (!data) return <Spinner label={t.loading} />
  const warning = data.meta.warning?.[loc] ?? null
  const alerts = data.alerts ?? []
  return (
    <Stack gap="lg">
      {warning && (
        <Callout tone="warning" title={t.warning} icon="warning">
          <Text size="sm">{warning}</Text>
        </Callout>
      )}
      {alerts.length > 0 && (
        <Callout tone="warning" title={t.creditTitle} icon="warning">
          <Stack gap="xs">
            {alerts.map((alert) => (
              <Text key={alert.pool} size="sm">
                {`${t.creditAlert(alert.provider, alert.used)}${alert.balanceAt ? ` ${t.balanceRead(balanceDay(alert.balanceAt))}` : ''}${alert.assumed ? ` ${t.renewalAssumed}` : ''}`}
              </Text>
            ))}
          </Stack>
        </Callout>
      )}
      <Tabs label={t.title} value={read(tab)} onChange={(value) => set(tab, value)}>
        <Tab value="scores" label={t.scores} icon="star">
          <Scores data={data} t={t} />
        </Tab>
        <Tab value="quota" label={t.quota} icon="gauge">
          <Quota data={data} t={t} />
        </Tab>
        <Tab value="routes" label={t.routes} icon="activity">
          <Routes data={data} t={t} />
        </Tab>
      </Tabs>
      <Setup data={data} t={t} />
    </Stack>
  )
}
