import { randomUUID } from 'node:crypto'
import { goesAgainst, releaseDue } from '../matching/release'
import { applicationState, canFillForm, cancelApplication, fillApplication, filledPicture, submitApplication } from '../apply/browser'
import { cloudBrowserConfigured } from '../apply/cloud'
import { getPreparedApplication, prepareApplication, type PreparedApplication } from '../apply/prepare'
import { issueAppLink } from '../auth/applinks'
import { letterPdf } from '../pdf/letter'
import { getDb } from '../db/db'
import { getMatch, listMatchesForKey, respondAsApplied, respondToMatch, setProgress, type MatchListing, type MatchRow } from '../db/matching'
import { candidateById, isSearchPaused, now } from '../db/repo'
import { candidateLocale } from '../i18n/candidate'
import { dictionaries } from '../i18n/dictionaries'
import type { Locale } from '../i18n/locale'
import type { Explanation } from '../matching/assess'
import { buildMatchingProfile } from '../matching/profile'
import { shownMatches } from '../matching/view'
import { officeNotAllowed } from '../matching/office'
import { roleKey } from '../matching/role-key'
import { excludedCompanyIds } from '../db/excluded-companies'
import { workplaceShown } from '../matching/workplace'
import { currentMatchKey, placeFit } from '../matching/run'
import { storedRoleQuery, type RoleQuery } from '../matching/role-query'
import { estimatesFor, payRank, shownEstimate, type ShownEstimate } from '../salary/estimate'
import { estimateRange, estimateSource } from '../salary/format'
import { logMessage } from './conversation'
import { wroteFirstRecently } from './proactive'
import { reviewForSending, type Pitch } from './review'
import { sendQuietNote } from './quiet'
import { moreImportantToday } from './arbiter'
import { tellSent } from './sent'
import { templatesEnabled } from './templates'
import { reachableCandidateIds, reachOf, type Reach } from '../channel/reach'

// Offers on WhatsApp: only what the first reading found to be their kind of
// role, and only after a second reading finds nothing that would let them
// down. No quota: what goes out is decided by fit. Only a pace, so they never
// arrive in a burst: one message a day, and only on a day amble has not
// written first already (proactive.ts), at a decent hour. The rest waits in
// the app. That message is a short list (#51): up to DIGEST_SIZE offers, a
// line each, and they pick the ones to see in full, by a number's button or
// by writing the numbers; one alone goes in full at once. Each in full comes
// with its answers; what they say is kept exactly as in the app, and a "no"
// asks why, so the Rep learns from it.

const PER_DAY = 1
const HOURS_APART = 3
const SEND_FROM_HOUR = 9
const SEND_UNTIL_HOUR = 21
// The day's list: three or four to pick from, not a page to sift.
export const DIGEST_SIZE = 4
// Second readings per person per run: each is a model call.
const REVIEWS_PER_RUN = 8
// Numbers written back pick from a list this recent.
const DIGEST_ANSWER_MS = 48 * 60 * 60 * 1000

type Listed = MatchRow & MatchListing & { estimate: ShownEstimate | null }

function madridHour(date = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', hourCycle: 'h23' }).format(date))
}

// Into their own account, signed in, at that page.
export function appUrl(candidateId: string, route: string): string {
  return issueAppLink(candidateId, route)
}

function paceAllows(candidateId: string): boolean {
  const db = getDb()
  const sentToday = db
    .prepare('SELECT COUNT(*) AS n, MAX(sent_at) AS last FROM offer_sends WHERE candidate_id = ? AND sent_at >= ?')
    .get(candidateId, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()) as { n: number; last: string | null }
  if (sentToday.n >= PER_DAY) return false
  return !sentToday.last || Date.now() - Date.parse(sentToday.last) >= HOURS_APART * 60 * 60 * 1000
}

