import { extractUploadedLexeme, looksLikeVocabularyTerm } from './lexeme.mjs'

export function validMemory(value) {
  if (!value || ![0, 1, 2, 3].includes(value.state)) return null
  const { stability, difficulty, reps, lapses, scheduled_days, learning_steps, state } = value
  if (![reps, lapses, scheduled_days, learning_steps].every(n => Number.isSafeInteger(n) && n >= 0)
    || !Number.isFinite(stability) || stability <= 0
    || !Number.isFinite(difficulty) || difficulty < 1 || difficulty > 10) return null
  return { stability, difficulty, reps, lapses, scheduled_days, learning_steps, state }
}

export async function patchProgress({ pool, wordUpsertSql, buildWordParams, mapWordRow, text }, id, fields) {
  const wordId = text(id)
  if (!wordId || (fields.memory != null && !validMemory(fields.memory))) throw new Error('INVALID_WORD')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query('SELECT * FROM words WHERE id = $1 FOR UPDATE', [wordId])
    if (!existing.rows[0]) throw new Error('WORD_NOT_FOUND')
    const row = existing.rows[0]
    if (fields.lastReviewedAt != null && fields.lastReviewedAt < row.last_reviewed_at?.getTime()) {
      throw new Error('STALE_REVIEW')
    }
    const merged = {
      memory: fields.memory ?? (fields.lastReviewedAt != null ? null : row.fsrs_memory),
      id: wordId,
      term: fields.term ?? row.term,
      reading: fields.reading ?? row.reading,
      meaning: fields.meaning ?? row.meaning,
      partOfSpeech: fields.partOfSpeech ?? row.part_of_speech,
      example: fields.example ?? row.example,
      exampleReading: fields.exampleReading ?? row.example_reading,
      translation: fields.translation ?? row.translation,
      mastered: fields.mastered ?? row.mastered,
      starred: fields.starred ?? row.starred,
      reviewStage: fields.reviewStage !== undefined ? fields.reviewStage : row.review_stage,
      lastReviewedAt: fields.lastReviewedAt !== undefined ? fields.lastReviewedAt : row.last_reviewed_at?.getTime(),
      nextReviewAt: fields.nextReviewAt !== undefined ? fields.nextReviewAt : row.next_review_at?.getTime(),
      listeningWrong: fields.listeningWrong ?? row.listening_wrong,
      meaningWrong: fields.meaningWrong ?? row.meaning_wrong,
      listeningCorrect: fields.listeningCorrect ?? row.listening_correct,
      meaningCorrect: fields.meaningCorrect ?? row.meaning_correct,
      wrongBook: fields.wrongBook ?? row.wrong_book,
      dictationMisses: fields.dictationMisses ?? row.dictation_misses,
      errorReviewed: fields.errorReviewed ?? row.error_reviewed,
      romaji: fields.romaji ?? row.romaji,
      pronunciationNote: fields.pronunciationNote ?? row.pronunciation_note,
      memoryTip: fields.memoryTip ?? row.memory_tip,
      synonyms: fields.synonyms ?? row.synonyms,
      similarWords: fields.similarWords ?? row.similar_words,
      notes: fields.notes ?? row.notes,
      createdAt: row.created_at?.getTime(),
    }
    const lex = extractUploadedLexeme(merged.term, merged.reading)
    const term = looksLikeVocabularyTerm(lex.term) ? lex.term : text(merged.term)
    if (!term) throw new Error('INVALID_WORD')
    await client.query(wordUpsertSql, buildWordParams(merged, row.unit_id, row.sort_order || 0, term, text(lex.reading || merged.reading), lex))
    if (fields.memory && fields.lastReviewedAt != null) {
      await client.query(
        `INSERT INTO word_reviews (word_id, reviewed_at, remembered, memory)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [wordId, new Date(fields.lastReviewedAt), fields.memory.scheduled_days > 0, validMemory(fields.memory)],
      )
    }
    const next = await client.query('SELECT * FROM words WHERE id = $1', [wordId])
    await client.query('COMMIT')
    return mapWordRow(next.rows[0])
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
