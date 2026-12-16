export type Identity = { id: number; username: string; role: 'admin' | 'student' }
type Session = { token: string; user: Identity; expiresAt: number }
const key = 'kotonoha-session-v2'
function load(): Session | null {
  if (typeof window === 'undefined') return null
  try {
    return JSON.parse(localStorage.getItem(key) || 'null')
  } catch {
    return null
  }
}
// Pin all requests and storage keys to this document, even during a tab switch.
export const session = load()
export const scope = 'kotonoha:user:' + (session?.user?.id ?? 'guest') + ':'
export const isAdmin = session?.user?.role === 'admin'
export function enter(data: Session) {
  localStorage.removeItem('kotonoha-access-token')
  localStorage.setItem(key, JSON.stringify(data))
  location.reload()
}
export function leave() {
  if (session?.token === load()?.token) localStorage.removeItem(key)
  for (const name of Object.keys(localStorage)) if (name.startsWith(scope)) localStorage.removeItem(name)
  if (typeof indexedDB !== 'undefined') indexedDB.deleteDatabase(scope + 'kotonoha-offline-v1')
  if (typeof caches !== 'undefined') void caches.delete(scope + 'audio')
  sessionStorage.removeItem(scope + 'kotonoha.preferSpeechGateway')
  location.reload()
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', (event) => {
    if (event.key === key && load()?.token !== session?.token) location.reload()
  })
  if (session) window.setTimeout(leave, Math.max(0, session.expiresAt - Date.now()))
}
