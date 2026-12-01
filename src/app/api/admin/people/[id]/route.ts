import { NextResponse } from 'next/server'
import { closeAccount } from '@/lib/account'
import { isOwner } from '@/lib/auth/session'
import { getCandidate } from '@/lib/db/repo'

export const runtime = 'nodejs'

// The owner takes someone out of amble when they ask for it somewhere amble
// cannot do it on its own (an email, a message to the team): the same as
// leaving from the app or the chat, goodbye included. Confirmed with their
// email, so it is never one click away; the owner's account is not taken out.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isOwner())) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const { id } = await params
  const candidate = getCandidate(id)
  if (!candidate) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const body = (await request.json().catch(() => null)) as { action?: unknown; email?: unknown } | null
  if (body?.action !== 'unsubscribe') return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
  if (candidate.role === 'owner') return NextResponse.json({ error: 'owner' }, { status: 403 })
  const typed = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  if (!candidate.email || typed !== candidate.email.toLowerCase()) return NextResponse.json({ error: 'email' }, { status: 400 })
  const sent = await closeAccount(candidate.id)
  return NextResponse.json({ ok: true, ...sent })
}
