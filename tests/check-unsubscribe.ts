import assert from 'node:assert/strict'
import { getDb } from '../src/lib/db/db'
import { dictionaries } from '../src/lib/i18n/dictionaries'
import { agentSchema } from '../src/lib/whatsapp/agent'
import { answerUnsubscribe, parseUnsubscribePayload, proposeUnsubscribe } from '../src/lib/whatsapp/unsubscribe'

// Leaving amble from the chat: the agent's action is read, only a yes on its
// own buttons takes them out, a stale or foreign tap does nothing, and the
// owner's account stays.

assert.deepEqual(parseUnsubscribePayload('del:abc123:yes'), { id: 'abc123', answer: 'yes' })
assert.equal(parseUnsubscribePayload('ps:abc123:yes'), null)
const parsed = agentSchema.parse({ intent: 'amble', reply: '¿Te doy de baja?', action: { type: 'delete_account' } })
assert.deepEqual(parsed.action, { type: 'delete_account' })

const db = getDb()
const t = new Date().toISOString()
db.prepare("INSERT INTO candidates (id, name, email, locale, created_at) VALUES ('c1', 'Nelo', 'nelo@example.invalid', 'es', ?), ('c2', 'Bea', 'bea@example.invalid', 'es', ?)").run(t, t)
db.prepare("UPDATE candidates SET role = 'owner' WHERE id = 'c2'").run()
db.prepare("INSERT INTO invitations (id, token, created_at, accepted_at) VALUES ('inv_w', 'tok_w', ?, ?)").run(t, t)
db.prepare("INSERT INTO waitlist_invites (email, invitation_id, locale, created_at) VALUES ('nelo@example.invalid', 'inv_w', 'es', ?)").run(t)
db.prepare("INSERT INTO whatsapp_links (candidate_id, phone, conversation_id, linked_at, last_inbound_at) VALUES ('c1', '+34600000001', 'conv1', ?, ?)").run(t, t)
const w = dictionaries.es.whatsapp
const said: string[] = []
const reply = async (text: string) => void said.push(text)
const exists = (id: string) => db.prepare('SELECT 1 FROM candidates WHERE id = ?').get(id) !== undefined

void (async () => {
  assert.equal(proposeUnsubscribe('c2'), undefined, 'the owner is never taken out')
  const buttons = proposeUnsubscribe('c1')
  assert.ok(buttons && buttons.length === 2)
  const yes = parseUnsubscribePayload(buttons[0].payload)!
  const no = parseUnsubscribePayload(buttons[1].payload)!

  // A «no»: they stay, and the buttons are spent.
  await answerUnsubscribe('c1', no, reply)
  assert.equal(said.at(-1), w.unsubscribeKept)
  assert.ok(exists('c1'))
  await answerUnsubscribe('c1', yes, reply)
  assert.equal(said.at(-1), w.unsubscribeExpired)
  assert.ok(exists('c1'))

  // A «yes» on fresh buttons: the account is gone, and nothing more is
  // answered through the chat's reply (closeAccount says goodbye).
  const again = parseUnsubscribePayload(proposeUnsubscribe('c1')![0].payload)!
  const before = said.length
  await answerUnsubscribe('c1', again, reply)
  assert.equal(exists('c1'), false)
  assert.equal(db.prepare("SELECT 1 FROM whatsapp_links WHERE candidate_id = 'c1'").get(), undefined)
  assert.equal(said.length, before)
  assert.equal(db.prepare("SELECT 1 FROM waitlist_invites WHERE email = 'nelo@example.invalid'").get(), undefined)
  assert.equal(db.prepare("SELECT 1 FROM invitations WHERE id = 'inv_w'").get(), undefined)
  assert.ok(exists('c2'))
  console.log('ok unsubscribe')
})()
