import { defineCheck } from 'orca/testing'
import { choicesShot, emptyView, sampleView } from './sample'

const requests = (view: typeof sampleView) => ({
  'arkrouter.view': view,
  'arkrouter.refresh': view,
  'arkrouter.locale': { locale: 'en' as const }
})

export default defineCheck({
  empty: { requests: requests(emptyView) },
  scores: { requests: requests(sampleView) },
  quota: { requests: requests(sampleView), persisted: { plugin: { tab: 'quota', language: 'it' } } },
  routes: { requests: requests(sampleView), persisted: { plugin: { tab: 'routes' } } },
  'routes-it': { requests: requests(sampleView), persisted: { plugin: { tab: 'routes', language: 'it' } } },
  choices: { requests: requests(choicesShot), persisted: { plugin: { tab: 'routes', language: 'en', choice: 'route_writer_drawn' } } },
  'choices-it': { requests: requests(choicesShot), persisted: { plugin: { tab: 'routes', language: 'it', choice: 'route_writer_drawn' } } }
})
