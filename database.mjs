import pg from 'pg'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractUploadedLexeme, looksLikeVocabularyTerm } from './lexeme.mjs'
import { parseGrammarMarkdown } from './grammar.mjs'

const { Pool } = pg
const dirname = path.dirname(fileURLToPath(import.meta.url))

const text = (value, fallback = '') => String(value ?? fallback).trim()
const timestamp = (value) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? new Date(number) : null
}

export function validateState(input) {
  const units = Array.isArray(input?.units) ? input.units : null
  const settings = input?.settings
  if (!units || !settings || typeof settings !== 'object') throw new Error('INVALID_STATE')
  if (units.length > 100) throw new Error('TOO_MANY_UNITS')
  const wordCount = units.reduce((sum, unit) => sum + (Array.isArray(unit?.words) ? unit.words.length : 0), 0)
  if (wordCount > 20_000) throw new Error('TOO_MANY_WORDS')
  if (units.some((unit) => !text(unit?.id) || !text(unit?.name) || !Array.isArray(unit?.words))) throw new Error('INVALID_UNIT')
  if (units.some((unit) => unit.words.some((word) => !text(word?.id) || !text(word?.term)))) throw new Error('INVALID_WORD')
  return { units, settings }
}

const BOOKS_META_ID = '__kotonoha_books__'
const looksLikeErrorDocument = (value) => /<\s*html\b/i.test(String(value || '')) || /502\s*Bad\s*Gateway/i.test(String(value || ''))

function storePassageTitle(value) {
  const next = text(value)
  return looksLikeErrorDocument(next) ? '课文' : (next.slice(0, 80) || '课文')
}

function storePassageSource(value) {
  const next = text(value)
  if (looksLikeErrorDocument(next) || next === '（正在识别课文…）') return ''
  return next.slice(0, 20_000)
}

function storeStatusText(value) {
  const next = text(value)
  if (looksLikeErrorDocument(next)) return '课文解析暂时失败，请稍后重试。'
  return next.slice(0, 120)
}

export function validatePassages(input) {
  const passages = Array.isArray(input?.passages)
    ? input.passages.filter((item) => text(item?.id) !== BOOKS_META_ID)
    : null
  if (!passages) throw new Error('INVALID_PASSAGES')
  if (passages.length > 50) throw new Error('TOO_MANY_PASSAGES')
  if (passages.some((item) => !text(item?.id) || !text(item?.title))) throw new Error('INVALID_PASSAGE')
  return passages
}

export function validateGrammarLesson(input) {
  const lesson = input && typeof input === 'object' ? input : null
  if (!lesson || !text(lesson.id) || !text(lesson.title) || !Array.isArray(lesson.parts)) {
    throw new Error('INVALID_GRAMMAR_LESSON')
  }
  if (lesson.parts.length > 20) throw new Error('TOO_MANY_GRAMMAR_PARTS')
  const pointCount = lesson.parts.reduce((sum, part) => sum + (Array.isArray(part?.points) ? part.points.length : 0), 0)
  if (pointCount > 80) throw new Error('TOO_MANY_GRAMMAR_POINTS')
  return lesson
}

export function validateGrammarProgress(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { points: {} }
  const points = input.points && typeof input.points === 'object' && !Array.isArray(input.points)
    ? input.points
    : {}
  const next = {}
  for (const [pointId, row] of Object.entries(points).slice(0, 120)) {
    if (!pointId || !row || typeof row !== 'object') continue
    next[String(pointId).slice(0, 80)] = {
      studiedAt: Number.isFinite(Number(row.studiedAt)) ? Number(row.studiedAt) : undefined,
      correct: Math.max(0, Math.min(999, Math.floor(Number(row.correct) || 0))),
      wrong: Math.max(0, Math.min(999, Math.floor(Number(row.wrong) || 0))),
      wrongQuestionIds: Array.isArray(row.wrongQuestionIds)
        ? row.wrongQuestionIds.map((id) => String(id || '').slice(0, 80)).filter(Boolean).slice(0, 80)
        : [],
    }
  }
  return { points: next }
}

export function normalizePassageBooks(input, passages = []) {
  const map = new Map()
  const rows = [
    ...(Array.isArray(input?.books) ? input.books : []),
    ...passages.map((passage) => ({ id: passage?.bookId, name: passage?.bookName })),
  ]
  for (const book of rows) {
    const id = text(book?.id).slice(0, 40)
    if (!id || id === BOOKS_META_ID) continue
    map.set(id, text(book?.name).slice(0, 80) || map.get(id) || '未命名课本')
  }
  return [...map.entries()].map(([id, name]) => ({ id, name })).slice(0, 40)
}

export function normalizePassageLessons(input, passages = []) {
  const map = new Map()
  const rows = [
    ...(Array.isArray(input?.lessons) ? input.lessons : []),
    ...passages.map((passage) => ({
      id: passage?.lessonId,
      bookId: passage?.bookId,
      name: passage?.lessonName,
    })),
  ]
  for (const lesson of rows) {
    const id = text(lesson?.id).slice(0, 40)
    const name = text(lesson?.name).slice(0, 80)
    if (!id || !name || id === BOOKS_META_ID) continue
    const bookId = text(lesson?.bookId).slice(0, 40)
    const prev = map.get(id)
    map.set(id, {
      id,
      bookId: bookId || prev?.bookId || '',
      name: name || prev?.name || '未命名课时',
    })
  }
  return [...map.values()].slice(0, 120)
}

export function prepareUnitWords(words = []) {
  const seenIds = new Set()
  const seenKeys = new Set()
  const kept = []
  const dropped = []
  for (const word of words) {
    const id = text(word?.id)
    if (!id) {
      dropped.push({ reason: 'missing_id', term: text(word?.term) })
      continue
    }
    if (seenIds.has(id)) {
      dropped.push({ id, reason: 'duplicate_id', term: text(word?.term) })
      continue
    }
    const lex = extractUploadedLexeme(word.term, word.reading)
    let term = looksLikeVocabularyTerm(lex.term) ? lex.term : ''
    if (!term && looksLikeVocabularyTerm(text(word.term))) term = text(word.term)
    if (!term) {
      dropped.push({ id, reason: 'invalid_term', term: text(word?.term) })
      continue
    }
    const reading = text(lex.reading || word.reading)
    const key = `${term}\0${reading}`
    if (seenKeys.has(key)) {
      dropped.push({ id, reason: 'duplicate_term_reading', term, reading })
      continue
    }
    seenIds.add(id)
    seenKeys.add(key)
    kept.push({ word, term, reading, lex })
  }
  return { kept, dropped }
}

