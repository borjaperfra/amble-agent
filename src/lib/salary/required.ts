import { getDb } from '../db/db'

// Only offers that publish a salary (Nelo, 2026-11-30: «te he pedido 20 veces
// que no quiero ofertas sin salario»). A rule could never do it: the
// assessor reads a posting that says nothing about pay as "unknown", never
// as a no, so an offer is not ruled out for what it leaves unsaid. This is
// applied on what the offer publishes, without the model: one that publishes
// none is set aside with its reason, never given to them, on the screens or
// the chat. Nothing is read again when it changes.

export function salaryRequired(candidateId: string): boolean {
  const row = getDb().prepare('SELECT salary_required FROM candidates WHERE id = ?').get(candidateId) as { salary_required: number } | undefined
  return row?.salary_required === 1
}

export function setSalaryRequired(candidateId: string, on: boolean): void {
  getDb().prepare('UPDATE candidates SET salary_required = ? WHERE id = ?').run(on ? 1 : 0, candidateId)
}
