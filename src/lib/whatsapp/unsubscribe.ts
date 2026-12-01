import { closeAccount } from '../account'
import { candidateById, newId } from '../db/repo'
import { candidateLocale } from '../i18n/candidate'
import { dictionaries } from '../i18n/dictionaries'
import { awaitingOf, setAwaiting } from './offers'

// Leaving amble from the chat ("darme de baja"): the agent proposes it when
// they say so, and only a yes on its own buttons does it, as with the pause.
// The goodbye is closeAccount's, here and by email, once the account is gone:
// nothing is answered through the chat's reply after that, as it would write
// to an account that is no longer there.

const HOURS_TO_ANSWER = 24

type Reply = (text: string, buttons?: { title: string; payload: string }[]) => Promise<unknown>

export function proposeUnsubscribe(candidateId: string): { title: string; payload: string }[] | undefined {
  const candidate = candidateById(candidateId)
  if (candidate.role === 'owner') return undefined
  const id = newId('del').slice(4, 12)
  setAwaiting(candidateId, { kind: 'unsubscribe', id, until: new Date(Date.now() + HOURS_TO_ANSWER * 60 * 60 * 1000).toISOString() })
  const labels = dictionaries[candidateLocale(candidate)].whatsapp.unsubscribeButtons
  return [
    { title: labels.yes, payload: `del:${id}:yes` },
    { title: labels.no, payload: `del:${id}:no` },
  ]
}

export interface UnsubscribeTap {
  id: string
  answer: 'yes' | 'no'
}

export function parseUnsubscribePayload(value: string | null): UnsubscribeTap | null {
  const match = value?.match(/^del:(\w+):(yes|no)$/)
  return match ? { id: match[1], answer: match[2] as 'yes' | 'no' } : null
}

export async function answerUnsubscribe(candidateId: string, tap: UnsubscribeTap, reply: Reply): Promise<void> {
  const candidate = candidateById(candidateId)
  const w = dictionaries[candidateLocale(candidate)].whatsapp
  const awaiting = awaitingOf(candidateId)
  if (awaiting?.kind !== 'unsubscribe' || awaiting.id !== tap.id) {
    await reply(w.unsubscribeExpired)
    return
  }
  setAwaiting(candidateId, null)
  if (tap.answer === 'no') {
    await reply(w.unsubscribeKept)
    return
  }
  if (candidate.role === 'owner') {
    await reply(w.unsubscribeOwner)
    return
  }
  try {
    await closeAccount(candidateId)
  } catch (error) {
    console.error('[amble] unsubscribe failed:', error instanceof Error ? error.message : error)
    await reply(w.unsubscribeFailed)
  }
}
