import { session, leave } from './session'
import { Capacitor } from '@capacitor/core'

/** 安卓 APK（Capacitor WebView）里页面源是 https://localhost，API 要打到线上域名。 */
export const API_BASE = Capacitor.isNativePlatform() ? 'https://japan.aidigitcloud.cn' : ''

export function apiUrl(path: string) {
  return `${API_BASE}${path}`
}

export function getAccessToken() {
  return session?.token || ''
}

export async function apiFetch(url: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers)
  const token = getAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const response = await fetch(apiUrl(url), { ...options, headers })
  if (response.status === 401) {
    if (session) leave()
  }
  return response
}

export async function readApiJson<T = Record<string, unknown>>(
  response: Response,
  fallback = response.status >= 500 ? '服务暂时不可用，请稍后重试。' : '服务返回异常，请稍后重试。',
): Promise<T> {
  const text = await response.text()
  const trimmed = text.trim()
  if (/<\s*html\b/i.test(trimmed) || /502\s*Bad\s*Gateway/i.test(trimmed) || /nginx\/\d/i.test(trimmed)) {
    throw new Error(fallback)
  }
  try {
    return JSON.parse(trimmed) as T
  } catch {
    throw new Error(fallback)
  }
}
