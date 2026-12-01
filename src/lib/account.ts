import fs from 'node:fs'
import path from 'node:path'
import { closeApplicationsOf } from './apply/browser'
import { sendEmail } from './auth/email'
import { reachOf } from './channel/reach'
import { DATA_DIRECTORY, getDb } from './db/db'
import { getCandidate } from './db/repo'
import { candidateLocale } from './i18n/candidate'
import { dictionaries } from './i18n/dictionaries'

// A person's data, all of it, for the rights the privacy policy promises
// (GDPR arts. 15, 17 and 20): a copy they can take, and an account that goes
// away completely. Every table with a candidate_id column is theirs; reading
// the schema instead of listing tables means a new table is never forgotten.
// Their files live on the volume by source, in their own folder, and beside
// each application. The daily copies of the database keep them for the
// days the policy says (backup.ts keeps seven), then they are gone too.

// Stored secrets and hashes are no one's data to take away.
const SECRET_COLUMNS = new Set(['token', 'token_hash', 'code_hash', 'link_hash'])

function candidateTables(): string[] {
  const db = getDb()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as unknown as { name: string }[]
  // Names go into SQL as identifiers: only plain ones are taken.
  return tables
    .map((table) => table.name)
    .filter((name) => /^[a-z_][a-z0-9_]*$/.test(name))
    .filter((name) => (db.prepare(`PRAGMA table_info(${name})`).all() as unknown as { name: string }[]).some((column) => column.name === 'candidate_id'))
}

function withoutSecrets(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !SECRET_COLUMNS.has(key))))
}

function interviewIds(candidateId: string): string[] {
  const rows = getDb().prepare('SELECT id FROM interviews WHERE candidate_id = ?').all(candidateId) as unknown as { id: string }[]
  return rows.map((row) => row.id)
}

function sourceIds(candidateId: string): string[] {
  const rows = getDb().prepare('SELECT id FROM sources WHERE candidate_id = ?').all(candidateId) as unknown as { id: string }[]
  return rows.map((row) => row.id)
}

const placeholders = (values: unknown[]) => values.map(() => '?').join(', ')

export function exportAccount(candidateId: string): Record<string, unknown> {
  const db = getDb()
  const candidate = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId) as Record<string, unknown> | undefined
  const data: Record<string, unknown> = { exportedAt: new Date().toISOString(), candidate }
  for (const table of candidateTables()) {
    data[table] = withoutSecrets(db.prepare(`SELECT * FROM ${table} WHERE candidate_id = ?`).all(candidateId) as unknown as Record<string, unknown>[])
  }
  const interviews = interviewIds(candidateId)
  data.interview_turns =
    interviews.length > 0 ? db.prepare(`SELECT * FROM interview_turns WHERE interview_id IN (${placeholders(interviews)})`).all(...interviews) : []
  data.invitations = withoutSecrets(
    db.prepare('SELECT * FROM invitations WHERE inviter_id = ? OR accepted_by = ?').all(candidateId, candidateId) as unknown as Record<string, unknown>[],
  )
  // The text read from each thing they shared, as amble read it.
  data.sourceTexts = Object.fromEntries(
    sourceIds(candidateId).flatMap((id) => {
      const file = path.join(DATA_DIRECTORY, 'uploads', `${id}.txt`)
      return fs.existsSync(file) ? [[id, fs.readFileSync(file, 'utf8')]] : []
    }),
  )
  return data
}

