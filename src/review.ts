import { createEmptyCard, fsrs, Rating, State } from 'ts-fsrs'
import type { Word } from './types'

const scheduler = fsrs({ enable_short_term: false, enable_fuzz: false })
const DAY = 86400000
// Buckets for the progress display and estimates for legacy records only.
export const REVIEW_INTERVAL_DAYS = [1, 2, 4, 7, 15, 30] as const

export function scheduleReview(word: Word, remembered: boolean, now = Date.now()): Partial<Word> {
  const card = createEmptyCard(new Date(now))
  const last = word.lastReviewedAt
  const legacyDays = REVIEW_INTERVAL_DAYS[word.reviewStage ?? 0] ?? 1
  if (last != null) {
    Object.assign(card, word.memory ?? {
      state: State.Review, stability: legacyDays, difficulty: 5,
      reps: (word.reviewStage ?? 0) + 1, scheduled_days: legacyDays,
    })
    card.last_review = new Date(Math.min(last, now))
    card.due = new Date(word.nextReviewAt ?? now)
  }
  const { card: next } = scheduler.next(card, new Date(now), remembered ? Rating.Good : Rating.Again)
  const retry = last != null && (word.nextReviewAt ?? Infinity) - last === 600000
  const days = !remembered ? 0 : last == null || retry ? 1 : Math.max(1, next.scheduled_days)
  const { stability, difficulty, reps, state, learning_steps } = next
  return {
    mastered: remembered, lastReviewedAt: now,
    nextReviewAt: now + (days ? days * DAY : 600000),
    reviewStage: Math.max(0, REVIEW_INTERVAL_DAYS.filter(d => d <= days).length - 1),
    memory: { stability, difficulty, reps, state, learning_steps, scheduled_days: days,
      lapses: (word.memory?.lapses ?? 0) + Number(!remembered) },
  }
}
