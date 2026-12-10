import { NextResponse } from 'next/server'
import { closingPlan, closingPreview, sendClosingNotices } from '@/lib/admin/closing'
import { isOwner } from '@/lib/auth/session'

export const runtime = 'nodejs'
export const maxDuration = 800

// The closing notice (src/lib/admin/closing.ts). GET sends nothing: how many
// would get it, on which channel, and the words. POST sends what has not gone.
export async function GET() {
  if (!(await isOwner())) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const plan = await closingPlan()
  const count = (filter: (notice: (typeof plan)[number]) => boolean) => plan.filter(filter).length
  return NextResponse.json({
    total: plan.length,
    pending: count((notice) => !notice.sentAt),
    accountEmails: count((notice) => notice.kind === 'account' && notice.channel === 'email'),
    accountChats: count((notice) => notice.channel === 'chat'),
    waitlistEmails: count((notice) => notice.kind === 'waitlist'),
    byLocale: { es: count((notice) => notice.locale === 'es'), en: count((notice) => notice.locale === 'en') },
    preview: closingPreview(),
  })
}

export async function POST(request: Request) {
  if (!(await isOwner())) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  // A deliberate act: the body must say so.
  const body = (await request.json().catch(() => null)) as { confirm?: string } | null
  if (body?.confirm !== 'send-closing-notice') return NextResponse.json({ error: 'Send {"confirm":"send-closing-notice"}.' }, { status: 400 })
  return NextResponse.json(await sendClosingNotices())
}
