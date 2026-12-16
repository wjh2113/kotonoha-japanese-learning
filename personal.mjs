import { transaction } from './accounts.mjs'
import { validMemory } from './word-progress.mjs'
import { validateGrammarProgress } from './database.mjs'

const blank = {
  mastered: false,
  starred: false,
  wrongBook: false,
  errorReviewed: false,
  dictationMisses: 0,
  listeningCorrect: 0,
  listeningWrong: 0,
  meaningCorrect: 0,
  meaningWrong: 0,
  notes: '',
  memory: undefined,
  lastReviewedAt: undefined,
  nextReviewAt: undefined,
  reviewStage: undefined,
}
const pick = (obj, keys) =>
  Object.fromEntries(Object.entries(obj || {}).filter(([k]) => Object.hasOwn(keys, k)))
const profile = {
  avatar: 'ゆ',
  voiceGender: 'female',
  theme: 'matcha',
  displayName: '',
  streakDays: 0,
  lastStudyDate: '',
}
const invalid = () => {
  throw Error('INVALID_WORD')
}
function checkPatch(fields) {
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'memory') {
      if (!validMemory(v)) invalid()
      fields.memory = validMemory(v)
    } else if (k === 'notes') {
      if (typeof v !== 'string' || v.length > 1000) invalid()
    } else if (typeof blank[k] === 'boolean') {
      if (typeof v !== 'boolean') invalid()
    } else if (!Number.isSafeInteger(v) || v < 0 || v > 8640000000000000) invalid()
  }
}
export function personal(pool, database) {
  async function progress(user, kind) {
    const result = await pool.query('SELECT item_id,data FROM user_' + kind + '_progress WHERE user_id=$1', [
      user.id,
    ])
    return new Map(result.rows.map((r) => [r.item_id, r.data]))
  }
  async function state(user, snapshot) {
    const [stored, words, settings] = await Promise.all([
      snapshot || database.getState(),
      progress(user, 'word'),
      pool.query('SELECT data FROM user_settings WHERE user_id=$1', [user.id]),
    ])
    stored.settings = { ...profile, displayName: user.username, ...settings.rows[0]?.data }
    for (const unit of stored.units)
      for (const word of unit.words) Object.assign(word, blank, words.get(word.id))
    return stored
  }
  async function settings(user, input) {
    const data = pick(input, profile)
    for (const [key, value] of Object.entries(data)) {
      if (typeof value !== typeof profile[key] || String(value).length > 128) throw Error('INVALID_STATE')
    }
    const result = await pool.query(
      `INSERT INTO user_settings VALUES($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET data=user_settings.data || EXCLUDED.data RETURNING data`,
      [user.id, data],
    )
    return result.rows[0].data
  }
  async function word(user, id, body) {
    const fields = pick(body, blank)
    checkPatch(fields)
    const shared = Object.fromEntries(Object.entries(body).filter(([key]) => !Object.hasOwn(blank, key)))
    if (Object.keys(shared).length) {
      if (user.role !== 'admin') throw Error('FORBIDDEN')
      await database.patchWord(id, shared)
    }
    return transaction(pool, async (db) => {
      const {
        rows: [item],
      } = await db.query('SELECT * FROM words WHERE id=$1 FOR KEY SHARE', [id])
      if (!item) throw Error('WORD_NOT_FOUND')
      const result = await db.query(
        `INSERT INTO user_word_progress VALUES($1,$2,$3)
        ON CONFLICT(user_id,item_id) DO UPDATE SET data=user_word_progress.data || EXCLUDED.data
        WHERE NOT (EXCLUDED.data ? 'lastReviewedAt') OR
          coalesce((user_word_progress.data->>'lastReviewedAt')::bigint,0) <= (EXCLUDED.data->>'lastReviewedAt')::bigint
        RETURNING data`,
        [user.id, id, fields],
      )
      if (!result.rowCount) throw Error('STALE_REVIEW')
      if (fields.memory && fields.lastReviewedAt)
        await db.query('INSERT INTO user_word_reviews VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [
          user.id,
          id,
          new Date(fields.lastReviewedAt),
          fields.memory.scheduled_days > 0,
          fields.memory,
        ])
      return { ...database.mapWordRow(item), ...blank, ...result.rows[0].data }
    })
  }
  async function save(user, kind, id, input) {
    const data = kind === 'grammar' ? validateGrammarProgress(input) : input
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('INVALID_PASSAGE')
    await pool.query(
      `INSERT INTO user_${kind}_progress VALUES($1,$2,$3)
      ON CONFLICT(user_id,item_id) DO UPDATE SET data=EXCLUDED.data`,
      [user.id, id, data],
    )
    return data
  }
  async function passages(user, options) {
    const list = await database.listPassages(options)
    const map = await progress(user, 'passage')
    for (const row of list.passages) row.progress = map.get(row.id) || {}
    return list
  }
  async function passage(user, id, input) {
    const row = await database.getPassage(id)
    row.progress =
      input === undefined
        ? (await progress(user, 'passage')).get(id) || {}
        : await save(user, 'passage', id, input)
    return row
  }
  async function grammar(user, id, input) {
    if (!id) {
      const { lessons } = await database.listGrammarLessons()
      return { lessons, progress: Object.fromEntries(await progress(user, 'grammar')) }
    }
    const { lesson } = await database.getGrammarLesson(id)
    const data =
      input === undefined
        ? (await progress(user, 'grammar')).get(id) || { points: {} }
        : await save(user, 'grammar', id, input)
    return { lesson, progress: data }
  }
  return { state, settings, word, passages, passage, grammar }
}
