import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { closingPlan, closingPreview, sendClosingNotices } from '../src/lib/admin/closing'
import { getDb } from '../src/lib/db/db'

// The closing notice: every account by email, the waitlist without those who
// already have an account, and a second send repeats nothing.

const fixture = path.join(os.tmpdir(), `amble-waitlist-${process.pid}.json`)
fs.writeFileSync(fixture, JSON.stringify([
  { email: 'Nelo@example.invalid', locale: 'es', audience: 'candidate', created_at: '2026-10-01T00:00:00Z' },
  { email: 'ana@example.invalid', locale: 'en', audience: 'candidate', created_at: '2026-10-02T00:00:00Z' },
  { email: 'ANA@example.invalid', locale: 'en', audience: 'company', created_at: '2026-10-03T00:00:00Z' },
]))
process.env.AMBLE_WAITLIST_FIXTURE = fixture

async function main(): Promise<void> {
const t = new Date().toISOString()
getDb().prepare("INSERT INTO candidates (id, name, email, locale, created_at) VALUES ('c1', 'Nelo', 'nelo@example.invalid', 'es', ?), ('c2', 'Bea', 'bea@example.invalid', 'en', ?)").run(t, t)

const plan = await closingPlan()
assert.deepEqual(plan.map((n) => `${n.recipient}|${n.channel}|${n.locale}`).sort(), [
  'candidate:c1|email|es',
  'candidate:c2|email|en',
  'waitlist:ana@example.invalid|email|en',
])

const preview = closingPreview() as { account: { es: { text: string } }; chat: { es: string } }
assert.match(preview.account.es.text, /31 de diciembre/)
assert.match(preview.chat.es, /\/me\/data/)
assert.doesNotMatch(preview.account.es.text, /responde a este email/i)

const first = await sendClosingNotices()
assert.equal(first.sent, 3)
assert.deepEqual(first.failed, [])
const second = await sendClosingNotices()
assert.equal(second.sent, 0)
assert.equal(second.skipped, 3)

fs.rmSync(fixture, { force: true })
console.log('closing notice: ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