export function createDatabase(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL is required')
  const pool = new Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 })

  const migrateBooksMetaRow = async () => {
    const meta = await pool.query('SELECT analysis FROM passages WHERE id = $1', [BOOKS_META_ID])
    if (!meta.rows[0]) return
    const books = Array.isArray(meta.rows[0].analysis?.books) ? meta.rows[0].analysis.books : []
    const existing = await pool.query('SELECT COUNT(*)::int AS count FROM passage_books')
    if ((existing.rows[0]?.count || 0) === 0 && books.length) {
      for (const [index, book] of books.entries()) {
        const id = text(book?.id).slice(0, 40)
        const name = text(book?.name).slice(0, 80)
        if (!id || !name || id === BOOKS_META_ID) continue
        await pool.query(
          `INSERT INTO passage_books (id, name, sort_order)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, sort_order = EXCLUDED.sort_order`,
          [id, name, index],
        )
      }
    }
    await pool.query('DELETE FROM passages WHERE id = $1', [BOOKS_META_ID])
  }

  const migrateLessonsFromPassages = async () => {
    const existing = await pool.query('SELECT COUNT(*)::int AS count FROM passage_lessons')
    if ((existing.rows[0]?.count || 0) > 0) return
    const result = await pool.query(
      `SELECT analysis FROM passages WHERE id <> $1 AND analysis ? 'lessonId'`,
      [BOOKS_META_ID],
    )
    const map = new Map()
    for (const row of result.rows) {
      const analysis = row.analysis && typeof row.analysis === 'object' ? row.analysis : {}
      const id = text(analysis.lessonId).slice(0, 40)
      const name = text(analysis.lessonName).slice(0, 80)
      if (!id || !name) continue
      const bookId = text(analysis.bookId).slice(0, 40)
      const prev = map.get(id)
      map.set(id, { id, bookId: bookId || prev?.bookId || '', name })
    }
    for (const [index, lesson] of [...map.values()].entries()) {
      await pool.query(
        `INSERT INTO passage_lessons (id, book_id, name, sort_order)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET
           book_id = EXCLUDED.book_id,
           name = EXCLUDED.name,
           sort_order = EXCLUDED.sort_order`,
        [lesson.id, lesson.bookId, lesson.name, index],
      )
    }
  }

  const initialize = async () => {
    const schema = await fs.readFile(path.join(dirname, 'db', 'schema.sql'), 'utf8')
    await pool.query(schema)
    const dedupe = await fs.readFile(path.join(dirname, 'db', 'dedupe-words.sql'), 'utf8')
    await pool.query(dedupe)
    await migrateBooksMetaRow()
    await migrateLessonsFromPassages()
    await dedupePassageChapters()
    await ensureLessonsFromPassages()
    await seedDefaultGrammarLessons()
    await dedupeGrammarLessons()
  }

  /** 课文里已有 lessonId/lessonName，但目录表被整表删除抹掉时，补回课时行。 */
  const ensureLessonsFromPassages = async () => {
    const result = await pool.query(
      `SELECT analysis FROM passages WHERE id <> $1 AND analysis ? 'lessonId'`,
      [BOOKS_META_ID],
    )
    for (const [index, row] of result.rows.entries()) {
      const analysis = row.analysis && typeof row.analysis === 'object' ? row.analysis : {}
      const id = text(analysis.lessonId).slice(0, 40)
      const name = text(analysis.lessonName).slice(0, 80)
      if (!id || !name) continue
      const bookId = text(analysis.bookId).slice(0, 40)
      await pool.query(
        `INSERT INTO passage_lessons (id, book_id, name, sort_order)
         VALUES (
           $1, $2, $3,
           COALESCE((SELECT MAX(sort_order) + 1 FROM passage_lessons), $4)
         )
         ON CONFLICT (id) DO UPDATE SET
           book_id = CASE
             WHEN EXCLUDED.book_id = '' THEN passage_lessons.book_id
             ELSE EXCLUDED.book_id
           END,
           name = EXCLUDED.name`,
        [id, bookId, name, index],
      )
    }
  }

  const listPassageBooks = async () => {
    const result = await pool.query('SELECT id, name FROM passage_books ORDER BY sort_order, created_at, id')
    return result.rows.map((row) => ({ id: row.id, name: row.name }))
  }

  const listPassageLessons = async () => {
    const result = await pool.query(
      'SELECT id, book_id, name FROM passage_lessons ORDER BY sort_order, created_at, id',
    )
    return result.rows.map((row) => ({
      id: row.id,
      bookId: row.book_id || '',
      name: row.name,
    }))
  }

  const writePassageBooks = async (client, books) => {
    // 禁止整表 DELETE：客户端本地列表不全时，会把其它课本目录抹掉。
    for (const [index, book] of books.entries()) {
      await client.query(
        `INSERT INTO passage_books (id, name, sort_order) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           sort_order = EXCLUDED.sort_order`,
        [book.id, book.name, index],
      )
    }
    const keepIds = books.map((book) => book.id).filter(Boolean)
    if (keepIds.length) {
      await client.query(
        `DELETE FROM passage_books pb
         WHERE NOT (pb.id = ANY($1::text[]))
           AND NOT EXISTS (
             SELECT 1 FROM passages p
             WHERE p.id <> $2 AND COALESCE(p.analysis->>'bookId', '') = pb.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM passage_lessons pl WHERE pl.book_id = pb.id
           )`,
        [keepIds, BOOKS_META_ID],
      )
    }
  }

  const writePassageLessons = async (client, lessons) => {
    // 禁止整表 DELETE：导入某一课时时若本地 lessons 不全，会把第9/第10课从目录里互相抹掉。
    for (const [index, lesson] of lessons.entries()) {
      await client.query(
        `INSERT INTO passage_lessons (id, book_id, name, sort_order) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET
           book_id = EXCLUDED.book_id,
           name = EXCLUDED.name,
           sort_order = EXCLUDED.sort_order`,
        [lesson.id, lesson.bookId || '', lesson.name, index],
      )
    }
    const keepIds = lessons.map((lesson) => lesson.id).filter(Boolean)
    if (keepIds.length) {
      await client.query(
        `DELETE FROM passage_lessons pl
         WHERE NOT (pl.id = ANY($1::text[]))
           AND NOT EXISTS (
             SELECT 1 FROM passages p
             WHERE p.id <> $2 AND COALESCE(p.analysis->>'lessonId', '') = pl.id
           )`,
        [keepIds, BOOKS_META_ID],
      )
    }
  }

  /** 同一课本+课时+标题只保留一份：优先有逐词解析的，其次最新创建。 */
  const dedupePassageChapters = async () => {
    const result = await pool.query(
      `SELECT id, title, created_at, analysis
       FROM passages
       WHERE id <> $1
       ORDER BY created_at DESC, id DESC`,
      [BOOKS_META_ID],
    )
    const keep = new Set()
    const remove = []
    const bestByKey = new Map()
    const noteCount = (analysis) => {
      const chapter = Array.isArray(analysis?.wordNotes) ? analysis.wordNotes.length : 0
      const sentences = Array.isArray(analysis?.sentences) ? analysis.sentences : []
      const nested = sentences.reduce((sum, item) => (
        sum + (Array.isArray(item?.wordNotes) ? item.wordNotes.length : 0)
      ), 0)
      return Math.max(chapter, nested)
    }
    for (const row of result.rows) {
      const analysis = row.analysis && typeof row.analysis === 'object' ? row.analysis : {}
      const lesson = text(analysis.lessonName) || text(analysis.lessonId) || ''
      const book = text(analysis.bookId) || ''
      const title = text(row.title)
      const key = `${book}|${lesson}|${title}`
      const score = noteCount(analysis)
      const prev = bestByKey.get(key)
      if (!prev) {
        bestByKey.set(key, { id: row.id, score, createdAt: row.created_at?.getTime?.() || 0 })
        keep.add(row.id)
        continue
      }
      const createdAt = row.created_at?.getTime?.() || 0
      const better = score > prev.score || (score === prev.score && createdAt > prev.createdAt)
      if (better) {
        remove.push(prev.id)
        keep.delete(prev.id)
        bestByKey.set(key, { id: row.id, score, createdAt })
        keep.add(row.id)
      } else {
        remove.push(row.id)
      }
    }
    for (const id of remove) {
      await pool.query('DELETE FROM passages WHERE id = $1', [id])
    }
    return { removed: remove.length, kept: keep.size }
  }

  const health = async () => {
    const result = await pool.query('SELECT current_database() AS database, NOW() AS time')
    return result.rows[0]
  }

  const mapWordRow = (row) => ({
    id: row.id, term: row.term, reading: row.reading, meaning: row.meaning,
    partOfSpeech: row.part_of_speech, example: row.example, exampleReading: row.example_reading,
    translation: row.translation, mastered: row.mastered, starred: row.starred,
    wrongBook: row.wrong_book, dictationMisses: row.dictation_misses || 0,
    errorReviewed: row.error_reviewed,
    reviewStage: row.review_stage ?? undefined,
    lastReviewedAt: row.last_reviewed_at?.getTime(), nextReviewAt: row.next_review_at?.getTime(),
    listeningWrong: row.listening_wrong || 0, meaningWrong: row.meaning_wrong || 0,
    listeningCorrect: row.listening_correct || 0, meaningCorrect: row.meaning_correct || 0,
    romaji: row.romaji || undefined,
    pronunciationNote: row.pronunciation_note || undefined,
    memoryTip: row.memory_tip || undefined,
    synonyms: row.synonyms || undefined,
    similarWords: row.similar_words || undefined,
    notes: row.notes || undefined,
    createdAt: row.created_at.getTime(),
  })

  const wordUpsertConflictSql = `ON CONFLICT (id) DO UPDATE SET
      unit_id = EXCLUDED.unit_id,
      term = EXCLUDED.term,
      reading = EXCLUDED.reading,
      meaning = EXCLUDED.meaning,
      part_of_speech = EXCLUDED.part_of_speech,
      example = EXCLUDED.example,
      example_reading = EXCLUDED.example_reading,
      translation = EXCLUDED.translation,
      mastered = EXCLUDED.mastered,
      starred = EXCLUDED.starred,
      review_stage = EXCLUDED.review_stage,
      last_reviewed_at = EXCLUDED.last_reviewed_at,
      next_review_at = EXCLUDED.next_review_at,
      listening_wrong = EXCLUDED.listening_wrong,
      meaning_wrong = EXCLUDED.meaning_wrong,
      listening_correct = EXCLUDED.listening_correct,
      meaning_correct = EXCLUDED.meaning_correct,
      wrong_book = EXCLUDED.wrong_book,
      dictation_misses = EXCLUDED.dictation_misses,
      error_reviewed = EXCLUDED.error_reviewed,
      romaji = EXCLUDED.romaji,
      pronunciation_note = EXCLUDED.pronunciation_note,
      memory_tip = EXCLUDED.memory_tip,
      synonyms = EXCLUDED.synonyms,
      similar_words = EXCLUDED.similar_words,
      notes = EXCLUDED.notes,
      sort_order = EXCLUDED.sort_order`

  const wordUpsertSql = `INSERT INTO words (
      id, unit_id, term, reading, meaning, part_of_speech, example, example_reading, translation,
      mastered, starred, review_stage, last_reviewed_at, next_review_at,
      listening_wrong, meaning_wrong, listening_correct, meaning_correct,
      wrong_book, dictation_misses, error_reviewed,
      romaji, pronunciation_note, memory_tip, synonyms, similar_words, notes,
      sort_order, created_at
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
      $22,$23,$24,$25,$26,$27,$28,COALESCE($29,NOW())
    )
    ${wordUpsertConflictSql}`

  const WORD_PARAM_COUNT = 29

  /** Multi-row INSERT ... ON CONFLICT DO UPDATE; each row is buildWordParams result. */
  const upsertWordsBatch = async (client, rows) => {
    const chunkSize = 40
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize)
      const values = []
      const params = []
      for (const [rowIndex, row] of chunk.entries()) {
        const placeholders = []
        for (let col = 0; col < WORD_PARAM_COUNT; col += 1) {
          const paramIndex = rowIndex * WORD_PARAM_COUNT + col + 1
          placeholders.push(col === WORD_PARAM_COUNT - 1 ? `COALESCE($${paramIndex},NOW())` : `$${paramIndex}`)
          params.push(row[col])
        }
        values.push(`(${placeholders.join(',')})`)
      }
      await client.query(
        `INSERT INTO words (
          id, unit_id, term, reading, meaning, part_of_speech, example, example_reading, translation,
          mastered, starred, review_stage, last_reviewed_at, next_review_at,
          listening_wrong, meaning_wrong, listening_correct, meaning_correct,
          wrong_book, dictation_misses, error_reviewed,
          romaji, pronunciation_note, memory_tip, synonyms, similar_words, notes,
          sort_order, created_at
        ) VALUES ${values.join(',')}
        ${wordUpsertConflictSql}`,
        params,
      )
    }
  }

  const buildWordParams = (word, unitId, wordIndex, term, reading, lex) => {
    const meaning = text(word.meaning)
    const placeholder = !meaning || /待补充|未知|不明|暂无|未查询|词义缺失|n\/a|unknown/i.test(meaning) || !/[一-鿿]/.test(meaning)
    const dirtyExample = /笔记|批注|手写/.test(`${word.example || ''}${word.translation || ''}`)
    return [
      text(word.id), text(unitId), term, reading,
      placeholder && lex.meaning ? lex.meaning : meaning,
      text(word.partOfSpeech),
      dirtyExample ? `${term}を勉強します。` : text(word.example),
      dirtyExample ? '' : text(word.exampleReading),
      dirtyExample ? `学习“${term}”这个词。` : text(word.translation),
      Boolean(word.mastered), Boolean(word.starred), Number.isInteger(word.reviewStage) ? word.reviewStage : null,
      timestamp(word.lastReviewedAt), timestamp(word.nextReviewAt),
      Math.max(0, Math.min(99, Number(word.listeningWrong) || 0)),
      Math.max(0, Math.min(99, Number(word.meaningWrong) || 0)),
      Math.max(0, Math.min(99, Number(word.listeningCorrect) || 0)),
      Math.max(0, Math.min(99, Number(word.meaningCorrect) || 0)),
      Boolean(word.wrongBook),
      Math.max(0, Math.min(99, Number(word.dictationMisses) || 0)),
      Boolean(word.errorReviewed),
      text(word.romaji).slice(0, 120),
      text(word.pronunciationNote).slice(0, 200),
      text(word.memoryTip).slice(0, 200),
      text(word.synonyms).slice(0, 200),
      text(word.similarWords).slice(0, 200),
      text(word.notes).slice(0, 1000),
      wordIndex, timestamp(word.createdAt),
    ]
  }

  const upsertSettings = async (clientOrPool, settings) => {
    const theme = settings.theme === 'aka' || settings.theme === 'ai' ? settings.theme : 'matcha'
    await clientOrPool.query(
      `INSERT INTO app_settings (id, avatar, voice_gender, theme, display_name, streak_days, last_study_date, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (id) DO UPDATE SET
         avatar = EXCLUDED.avatar,
         voice_gender = EXCLUDED.voice_gender,
         theme = EXCLUDED.theme,
         display_name = EXCLUDED.display_name,
         streak_days = EXCLUDED.streak_days,
         last_study_date = EXCLUDED.last_study_date,
         updated_at = NOW()`,
      [
        text(settings.avatar, 'ゆ').slice(0, 2),
        settings.voiceGender === 'male' ? 'male' : 'female',
        theme,
        text(settings.displayName, '小林同学').slice(0, 40) || '小林同学',
        Math.max(0, Math.min(9999, Number(settings.streakDays) || 0)),
        text(settings.lastStudyDate).slice(0, 16),
      ],
    )
  }

  const getState = async () => {
    const [unitResult, wordResult, settingsResult] = await Promise.all([
      pool.query('SELECT id, name, description, color FROM units ORDER BY sort_order, created_at, id'),
      pool.query(`SELECT id, unit_id, term, reading, meaning, part_of_speech, example, example_reading,
        translation, mastered, starred, review_stage, last_reviewed_at, next_review_at,
        listening_wrong, meaning_wrong, listening_correct, meaning_correct,
        wrong_book, dictation_misses, error_reviewed,
        romaji, pronunciation_note, memory_tip, synonyms, similar_words, notes, created_at
        FROM words ORDER BY unit_id, sort_order, created_at, id`),
      pool.query('SELECT avatar, voice_gender, theme, display_name, streak_days, last_study_date FROM app_settings WHERE id = 1'),
    ])
    const wordsByUnit = new Map()
    for (const row of wordResult.rows) {
      const words = wordsByUnit.get(row.unit_id) || []
      words.push(mapWordRow(row))
      wordsByUnit.set(row.unit_id, words)
    }
    const theme = settingsResult.rows[0]?.theme
    return {
      units: unitResult.rows.map((unit) => ({ ...unit, words: wordsByUnit.get(unit.id) || [] })),
      settings: settingsResult.rows[0]
        ? {
          avatar: settingsResult.rows[0].avatar,
          voiceGender: settingsResult.rows[0].voice_gender,
          theme: theme === 'aka' || theme === 'ai' || theme === 'matcha' ? theme : 'matcha',
          displayName: settingsResult.rows[0].display_name || '小林同学',
          streakDays: Math.max(0, Number(settingsResult.rows[0].streak_days) || 0),
          lastStudyDate: String(settingsResult.rows[0].last_study_date || ''),
        }
        : { avatar: 'ゆ', voiceGender: 'female', theme: 'matcha', displayName: '小林同学', streakDays: 0, lastStudyDate: '' },
    }
  }

  /**
   * Upsert units/words/settings only.
   * Never orphan-delete: a stale phone/offline snapshot PUT must not wipe
   * units that were just imported on another device. Explicit deletes use
   * DELETE /api/units/:id and DELETE /api/words/:id.
   */
  const replaceState = async (input) => {
    const { units, settings } = validateState(input)
    const client = await pool.connect()
    const dropped = []
    try {
      await client.query('BEGIN')
      for (const [unitIndex, unit] of units.entries()) {
        const unitId = text(unit.id)
        await client.query(
          `INSERT INTO units (id, name, description, color, sort_order)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             description = EXCLUDED.description,
             color = EXCLUDED.color,
             sort_order = EXCLUDED.sort_order`,
          [unitId, text(unit.name), text(unit.description), text(unit.color, '#e6533f'), unitIndex],
        )
        // The unit upsert above holds its row lock until commit.
        const existing = await client.query('SELECT id, term, reading FROM words WHERE unit_id = $1', [unitId])
        const ids = new Map(existing.rows.map((w) => [`${w.term}\0${w.reading}`, w.id]))
        const prepared = prepareUnitWords(unit.words)
        dropped.push(...prepared.dropped.map((item) => ({ ...item, unitId })))
        const wordRows = []
        for (const [wordIndex, entry] of prepared.kept.entries()) {
          const existingId = ids.get(`${entry.term}\0${entry.reading}`)
          // Ignore stale copies with a different ID: never overwrite merged progress.
          if (existingId && existingId !== text(entry.word.id)) continue
          wordRows.push(buildWordParams(entry.word, unitId, wordIndex, entry.term, entry.reading, entry.lex))
        }
        if (wordRows.length) await upsertWordsBatch(client, wordRows)
      }
      await upsertSettings(client, settings)
      await client.query('COMMIT')
      const state = await getState()
      return dropped.length ? { ...state, droppedCount: dropped.length, dropped } : state
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  const patchSettings = async (settings) => {
    if (!settings || typeof settings !== 'object') throw new Error('INVALID_STATE')
    await upsertSettings(pool, settings)
    return (await getState()).settings
  }

  const patchWord = async (id, fields = {}) => {
    const wordId = text(id)
    if (!wordId) throw new Error('INVALID_WORD')
    const existing = await pool.query('SELECT * FROM words WHERE id = $1', [wordId])
    if (!existing.rows[0]) throw new Error('WORD_NOT_FOUND')
    const row = existing.rows[0]
    const merged = {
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
    await pool.query(wordUpsertSql, buildWordParams(merged, row.unit_id, row.sort_order || 0, term, text(lex.reading || merged.reading), lex))
    const next = await pool.query('SELECT * FROM words WHERE id = $1', [wordId])
    return mapWordRow(next.rows[0])
  }

  const mapPassageRow = (row, { light = false } = {}) => {
    // Light list rows already project metadata in SQL — avoid parsing full analysis JSON.
    if (light && row.sentence_count != null && row.analysis == null) {
      const status = row.status === 'processing' || row.status === 'error' ? row.status : 'ready'
      const progress = row.progress && typeof row.progress === 'object' ? row.progress : {}
      return {
        id: row.id,
        title: row.title,
        bookId: row.book_id || '',
        bookName: row.book_name || '',
        lessonId: row.lesson_id || '',
        lessonName: row.lesson_name || '',
        progress,
        status,
        statusText: row.status_text || '',
        createdAt: row.created_at.getTime(),
        sourceText: '',
        sentences: [],
        sentenceCount: Number(row.sentence_count) || 0,
      }
    }
    const analysis = row.analysis && typeof row.analysis === 'object' ? row.analysis : {}
    const sentences = Array.isArray(analysis.sentences) ? analysis.sentences : []
    const status = analysis.status === 'processing' || analysis.status === 'error' ? analysis.status : 'ready'
    const base = {
      id: row.id,
      title: row.title,
      bookId: analysis.bookId || '',
      bookName: analysis.bookName || '',
      lessonId: analysis.lessonId || '',
      lessonName: analysis.lessonName || '',
      progress: analysis.progress && typeof analysis.progress === 'object' ? analysis.progress : {},
      status,
      statusText: analysis.statusText || '',
      createdAt: row.created_at.getTime(),
    }
    if (light) {
      return {
        ...base,
        sourceText: '',
        sentences: [],
        sentenceCount: sentences.length,
      }
    }
    const wordNotes = Array.isArray(analysis.wordNotes)
      ? analysis.wordNotes.slice(0, 40).map((note) => ({
        surface: text(note?.surface).slice(0, 40),
        partOfSpeech: text(note?.partOfSpeech).slice(0, 40),
        reading: text(note?.reading).slice(0, 40),
        explanation: text(note?.explanation).slice(0, 400),
      })).filter((note) => note.surface && note.explanation)
      : []
    return {
      ...base,
      sourceText: row.source_text,
      sentences,
      wordNotes,
      sentenceCount: sentences.length,
    }
  }

  const listPassages = async ({ light = false } = {}) => {
    const passageSql = light
      ? `SELECT id, title, created_at,
            COALESCE(analysis->>'bookId', '') AS book_id,
            COALESCE(analysis->>'bookName', '') AS book_name,
            COALESCE(analysis->>'lessonId', '') AS lesson_id,
            COALESCE(analysis->>'lessonName', '') AS lesson_name,
            COALESCE(analysis->>'status', 'ready') AS status,
            COALESCE(analysis->>'statusText', '') AS status_text,
            COALESCE(analysis->'progress', '{}'::jsonb) AS progress,
            CASE
              WHEN jsonb_typeof(analysis->'sentences') = 'array'
              THEN jsonb_array_length(analysis->'sentences')
              ELSE 0
            END AS sentence_count
         FROM passages
         ORDER BY sort_order, created_at, id`
      : 'SELECT id, title, source_text, analysis, created_at FROM passages ORDER BY sort_order, created_at, id'
    const [result, books, lessons] = await Promise.all([
      pool.query(passageSql),
      listPassageBooks(),
      listPassageLessons(),
    ])
    const passages = result.rows
      .filter((row) => row.id !== BOOKS_META_ID)
      .map((row) => mapPassageRow(row, { light }))
    return { passages, books, lessons: normalizePassageLessons({ lessons }, passages) }
  }

  const getPassage = async (id) => {
    const passageId = text(id)
    if (!passageId || passageId === BOOKS_META_ID) throw new Error('INVALID_PASSAGE')
    const result = await pool.query(
      'SELECT id, title, source_text, analysis, created_at FROM passages WHERE id = $1',
      [passageId],
    )
    if (!result.rows[0]) throw new Error('PASSAGE_NOT_FOUND')
    return mapPassageRow(result.rows[0], { light: false })
  }

  const passageAnalysisPayload = (passage) => {
    const sentences = Array.isArray(passage.sentences)
      ? passage.sentences.filter((item) => {
        const line = text(item?.text)
        return line && !looksLikeErrorDocument(line) && line !== '（正在识别课文…）'
      }).slice(0, 80).map((item) => ({
        id: text(item?.id).slice(0, 40),
        text: text(item?.text).slice(0, 500),
        reading: text(item?.reading).slice(0, 500),
        translation: text(item?.translation).slice(0, 800),
        tokens: Array.isArray(item?.tokens)
          ? item.tokens.slice(0, 60).map((token) => ({
            surface: text(token?.surface).slice(0, 80),
            reading: text(token?.reading).slice(0, 80),
            meaning: text(token?.meaning).slice(0, 120),
          })).filter((token) => token.surface)
          : [],
        grammar: Array.isArray(item?.grammar)
          ? item.grammar.slice(0, 8).map((point) => ({
            name: text(point?.name).slice(0, 80),
            pattern: text(point?.pattern).slice(0, 120),
            explanation: text(point?.explanation).slice(0, 400),
          })).filter((point) => point.name)
          : [],
        wordNotes: Array.isArray(item?.wordNotes)
          ? item.wordNotes.slice(0, 24).map((note) => ({
            surface: text(note?.surface).slice(0, 40),
            partOfSpeech: text(note?.partOfSpeech).slice(0, 40),
            reading: text(note?.reading).slice(0, 40),
            explanation: text(note?.explanation).slice(0, 400),
          })).filter((note) => note.surface && note.explanation)
          : [],
      }))
      : []
    const wordNotes = Array.isArray(passage.wordNotes)
      ? passage.wordNotes.slice(0, 40).map((note) => ({
        surface: text(note?.surface).slice(0, 40),
        partOfSpeech: text(note?.partOfSpeech).slice(0, 40),
        reading: text(note?.reading).slice(0, 40),
        explanation: text(note?.explanation).slice(0, 400),
      })).filter((note) => note.surface && note.explanation)
      : sentences.flatMap((item) => item.wordNotes || []).slice(0, 40)
    const progress = passage.progress && typeof passage.progress === 'object' ? passage.progress : {}
    return {
      sentences,
      wordNotes,
      bookId: text(passage.bookId).slice(0, 40),
      bookName: text(passage.bookName).slice(0, 80),
      lessonId: text(passage.lessonId).slice(0, 40),
      lessonName: text(passage.lessonName).slice(0, 80),
      progress,
      status: passage.status === 'processing' || passage.status === 'error' ? passage.status : 'ready',
      statusText: storeStatusText(passage.statusText),
    }
  }

  const upsertLessonRow = async (clientOrPool, lesson) => {
    const id = text(lesson?.id).slice(0, 40)
    const name = text(lesson?.name).slice(0, 80)
    if (!id || !name) return
    const bookId = text(lesson?.bookId).slice(0, 40)
    await clientOrPool.query(
      `INSERT INTO passage_lessons (id, book_id, name, sort_order)
       VALUES (
         $1, $2, $3,
         COALESCE((SELECT MAX(sort_order) + 1 FROM passage_lessons), 0)
       )
       ON CONFLICT (id) DO UPDATE SET
         book_id = EXCLUDED.book_id,
         name = EXCLUDED.name`,
      [id, bookId, name],
    )
  }

  /** Upsert passages + books/lessons tables; delete orphans instead of wiping the table. */
  const replacePassages = async (input) => {
    const passages = validatePassages(input)
    const books = normalizePassageBooks(input, passages)
    const lessons = normalizePassageLessons(input, passages)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const keepIds = []
      for (const [index, passage] of passages.entries()) {
        keepIds.push(text(passage.id))
        await client.query(
          `INSERT INTO passages (id, title, source_text, analysis, sort_order, created_at)
           VALUES ($1, $2, $3, $4, $5, COALESCE($6, NOW()))
           ON CONFLICT (id) DO UPDATE SET
             title = EXCLUDED.title,
             source_text = EXCLUDED.source_text,
             analysis = EXCLUDED.analysis,
             sort_order = EXCLUDED.sort_order`,
          [text(passage.id), storePassageTitle(passage.title), storePassageSource(passage.sourceText),
            JSON.stringify(passageAnalysisPayload(passage)), index, timestamp(passage.createdAt)],
        )
      }
      await writePassageBooks(client, books)
      await writePassageLessons(client, lessons)
      await client.query('DELETE FROM passages WHERE id = $1 OR NOT (id = ANY($2::text[]))', [BOOKS_META_ID, keepIds])
      await client.query('COMMIT')
      return listPassages({ light: false })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  const upsertPassage = async (passage) => {
    if (!passage || !text(passage.id) || !text(passage.title)) throw new Error('INVALID_PASSAGE')
    const existing = await pool.query(
      'SELECT id, title, sort_order, created_at, analysis, source_text FROM passages WHERE id = $1',
      [text(passage.id)],
    )
    const sortOrder = existing.rows[0]?.sort_order ?? 0
    // 前端列表常先拉 light 行（sentences 为空）；若直接回写会把已入库的逐词解析清空
    let nextPassage = passage
    const incomingSentences = Array.isArray(passage.sentences) ? passage.sentences : []
    if (!incomingSentences.length && existing.rows[0]) {
      const prev = mapPassageRow(existing.rows[0], { light: false })
      if ((prev.sentences || []).length) {
        nextPassage = {
          ...prev,
          ...passage,
          sentences: prev.sentences,
          wordNotes: Array.isArray(passage.wordNotes) && passage.wordNotes.length
            ? passage.wordNotes
            : prev.wordNotes,
          sourceText: text(passage.sourceText) || prev.sourceText,
          progress: passage.progress && typeof passage.progress === 'object'
            ? passage.progress
            : prev.progress,
        }
      }
    }
    await pool.query(
      `INSERT INTO passages (id, title, source_text, analysis, sort_order, created_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, NOW()))
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         source_text = EXCLUDED.source_text,
         analysis = EXCLUDED.analysis`,
      [text(nextPassage.id), storePassageTitle(nextPassage.title), storePassageSource(nextPassage.sourceText),
        JSON.stringify(passageAnalysisPayload(nextPassage)), sortOrder,
        timestamp(nextPassage.createdAt) || existing.rows[0]?.created_at || null],
    )
    if (text(nextPassage.lessonId) && text(nextPassage.lessonName)) {
      await upsertLessonRow(pool, {
        id: nextPassage.lessonId,
        bookId: nextPassage.bookId,
        name: nextPassage.lessonName,
      })
    }
    return getPassage(text(nextPassage.id))
  }

  const patchPassageProgress = async (id, progress) => {
    const passageId = text(id)
    if (!passageId || passageId === BOOKS_META_ID) throw new Error('INVALID_PASSAGE')
    const result = await pool.query('SELECT analysis FROM passages WHERE id = $1', [passageId])
    if (!result.rows[0]) throw new Error('PASSAGE_NOT_FOUND')
    const analysis = result.rows[0].analysis && typeof result.rows[0].analysis === 'object' ? result.rows[0].analysis : {}
    const nextProgress = progress && typeof progress === 'object' ? progress : {}
    await pool.query(
      'UPDATE passages SET analysis = $2::jsonb WHERE id = $1',
      [passageId, JSON.stringify({ ...analysis, progress: nextProgress })],
    )
    return getPassage(passageId)
  }

  const replacePassageBooks = async (booksInput, lessonsInput) => {
    const books = normalizePassageBooks({ books: booksInput }, [])
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await writePassageBooks(client, books)
      let lessons
      if (lessonsInput !== undefined) {
        lessons = normalizePassageLessons({ lessons: lessonsInput }, [])
        await writePassageLessons(client, lessons)
      } else {
        lessons = await listPassageLessons()
      }
      await client.query('DELETE FROM passages WHERE id = $1', [BOOKS_META_ID])
      await client.query('COMMIT')
      return { books, lessons }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  const deletePassage = async (id) => {
    const passageId = text(id)
    if (!passageId || passageId === BOOKS_META_ID) throw new Error('INVALID_PASSAGE')
    const result = await pool.query('DELETE FROM passages WHERE id = $1 RETURNING id', [passageId])
    if (!result.rows[0]) throw new Error('PASSAGE_NOT_FOUND')
    return { id: passageId }
  }

  /** 用 source_markdown 重解析，修旧课里 `**句型公式**:` / 缺 —— 例句等；保持原 lesson/point id 以免进度对不上 */
  const remapGrammarIds = (parsed, storedId) => {
    const lessonId = text(storedId).slice(0, 80)
    if (!parsed?.parts?.length || !lessonId) return parsed
    return {
      ...parsed,
      id: lessonId,
      parts: parsed.parts.map((part, partIndex) => {
        const partId = `${lessonId}-part-${partIndex + 1}`
        return {
          ...part,
          id: partId,
          points: (part.points || []).map((point) => {
            const pointId = `${lessonId}-p${point.index}`
            return {
              ...point,
              id: pointId,
              questions: (point.questions || []).map((question, qIndex) => {
                const num = String(question.id || '').match(/q(\d+)$/i)?.[1] || String(qIndex + 1)
                return { ...question, id: `${pointId}-q${num}` }
              }),
            }
          }),
        }
      }),
    }
  }

  const mapGrammarRow = (row) => {
    const content = row.content && typeof row.content === 'object' ? row.content : {}
    const sourceMarkdown = text(row.source_markdown)
    let parts = Array.isArray(content.parts) ? content.parts : []
    let summary = text(content.summary || row.summary)
    let title = text(content.title || row.title) || '语法课'
    if (sourceMarkdown) {
      try {
        const reparsed = parseGrammarMarkdown(sourceMarkdown, text(row.source_name) || text(content.sourceName) || '')
        if (reparsed?.parts?.length) {
          const remapped = remapGrammarIds(reparsed, row.id)
          parts = remapped.parts
          if (remapped.summary) summary = text(remapped.summary)
          if (remapped.title) title = text(remapped.title) || title
        }
      } catch {
        // keep stored content
      }
    }
    const lesson = {
      id: row.id,
      course: text(content.course || row.course),
      unit: Number(content.unit ?? row.unit_no) || 0,
      unitTitle: text(content.unitTitle || row.unit_title),
      lesson: Number(content.lesson ?? row.lesson_no) || 0,
      title,
      summary,
      parts,
      sourceName: text(content.sourceName || row.source_name) || undefined,
    }
    return {
      lesson,
      progress: validateGrammarProgress(row.progress),
      sourceMarkdown,
      updatedAt: row.updated_at?.getTime?.() || Date.now(),
    }
  }

  const listGrammarLessons = async () => {
    const result = await pool.query(
      `SELECT id, course, unit_no, unit_title, lesson_no, title, summary, source_name,
              source_markdown, content, progress, sort_order, created_at, updated_at
       FROM grammar_lessons
       ORDER BY course, unit_no, lesson_no, sort_order, created_at, id`,
    )
    const lessons = []
    const progress = {}
    for (const row of result.rows) {
      const mapped = mapGrammarRow(row)
      lessons.push(mapped.lesson)
      progress[mapped.lesson.id] = mapped.progress
    }
    return { lessons, progress }
  }

  const getGrammarLesson = async (id) => {
    const lessonId = text(id)
    if (!lessonId) throw new Error('INVALID_GRAMMAR_LESSON')
    const result = await pool.query(
      `SELECT id, course, unit_no, unit_title, lesson_no, title, summary, source_name,
              source_markdown, content, progress, sort_order, created_at, updated_at
       FROM grammar_lessons WHERE id = $1`,
      [lessonId],
    )
    if (!result.rows[0]) throw new Error('GRAMMAR_NOT_FOUND')
    return mapGrammarRow(result.rows[0])
  }

  const upsertGrammarLesson = async (input) => {
    const lesson = validateGrammarLesson(input?.lesson || input)
    const progress = validateGrammarProgress(input?.progress)
    const sourceMarkdown = text(input?.sourceMarkdown).slice(0, 200_000)
    const sortOrder = Number.isFinite(Number(input?.sortOrder)) ? Number(input.sortOrder) : Number(lesson.lesson) || 0
    const course = text(lesson.course).slice(0, 80)
    const unitNo = Number(lesson.unit) || 0
    const lessonNo = Number(lesson.lesson) || 0
    const lessonId = text(lesson.id).slice(0, 80)
    await pool.query(
      `INSERT INTO grammar_lessons (
         id, course, unit_no, unit_title, lesson_no, title, summary, source_name,
         source_markdown, content, progress, sort_order, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         course = EXCLUDED.course,
         unit_no = EXCLUDED.unit_no,
         unit_title = EXCLUDED.unit_title,
         lesson_no = EXCLUDED.lesson_no,
         title = EXCLUDED.title,
         summary = EXCLUDED.summary,
         source_name = EXCLUDED.source_name,
         source_markdown = CASE
           WHEN EXCLUDED.source_markdown = '' THEN grammar_lessons.source_markdown
           ELSE EXCLUDED.source_markdown
         END,
         content = EXCLUDED.content,
         progress = CASE
           WHEN $13::boolean THEN EXCLUDED.progress
           ELSE grammar_lessons.progress
         END,
         sort_order = EXCLUDED.sort_order,
         updated_at = NOW()`,
      [
        lessonId,
        course,
        unitNo,
        text(lesson.unitTitle).slice(0, 80),
        lessonNo,
        text(lesson.title).slice(0, 120),
        text(lesson.summary).slice(0, 500),
        text(lesson.sourceName).slice(0, 120),
        sourceMarkdown,
        JSON.stringify(lesson),
        JSON.stringify(progress),
        sortOrder,
        Boolean(input?.replaceProgress),
      ],
    )
    // 同课程同课号只留当前这份，清掉历史错位/【语法课】前缀造成的重复卡
    if (lessonNo > 0) {
      await pool.query(
        `DELETE FROM grammar_lessons
         WHERE course = $1 AND unit_no = $2 AND lesson_no = $3 AND id <> $4`,
        [course, unitNo, lessonNo, lessonId],
      )
    }
    return getGrammarLesson(lessonId)
  }

  /** 清理同课程同课号的重复语法卡：保留最新且标题与课号一致的一份。 */
  const dedupeGrammarLessons = async () => {
    const result = await pool.query(
      `SELECT id, course, unit_no, lesson_no, title, updated_at
       FROM grammar_lessons
       WHERE lesson_no > 0
       ORDER BY course, unit_no, lesson_no, updated_at DESC NULLS LAST, id`,
    )
    const keep = new Set()
    const remove = []
    const titleMatches = (title, lessonNo) => {
      const n = Number(String(title || '').match(/第\s*(\d+)\s*课/)?.[1] || 0)
      return n === lessonNo
    }
    const groups = new Map()
    for (const row of result.rows) {
      const key = `${row.course}|${row.unit_no}|${row.lesson_no}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(row)
    }
    for (const rows of groups.values()) {
      if (rows.length === 1) {
        keep.add(rows[0].id)
        continue
      }
      const preferred = rows.find((row) => titleMatches(row.title, Number(row.lesson_no))) || rows[0]
      keep.add(preferred.id)
      for (const row of rows) {
        if (row.id !== preferred.id) remove.push(row.id)
      }
    }
    for (const id of remove) {
      await pool.query('DELETE FROM grammar_lessons WHERE id = $1', [id])
    }
    return { removed: remove.length, kept: keep.size }
  }

  const patchGrammarProgress = async (id, progressInput) => {
    const lessonId = text(id)
    if (!lessonId) throw new Error('INVALID_GRAMMAR_LESSON')
    const progress = validateGrammarProgress(progressInput)
    const result = await pool.query(
      `UPDATE grammar_lessons
       SET progress = $2::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING id`,
      [lessonId, JSON.stringify(progress)],
    )
    if (!result.rows[0]) throw new Error('GRAMMAR_NOT_FOUND')
    return getGrammarLesson(lessonId)
  }

  const deleteGrammarLesson = async (id) => {
    const lessonId = text(id)
    if (!lessonId) throw new Error('INVALID_GRAMMAR_LESSON')
    const result = await pool.query('DELETE FROM grammar_lessons WHERE id = $1 RETURNING id', [lessonId])
    if (!result.rows[0]) throw new Error('GRAMMAR_NOT_FOUND')
    return { id: lessonId }
  }

  const seedDefaultGrammarLessons = async () => {
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM grammar_lessons')
    if ((count.rows[0]?.count || 0) > 0) return
    const candidates = [
      path.join(dirname, 'content', 'grammar', 'L02_電気屋で.md'),
      path.join(dirname, 'content', 'grammar', 'L02.md'),
    ]
    for (const filePath of candidates) {
      try {
        const raw = await fs.readFile(filePath, 'utf8')
        const lesson = parseGrammarMarkdown(raw, path.basename(filePath))
        if (!lesson) continue
        await upsertGrammarLesson({
          lesson,
          sourceMarkdown: raw,
          progress: { points: {} },
          replaceProgress: true,
          sortOrder: lesson.lesson || 2,
        })
        return
      } catch {
        // try next candidate
      }
    }
  }

  /** Clear units/words/passages/books; keep app_settings. */
  const wipeLearningData = async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('DELETE FROM words')
      await client.query('DELETE FROM units')
      await client.query('DELETE FROM passages')
      await client.query('DELETE FROM passage_lessons')
      await client.query('DELETE FROM passage_books')
      await client.query('DELETE FROM grammar_lessons')
      await client.query('DELETE FROM passages WHERE id = $1', [BOOKS_META_ID]).catch(() => {})
      await client.query('COMMIT')
      return { ok: true }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }


  // Incomplete = missing any core upload field (单词/假名/罗马音/中文释义/例句).
  // Optional columns (记忆技巧/同义词/形近词等) are never required.
  const incompleteCoreSql = `
       (
         btrim(COALESCE(w.meaning, '')) = ''
         OR w.meaning ~ '(待补充|未知|不明|暂无|未查询|词义缺失)'
         OR lower(w.meaning) IN ('unknown', 'n/a', 'none')
         OR w.meaning !~ '[一-鿿]'
         OR btrim(COALESCE(w.reading, '')) = ''
         OR w.reading !~ '[ぁ-んァ-ン]'
         OR btrim(COALESCE(w.romaji, '')) = ''
         OR btrim(COALESCE(w.example, '')) = ''
         OR w.example ~ 'を勉強します'
       )`

  const listIncompleteWords = async (limit = 20) => {
    const result = await pool.query(
      `SELECT w.id, w.unit_id, w.term, w.reading, w.meaning, w.romaji, w.example,
              w.part_of_speech, w.example_reading, w.translation, u.name AS unit_name
       FROM words w JOIN units u ON u.id = w.unit_id
       WHERE ${incompleteCoreSql}
       ORDER BY u.sort_order, w.sort_order, w.id
       LIMIT $1`,
      [Math.max(1, Math.min(Number(limit) || 20, 50))],
    )
    return result.rows.map((row) => ({
      id: row.id,
      unitId: row.unit_id,
      unitName: row.unit_name,
      term: row.term,
      reading: row.reading,
      meaning: row.meaning,
      romaji: row.romaji || '',
      example: row.example || '',
      partOfSpeech: row.part_of_speech || '',
      exampleReading: row.example_reading || '',
      translation: row.translation || '',
    }))
  }

  const countIncompleteWords = async () => {
    const result = await pool.query(
      `SELECT COUNT(*)::int AS count FROM words w WHERE ${incompleteCoreSql}`,
    )
    return result.rows[0]?.count || 0
  }

  const updateWordLexicon = async (id, fields) => {
    const result = await pool.query(
      `UPDATE words
       SET term = COALESCE(NULLIF($2, ''), term),
           reading = $3, meaning = $4, part_of_speech = $5, example = $6,
           example_reading = $7, translation = $8, romaji = COALESCE(NULLIF($9, ''), romaji)
       WHERE id = $1
       RETURNING *`,
      [
        text(id),
        text(fields.term).slice(0, 40),
        text(fields.reading).slice(0, 80),
        text(fields.meaning).slice(0, 80),
        text(fields.partOfSpeech).slice(0, 40),
        text(fields.example).slice(0, 200),
        text(fields.exampleReading).slice(0, 200),
        text(fields.translation).slice(0, 200),
        text(fields.romaji).slice(0, 120),
      ],
    )
    return result.rows[0] ? mapWordRow(result.rows[0]) : null
  }

  const unitHasTerm = async (unitId, term, excludeId) => {
    const result = await pool.query(
      'SELECT 1 FROM words WHERE unit_id = $1 AND term = $2 AND id <> $3 LIMIT 1',
      [text(unitId), text(term), text(excludeId)],
    )
    return result.rows.length > 0
  }

  const deleteWord = async (id) => {
    await pool.query('DELETE FROM words WHERE id = $1', [text(id)])
  }

  const createUnit = async ({ id, name, description, color, sortOrder } = {}) => {
    const unitId = text(id)
    const unitName = text(name)
    if (!unitId || !unitName) throw new Error('INVALID_UNIT')
    let order = Number.isInteger(sortOrder) ? sortOrder : null
    if (order === null) {
      const max = await pool.query('SELECT COALESCE(MAX(sort_order), -1)::int AS max FROM units')
      order = (max.rows[0]?.max ?? -1) + 1
    }
    await pool.query(
      `INSERT INTO units (id, name, description, color, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         color = EXCLUDED.color,
         sort_order = EXCLUDED.sort_order`,
      [unitId, unitName, text(description), text(color, '#e6533f'), order],
    )
    return {
      id: unitId,
      name: unitName,
      description: text(description),
      color: text(color, '#e6533f'),
      words: [],
    }
  }

  const patchUnit = async (id, fields = {}) => {
    const unitId = text(id)
    if (!unitId) throw new Error('INVALID_UNIT')
    const existing = await pool.query('SELECT id, name, description, color FROM units WHERE id = $1', [unitId])
    if (!existing.rows[0]) throw new Error('UNIT_NOT_FOUND')
    const row = existing.rows[0]
    const name = fields.name !== undefined ? text(fields.name) : row.name
    if (!name) throw new Error('INVALID_UNIT')
    const description = fields.description !== undefined ? text(fields.description) : row.description
    const color = fields.color !== undefined ? text(fields.color, row.color) : row.color
    await pool.query(
      'UPDATE units SET name = $2, description = $3, color = $4 WHERE id = $1',
      [unitId, name, description, color],
    )
    return { id: unitId, name, description, color }
  }

  const deleteUnit = async (id) => {
    const unitId = text(id)
    if (!unitId) throw new Error('INVALID_UNIT')
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM units')
    if ((count.rows[0]?.count || 0) <= 1) throw new Error('LAST_UNIT')
    const result = await pool.query('DELETE FROM units WHERE id = $1 RETURNING id', [unitId])
    if (!result.rows[0]) throw new Error('UNIT_NOT_FOUND')
    return { id: unitId }
  }

  const appendWords = async (unitId, words = []) => {
    const id = text(unitId)
    if (!id) throw new Error('INVALID_UNIT')
    const unit = await pool.query('SELECT id FROM units WHERE id = $1', [id])
    if (!unit.rows[0]) throw new Error('UNIT_NOT_FOUND')
    const prepared = prepareUnitWords(words)
    const max = await pool.query('SELECT COALESCE(MAX(sort_order), -1)::int AS max FROM words WHERE unit_id = $1', [id])
    let sortOrder = (max.rows[0]?.max ?? -1) + 1
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // Serialize imports for this unit, including concurrent requests.
      await client.query('SELECT id FROM units WHERE id = $1 FOR UPDATE', [id])
      const wordRows = []
      for (const entry of prepared.kept) {
        wordRows.push(buildWordParams(entry.word, id, sortOrder, entry.term, entry.reading, entry.lex))
        sortOrder += 1
      }
      // Importing again must never reset the saved learning progress.
      const insertedIds = new Set()
      for (const row of wordRows) {
        const result = await client.query(wordUpsertSql.replace(wordUpsertConflictSql,
          'ON CONFLICT DO NOTHING RETURNING id'), row)
        if (result.rows[0]) insertedIds.add(result.rows[0].id)
      }
      prepared.kept = prepared.kept.filter((entry) => {
        if (insertedIds.has(text(entry.word.id))) return true
        prepared.dropped.push({ id: text(entry.word.id), term: entry.term, reason: 'duplicate_existing' })
        return false
      })
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    const keptIds = prepared.kept.map((entry) => text(entry.word.id))
    let saved = []
    if (keptIds.length) {
      const result = await pool.query(
        `SELECT id, unit_id, term, reading, meaning, part_of_speech, example, example_reading,
          translation, mastered, starred, review_stage, last_reviewed_at, next_review_at,
          listening_wrong, meaning_wrong, listening_correct, meaning_correct,
          wrong_book, dictation_misses, error_reviewed,
          romaji, pronunciation_note, memory_tip, synonyms, similar_words, notes, created_at
         FROM words WHERE unit_id = $1 AND id = ANY($2::text[])
         ORDER BY sort_order, created_at, id`,
        [id, keptIds],
      )
      saved = result.rows.map(mapWordRow)
    }
    return {
      words: saved,
      droppedCount: prepared.dropped.length,
      dropped: prepared.dropped,
    }
  }

  return {
    initialize, health, getState, replaceState, patchSettings, patchWord,
    listIncompleteWords, countIncompleteWords, updateWordLexicon, unitHasTerm, deleteWord,
    createUnit, patchUnit, deleteUnit, appendWords,
    listPassages, getPassage, replacePassages, upsertPassage, patchPassageProgress, replacePassageBooks, deletePassage,
    dedupePassageChapters, ensureLessonsFromPassages,
    listGrammarLessons, getGrammarLesson, upsertGrammarLesson, patchGrammarProgress, deleteGrammarLesson,
    dedupeGrammarLessons,
    wipeLearningData,
    close: () => pool.end(),
  }
}
