// Run against local PostgreSQL only. All fixtures live in a disposable schema.
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import pg from 'pg'
import { createDatabase } from '../database.mjs'
const url = new URL(process.env.KOTONOHA_TEST_DATABASE_URL)
assert(['127.0.0.1', 'localhost'].includes(url.hostname))
const schema = 'accounts_' + randomBytes(6).toString('hex')
const client = new pg.Client({ connectionString: url.href })
await client.connect()
await client.query('CREATE SCHEMA ' + schema)
url.searchParams.set('options', '-c search_path=' + schema)
const db = createDatabase(url.href)
const password = randomBytes(20).toString('hex')
let server
async function boot() {
  server = spawn(process.execPath, ['server.mjs'], {
    env: {
      USER: process.env.USER,
      DATABASE_URL: url.href,
      ACCESS_PASSWORD: password,
      PORT: '4217',
      HOST: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      if (String(chunk).includes('listening on')) resolve()
    })
    server.once('exit', () => reject(Error('server exited')))
  })
}
async function call(path, token, body, method = body ? 'POST' : 'GET', status = 200) {
  const r = await fetch('http://127.0.0.1:4217/api/' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '') },
    body: JSON.stringify(body),
  })
  assert.equal(r.status, status, method + ' ' + path + ' ' + r.status)
  return r.json().catch(() => null)
}
const login = async (username) => (await call('auth/login', null, { username, password })).token
try {
  await db.initialize()
  await db.replaceState({
    units: [
      {
        id: 'u',
        name: '第一课',
        words: [
          {
            id: 'w',
            term: '水',
            reading: 'みず',
            meaning: '水',
            mastered: true,
            notes: 'private',
            starred: true,
          },
        ],
      },
    ],
    settings: { displayName: '旧用户' },
  })
  await db.upsertPassage({
    id: 'p',
    title: '一',
    sourceText: '水です。',
    sentences: [],
    progress: { s1: { score: 95 } },
  })
  await boot()
  await call('tts', null, undefined, 'GET', 401)
  await call('state', null, undefined, 'GET', 401)
  const admin = await login('admin')
  const owner = await call('state', admin)
  assert.equal(owner.units[0].words[0].notes, 'private')
  assert.equal(owner.settings.displayName, '旧用户')
  const { id } = await call('admin/users', admin, { username: 'alice', password }, 'POST', 201)
  await call('admin/users', admin, { username: 'bob', password }, 'POST', 201)
  const a = await login('alice'),
    b = await login('bob')
  await call('admin/users', a, undefined, 'GET', 403)
  await call('words/w', a, undefined, 'DELETE', 403)
  await call('words/w', a, { term: '変更' }, 'PATCH', 403)
  await call('state', a, owner, 'PUT', 403)
  await call('passages/p', a, {}, 'PUT', 403)
  await call('units', a, {}, 'POST', 403)
  await Promise.all([
    call('words/w', a, { mastered: true, notes: 'alice', lastReviewedAt: 500 }, 'PATCH'),
    call('words/w', a, { starred: true }, 'PATCH'),
    call('settings', a, { displayName: 'Alice' }, 'PATCH'),
    call('passages/p/progress', a, { progress: { x: { score: 70 } } }, 'PATCH'),
  ])
  await call('words/w', a, { lastReviewedAt: 450 }, 'PATCH', 409)
  const ga = await call('grammar', a)
  const gid = encodeURIComponent(ga.lessons[0].id)
  await call('grammar/' + gid + '/progress', a, { progress: { points: { x: { correct: 1 } } } }, 'PATCH')
  assert.equal((await call('grammar/' + gid, a)).progress.points.x.correct, 1)
  assert.deepEqual((await call('grammar/' + gid, b)).progress.points, {})
  assert.equal((await call('passages/p', a)).passage.progress.x.score, 70)
  assert.deepEqual((await call('passages', b)).passages[0].progress, {})
  const state = await call('state', a)
  assert.equal(state.settings.displayName, 'Alice')
  assert.equal(state.units[0].words[0].starred, true)
  assert.equal(state.units[0].words[0].notes, 'alice')
  const bob = await call('state', b)
  assert.equal(bob.units[0].words[0].mastered, false)
  assert.equal(bob.units[0].words[0].notes, '')
  assert.equal(bob.settings.displayName, 'bob')
  await call('admin/users/' + id, admin, { action: 'disable' }, 'PATCH')
  await call('state', a, undefined, 'GET', 401)
  await call('auth/login', null, { username: 'alice', password }, 'POST', 401)
  await call('admin/users/' + id, admin, { action: 'enable' }, 'PATCH')
  const a2 = await login('alice')
  await call('admin/users/' + id, admin, { action: 'reset', password: password + 'x' }, 'PATCH')
  await call('state', a2, undefined, 'GET', 401)
  await call('auth/password', b, { current: password, password: password + 'y' })
  await call('state', b, undefined, 'GET', 401)
  server.kill()
  await once(server, 'exit')
  await boot()
  const a3 = (await call('auth/login', null, { username: 'alice', password: password + 'x' })).token
  assert.equal((await call('state', a3)).units[0].words[0].notes, 'alice')
  await call('auth/logout', a3, {})
  await call('state', a3, undefined, 'GET', 401)
  console.log('Account migration, restart, concurrency, session revocation and isolation passed')
} finally {
  server?.kill()
  await db.close()
  await client.query('DROP SCHEMA ' + schema + ' CASCADE')
  await client.end()
}