// What the first reading found to be their kind of role, open, unanswered,
// never read a second time: nearest first (their city or country, then open
// to them, then elsewhere in Europe, then outside it); within that, offers
// that publish a salary, then those whose estimated pay reaches their floor,
// then those with nothing known, then those estimated below it; then newest.
function candidatesToSend(candidateId: string, floor: { amount: number; currency: string } | null, query: RoleQuery | null): Listed[] {
  const db = getDb()
  const considered = new Set(
    (db.prepare('SELECT match_id FROM offer_sends WHERE candidate_id = ?').all(candidateId) as unknown as { match_id: string }[]).map((row) => row.match_id),
  )
  const decided = new Set(
    (db.prepare('SELECT opportunity_id FROM opportunity_decisions WHERE candidate_id = ?').all(candidateId) as unknown as { opportunity_id: string }[]).map(
      (row) => row.opportunity_id,
    ),
  )
  // Only what has been given to them: the same few a day as on the screens.
  const released = releaseDue(candidateId)
  // A company they want nothing from: never sent, even if released before (#44).
  const excluded = excludedCompanyIds(candidateId)
  // Sent once is sent: by the offer, not by the judgment of it, which a
  // change to their profile makes anew (#45).
  const sent = new Set(
    (db.prepare('SELECT opportunity_id FROM offer_sends WHERE candidate_id = ? AND sent_at IS NOT NULL').all(candidateId) as unknown as { opportunity_id: string }[]).map(
      (row) => row.opportunity_id,
    ),
  )
  const judged = listMatchesForKey(candidateId, currentMatchKey(candidateId))
  // A role one copy of which was sent or answered: never sent again, from
  // another city or another pass (role-key.ts). Released is by the role too.
  const given = new Set(judged.filter((match) => sent.has(match.opportunity_id) || decided.has(match.opportunity_id)).map(roleKey))
  const releasedRoles = new Set(judged.filter((match) => released.has(match.opportunity_id)).map(roleKey))
  const seenRoles = new Set<string>()
  const picked: (MatchRow & MatchListing)[] = []
  for (const match of judged) {
    // One role posted in several cities is one message.
    const role = roleKey(match)
    if (seenRoles.has(role) || given.has(role)) continue
    seenRoles.add(role)
    if (match.verdict !== 'show' || match.closed_at || match.response || considered.has(match.id)) continue
    if (!releasedRoles.has(role) || excluded.has(match.company_id)) continue
    // An office where they would not go: never sent (office.ts).
    if (officeNotAllowed(match.location, workplaceShown(match.opportunity_id, match.workplace), query)) continue
    const explanation = JSON.parse(match.explanation) as Explanation
    if (explanation.roleFit.fit !== 'fits') continue
    picked.push(match)
  }
  const estimates = estimatesFor(picked.map((match) => match.opportunity_id))
  const listed = picked.map((match) => ({
    ...match,
    estimate: publishedSalary(match) ? null : shownEstimate(estimates.get(match.opportunity_id), floor),
  }))
  const rank = (match: Listed) => payRank({ salary: publishedSalary(match), estimate: match.estimate })
  const near = (match: Listed) => (query ? placeFit(match.location, query) : 1)
  // Not the company of the last one sent while there is another to send:
  // three of ElevenLabs in a row read as «always the same one» (#45).
  const last = db
    .prepare(
      'SELECT o.company_id FROM offer_sends s JOIN opportunities o ON o.id = s.opportunity_id WHERE s.candidate_id = ? AND s.sent_at IS NOT NULL ORDER BY s.sent_at DESC LIMIT 1',
    )
    .get(candidateId) as { company_id: string } | undefined
  const again = (match: Listed) => Number(match.company_id === last?.company_id)
  // Against what weighs for them: after the rest, on the list too (#51).
  const against = (match: Listed) => goesAgainst(JSON.parse(match.explanation) as Explanation)
  // Estimated below their floor, publishing none: set aside, never sent (#20).
  return listed
    .filter((match) => match.estimate?.belowFloor == null)
    .sort((a, b) => against(a) - against(b) || again(a) - again(b) || near(a) - near(b) || rank(b) - rank(a) || b.created_at.localeCompare(a.created_at))
}

function publishedSalary(match: MatchListing): string | null {
  return match.salary_raw ?? (match.salary_min ? `${match.salary_min}–${match.salary_max ?? '?'} ${match.salary_currency ?? ''}`.trim() : null)
}

// A few of the places it lists: the rest is in the app.
const PLACES_SHOWN = 3

// Exported for the script that shows what a message reads like.
export function offerText(match: Listed, pitch: Pitch | null, d: (typeof dictionaries)['es']): string {
  const w = d.whatsapp
  const explanation = JSON.parse(match.explanation) as Explanation
  // Always a line on pay: as published; otherwise the table's estimate, said
  // to be one, with its source; otherwise that it is not published.
  const published = publishedSalary(match)
  const salary = published
    ? w.salaryPublished(published)
    : match.estimate
      ? w.salaryEstimated(estimateRange(match.estimate), estimateSource(match.estimate, d.salaryEstimate))
      : w.salaryUnknown
  const places = (match.location ?? '').split(' · ').filter(Boolean)
  const shownPlaces = places.length > PLACES_SHOWN ? `${places.slice(0, PLACES_SHOWN).join(' · ')}…` : places.join(' · ')
  // How it is done as the offer says it, over the board's tag (facts.ts).
  const workplace = workplaceShown(match.opportunity_id, match.workplace)
  const where = [shownPlaces, workplace ? (w.workplace[workplace as keyof typeof w.workplace] ?? null) : null].filter(Boolean).join(' · ')
  return [
    `*${match.title}*`,
    `${match.company_name}${where ? ` · ${where}` : ''}`,
    salary,
    match.estimate?.belowFloor ? d.salaryEstimate.belowFloor(estimateRange({ min: match.estimate.belowFloor, max: match.estimate.belowFloor })) : null,
    '',
    // What the company does and what they would do (#50): said, or said
    // that the offer does not say. Not in a message written before r3.
    ...(pitch && 'company' in pitch
      ? [w.offerCompany(pitch.company ?? null), w.offerDayToDay(pitch.dayToDay ?? null), '']
      : 'companyDoes' in explanation
        ? [w.offerCompany(explanation.companyDoes ?? null), w.offerDayToDay(explanation.dayToDay ?? null), '']
        : []),
    pitch?.summary ?? explanation.summary,
    ...(pitch?.reasons ?? explanation.why.slice(0, 3).map((reason) => reason.text)).map((reason) => `• ${reason}`),
    // The offer itself, to read in full.
    match.url ? `\n${w.offerLink}: ${match.url}` : null,
  ]
    .filter((line): line is string => line !== null && line !== undefined)
    .join('\n')
}

