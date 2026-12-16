import { useState } from 'react'
import { apiFetch } from './api'
import { session, isAdmin, leave } from './session'
import { retryWords } from './word-sync'

type User = {
  id: number
  username: string
  role: string
  disabled: boolean
  sessions: number
  calls: number
  reviews: number
}
type Log = { username: string; created_at: string; action: string }
const names: Record<string, string> = {
  create: '创建账号',
  disable: '停用',
  enable: '启用',
  reset: '重置密码',
  revoke: '撤销登录',
  login: '登录',
  password: '修改密码',
}
export function AccountPanel() {
  const [rows, setRows] = useState<User[]>([])
  const [logs, setLogs] = useState<Log[]>([])
  const [mode, setMode] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [reset, setReset] = useState<User>()
  const endpoint = '/api/admin/users'
  async function request(url: string, body?: object, method = 'POST') {
    const r = await apiFetch(
      url,
      body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {},
    )
    const data = await r.json().catch(() => ({}))
    if (!r.ok) throw Error(data.error || '操作失败，请稍后重试')
    return data
  }
  async function load() {
    const data = await request(endpoint)
    setRows(data.users)
    setLogs(data.logs)
  }
  async function run(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      await task()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }
  function toggle(name: string) {
    setReset(undefined)
    setMessage('')
    setMode(mode === name ? '' : name)
    if (name === 'admin' && mode !== name) void run(load)
  }
  async function change(user: User, action: string, password?: string) {
    if (!window.confirm('确认对 ' + user.username + ' 执行「' + names[action] + '」？')) return
    await request(endpoint + '/' + user.id, { action, password }, 'PATCH')
    setReset(undefined)
    await load()
    setMessage(names[action] + '成功')
  }
  return (
    <section className="settings-card account-panel">
      <div className="account-line">
        <strong>
          {session?.user.username} · {isAdmin ? '管理员' : '学员'}
        </strong>
        {isAdmin && <button onClick={() => toggle('admin')}>用户管理</button>}
        <button onClick={() => toggle('password')}>修改密码</button>
        <button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              if (!(await retryWords(setMessage))) throw Error('仍有未上传的学习记录，请联网后退出')
              await request('/api/auth/logout', {})
              leave()
            })
          }
        >
          退出登录
        </button>
      </div>
      {mode && (
        <form
          key={mode + (reset?.id || '')}
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget
            const values = new FormData(form)
            const password = String(values.get('password'))
            void run(async () => {
              if (mode === 'password') {
                if (!(await retryWords(setMessage))) throw Error('请联网同步后再修改密码')
                await request('/api/auth/password', { current: values.get('current'), password })
                leave()
              } else if (reset) await change(reset, 'reset', password)
              else {
                await request(endpoint, { username: values.get('username'), password })
                form.reset()
                await load()
                setMessage('学员账号已创建')
              }
            })
          }}
        >
          <p>
            {mode === 'password'
              ? '修改后所有设备需重新登录。'
              : reset
                ? '重置 ' + reset.username + ' 的密码'
                : '账号支持 3–32 位英文字母、数字、点、下划线和短横线。'}{' '}
            密码需 12–128 个字符。
          </p>
          <div className="account-line">
            {mode === 'password' ? (
              <input
                required
                name="current"
                autoComplete="current-password"
                type="password"
                placeholder="当前密码"
              />
            ) : (
              !reset && <input required name="username" autoComplete="off" placeholder="学员账号" />
            )}
            <input
              required
              type="password"
              name="password"
              minLength={12}
              maxLength={128}
              autoComplete="new-password"
              placeholder="新密码"
            />
            <button disabled={busy} className="primary-button">
              {mode === 'password' ? '保存密码' : reset ? '确认重置' : '创建学员'}
            </button>
            {reset && (
              <button type="button" onClick={() => setReset(undefined)}>
                取消
              </button>
            )}
          </div>
        </form>
      )}
      {message && <p role="status">{message}</p>}
      {mode === 'admin' && (
        <>
          {rows.map((u) => (
            <div className="account-line account-user" key={u.id}>
              <div>
                <b>
                  {u.username} · {u.disabled ? '已停用' : u.role === 'admin' ? '管理员' : '正常'}
                </b>
                <small>
                  {u.sessions} 个有效登录 · 今日服务请求 {u.calls} 次 · 累计复习 {u.reviews} 次
                </small>
              </div>
              {u.role === 'student' && (
                <>
                  <button
                    disabled={busy}
                    onClick={() => void run(() => change(u, u.disabled ? 'enable' : 'disable'))}
                  >
                    {u.disabled ? '启用' : '停用'}
                  </button>
                  <button disabled={busy} onClick={() => setReset(u)}>
                    重置密码
                  </button>
                  <button disabled={busy} onClick={() => void run(() => change(u, 'revoke'))}>
                    强制退出
                  </button>
                </>
              )}
            </div>
          ))}
          <details>
            <summary>最近操作记录</summary>
            {logs.map((l, i) => (
              <p key={i}>
                {new Date(l.created_at).toLocaleString()} · {l.username} · {names[l.action]}
              </p>
            ))}
          </details>
        </>
      )}
    </section>
  )
}
