export type PublishOutcome = 'no_response' | 'confirmed' | 'write_failed' | 'invalid_input' | 'request_conflict'

export function publicationResult(wasPending: boolean, outcome: PublishOutcome) {
  if (outcome === 'confirmed') return 'posted'
  if (outcome === 'invalid_input' || outcome === 'request_conflict') return 'editing'
  if (outcome === 'write_failed' && !wasPending) return 'failed'
  return 'pending'
}