// mark: counted as sent now; not for one picked from the day's list, which
// was counted when the list went.
async function sendOne(reach: Reach, match: Listed, pitch: Pitch | null, mark = true): Promise<void> {
  const d = dictionaries[candidateLocale(candidateById(reach.candidateId))]
  const w = d.whatsapp
  const body = offerText(match, pitch, d)
  await reach.send({
    text: body,
    // On Telegram, only the answer and sharing it with a friend: the offer's
    // link is in its text, and the rest is said in words or in the app.
    buttons:
      reach.kind === 'telegram'
        ? [
            { title: w.offerButtons.interested, payload: `of:${match.id}:interested` },
            { title: w.offerButtons.notFit, payload: `of:${match.id}:not_fit`, beside: true },
            { title: w.offerButtons.share, payload: '', share: `of:${match.id}` },
          ]
        : [
            { title: w.offerButtons.interested, payload: `of:${match.id}:interested` },
            { title: w.offerButtons.notFit, payload: `of:${match.id}:not_fit` },
            { title: w.offerButtons.more, payload: `of:${match.id}:more` },
          ],
    idempotencyKey: `of:${match.id}`,
    card: { matchId: match.id, url: match.url ?? null },
  })
  if (mark) getDb().prepare('UPDATE offer_sends SET sent_at = ? WHERE candidate_id = ? AND match_id = ?').run(now(), reach.candidateId, match.id)
  logMessage(reach.candidateId, 'out', body)
}

// The day's list (#51): each offer in three short lines, numbered, and how
// to pick. Kept under WhatsApp's 1,024 characters for a message with
// buttons: past that, the lines on why go first.
const BUTTONS_TEXT_MAX = 1000

export function digestText(items: { match: Listed; pitch: Pitch | null }[], d: (typeof dictionaries)['es']): string {
  const w = d.whatsapp
  const entry = (item: { match: Listed; pitch: Pitch | null }, index: number, withWhy: boolean) => {
    const match = item.match
    const published = publishedSalary(match)
    const pay = published ?? (match.estimate ? w.digestEstimated(estimateRange(match.estimate)) : w.digestNoSalary)
    const place = (match.location ?? '').split(' · ').filter(Boolean)[0] ?? null
    const workplace = workplaceShown(match.opportunity_id, match.workplace)
    const where = [place, workplace ? (w.workplace[workplace as keyof typeof w.workplace] ?? null) : null, pay].filter(Boolean).join(' · ')
    const why = item.pitch?.line ?? null
    return [`${index + 1}. *${match.title}* · ${match.company_name}`, `   ${where}`, withWhy && why ? `   ${why}` : null].filter(Boolean).join('\n')
  }
  const build = (withWhy: boolean) => [w.digestIntro(items.length), '', items.map((item, index) => entry(item, index, withWhy)).join('\n\n'), '', w.digestPick].join('\n')
  const full = build(true)
  return full.length <= BUTTONS_TEXT_MAX ? full : build(false)
}

function digestButtons(items: { match: Listed }[]) {
  return items.map((item, index) => ({ title: String(index + 1), payload: `of:${item.match.id}:show`, beside: index > 0 }))
}

// The offers of one day's list, in its order, as they are now: one closed
// since stays out.
function digestItems(candidateId: string, digestId: string): { match: Listed; pitch: Pitch | null }[] {
  const rows = getDb()
    .prepare('SELECT match_id, pitch FROM offer_sends WHERE candidate_id = ? AND digest_id = ? ORDER BY digest_pos')
    .all(candidateId, digestId) as unknown as { match_id: string; pitch: string | null }[]
  const shown = new Map(shownMatches(candidateId).map((match) => [match.id, match]))
  const floor = storedRoleQuery(candidateId, buildMatchingProfile(candidateId))?.salaryFloor ?? null
  const found = rows.flatMap((row) => {
    const match = shown.get(row.match_id)
    return match && !match.closed_at ? [{ row, match }] : []
  })
  const estimates = estimatesFor(found.map((item) => item.match.opportunity_id))
  return found.map(({ row, match }) => ({
    match: { ...match, estimate: publishedSalary(match) ? null : shownEstimate(estimates.get(match.opportunity_id), floor) },
    pitch: row.pitch ? (JSON.parse(row.pitch) as Pitch) : null,
  }))
}

