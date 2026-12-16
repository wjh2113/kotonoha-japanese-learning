import { scope } from './session'
import { apiFetch } from './api'
import type { Word } from './types'

const prefix = scope + 'kotonoha-patch:'
const writes = new Map<string, Promise<void>>()
type Queue = Partial<Word>[]
const pending = new Map<string, Queue>()
let revision = 0
export const wordRevision = () => revision

function store(id: string, value?: Queue) {
  if (value?.length) pending.set(id, value)
  else pending.delete(id)
  try {
    if (value?.length) localStorage.setItem(prefix + id, JSON.stringify(value))
    else localStorage.removeItem(prefix + id)
  } catch { /* In-memory retries remain available when storage is full. */ }
}

function flush(id: string, notify: (message: string) => void) {
  const active = writes.get(id)
  if (active) return active
  const request = (async () => {
    while (pending.has(id)) {
      const patch = pending.get(id)![0]
      const response = await apiFetch(`/api/words/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      })
      if (response.status === 409) notify('其他设备已有更新的进度，请同步词库')
      else if (response.status === 404) notify('该词已被删除')
      else if (!response.ok) throw new Error('WORD_SAVE_FAILED')
      store(id, pending.get(id)!.slice(1))
    }
  })().catch(() => notify('学习记录暂存本机，联网后重试')).finally(() => writes.delete(id))
  writes.set(id, request)
  return request
}

export function saveWord(id: string, changes: Partial<Word>, notify: (message: string) => void) {
  revision++
  store(id, [...(pending.get(id) ?? []), changes])
  return flush(id, notify)
}

export async function retryWords(notify: (message: string) => void) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      const id = key.slice(prefix.length)
      const queue = JSON.parse(localStorage.getItem(key) || '[]')
      if (!pending.has(id) && Array.isArray(queue) && queue.length) pending.set(id, queue)
    }
  } catch { /* Storage may be unavailable. */ }
  for (const id of pending.keys()) await flush(id, notify)
  return pending.size === 0
}
