'use client'

import Link from 'next/link'
import { useState } from 'react'
import Header from '@/components/Header'
import { useI18n } from '@/components/I18nProvider'
import { postJson } from '@/components/api'
import AdminFeedbackList from '@/components/flows/AdminFeedbackList'
import type { AdminFeedbackItem } from '@/lib/admin/feedback-triage'
import { adminDictionaries } from '@/lib/i18n/dictionaries/admin'
import styles from '@/app/admin/admin.module.css'

export interface AdminPersonFacts {
  id: string
  name: string | null
  email: string | null
  role: 'owner' | 'member'
  locale: string | null
  created_at: string
  setup_at: string | null
  invited_at: string | null
}

export default function AdminPerson({ person, feedback: initial }: { person: AdminPersonFacts; feedback: AdminFeedbackItem[] }) {
  const { locale } = useI18n()
  const a = adminDictionaries[locale]
  const p = a.person
  const [feedback, setFeedback] = useState(initial)
  const [email, setEmail] = useState('')
  const [state, setState] = useState<'idle' | 'working' | 'done'>('idle')
  const [message, setMessage] = useState<string | null>(null)

  async function unsubscribe() {
    setMessage(null)
    setState('working')
    const { ok, data } = await postJson<{ chat?: boolean; email?: boolean }>(`/api/admin/people/${encodeURIComponent(person.id)}`, { action: 'unsubscribe', email })
    if (ok) {
      setState('done')
      setMessage(p.unsubscribed(data.chat === true, data.email === true))
      return
    }
    setState('idle')
    setMessage(data.error === 'email' ? p.unsubscribeWrongEmail : p.unsubscribeFailed)
  }
  const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

  return (
    <>
      <Header />
      <main className={styles.page}>
        <Link href="/admin" className={styles.back}>
          ← {a.back}
        </Link>
        <h1 className={styles.title} style={{ marginTop: 16 }}>
          {person.name ?? person.email ?? person.id}
        </h1>
        <dl className={styles.facts}>
          {person.email && (
            <>
              <dt>Email</dt>
              <dd>
                <a href={`mailto:${person.email}`}>{person.email}</a>
              </dd>
            </>
          )}
          <dt>{p.joined}</dt>
          <dd>{date.format(new Date(person.created_at))}</dd>
          <dt>{p.setup}</dt>
          <dd>{person.setup_at ? date.format(new Date(person.setup_at)) : p.notSetup}</dd>
          {person.invited_at && (
            <>
              <dt>{a.tabs.waitlist}</dt>
              <dd>{p.fromWaitlist(date.format(new Date(person.invited_at)))}</dd>
            </>
          )}
          <dt>{p.locale}</dt>
          <dd>{person.locale?.toUpperCase() ?? '—'}</dd>
          <dt>{p.roleLabel}</dt>
          <dd>{p.role[person.role]}</dd>
        </dl>

        <h2 className={styles.section}>{p.feedback}</h2>
        {feedback.length === 0 ? (
          <p className={styles.note}>{p.noFeedback}</p>
        ) : (
          <AdminFeedbackList items={feedback} onChange={setFeedback} linkPeople={false} />
        )}

        {person.role !== 'owner' && (
          <>
            <h2 className={styles.section}>{p.unsubscribeTitle}</h2>
            {state !== 'done' && (
              <>
                <p className={styles.note}>{p.unsubscribeBody}</p>
                <form
                  className={styles.actions}
                  onSubmit={(event) => {
                    event.preventDefault()
                    void unsubscribe()
                  }}
                >
                  <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder={person.email ?? ''} aria-label="Email" required />
                  <button type="submit" className="btn" disabled={state === 'working' || email.trim() === ''}>
                    {state === 'working' ? p.unsubscribing : p.unsubscribe}
                  </button>
                </form>
              </>
            )}
            {message && (
              <p className={state === 'done' ? styles.note : styles.error} role="status">
                {message}
              </p>
            )}
          </>
        )}
      </main>
    </>
  )
}