// The list, sent: on the day, or when they tap «Cuéntame» on the template
// that asked first. False when nothing of it is left to show.
export async function sendDigest(candidateId: string, digestId: string): Promise<boolean> {
  const reach = reachOf(candidateId)
  if (!reach) return false
  const items = digestItems(candidateId, digestId)
  if (items.length === 0) return false
  const d = dictionaries[candidateLocale(candidateById(candidateId))]
  // Only one left of it: that one, in full.
  if (items.length === 1) {
    await sendOne(reach, items[0].match, items[0].pitch, false)
    return true
  }
  const body = digestText(items, d)
  await reach.send({ text: body, buttons: digestButtons(items), idempotencyKey: `od:${digestId}` })
  logMessage(candidateId, 'out', body)
  return true
}

// Numbers they write back to the day's list («2», «1 y 3», «todas»): the
// offers they picked, each in full, and how many could be shown (an offer
// closed since cannot). Null when the message is not that
// (words beyond numbers, a number not on the list, no list lately), so it
// goes to the agent as any message does.
const PICK_WORDS = new Set(['y', 'e', 'and', 'la', 'las', 'el', 'los', 'ver', 'quiero', 'see', 'show', 'me', 'the'])
const ALL_WORDS = new Set(['todas', 'todos', 'all'])

export async function pickFromDigest(candidateId: string, text: string): Promise<number | null> {
  const tokens = text.toLowerCase().split(/[\s,&+.;:!]+/).filter(Boolean)
  if (tokens.length === 0 || tokens.length > 12) return null
  if (!tokens.every((token) => /^\d$/.test(token) || PICK_WORDS.has(token) || ALL_WORDS.has(token))) return null
  const all = tokens.some((token) => ALL_WORDS.has(token))
  const numbers = [...new Set(tokens.filter((token) => /^\d$/.test(token)).map(Number))]
  if (!all && numbers.length === 0) return null
  const latest = getDb()
    .prepare(
      'SELECT digest_id, MAX(sent_at) AS sent_at FROM offer_sends WHERE candidate_id = ? AND digest_id IS NOT NULL AND sent_at IS NOT NULL GROUP BY digest_id ORDER BY sent_at DESC LIMIT 1',
    )
    .get(candidateId) as { digest_id: string; sent_at: string } | undefined
  if (!latest || Date.now() - Date.parse(latest.sent_at) > DIGEST_ANSWER_MS) return null
  const listed = (
    getDb().prepare('SELECT match_id FROM offer_sends WHERE candidate_id = ? AND digest_id = ? ORDER BY digest_pos').all(candidateId, latest.digest_id) as unknown as {
      match_id: string
    }[]
  ).map((row) => row.match_id)
  // A number that is not on the list is an answer to something else.
  if (numbers.some((number) => number < 1 || number > listed.length)) return null
  const picked = all ? listed : numbers.map((number) => listed[number - 1])
  let shown = 0
  for (const matchId of picked) if (await showTeasedOffer(candidateId, matchId, false, false)) shown++
  return shown
}

// "Cuéntame" on the offer's template: the offer itself, as reviewed when
// the template went out; or one they asked the agent to see (by its offer).
// False when it is no longer there to show.
export async function showTeasedOffer(candidateId: string, matchId: string, byOpportunity = false, mark = true): Promise<boolean> {
  const reach = reachOf(candidateId)
  if (!reach) return false
  // Where the screen looks: an offer judged with an earlier profile is still
  // theirs to answer until it is read again.
  const match = shownMatches(candidateId).find((row) => (byOpportunity ? row.opportunity_id : row.id) === matchId)
  if (!match || match.closed_at) return false
  const sent = getDb().prepare('SELECT pitch FROM offer_sends WHERE candidate_id = ? AND match_id = ?').get(candidateId, matchId) as { pitch: string | null } | undefined
  const floor = storedRoleQuery(candidateId, buildMatchingProfile(candidateId))?.salaryFloor ?? null
  const estimate = publishedSalary(match) ? null : shownEstimate(estimatesFor([match.opportunity_id]).get(match.opportunity_id), floor)
  await sendOne(reach, { ...match, estimate }, sent?.pitch ? (JSON.parse(sent.pitch) as Pitch) : null, mark)
  return true
}

export interface OfferStats {
  sent: number
  held: number
  skipped: { candidateId: string; reason: string }[]
}

