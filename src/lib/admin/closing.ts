import { reachOf } from '../channel/reach'
import { getDb } from '../db/db'
import { getCandidate } from '../db/repo'
import { emailAssetBase, renderLetterHtml, renderLetterText, type Letter } from '../email/templates'
import { candidateLocale } from '../i18n/candidate'
import type { Locale } from '../i18n/locale'
import { listWaitlist } from './waitlist'

// amble closes on 31 December 2026: the owner has no time left to finish it.
// One notice, once, to everyone amble can reach: by email to every account
// and to the site's waitlist, and on the chat (WhatsApp or Telegram) to those
// who connected one. Each one sent is written down (closing_notices), so the
// owner can send again after a failure and only what failed goes out.

// When the server sends it on its own (src/lib/schedule.ts): the morning
// after the owner approved it, before the 08:00 pass has offers to send.
export const CLOSING_SEND_AT = '2026-12-11T08:00:00+01:00'

export const CLOSING_DATE: Record<Locale, string> = { es: '31 de diciembre', en: '31 December' }

const FROM = process.env.AMBLE_EMAIL_FROM ?? 'amble <hola@amble.fyi>'

function dataLink(): string {
  return `${emailAssetBase()}/me/data`
}

function accountLetter(locale: Locale, name: string | null): Letter & { subject: string } {
  const link = dataLink()
  if (locale === 'es') {
    return {
      lang: 'es',
      subject: `amble cierra el ${CLOSING_DATE.es}`,
      preheader: 'Hasta entonces sigue funcionando. Tus datos, antes de esa fecha.',
      intro: [
        `Hola${name ? `, ${name}` : ''}:`,
        `No tengo el tiempo que amble necesita para terminarlo bien, así que voy a cerrarlo el ${CLOSING_DATE.es}.`,
        'Hasta ese día sigue funcionando igual: buscando ofertas y avisándote si encuentra algo.',
        `Si quieres guardar lo que amble sabe de ti (tu mapa profesional, tu career.md, tus candidaturas), descárgalo en «Tus datos» antes del ${CLOSING_DATE.es}:`,
      ],
      button: { label: 'Descargar tus datos', href: link },
      fallback: 'Si el botón no funciona, copia este enlace en el navegador:',
      outro: [
        'Después borraré todas las cuentas y lo que contienen. Las copias de seguridad lo conservan 7 días más; luego desaparece también de ellas.',
        'Gracias de verdad por probarlo y por todo el feedback.',
      ],
      signature: ['Borja'],
      footer: 'Recibes este email porque tienes una cuenta en amble.',
    }
  }
  return {
    lang: 'en',
    subject: `amble closes on ${CLOSING_DATE.en}`,
    preheader: 'Until then it keeps working. Your data, before that date.',
    intro: [
      `Hi${name ? ` ${name}` : ''},`,
      `I don’t have the time amble needs to finish it properly, so I’m closing it on ${CLOSING_DATE.en}.`,
      'Until that day it keeps working as it does: looking for offers and telling you when it finds something.',
      `If you want to keep what amble knows about you (your professional map, your career.md, your applications), download it from “Your data” before ${CLOSING_DATE.en}:`,
    ],
    button: { label: 'Download your data', href: link },
    fallback: 'If the button doesn’t work, paste this link into your browser:',
    outro: [
      'After that I’ll delete every account and everything in it. Backups keep it for 7 more days; then it’s gone from them too.',
      'Thank you, really, for trying it and for all the feedback.',
    ],
    signature: ['Borja'],
    footer: 'You’re getting this because you have an amble account.',
  }
}

function waitlistLetter(locale: Locale): Letter & { subject: string } {
  if (locale === 'es') {
    return {
      lang: 'es',
      subject: `amble cierra el ${CLOSING_DATE.es}`,
      preheader: 'No llegará la invitación a la beta.',
      intro: [
        'Hola:',
        `Te apuntaste a la lista de espera de amble. Te escribo para decirte que no te llegará la invitación: no tengo el tiempo que amble necesita para terminarlo bien, así que lo cierro el ${CLOSING_DATE.es}.`,
        'Borraré la lista de espera con todo lo demás, así que este es el último email que recibes de amble.',
        'Gracias por el interés.',
      ],
      signature: ['Borja'],
      footer: 'Recibes este email porque te apuntaste a la lista de espera de amble en amble.fyi.',
    }
  }
  return {
    lang: 'en',
    subject: `amble closes on ${CLOSING_DATE.en}`,
    preheader: 'The beta invitation won’t come.',
    intro: [
      'Hi,',
      `You joined the amble waitlist. I’m writing to tell you the invitation won’t come: I don’t have the time amble needs to finish it properly, so I’m closing it on ${CLOSING_DATE.en}.`,
      'I’ll delete the waitlist along with everything else, so this is the last email you’ll get from amble.',
      'Thanks for your interest.',
    ],
    signature: ['Borja'],
    footer: 'You’re getting this because you joined the amble waitlist at amble.fyi.',
  }
}

// On the chat, amble speaks; the news is Borja's.
function chatText(locale: Locale): string {
  const link = dataLink()
  if (locale === 'es') {
    return `Un aviso de Borja, que hace amble: no tiene el tiempo que amble necesita para terminarlo bien, así que lo cierra el ${CLOSING_DATE.es}.\n\nHasta ese día sigo buscando ofertas para ti como siempre. Si quieres guardar lo que sé de ti, descárgalo antes en «Tus datos»: ${link}\n\nDespués se borrarán todas las cuentas y sus datos. Gracias por probarlo.`
  }
  return `A note from Borja, who makes amble: he doesn’t have the time amble needs to finish it properly, so he’s closing it on ${CLOSING_DATE.en}.\n\nUntil then I keep looking for offers for you as always. If you want to keep what I know about you, download it from “Your data”: ${link}\n\nAfter that every account and its data will be deleted. Thanks for trying it.`
}

