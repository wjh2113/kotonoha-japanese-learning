import { expect, it, vi } from 'vitest'
import { apiFetch } from './api'
import { retryWords, saveWord } from './word-sync'

vi.mock('./api', () => ({ apiFetch: vi.fn() }))

it('replays consecutive offline attempts in order without losing separate edits', async () => {
  const request = vi.mocked(apiFetch)
  const notify = vi.fn()
  request.mockRejectedValue(new Error('offline'))
  await saveWord('w1', { lastReviewedAt: 100, mastered: false }, notify)
  await saveWord('w1', { lastReviewedAt: 200, mastered: true }, notify)
  await saveWord('w1', { starred: true }, notify)
  request.mockClear().mockResolvedValue(new Response('{}'))
  expect(await retryWords(notify)).toBe(true)
  expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { lastReviewedAt: 100, mastered: false }, { lastReviewedAt: 200, mastered: true }, { starred: true },
  ])
})