// Offers only they brought (a link or a text they pasted on WhatsApp, which
// may carry a recruiter's message to them): no board has them and no one
// else was judged on them.
function offersOnlyTheyShared(candidateId: string): string[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT m.opportunity_id AS id FROM opportunity_matches m
       WHERE m.candidate_id = ?
         AND EXISTS (SELECT 1 FROM opportunity_sources s WHERE s.opportunity_id = m.opportunity_id AND s.source = 'shared')
         AND NOT EXISTS (SELECT 1 FROM opportunity_sources s WHERE s.opportunity_id = m.opportunity_id AND s.source != 'shared')
         AND NOT EXISTS (SELECT 1 FROM opportunity_matches o WHERE o.opportunity_id = m.opportunity_id AND o.candidate_id != m.candidate_id)
         AND NOT EXISTS (SELECT 1 FROM opportunity_decisions d WHERE d.opportunity_id = m.opportunity_id AND d.candidate_id != m.candidate_id)`,
    )
    .all(candidateId) as unknown as { id: string }[]
  return rows.map((row) => row.id)
}

export function deleteAccount(candidateId: string): void {
  const db = getDb()
  const email = (db.prepare('SELECT email FROM candidates WHERE id = ?').get(candidateId) as { email: string | null } | undefined)?.email ?? null
  const sources = sourceIds(candidateId)
  const interviews = interviewIds(candidateId)
  const shared = offersOnlyTheyShared(candidateId)

  // One transaction, with foreign keys checked only at the end: the tables
  // refer to one another, and all of them go.
  db.exec('PRAGMA defer_foreign_keys = ON')
  db.exec('BEGIN IMMEDIATE')
  try {
    if (interviews.length > 0) db.prepare(`DELETE FROM interview_turns WHERE interview_id IN (${placeholders(interviews)})`).run(...interviews)
    // Invitations they sent and nobody used go; the accounts of those who
    // joined with one stay, no longer linked to them.
    db.prepare('DELETE FROM invitations WHERE inviter_id = ? AND accepted_by IS NULL').run(candidateId)
    db.prepare('UPDATE invitations SET inviter_id = NULL WHERE inviter_id = ?').run(candidateId)
    db.prepare('UPDATE invitations SET accepted_by = NULL WHERE accepted_by = ?').run(candidateId)
    if (email) db.prepare('DELETE FROM login_codes WHERE email = ?').run(email)
    // Let in from the site's waitlist: the address it was let in by, and the
    // invitation it came with, go too (the site keeps its own list, read only here).
    if (email) {
      const normalized = email.trim().toLowerCase()
      const invite = db.prepare('SELECT invitation_id FROM waitlist_invites WHERE email = ?').get(normalized) as { invitation_id: string } | undefined
      db.prepare('DELETE FROM waitlist_invites WHERE email = ?').run(normalized)
      if (invite) db.prepare('DELETE FROM invitations WHERE id = ? AND inviter_id IS NULL').run(invite.invitation_id)
    }
    // The account first: what is append-only while it exists can then go.
    db.prepare('DELETE FROM candidates WHERE id = ?').run(candidateId)
    for (const table of candidateTables()) db.prepare(`DELETE FROM ${table} WHERE candidate_id = ?`).run(candidateId)
    // What they shared goes once nothing of theirs points at it.
    if (shared.length > 0) {
      db.prepare(`DELETE FROM opportunity_sources WHERE opportunity_id IN (${placeholders(shared)})`).run(...shared)
      db.prepare(`DELETE FROM opportunities WHERE id IN (${placeholders(shared)})`).run(...shared)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  // Their files, once the rows that point at them are gone.
  const uploads = path.join(DATA_DIRECTORY, 'uploads')
  for (const id of sources) {
    for (const file of fs.existsSync(uploads) ? fs.readdirSync(uploads) : []) {
      if (file.startsWith(`${id}.`)) fs.rmSync(path.join(uploads, file), { force: true })
    }
  }
  for (const folder of ['files', 'applications']) fs.rmSync(path.join(DATA_DIRECTORY, folder, candidateId), { recursive: true, force: true })
}

// Leaving amble ("darse de baja"), from the app, from the chat or by the
// owner when someone asks: the account goes as deleteAccount takes it, and
// then they are told it is done, on the chat they use and by email, so the
// last thing amble writes is that it will not write again. Where to write is
// read before the account goes, since it goes with it. A goodbye that fails
// does not bring the account back.
export async function closeAccount(candidateId: string): Promise<{ chat: boolean; email: boolean }> {
  const candidate = getCandidate(candidateId)
  if (!candidate) return { chat: false, email: false }
  const t = dictionaries[candidateLocale(candidate)].data
  const reach = reachOf(candidateId)
  const email = candidate.email
  // A form of theirs still open in a browser (in the cloud, with their answers) closes first.
  await closeApplicationsOf(candidateId)
  deleteAccount(candidateId)

  const sent = { chat: false, email: false }
  // Past WhatsApp's 24 hours, as a utility message; the shared test number has none.
  if (reach && (reach.open || !reach.sandbox)) {
    try {
      await reach.send({ text: t.goodbyeChat, utility: !reach.open, idempotencyKey: `goodbye:${candidateId}` })
      sent.chat = true
    } catch (error) {
      console.error('[amble] goodbye on the chat failed:', error instanceof Error ? error.message : error)
    }
  }
  if (email) {
    try {
      await sendEmail({ to: email, subject: t.goodbyeEmailSubject, text: t.goodbyeEmail(candidate.name), idempotencyKey: `goodbye:${candidateId}` })
      sent.email = true
    } catch (error) {
      console.error('[amble] goodbye email failed:', error instanceof Error ? error.message : error)
    }
  }
  return sent
}
