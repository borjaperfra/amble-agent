import assert from 'node:assert/strict'
import { getDb } from '../src/lib/db/db'
import { dictionaries } from '../src/lib/i18n/dictionaries'
import { waitingToRelease } from '../src/lib/matching/release'
import { currentMatchKey } from '../src/lib/matching/run'
import { getOpportunitiesView } from '../src/lib/matching/view'
import { salaryRequired } from '../src/lib/salary/required'
import { agentSchema } from '../src/lib/whatsapp/agent'
import { answerProfile, parseProfilePayload, proposeSalaryRequired } from '../src/lib/whatsapp/profile'

// Only offers that publish a salary (Nelo, 2026-11-30): asked on the chat,
// confirmed with its buttons, and then an offer that publishes none is not
// released, while one that publishes one still is.

const db = getDb()
const t = new Date().toISOString()
db.prepare("INSERT INTO candidates (id, name, locale, created_at) VALUES ('c1', 'Nelo', 'es', ?)").run(t)
db.prepare("INSERT INTO whatsapp_links (candidate_id, phone, conversation_id, linked_at, last_inbound_at) VALUES ('c1', '+34600000001', 'conv1', ?, ?)").run(t, t)
const key = currentMatchKey('c1')
const explanation = JSON.stringify({ roleFit: { fit: 'fits', reason: '' }, summary: 'x', companyDoes: null, dayToDay: null, why: [], considerAlso: null, unknowns: [] })
for (const [id, salary] of [['paid', '60.000 - 70.000 €'], ['silent', null]] as const) {
  db.prepare("INSERT INTO companies (id, name, name_norm, status, discovered_via, created_at) VALUES (?, ?, ?, 'active', 'test', ?)").run(`co_${id}`, id, id, t)
  db.prepare('INSERT INTO opportunities (id, company_id, title, title_norm, salary_raw, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(`o_${id}`, `co_${id}`, `Role ${id}`, `role ${id}`, salary, t, t)
  db.prepare("INSERT INTO opportunity_matches (id, candidate_id, opportunity_id, profile_hash, verdict, gates, explanation, created_at) VALUES (?, 'c1', ?, ?, 'show', '[]', ?, ?)").run(`m_${id}`, `o_${id}`, key, explanation, t)
}
const waiting = () => waitingToRelease('c1', new Set()).map((item) => item.opportunityId).sort()
const w = dictionaries.es.whatsapp
const said: string[] = []
const reply = async (text: string) => void said.push(text)

void (async () => {
  assert.deepEqual(agentSchema.parse({ intent: 'preferences', reply: '¿Solo con salario?', action: { type: 'require_salary', on: true } }).action, { type: 'require_salary', on: true })
  assert.equal(salaryRequired('c1'), false)
  assert.deepEqual(waiting(), ['o_paid', 'o_silent'])

  // Off already: nothing to propose. On: only a yes does it.
  assert.equal(proposeSalaryRequired('c1', false), undefined)
  const buttons = proposeSalaryRequired('c1', true)!
  await answerProfile('c1', parseProfilePayload(buttons[1].payload)!, reply)
  assert.equal(salaryRequired('c1'), false)
  const again = proposeSalaryRequired('c1', true)!
  await answerProfile('c1', parseProfilePayload(again[0].payload)!, reply)
  assert.equal(said.at(-1), w.salaryRequiredOn)
  assert.equal(salaryRequired('c1'), true)
  assert.deepEqual(waiting(), ['o_paid'])
  const aside = getOpportunitiesView('c1').discarded.find((item) => item.id === 'm_silent')
  assert.deepEqual(aside?.reasons, [{ kind: 'salary_missing' }])
  assert.equal(getOpportunitiesView('c1').discarded.some((item) => item.id === 'm_paid'), false)

  // And back.
  await answerProfile('c1', parseProfilePayload(proposeSalaryRequired('c1', false)![0].payload)!, reply)
  assert.equal(said.at(-1), w.salaryRequiredOff)
  assert.deepEqual(waiting(), ['o_paid', 'o_silent'])
  console.log('ok salary required')
})()