export type Channel = 'email' | 'chat'

export interface Notice {
  recipient: string
  kind: 'account' | 'waitlist'
  channel: Channel
  locale: Locale
  to: string
  candidateId?: string
  sentAt: string | null
}

function ensureTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS closing_notices (
      recipient TEXT NOT NULL,
      channel TEXT NOT NULL,
      sent_at TEXT,
      error TEXT,
      PRIMARY KEY (recipient, channel)
    )
  `)
}

function sentAt(recipient: string, channel: Channel): string | null {
  const row = getDb().prepare('SELECT sent_at FROM closing_notices WHERE recipient = ? AND channel = ?').get(recipient, channel) as { sent_at: string | null } | undefined
  return row?.sent_at ?? null
}

function record(recipient: string, channel: Channel, error: string | null): void {
  getDb()
    .prepare(
      `INSERT INTO closing_notices (recipient, channel, sent_at, error) VALUES (?, ?, ?, ?)
       ON CONFLICT (recipient, channel) DO UPDATE SET sent_at = excluded.sent_at, error = excluded.error`,
    )
    .run(recipient, channel, error ? null : new Date().toISOString(), error)
}

// Who gets what. Someone on the waitlist who already has an account gets the
// account's letter only.
export async function closingPlan(): Promise<Notice[]> {
  ensureTable()
  const notices: Notice[] = []
  const accountEmails = new Set<string>()
  const rows = getDb().prepare('SELECT id FROM candidates ORDER BY created_at').all() as unknown as { id: string }[]
  for (const { id } of rows) {
    const candidate = getCandidate(id)
    if (!candidate) continue
    const locale = candidateLocale(candidate)
    const recipient = `candidate:${id}`
    if (candidate.email) {
      accountEmails.add(candidate.email.trim().toLowerCase())
      notices.push({ recipient, kind: 'account', channel: 'email', locale, to: candidate.email, candidateId: id, sentAt: sentAt(recipient, 'email') })
    }
    const reach = reachOf(id)
    if (reach && (reach.open || !reach.sandbox)) {
      notices.push({ recipient, kind: 'account', channel: 'chat', locale, to: reach.kind, candidateId: id, sentAt: sentAt(recipient, 'chat') })
    }
  }
  const seen = new Set<string>()
  for (const entry of await listWaitlist()) {
    if (accountEmails.has(entry.normalized) || seen.has(entry.normalized)) continue
    seen.add(entry.normalized)
    const recipient = `waitlist:${entry.normalized}`
    notices.push({ recipient, kind: 'waitlist', channel: 'email', locale: entry.locale, to: entry.email, sentAt: sentAt(recipient, 'email') })
  }
  return notices
}

export function closingPreview(): Record<string, unknown> {
  const render = (letter: Letter & { subject: string }) => ({ subject: letter.subject, text: renderLetterText(letter) })
  return {
    account: { es: render(accountLetter('es', 'Laura')), en: render(accountLetter('en', 'Laura')) },
    waitlist: { es: render(waitlistLetter('es')), en: render(waitlistLetter('en')) },
    chat: { es: chatText('es'), en: chatText('en') },
  }
}

async function sendLetter(to: string, letter: Letter & { subject: string }, idempotencyKey: string): Promise<void> {
  const key = process.env.RESEND_API_KEY
  if (!key) {
    if (process.env.NODE_ENV === 'production') throw new Error('RESEND_API_KEY is not set.')
    console.info(`[amble] closing email to ${to}: ${letter.subject}\n${renderLetterText(letter)}`)
    return
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({ from: FROM, to: [to], subject: letter.subject, text: renderLetterText(letter), html: renderLetterHtml(letter) }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`Resend ${response.status}: ${detail.slice(0, 200)}`)
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Sends what has not gone yet. Resend takes two a second: one every 600 ms.
export async function sendClosingNotices(): Promise<{ sent: number; failed: { recipient: string; channel: Channel; error: string }[]; skipped: number }> {
  const plan = await closingPlan()
  const failed: { recipient: string; channel: Channel; error: string }[] = []
  let sent = 0
  let skipped = 0
  for (const notice of plan) {
    if (notice.sentAt) {
      skipped += 1
      continue
    }
    try {
      const idempotencyKey = `closing:${notice.recipient}:${notice.channel}`
      if (notice.channel === 'email') {
        const name = notice.candidateId ? (getCandidate(notice.candidateId)?.name ?? null) : null
        const letter = notice.kind === 'account' ? accountLetter(notice.locale, name) : waitlistLetter(notice.locale)
        await sendLetter(notice.to, letter, idempotencyKey)
        await pause(600)
      } else {
        const reach = notice.candidateId ? reachOf(notice.candidateId) : null
        if (!reach) throw new Error('No chat to write to any more.')
        await reach.send({ text: chatText(notice.locale), utility: !reach.open, idempotencyKey })
      }
      record(notice.recipient, notice.channel, null)
      sent += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      record(notice.recipient, notice.channel, message)
      failed.push({ recipient: notice.recipient, channel: notice.channel, error: message })
    }
  }
  return { sent, failed, skipped }
}
