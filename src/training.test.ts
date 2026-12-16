import { describe, expect, it } from 'vitest'
import { initialUnits } from './data'
import { exercises, modes } from './training'
import type { Passage } from './types'

const words = initialUnits[0].words
describe('专项训练', () => {
  it.each(modes.slice(0, 6))('%s produces unambiguous choices', mode => {
    const items = exercises(mode, words, words, [])
    expect(items.length).toBeGreaterThan(1)
    for (const q of items) {
      expect(q.options).toContain(q.answer)
      expect(q.options.length).toBeGreaterThan(1)
      expect(new Set(q.options).size).toBe(q.options.length)
    }
  })
  it('matches the library against actual passage sentences', () => {
    const passages = [{ sentences: [{ text: '図書館で本を読みます。', translation: '在图书馆读书。' }] }] as Passage[]
    expect(exercises('课文填词', words, words, passages)).toMatchObject([{ prompt: '（　）で本を読みます。', answer: '図書館' }])
    expect(exercises('课文填词', words, words, [])).toEqual([])
  })
  it('uses mistakes from other units and excludes unseen words', () => {
    const other = { ...initialUnits[1].words[0], listeningWrong: 2 }
    expect(exercises('历史错词', words, [...words, other], [])).toMatchObject([{ word: other }])
  })
})
