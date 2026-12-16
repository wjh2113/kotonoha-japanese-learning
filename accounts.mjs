import { randomBytes, createHash, timingSafeEqual, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

const derive = promisify(scrypt)
const digest = (token) => createHash('sha256').update(token).digest('hex')
const sql = (name) => readFile(new URL('./db/' + name + '.sql', import.meta.url), 'utf8')
const valid = (value) =>
  typeof value === 'string' && value.length >= 12 && value.length <= 128 && value.trim().length >= 12
async function hash(password, salt = randomBytes(16).toString('hex')) {
  const key = await derive(password, salt, 64, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 })
  return salt + ':' + key.toString('hex')
}
async function matches(password, stored) {
  if (!valid(password)) return false
  return timingSafeEqual(Buffer.from(await hash(password, stored.split(':')[0])), Buffer.from(stored))
}
export async function transaction(pool, run) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await run(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}

export function accounts(app, rateLimit) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  const initialize = () =>
    transaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(730201)')
      await db.query(await sql('accounts'))
      if ((await db.query("SELECT id FROM users WHERE role='admin'")).rowCount) return
      const initial = process.env.ACCESS_PASSWORD
      if (!valid(initial)) throw Error('First startup requires a 12–128 character ACCESS_PASSWORD')
      const {
        rows: [owner],
      } = await db.query(
        "INSERT INTO users(username,password_hash,role) VALUES('admin',$1,'admin') RETURNING id",
        [await hash(initial)],
      )
      for (const statement of (await sql('migrate-owner')).split(';')) {
        if (statement.trim()) await db.query(statement, [owner.id])
      }
    })
  const audit = (db, actor, target, action) =>
    db.query('INSERT INTO audit_logs(actor,target,action) VALUES($1,$2,$3)', [actor, target, action])
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    next()
  })
  app.post('/api/auth/login', rateLimit(60000, 8), async (req, res) => {
    const name = String(req.body?.username ?? '')
      .trim()
      .toLowerCase()
    const {
      rows: [user],
    } = await pool.query('SELECT * FROM users WHERE username=$1', [name])
    if (!user || user.disabled || !(await matches(req.body?.password, user.password_hash)))
      return res.status(401).json({ message: '账号或密码错误，或账号已停用' })
    const token = randomBytes(32).toString('hex')
    const expiresAt = Date.now() + 7 * 86400000
    const created = await transaction(pool, async (db) => {
      await db.query('DELETE FROM user_sessions WHERE expires_at<=now()')
      const current = await db.query(
        'SELECT id FROM users WHERE id=$1 AND NOT disabled AND password_hash=$2 FOR UPDATE',
        [user.id, user.password_hash],
      )
      if (!current.rowCount) return false
      await db.query('INSERT INTO user_sessions VALUES($1,$2,$3)', [
        digest(token),
        user.id,
        new Date(expiresAt),
      ])
      await audit(db, user.id, user.id, 'login')
      return true
    })
    if (!created) return res.sendStatus(401)
    res.json({ ok: true, token, expiresAt, user: { id: user.id, username: name, role: user.role } })
  })
  app.use('/api', async (req, res, next) => {
    const token = req.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    req.digest = digest(token || '')
    const user =
      token &&
      (
        await pool.query(
          `SELECT u.id,username,role,expires_at FROM user_sessions s
      JOIN users u ON u.id=s.user_id WHERE digest=$1 AND NOT disabled AND expires_at>now()`,
          [req.digest],
        )
      ).rows[0]
    if (req.path === '/auth/check')
      return res.json({ required: true, ok: !!user, user, expiresAt: user && +user.expires_at })
    if (!user) return res.status(401).json({ error: '请重新登录' })
    req.user = user
    next()
  })
  app.post('/api/auth/logout', async (req, res) => {
    await pool.query('DELETE FROM user_sessions WHERE digest=$1', [req.digest])
    res.json({ ok: true })
  })
  app.post('/api/auth/password', rateLimit(60000, 8), async (req, res) => {
    const { current, password } = req.body ?? {}
    const id = req.user.id
    const ok = await transaction(pool, async (db) => {
      const {
        rows: [row],
      } = await db.query('SELECT password_hash FROM users WHERE id=$1 FOR UPDATE', [id])
      if (!valid(password) || !(await matches(current, row.password_hash))) return false
      await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await hash(password), id])
      await db.query('DELETE FROM user_sessions WHERE user_id=$1', [id])
      await audit(db, id, id, 'password')
      return true
    })
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: '原密码错误或新密码不符合要求' })
  })
  app.use('/api/admin', (req, res, next) => (req.user.role === 'admin' ? next() : res.sendStatus(403)))
  app.get('/api/admin/users', async (_req, res) => {
    const users = await pool.query(`SELECT id,username,role,disabled,
      (SELECT count(*) FROM user_sessions WHERE user_id=u.id AND expires_at>now()) sessions,
      (SELECT coalesce(sum(calls),0) FROM user_ai_usage WHERE user_id=u.id AND day=current_date) calls,
      (SELECT count(*) FROM user_word_reviews WHERE user_id=u.id) reviews
      FROM users u ORDER BY id`)
    const logs = await pool.query(`SELECT a.action,a.created_at,u.username FROM audit_logs a
      JOIN users u ON u.id=a.target ORDER BY a.id DESC LIMIT 20`)
    res.json({ users: users.rows, logs: logs.rows })
  })
  app.post('/api/admin/users', async (req, res) => {
    const username = String(req.body?.username || '')
      .trim()
      .toLowerCase()
    if (!/^[a-z0-9_.-]{3,32}$/.test(username) || !valid(req.body?.password))
      return res.status(400).json({ error: '请检查账号和密码格式' })
    const result = await transaction(pool, async (db) => {
      const {
        rows: [row],
      } = await db.query(
        "INSERT INTO users(username,password_hash,role) VALUES($1,$2,'student') ON CONFLICT DO NOTHING RETURNING id",
        [username, await hash(req.body.password)],
      )
      if (row) await audit(db, req.user.id, row.id, 'create')
      return row
    })
    res.status(result ? 201 : 409).json(result || { error: '账号已存在' })
  })
  app.patch('/api/admin/users/:id', async (req, res) => {
    const id = Number(req.params.id)
    const { action, password } = req.body ?? {}
    if (
      !Number.isSafeInteger(id) ||
      !['enable', 'disable', 'reset', 'revoke'].includes(action) ||
      (action === 'reset' && !valid(password))
    )
      return res.status(400).json({ error: '请求无效，请检查密码长度' })
    const ok = await transaction(pool, async (db) => {
      if (!(await db.query("SELECT id FROM users WHERE id=$1 AND role='student' FOR UPDATE", [id])).rowCount)
        return false
      if (action === 'reset')
        await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await hash(password), id])
      if (['disable', 'enable'].includes(action))
        await db.query('UPDATE users SET disabled=$1 WHERE id=$2', [action === 'disable', id])
      await db.query('DELETE FROM user_sessions WHERE user_id=$1', [id])
      await audit(db, req.user.id, id, action)
      return true
    })
    res.status(ok ? 200 : 404).json(ok ? { ok } : { error: '找不到学员' })
  })
  const quotas = { tts: 1000, transcribe: 200, enrich: 100, 'enrich-missing': 100, 'unit-theme': 100 }
  for (const [service, limit] of Object.entries(quotas)) {
    app.all('/api/' + service, async (req, res, next) => {
      if (req.user.role !== 'admin' && !['tts', 'transcribe'].includes(service)) return res.sendStatus(403)
      const result = await pool.query(
        `INSERT INTO user_ai_usage(user_id,service) VALUES($1,$2)
        ON CONFLICT(user_id,day,service) DO UPDATE SET calls=user_ai_usage.calls+1 WHERE user_ai_usage.calls<$3`,
        [req.user.id, service, limit],
      )
      if (!result.rowCount) return res.status(429).json({ error: '今日服务次数已用完' })
      next()
    })
  }
  return { pool, initialize }
}