// For everyone with WhatsApp linked, or for one person: the next offer that
// passes the second reading, if the pace allows one now.
export async function sendDueOffers(onlyCandidateId?: string): Promise<OfferStats> {
  const stats: OfferStats = { sent: 0, held: 0, skipped: [] }
  const hour = madridHour()
  if (hour < SEND_FROM_HOUR || hour >= SEND_UNTIL_HOUR) return stats
  const ids = onlyCandidateId
    ? [onlyCandidateId]
    : reachableCandidateIds()
  for (const candidateId of ids) {
    const reach = reachOf(candidateId)
    // Paused: nothing goes out until they resume it.
    if (!reach || isSearchPaused(candidateId) || !paceAllows(candidateId) || wroteFirstRecently(candidateId)) continue
    // Something that matters more goes today, at 11:00; the offers tomorrow (arbiter.ts).
    const first = moreImportantToday(candidateId)
    if (first) {
      stats.skipped.push({ candidateId, reason: `${first} first today` })
      continue
    }
    // Outside the 24 hours an offer goes as the approved template that asks
    // first; the shared test number has none.
    const open = reach.open
    if (!open && (!templatesEnabled() || reach.sandbox)) {
      stats.skipped.push({ candidateId, reason: 'window closed: an offer needs a template' })
      continue
    }
    const profile = buildMatchingProfile(candidateId)
    const query = storedRoleQuery(candidateId, profile)
    const floor = query?.salaryFloor ?? null
    let reviews = 0
    // What passes the second reading, up to the day's list.
    const passed: { match: Listed; pitch: Pitch | null }[] = []
    for (const match of candidatesToSend(candidateId, floor, query)) {
      if (reviews >= REVIEWS_PER_RUN || passed.length >= DIGEST_SIZE) break
      reviews++
      try {
        const review = await reviewForSending({ candidateId, match, profile })
        getDb()
          .prepare(
            'INSERT OR REPLACE INTO offer_sends (candidate_id, match_id, opportunity_id, reviewed_at, decision, reason, model_run_id, pitch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            candidateId,
            match.id,
            match.opportunity_id,
            now(),
            review.send ? 'send' : 'hold',
            review.reason,
            review.modelRunId,
            review.pitch ? JSON.stringify(review.pitch) : null,
          )
        if (!review.send) {
          stats.held++
          continue
        }
        passed.push({ match, pitch: review.pitch })
      } catch (error) {
        stats.skipped.push({ candidateId, reason: error instanceof Error ? error.message : String(error) })
        break
      }
    }
    if (passed.length === 0) {
      // Nothing for them again today: after days of that, say why (#51).
      await sendQuietNote(candidateId).catch((error: unknown) => stats.skipped.push({ candidateId, reason: `quiet note: ${error instanceof Error ? error.message : String(error)}` }))
      continue
    }
    try {
      if (passed.length === 1) {
        const { match, pitch } = passed[0]
        if (open) await sendOne(reach, match, pitch)
        else {
          await reach.template('offer', [], [`tpl:of:${match.id}`, null], `tpl-of:${match.id}`)
          // Counted for the pace now; the whole offer follows their tap.
          getDb().prepare('UPDATE offer_sends SET sent_at = ? WHERE candidate_id = ? AND match_id = ?').run(now(), candidateId, match.id)
        }
      } else {
        // The day's list: counted for the pace, and each listed as sent, now.
        const digestId = randomUUID()
        const mark = getDb().prepare('UPDATE offer_sends SET sent_at = ?, digest_id = ?, digest_pos = ? WHERE candidate_id = ? AND match_id = ?')
        passed.forEach((item, index) => mark.run(now(), digestId, index + 1, candidateId, item.match.id))
        if (open) await sendDigest(candidateId, digestId)
        // Outside the 24 hours, the template that asks first; the list follows their tap.
        else await reach.template('offer', [], [`tpl:od:${digestId}`, null], `tpl-od:${digestId}`)
      }
      stats.sent += passed.length
    } catch (error) {
      stats.skipped.push({ candidateId, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return stats
}

// ── What they answer ──────────────────────────────────────────────────────

export type OfferTap =
  | { kind: 'offer'; matchId: string; answer: 'interested' | 'not_fit' | 'more' | 'later' | 'applied' | 'show' }
  | { kind: 'apply'; matchId: string; answer: 'yes' | 'no' }
  // Fill the prepared application in the company's own form, in the cloud.
  | { kind: 'fill'; matchId: string; answer: 'yes' | 'no' }
  // On the picture of the filled form.
  | { kind: 'send'; matchId: string; answer: 'yes' | 'look' | 'no' }

export function parseOfferPayload(value: string | null): OfferTap | null {
  const offer = value?.match(/^of:([\w-]+):(interested|not_fit|more|later|applied|show)$/)
  if (offer) return { kind: 'offer', matchId: offer[1], answer: offer[2] as 'interested' | 'not_fit' | 'more' | 'later' | 'applied' | 'show' }
  const apply = value?.match(/^ap:([\w-]+):(yes|no)$/)
  if (apply) return { kind: 'apply', matchId: apply[1], answer: apply[2] as 'yes' | 'no' }
  const fill = value?.match(/^af:([\w-]+):(yes|no)$/)
  if (fill) return { kind: 'fill', matchId: fill[1], answer: fill[2] as 'yes' | 'no' }
  const send = value?.match(/^as:([\w-]+):(yes|look|no)$/)
  if (send) return { kind: 'send', matchId: send[1], answer: send[2] as 'yes' | 'look' | 'no' }
  return null
}

export type Awaiting =
  | { kind: 'offer_reason'; matchId: string; until: string }
  // A change to what it listens for, proposed by the agent, waiting for a yes
  // on its own buttons (the id), and the rule of theirs it would replace.
  | { kind: 'preference'; id?: string; preference: ProposedPreference; until: string }
  // Pausing the search, or resuming it, proposed by the agent on their word
  // and waiting for a yes on its own buttons.
  | { kind: 'pause'; id: string; pause: boolean; until: string; checkIn?: string | null }
  // Leaving amble, proposed by the agent on their word (unsubscribe.ts).
  | { kind: 'unsubscribe'; id: string; until: string }
  // A change to their map or their account (profile.ts), on their word and
  // waiting for a yes on its own buttons.
  | { kind: 'profile'; id: string; change: ProfileChange; until: string }

export type ProfileChange =
  | { type: 'name'; name: string }
  | { type: 'language'; locale: Locale }
  | { type: 'salary_required'; on: boolean }
  // What their correction makes untrue, and their words.
  | { type: 'retract'; items: { evidenceId: string; reason: string }[]; words: string }

export interface ProposedPreference {
  kind: 'hard_filter' | 'compensation' | 'strong'
  label: string
  statement: string
  replaces: string | null
  // Whether it rules offers out or only weighs is theirs to say: two buttons.
  either?: boolean
}

// Kept on whichever channel they are connected by (WhatsApp, Telegram).
export function awaitingOf(candidateId: string): Awaiting | null {
  const row = getDb()
    .prepare(
      `SELECT COALESCE((SELECT awaiting FROM whatsapp_links WHERE candidate_id = ?), (SELECT awaiting FROM telegram_links WHERE candidate_id = ?)) AS awaiting`,
    )
    .get(candidateId, candidateId) as { awaiting: string | null } | undefined
  if (!row?.awaiting) return null
  const awaiting = JSON.parse(row.awaiting) as Awaiting
  return Date.parse(awaiting.until) > Date.now() ? awaiting : null
}

export function setAwaiting(candidateId: string, awaiting: Awaiting | null): void {
  const value = awaiting ? JSON.stringify(awaiting) : null
  getDb().prepare('UPDATE whatsapp_links SET awaiting = ? WHERE candidate_id = ?').run(value, candidateId)
  getDb().prepare('UPDATE telegram_links SET awaiting = ? WHERE candidate_id = ?').run(value, candidateId)
}

function answered(candidateId: string, matchId: string, answer: string): void {
  getDb().prepare('UPDATE offer_sends SET answer = ?, answered_at = ? WHERE candidate_id = ? AND match_id = ?').run(answer, now(), candidateId, matchId)
}

type Reply = (text: string, buttons?: { title: string; payload: string }[]) => Promise<unknown>

// On Telegram, a prepared application's letter as a PDF to attach, when a
// letter is asked for or would help: a file is what a form takes.
async function sendLetter(candidateId: string, opportunityId: string, prepared: PreparedApplication): Promise<void> {
  if (!prepared.message || prepared.advice.coverLetter === 'skip') return
  const reach = reachOf(candidateId)
  if (!reach?.sendDocument) return
  const candidate = candidateById(candidateId)
  const w = dictionaries[candidateLocale(candidate)].whatsapp
  const company =
    (getDb().prepare('SELECT c.name AS company FROM opportunities o JOIN companies c ON c.id = o.company_id WHERE o.id = ?').get(opportunityId) as
      | { company: string }
      | undefined)?.company ?? ''
  const filename = `${w.letterFile}${company ? ` - ${company}` : ''}.pdf`.replace(/[\\/:*?"<>|]/g, '')
  await reach.sendDocument({ file: letterPdf({ title: candidate?.name ?? null, text: prepared.message }), filename, mimeType: 'application/pdf', caption: w.letterCaption(company) })
  logMessage(candidateId, 'out', `[${filename}]`)
}

export async function handleOfferTap(candidateId: string, tap: OfferTap, reply: Reply): Promise<void> {
  const w = dictionaries[candidateLocale(candidateById(candidateId))].whatsapp
  const match = getMatch(tap.matchId)
  // A button from an offer amble no longer has: said, not left unanswered.
  if (!match || match.candidate_id !== candidateId) {
    await reply(w.tapExpired)
    return
  }
  const explanation = JSON.parse(match.explanation) as Explanation

  // A number on the day's list (#51): that offer, in full.
  if (tap.kind === 'offer' && tap.answer === 'show') {
    if (!(await showTeasedOffer(candidateId, match.id, false, false))) await reply(w.tapExpired)
    return
  }

  if (tap.kind === 'offer' && tap.answer === 'interested') {
    respondToMatch(match.id, candidateId, 'interested', null)
    answered(candidateId, match.id, 'interested')
    await reply(w.offerInterested, [
      { title: w.applyButtons.yes, payload: `ap:${match.id}:yes` },
      { title: w.applyButtons.no, payload: `ap:${match.id}:no` },
    ])
    return
  }
  // Kept for another moment: neither a yes nor a no, nothing learned (#25, #32).
  if (tap.kind === 'offer' && tap.answer === 'later') {
    respondToMatch(match.id, candidateId, 'later', null)
    answered(candidateId, match.id, 'later')
    await reply(w.offerLater)
    return
  }
  // Sent already, on their own: wanted and sent at once.
  if (tap.kind === 'offer' && tap.answer === 'applied') {
    respondAsApplied(match.id, candidateId)
    answered(candidateId, match.id, 'applied')
    await reply(w.offerApplied)
    return
  }
  if (tap.kind === 'offer' && tap.answer === 'not_fit') {
    respondToMatch(match.id, candidateId, 'not_for_me', null)
    answered(candidateId, match.id, 'not_fit')
    setAwaiting(candidateId, { kind: 'offer_reason', matchId: match.id, until: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString() })
    await reply(w.offerNotFit)
    return
  }
  if (tap.kind === 'offer' && tap.answer === 'more') {
    // What could make it a no, as the second reading told it to them.
    const stored = getDb().prepare('SELECT pitch FROM offer_sends WHERE candidate_id = ? AND match_id = ?').get(candidateId, match.id) as
      | { pitch: string | null }
      | undefined
    const pitch = stored?.pitch ? (JSON.parse(stored.pitch) as Pitch) : null
    const caveat = pitch ? pitch.caveat : (explanation.considerAlso?.text ?? null)
    const lines = [
      caveat ? `*${w.considerAlso}*\n${caveat}` : null,
      explanation.unknowns.length > 0 ? `\n*${w.unknowns}*\n${explanation.unknowns.slice(0, 3).map((unknown) => `• ${unknown}`).join('\n')}` : null,
      `\n${w.inApp}: ${appUrl(candidateId, '/opportunities?tab=new')}`,
    ].filter(Boolean)
    await reply(lines.join('\n'), [
      { title: w.offerButtons.interested, payload: `of:${match.id}:interested` },
      { title: w.offerButtons.notFit, payload: `of:${match.id}:not_fit` },
    ])
    return
  }
  if (tap.kind === 'apply' && tap.answer === 'no') {
    await reply(w.applyLater(appUrl(candidateId, '/opportunities?tab=wanted')))
    return
  }
  // Sent already (an older button pressed later): nothing to prepare.
  const applied = (
    getDb().prepare('SELECT progress FROM opportunity_decisions WHERE candidate_id = ? AND opportunity_id = ?').get(candidateId, match.opportunity_id) as
      | { progress: string | null }
      | undefined
  )?.progress === 'applied'
  if (tap.kind === 'apply' && tap.answer === 'yes' && applied) {
    await reply(w.alreadyApplied)
    return
  }
  if (tap.kind === 'apply' && tap.answer === 'yes') {
    await reply(w.applyWorking)
    try {
      const prepared = await prepareApplication(candidateId, match.opportunity_id)
      // How to send it, in a line of its own (the reasoning is in the app),
      // and what to lead with.
      const emphasise = prepared.advice.emphasise.slice(0, 3).map((point) => `• ${point}`)
      const summary = [
        `${w.applyReady} ${w.applyChannel[prepared.advice.channel] ?? ''}`.trim(),
        ...(emphasise.length > 0 ? ['', w.applyLead, ...emphasise] : []),
        '',
      ]
      // With a browser in the cloud, amble can fill the company's own form.
      if (cloudBrowserConfigured() && canFillForm(match.opportunity_id)) {
        await reply([...summary, w.fillOffer].join('\n'), [
          { title: w.fillButtons.yes, payload: `af:${match.id}:yes` },
          { title: w.fillButtons.no, payload: `af:${match.id}:no` },
        ])
      } else {
        await reply([...summary, w.applyFinish(appUrl(candidateId, '/opportunities?tab=wanted'))].join('\n'))
      }
      await sendLetter(candidateId, match.opportunity_id, prepared).catch((error: unknown) =>
        console.error('[telegram] letter not sent:', error instanceof Error ? error.message : error),
      )
    } catch {
      await reply(w.applyFailed(appUrl(candidateId, '/opportunities?tab=wanted')))
    }
    return
  }
  if (tap.kind === 'fill' && tap.answer === 'no') {
    await reply(w.applyLater(appUrl(candidateId, '/opportunities?tab=wanted')))
    return
  }
  if (tap.kind === 'fill' && tap.answer === 'yes') {
    const wanted = appUrl(candidateId, '/opportunities?tab=wanted')
    if (applied) {
      await reply(w.alreadyApplied)
      return
    }
    // Nothing prepared yet: that comes first.
    if (!getPreparedApplication(candidateId, match.opportunity_id)) {
      await reply(w.fillNeedsPrepare, [
        { title: w.applyButtons.yes, payload: `ap:${match.id}:yes` },
        { title: w.applyButtons.no, payload: `ap:${match.id}:no` },
      ])
      return
    }
    // Filled from WhatsApp only in a browser in the cloud, never on the server.
    if (!cloudBrowserConfigured()) {
      await reply(w.fillUnavailable(wanted))
      return
    }
    await reply(w.fillWorking)
    try {
      const result = await fillApplication(candidateId, match.opportunity_id, 'whatsapp')
      if (result.status === 'missing') {
        await reply(w.fillMissing(result.missing.slice(0, 5), wanted))
        return
      }
      if (result.status !== 'filled' || !result.live) {
        await reply(w.fillFailed(appUrl(candidateId, '/opportunities?tab=wanted')))
        return
      }
      const live = appUrl(candidateId, `/apply/live?o=${encodeURIComponent(match.opportunity_id)}`)
      // Everything filled: a picture of how it looks, and it goes on their
      // yes. A "not a robot" check, if the form asks for one when sending, is
      // theirs then, in the live view. Anything left: theirs to finish there.
      const picture = result.left.length === 0 ? filledPicture(candidateId, match.opportunity_id) : null
      const reach = reachOf(candidateId)
      if (picture && reach) {
        await reach.sendPicture({
          image: picture,
          filename: 'formulario.jpg',
          text: w.fillReady,
          buttons: [
            { title: w.sendButtons.yes, payload: `as:${match.id}:yes` },
            { title: w.sendButtons.look, payload: `as:${match.id}:look` },
            { title: w.sendButtons.no, payload: `as:${match.id}:no` },
          ],
          idempotencyKey: `fillready:${match.id}:${new Date().toISOString().slice(0, 16)}`,
        })
        logMessage(candidateId, 'out', w.fillReady)
        return
      }
      await reply([w.fillDone(result.filled.length, result.left, live), result.captcha ? w.fillCaptcha : null].filter(Boolean).join('\n\n'))
    } catch (error) {
      console.error('[amble] form not filled:', match.opportunity_id, error instanceof Error ? error.message : error)
      await reply(w.fillFailed(appUrl(candidateId, '/opportunities?tab=wanted')))
    }
    return
  }
  // On the picture of the filled form: send it, look at it, or leave it.
  if (tap.kind === 'send') {
    const wanted = appUrl(candidateId, '/opportunities?tab=wanted')
    const live = appUrl(candidateId, `/apply/live?o=${encodeURIComponent(match.opportunity_id)}`)
    if (applied) {
      await reply(w.alreadyApplied)
      return
    }
    const refill = [
      { title: w.fillButtons.yes, payload: `af:${match.id}:yes` },
      { title: w.fillButtons.no, payload: `af:${match.id}:no` },
    ]
    if (tap.answer === 'no') {
      await cancelApplication(candidateId, match.opportunity_id)
      await reply(w.sendCancelled(wanted))
      return
    }
    // The form closed meanwhile (left too long, or the server restarted).
    if (applicationState(candidateId, match.opportunity_id) !== 'open') {
      await reply(w.sendExpired, refill)
      return
    }
    if (tap.answer === 'look') {
      await reply(w.sendLook(live))
      return
    }
    // Their tap on "Send it", under the picture of what goes: the yes it needs.
    await reply(w.sendWorking)
    const result = await submitApplication(candidateId, match.opportunity_id)
    if (result.status === 'sent') {
      setProgress(candidateId, [match.opportunity_id], 'applied')
      await tellSent(candidateId, match.opportunity_id)
      return
    }
    if (result.status === 'expired') {
      await reply(w.sendExpired, refill)
      return
    }
    await reply(w.sendBlocked[result.reason](live))
  }
}

// The offer they just said does not fit, while amble waits to hear why.
export function awaitedReason(candidateId: string): { matchId: string; company: string; title: string } | null {
  const awaiting = awaitingOf(candidateId)
  if (awaiting?.kind !== 'offer_reason') return null
  const row = getDb()
    .prepare('SELECT o.title, c.name AS company FROM opportunity_matches m JOIN opportunities o ON o.id = m.opportunity_id JOIN companies c ON c.id = o.company_id WHERE m.id = ?')
    .get(awaiting.matchId) as { title: string; company: string } | undefined
  return row ? { matchId: awaiting.matchId, company: row.company, title: row.title } : null
}

// Their words after a "doesn't fit", when they say why (the agent tells
// that from a question or anything else): kept on their answer. Either way
// it is no longer awaited: a later message is not taken for the reason.
export function settleAwaitedReason(candidateId: string, matchId: string, reason: string | null): void {
  if (reason) respondToMatch(matchId, candidateId, 'not_for_me', reason.slice(0, 1000))
  const awaiting = awaitingOf(candidateId)
  if (awaiting?.kind === 'offer_reason' && awaiting.matchId === matchId) setAwaiting(candidateId, null)
}
