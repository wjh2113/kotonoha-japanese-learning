import { scope, session, leave } from './session'
import { saveWord, retryWords, wordRevision } from './word-sync'
import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { CheckCircle2, PanelLeft, PanelLeftClose } from 'lucide-react'
import { apiFetch, apiUrl, getAccessToken } from './api'
import { initialUnits } from './data'
import { isPracticeOnlyClient } from './device'
import { HomeView } from './HomeView'
import { loadVocabState, saveVocabState } from './offline-cache'
import { SettingsContext, DEFAULT_SETTINGS } from './settings-context'
import type { AppSettings, Unit, View, Word } from './types'
import { DEFAULT_UNIT_THEME, fallbackUnitTheme, isPlaceholderTheme } from './theme'
import { recordQuizAnswer } from './quiz'
import { isCoreLexiconIncomplete } from './lexeme'
import {
  AccessGate, AppHeader, ConfirmDeleteUnitModal, DesktopTopBar, ImportModal,
  LibraryView, MobileTabBar, MobileTopBar, NewUnitModal, ReviewView, SettingsView, StudyView,
  TestView, WordbookView,
} from './app-views'
import { getReviewState, scheduleReview, touchStudyStreak, uid } from './utils'
import { canonicalLessonName } from './passage'
import { loadSpeechVoices, unlockSpeech } from './speech'
import type { DictationMode } from './DictationView'

const PassageView = lazy(() => import('./PassageView').then((module) => ({ default: module.PassageView })))
const DictationView = lazy(() => import('./DictationView').then((module) => ({ default: module.DictationView })))
const ErrorBookView = lazy(() => import('./ErrorBookView').then((module) => ({ default: module.ErrorBookView })))
const GrammarView = lazy(() => import('./GrammarView').then((module) => ({ default: module.GrammarView })))

const STORAGE_KEY = scope + 'kotonoha-units-v1'
const SETTINGS_KEY = scope + 'kotonoha-settings-v1'
const SIDEBAR_COLLAPSED_KEY = scope + 'kotonoha-sidebar-collapsed'
const COLORS = ['#dd5b43', '#668b87', '#d39a43', '#786f95', '#6d8d55']

function readSidebarCollapsed(): boolean {
  try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1' } catch { return false }
}

function writeSidebarCollapsed(collapsed: boolean) {
  try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0') } catch { /* ignore */ }
}

function normalizeSettings(raw?: Partial<AppSettings> | null): AppSettings {
  const next = { ...DEFAULT_SETTINGS, ...raw }
  const theme = next.theme
  if (theme !== 'aka' && theme !== 'ai' && theme !== 'matcha') next.theme = 'matcha'
  return next
}

function App() {
  const [auth, setAuth] = useState<'checking' | 'needed' | 'ok'>('checking')
  const [units, setUnits] = useState<Unit[]>(() => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '') } catch { return initialUnits }
  })
  const [unitId, setUnitId] = useState(units[0]?.id || '')
  const [view, setView] = useState<View>('home')
  const [grammarFocus, setGrammarFocus] = useState<{ lessonNo?: number; lessonId?: string } | null>(null)
  const [dictationMode, setDictationMode] = useState<DictationMode>('plan')
  const [dictationSeed, setDictationSeed] = useState<Word[]>([])
  const [selectedId, setSelectedId] = useState(units[0]?.words[0]?.id || '')
  const [search, setSearch] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [importUnitId, setImportUnitId] = useState(unitId)
  const [newUnitOpen, setNewUnitOpen] = useState(false)
  const [pendingDeleteUnit, setPendingDeleteUnit] = useState<Unit | null>(null)
  const [mobileNav, setMobileNav] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed)
  const [toast, setToast] = useState('')
  const [databaseReady, setDatabaseReady] = useState(false)
  const [enrichBusy, setEnrichBusy] = useState(false)
  const [enrichRemaining, setEnrichRemaining] = useState(0)
  const databaseErrorShown = useRef(false)
  const persistPaused = useRef(true)
  const persistBusy = useRef(false)
  const skipNextUnitsPersist = useRef(false)
  const serverSyncEnabled = useRef(false)
  const pendingPersist = useRef<{ units: Unit[]; settings: AppSettings } | null>(null)
  const themeRequested = useRef(new Set<string>())
  const practiceOnly = isPracticeOnlyClient()
  const [settings, setSettings] = useState<AppSettings>(() => {
    try {
      return normalizeSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) || ''))
    } catch {
      return DEFAULT_SETTINGS
    }
  })
  const unitsRef = useRef(units)
  const settingsRef = useRef(settings)
  const pullBusy = useRef(false)
  unitsRef.current = units
  settingsRef.current = settings

  const wordCountOf = (list: Unit[]) => list.reduce((sum, item) => sum + (item.words?.length || 0), 0)

  /** Pull authoritative vocab from server and refresh IndexedDB. Safe for phone (read-only). */
  const pullServerVocab = async (opts?: { quiet?: boolean; reason?: string }) => {
    if (pullBusy.current) return true
    pullBusy.current = true
    try {
      if (!await retryWords(setToast)) return true // Keep the offline copy until writes succeed.
      const revision = wordRevision()
      const response = await apiFetch('/api/state')
      if (!response.ok) throw new Error('DATABASE_READ_FAILED')
      const stored = await response.json() as { units?: Unit[]; settings?: AppSettings }
      if (wordRevision() !== revision) return true
      if (!Array.isArray(stored.units) || (!stored.units.length && !practiceOnly)) return false
      const prevWords = wordCountOf(unitsRef.current)
      const nextWords = wordCountOf(stored.units)
      const prevUnits = unitsRef.current.length
      persistPaused.current = true
      setUnits(stored.units)
      setSettings(normalizeSettings(stored.settings) || settingsRef.current)
      await saveVocabState(stored.units, normalizeSettings(stored.settings) || settingsRef.current)
      window.setTimeout(() => { persistPaused.current = false }, 0)
      if (!opts?.quiet && (nextWords > prevWords || stored.units.length > prevUnits)) {
        setToast(`已同步词库：${stored.units.length} 个单元 · ${nextWords} 词`)
      } else if (!opts?.quiet && opts?.reason === 'manual') {
        setToast(`词库已是最新：${stored.units.length} 个单元 · ${nextWords} 词`)
      }
      return true
    } catch {
      if (opts?.quiet) throw new Error('DATABASE_READ_FAILED')
      setToast('同步失败，仍使用本地缓存')
      return true
    } finally {
      pullBusy.current = false
    }
  }

  useEffect(() => {
    const theme = settings.theme || 'matcha'
    document.documentElement.dataset.theme = theme
    const colors: Record<string, string> = { aka: '#d85b45', ai: '#4b6a9e', matcha: '#5a8f6e' }
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colors[theme] || colors.matcha)
  }, [settings.theme])

  useEffect(() => {
    void loadSpeechVoices()
    const unlock = () => unlockSpeech()
    window.addEventListener('pointerdown', unlock, { once: true, passive: true })
    window.addEventListener('touchstart', unlock, { once: true, passive: true })
    window.addEventListener('click', unlock, { once: true })
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('touchstart', unlock)
      window.removeEventListener('click', unlock)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const check = async () => {
      try {
        const headers: HeadersInit = {}
        const token = getAccessToken()
        if (token) headers.Authorization = `Bearer ${token}`
        const response = await fetch(apiUrl('/api/auth/check'), { headers })
        const data = await response.json()
        if (cancelled) return
        if (session && (!data.ok || data.user?.id !== session.user.id || data.user?.role !== session.user.role)) return leave()
        setAuth(data.ok && session ? 'ok' : 'needed')
      } catch {
        // Offline: reuse prior token so cached vocab/passages remain reachable.
        if (!cancelled) setAuth(session && session.expiresAt > Date.now() ? 'ok' : 'needed')
      }
    }
    check()
    const recheck = () => { if (!document.hidden) void check() }
    document.addEventListener('visibilitychange', recheck)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [])

  const applyEnrichedWords = (words: Word[]) => {
    if (!words.length) return
    const byId = new Map(words.map((word) => [word.id, word]))
    setUnits((current) => current.map((unit) => ({
      ...unit,
      words: unit.words.map((word) => {
        const updated = byId.get(word.id)
        if (!updated) return word
        const next = { ...word }
        for (const key of ['term','reading','meaning','example','translation','exampleReading','partOfSpeech','romaji','memoryTip','pronunciationNote','similarWords','synonyms'] as const) {
          if (updated[key] != null) next[key] = updated[key]
        }
        return next
      }),
    })))
  }

  const runEnrichMissing = async (cancelled?: () => boolean) => {
    setEnrichBusy(true)
    try {
      for (let step = 0; step < 6; step += 1) {
        if (cancelled?.()) return
        const response = await apiFetch('/api/enrich-missing', { method: 'POST' })
        const data = await response.json().catch(() => ({})) as {
          words?: Word[]
          remaining?: number
          filled?: number
          error?: string
        }
        if (cancelled?.()) return
        if (Array.isArray(data.words) && data.words.length) applyEnrichedWords(data.words)
        const remaining = Number(data.remaining) || 0
        setEnrichRemaining(remaining)
        if (!response.ok) {
          if (remaining > 0) setToast(`自动补全暂停：${data.error || '请稍后重试或手动编辑词卡'}`)
          break
        }
        if (!remaining) break
        if (!data.filled && remaining > 0) {
          setToast(`仍有 ${remaining} 个词缺核心字段，可点编辑手动补全`)
          break
        }
      }
    } catch {
      setToast('自动补全暂时失败，可点编辑手动补全')
    } finally {
      if (!cancelled?.()) setEnrichBusy(false)
    }
  }

  useEffect(() => {
    if (auth !== 'ok') return
    let cancelled = false
    const hydrate = async () => {
      const cached = await loadVocabState()
      if (cancelled) return
      if (cached?.units?.length) {
        setUnits(cached.units)
        setSettings(normalizeSettings(cached.settings))
      }
      try {
        const pulled = await pullServerVocab({ quiet: true })
        if (cancelled) return
        if (!pulled) {
          if (!practiceOnly) {
            const seed = await apiFetch('/api/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ units: unitsRef.current, settings: settingsRef.current }) })
            if (!seed.ok) throw new Error('DATABASE_SEED_FAILED')
            await saveVocabState(unitsRef.current, settingsRef.current)
          } else if (!cached?.units?.length) {
            setToast('服务器暂无词库，请先在电脑端导入')
          }
        }
        localStorage.removeItem(STORAGE_KEY)
        localStorage.removeItem(SETTINGS_KEY)
        persistPaused.current = true
        serverSyncEnabled.current = true
        setDatabaseReady(true)
        try {
          const sourceUnits = unitsRef.current
          const incomplete = sourceUnits.reduce((sum, item) => sum + (item.words || []).filter((word) => isCoreLexiconIncomplete(word)).length, 0)
          setEnrichRemaining(incomplete)
          if (incomplete > 0 && !practiceOnly) await runEnrichMissing(() => cancelled)
        } catch { /* keep whatever the database already has */ }
        if (!cancelled) {
          persistPaused.current = false
          // Announce sync when phone had fewer lessons than server
          if (practiceOnly && cached?.units?.length && unitsRef.current.length > cached.units.length) {
            setToast(`已同步词库：${unitsRef.current.length} 个单元 · ${wordCountOf(unitsRef.current)} 词`)
          }
        }
      } catch {
        if (cancelled) return
        if (cached?.units?.length) {
          serverSyncEnabled.current = false
          persistPaused.current = false
          setDatabaseReady(true)
          setToast('离线模式：已加载本地词库，联网后自动同步')
        } else {
          setToast('PostgreSQL 暂时无法连接，且没有本地词库缓存')
        }
      }
    }
    hydrate()
    return () => { cancelled = true }
  }, [auth]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (auth !== 'ok' || !databaseReady) return
    void saveVocabState(units, settings)
  }, [units, settings, databaseReady, auth])

  useEffect(() => {
    if (auth !== 'ok' || !databaseReady) return
    if (persistPaused.current) return
    // Mobile / narrow UI is practice-only: pull server state, never push a full snapshot
    // (stale IndexedDB on the phone previously orphan-deleted PC imports).
    if (practiceOnly) return
    if (skipNextUnitsPersist.current) {
      skipNextUnitsPersist.current = false
      // Keep any in-flight debounce timer, but refresh the snapshot so a stale
      // pre-delete payload cannot resurrect removed words via PUT /api/state.
      pendingPersist.current = { units, settings }
      return
    }
    pendingPersist.current = { units, settings }
    if (!serverSyncEnabled.current) return
    const timer = window.setTimeout(() => {
      const flush = async () => {
        if (persistBusy.current || persistPaused.current || !serverSyncEnabled.current || practiceOnly) return
        const revision = wordRevision()
        const payload = pendingPersist.current
        if (!payload) return
        pendingPersist.current = null
        persistBusy.current = true
        try {
          // Upsert-only on the server; explicit deletes use DELETE endpoints.
          const response = await apiFetch('/api/state', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!response.ok) throw new Error('DATABASE_WRITE_FAILED')
          const stored = await response.json()
          databaseErrorShown.current = false
          if (Number(stored.droppedCount) > 0) {
            setToast(`有 ${stored.droppedCount} 个词未保存（无效或重复）`)
          }
          if (revision === wordRevision() && !pendingPersist.current && Array.isArray(stored.units)) {
            persistPaused.current = true
            setUnits(stored.units)
            await saveVocabState(stored.units, settings)
            window.setTimeout(() => { persistPaused.current = false }, 0)
          }
        } catch {
          serverSyncEnabled.current = false
          if (!databaseErrorShown.current) {
            databaseErrorShown.current = true
            setToast('已改为本地缓存；联网后会再同步到服务器')
          }
        } finally {
          persistBusy.current = false
          if (pendingPersist.current && serverSyncEnabled.current) void flush()
        }
      }
      void flush()
    }, 350)
    return () => window.clearTimeout(timer)
  }, [units, databaseReady, auth, practiceOnly])

  useEffect(() => {
    if (auth !== 'ok' || !databaseReady || persistPaused.current || !serverSyncEnabled.current) return
    const timer = window.setTimeout(() => {
      void apiFetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings }),
      }).then(r => { if (!r.ok) setToast('个人设置未同步') }).catch(() => setToast('个人设置未同步'))
    }, 450)
    return () => window.clearTimeout(timer)
  }, [settings, databaseReady, auth])

  useEffect(() => {
    if (auth !== 'ok') return
    const onOnline = () => {
      serverSyncEnabled.current = true
      databaseErrorShown.current = false
      setToast('已恢复联网，正在同步词库…')
      void (async () => {
        const pulled = await pullServerVocab({ reason: 'online' })
        if (pulled) return
        if (practiceOnly) {
          setToast('联网同步失败，仍使用本地缓存')
          return
        }
        try {
          const snapshot = { units: unitsRef.current, settings: settingsRef.current }
          pendingPersist.current = snapshot
          const response = await apiFetch('/api/state', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(snapshot),
          })
          if (!response.ok) throw new Error('SYNC_FAILED')
          const saved = await response.json()
          if (Array.isArray(saved.units)) {
            persistPaused.current = true
            setUnits(saved.units)
            await saveVocabState(saved.units, normalizeSettings(saved.settings) || snapshot.settings)
            window.setTimeout(() => { persistPaused.current = false }, 0)
          }
          setToast('词库已同步到服务器')
        } catch {
          serverSyncEnabled.current = false
          setToast('联网同步失败，仍使用本地缓存')
        }
      })()
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      // Phone often stays open while PC imports new lessons — refresh when returning to the app.
      void pullServerVocab({ quiet: false })
    }
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [auth, practiceOnly]) // eslint-disable-line react-hooks/exhaustive-deps

  const queueWordPatch = (id: string, changes: Partial<Word>) => {
    void saveWord(id, changes, setToast)
  }
  useEffect(() => {
    const unit = units.find((item) => item.id === unitId)
    if (unit && !unit.words.some((word) => word.id === selectedId)) setSelectedId(unit.words[0]?.id || '')
  }, [unitId, units, selectedId])
  useEffect(() => {
    if (!toast) return
    const id = window.setTimeout(() => setToast(''), 2800)
    return () => window.clearTimeout(id)
  }, [toast])

  useEffect(() => {
    if (auth !== 'ok' || !databaseReady) return
    const pending = units.filter((item) => (
      item.words.length > 0
      && isPlaceholderTheme(item.description)
      && !themeRequested.current.has(item.id)
    ))
    if (!pending.length) return
    pending.forEach((item) => themeRequested.current.add(item.id))
    setUnits((current) => current.map((unit) => {
      if (!pending.some((item) => item.id === unit.id) || !isPlaceholderTheme(unit.description)) return unit
      return { ...unit, description: fallbackUnitTheme(unit.name, unit.words) }
    }))
  }, [auth, databaseReady, units])

  const unit = units.find((item) => item.id === unitId) || units[0]
  const selectedWord = unit?.words.find((word) => word.id === selectedId) || unit?.words[0]
  const starredCount = units.reduce((sum, item) => sum + item.words.filter((word) => word.starred).length, 0)
  const errorBookCount = units.reduce((sum, item) => sum + item.words.filter((word) => word.wrongBook && !word.mastered).length, 0)
  const reviewCount = units.reduce((sum, item) => sum + item.words.filter((word) => getReviewState(word).due).length, 0)

  const bumpStreak = () => {
    setSettings((current) => {
      const next = touchStudyStreak(current)
      if (
        (next.streakDays || 0) === (current.streakDays || 0)
        && (next.lastStudyDate || '') === (current.lastStudyDate || '')
      ) {
        return current
      }
      return { ...current, ...next }
    })
  }

  const updateWord = (wordId: string, changes: Partial<Word>, targetUnitId = unitId) => {
    skipNextUnitsPersist.current = true
    setUnits((current) => {
      const ownsWord = current.some((item) => item.id === targetUnitId && item.words.some((word) => word.id === wordId))
      const fallbackId = ownsWord ? targetUnitId : current.find((item) => item.words.some((word) => word.id === wordId))?.id
      if (!fallbackId) return current
      return current.map((item) => item.id === fallbackId
        ? { ...item, words: item.words.map((word) => word.id === wordId ? { ...word, ...changes } : word) }
        : item)
    })
    queueWordPatch(wordId, changes)
    bumpStreak()
  }

  const deleteWord = (word: Word) => {
    const owner = units.find((item) => item.words.some((entry) => entry.id === word.id))
    const nextUnits = units.map((item) => ({
      ...item,
      words: item.words.filter((entry) => entry.id !== word.id),
    }))
    const remaining = (owner?.words || []).filter((entry) => entry.id !== word.id)
    const nextSelected = selectedId === word.id ? (remaining[0]?.id || '') : selectedId
    skipNextUnitsPersist.current = true
    // Pin the post-delete snapshot so any debounced PUT cannot resurrect this word.
    pendingPersist.current = { units: nextUnits, settings }
    setUnits(nextUnits)
    if (selectedId === word.id) setSelectedId(nextSelected)
    void (async () => {
      try {
        const response = await apiFetch(`/api/words/${encodeURIComponent(word.id)}`, { method: 'DELETE' })
        if (!response.ok) throw new Error('DELETE_WORD_FAILED')
        setToast(`已删除「${word.term}」`)
      } catch {
        if (owner) {
          skipNextUnitsPersist.current = true
          const restored = nextUnits.map((item) => item.id === owner.id
            ? { ...item, words: [...item.words, word] }
            : item)
          pendingPersist.current = { units: restored, settings }
          setUnits(restored)
          if (selectedId === nextSelected && nextSelected !== word.id) setSelectedId(word.id)
        }
        setToast('删除失败，请稍后重试')
      }
    })()
  }

  const updateWordById = (wordId: string, updater: (word: Word) => Partial<Word>) => {
    for (const unit of unitsRef.current) {
      const live = unit.words.find(word => word.id === wordId)
      if (live) return updateWord(wordId, updater(live), unit.id)
    }
  }

  const addUnit = (name: string) => {
    const newUnit: Unit = { id: uid(), name, description: DEFAULT_UNIT_THEME, color: COLORS[units.length % COLORS.length], words: [] }
    void (async () => {
      try {
        const response = await apiFetch('/api/units', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: newUnit.id,
            name: newUnit.name,
            description: newUnit.description,
            color: newUnit.color,
            sortOrder: units.length,
          }),
        })
        if (!response.ok) throw new Error('CREATE_UNIT_FAILED')
        skipNextUnitsPersist.current = true
        setUnits((current) => [...current, newUnit])
        setUnitId(newUnit.id)
        setImportUnitId(newUnit.id)
        setNewUnitOpen(false)
        setImportOpen(true)
        setToast('单元已创建，请上传词汇')
      } catch {
        setToast('创建单元失败，请稍后重试')
      }
    })()
  }

  const requestDeleteUnit = (target: Unit) => {
    if (units.length <= 1) {
      setToast('至少需要保留一个单元，无法删除')
      return
    }
    setPendingDeleteUnit(target)
  }

  const deleteUnit = (target: Unit) => {
    if (units.length <= 1) {
      setToast('至少需要保留一个单元，无法删除')
      setPendingDeleteUnit(null)
      return
    }
    void (async () => {
      try {
        const response = await apiFetch(`/api/units/${encodeURIComponent(target.id)}`, { method: 'DELETE' })
        if (!response.ok) throw new Error('DELETE_UNIT_FAILED')
        const remaining = units.filter((item) => item.id !== target.id)
        const nextId = remaining[0]?.id || ''
        skipNextUnitsPersist.current = true
        setUnits(remaining)
        if (unitId === target.id) setUnitId(nextId)
        if (importUnitId === target.id) setImportUnitId(nextId)
        setPendingDeleteUnit(null)
        setToast(`已删除单元「${target.name}」及其中 ${target.words.length} 个单词`)
      } catch {
        setToast('删除单元失败，请稍后重试')
        setPendingDeleteUnit(null)
      }
    })()
  }

  const nav = (next: View) => {
    if (next === 'dictation') {
      setDictationMode('plan')
      setDictationSeed([])
    }
    if (next === 'grammar') setGrammarFocus(null)
    setView(next)
    setMobileNav(false)
  }

  const openDictation = (mode: DictationMode = 'plan', seed: Word[] = []) => {
    setDictationMode(mode)
    setDictationSeed(seed)
    setView('dictation')
    setMobileNav(false)
  }

  const addImportedWords = (targetUnit: Unit, words: Word[], description?: string) => {
    const nextDescription = description?.trim()
    void (async () => {
      try {
        const response = await apiFetch(`/api/units/${encodeURIComponent(targetUnit.id)}/words`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ words, ...(nextDescription ? { description: nextDescription } : {}) }),
        })
        if (!response.ok) throw new Error('APPEND_WORDS_FAILED')
        const data = await response.json() as { words?: Word[]; droppedCount?: number }
        const saved = Array.isArray(data.words) ? data.words : words
        skipNextUnitsPersist.current = true
        setUnits((current) => current.map((item) => item.id === targetUnit.id ? {
          ...item,
          description: nextDescription || item.description,
          words: [...item.words, ...saved],
        } : item))
        if (nextDescription) themeRequested.current.add(targetUnit.id)
        else themeRequested.current.delete(targetUnit.id)
        if (saved[0]) setSelectedId(saved[0].id)
        setImportOpen(false)
        const dropped = Number(data.droppedCount) || 0
        setToast(dropped > 0
          ? `已导入 ${saved.length} 个单词到「${targetUnit.name}」（跳过 ${dropped} 个）`
          : `已导入 ${saved.length} 个单词到「${targetUnit.name}」`)
        // Only backfill missing core fields; optional columns stay empty.
        if (saved.some((word) => isCoreLexiconIncomplete(word))) {
          const incomplete = [...units.find((item) => item.id === targetUnit.id)?.words || [], ...saved]
            .filter((word) => isCoreLexiconIncomplete(word)).length
          setEnrichRemaining(incomplete)
          await runEnrichMissing()
        }
      } catch {
        setToast('导入单词失败，请稍后重试')
      }
    })()
  }

  const importLessonWords = async (lessonName: string, words: Word[]): Promise<string> => {
    const name = canonicalLessonName(lessonName)
    if (!name || !words.length) return ''
    try {
      let target = units.find((item) => canonicalLessonName(item.name) === name)
      if (!target) {
        const created: Unit = {
          id: uid(),
          name,
          description: DEFAULT_UNIT_THEME,
          color: COLORS[units.length % COLORS.length],
          words: [],
        }
        const createResponse = await apiFetch('/api/units', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: created.id,
            name: created.name,
            description: created.description,
            color: created.color,
            sortOrder: units.length,
          }),
        })
        if (!createResponse.ok) throw new Error('CREATE_UNIT_FAILED')
        skipNextUnitsPersist.current = true
        setUnits((current) => (current.some((item) => item.id === created.id) ? current : [...current, created]))
        target = created
      }
      const response = await apiFetch(`/api/units/${encodeURIComponent(target.id)}/words`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ words }),
      })
      if (!response.ok) throw new Error('APPEND_WORDS_FAILED')
      const data = await response.json() as { words?: Word[]; droppedCount?: number }
      const saved = Array.isArray(data.words) ? data.words : words
      const unitIdForPatch = target.id
      const unitSnapshot = target
      skipNextUnitsPersist.current = true
      setUnits((current) => {
        const has = current.some((item) => item.id === unitIdForPatch)
        const next = has ? current : [...current, { ...unitSnapshot, words: [] }]
        return next.map((item) => item.id === unitIdForPatch
          ? { ...item, name, words: [...item.words, ...saved] }
          : item)
      })
      setUnitId(unitIdForPatch)
      if (saved[0]) setSelectedId(saved[0].id)
      const dropped = Number(data.droppedCount) || 0
      return dropped > 0
        ? `单词已写入课时「${name}」（${saved.length} 个，跳过 ${dropped} 个）。`
        : `单词已写入课时「${name}」（${saved.length} 个）。`
    } catch {
      return '单词未能写入词库，请稍后在单词页补导。'
    }
  }

  const renameUnit = (targetId: string, name: string) => {
    const next = name.trim()
    if (!next) {
      setToast('单元名称不能为空')
      return
    }
    void (async () => {
      try {
        const response = await apiFetch(`/api/units/${encodeURIComponent(targetId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: next }),
        })
        if (!response.ok) throw new Error('RENAME_UNIT_FAILED')
        skipNextUnitsPersist.current = true
        setUnits((current) => current.map((item) => item.id === targetId ? { ...item, name: next } : item))
        setToast(`单元已重命名为「${next}」`)
      } catch {
        setToast('重命名失败，请稍后重试')
      }
    })()
  }

  const openImport = (targetUnitId = unitId) => {
    if (practiceOnly) {
      setToast('手机端仅支持练习，请在电脑端上传词库')
      return
    }
    setImportUnitId(targetUnitId)
    setImportOpen(true)
  }

  const toggleSidebarCollapsed = () => {
    setSidebarCollapsed((current) => {
      const next = !current
      writeSidebarCollapsed(next)
      return next
    })
  }

  const importUnit = units.find((item) => item.id === importUnitId) || unit

  if (auth === 'checking') {
    return <div className="access-boot"><span>語</span><p>正在连接言の葉…</p></div>
  }
  if (auth === 'needed') {
    return <AccessGate />
  }

  return (
    <SettingsContext.Provider value={settings}>
    <div className={`app-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
      <AppHeader
        open={mobileNav} view={view}
        starredCount={starredCount} errorBookCount={errorBookCount} reviewCount={reviewCount}
        onMenu={() => setMobileNav((current) => !current)} onView={nav}
        onCollapse={toggleSidebarCollapsed}
      />
      <div className="workspace">
        <DesktopTopBar
          settings={settings} onView={nav} onSettingsChange={setSettings}
          sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebarCollapsed}
          reviewCount={reviewCount}
        />
        <MobileTopBar view={view} settings={settings} onView={nav} onSettingsChange={setSettings} onMenu={() => setMobileNav((current) => !current)} reviewCount={reviewCount} />
        {enrichBusy && (
          <div className="enrich-banner">正在补全核心字段（假名 / 罗马音 / 中文释义 / 例句），还剩 {enrichRemaining} 个。同义词与记忆技巧等可选列不会自动补全。</div>
        )}
        <main className="main">
          {view === 'home' && <HomeView units={units} unit={unit} settings={settings} onView={nav} practiceOnly={practiceOnly} />}
          {view === 'library' && <LibraryView units={units} unitId={unitId} onUnit={setUnitId} onImport={openImport} onNewUnit={() => setNewUnitOpen(true)} onRenameUnit={renameUnit} onDeleteUnit={requestDeleteUnit} practiceOnly={practiceOnly} />}
          {view === 'study' && unit && (
            <StudyView
              unit={unit} units={units} selectedWord={selectedWord} onUnit={setUnitId}
              onSelect={setSelectedId} onImport={() => openImport()}
              onEdit={(word, changes) => updateWord(word.id, changes)}
              onToggleStar={(word) => {
                const nextStarred = !word.starred
                updateWord(word.id, { starred: nextStarred })
                setToast(nextStarred ? '已加入生词本' : '已移出生词本')
              }}
              onDeleteWord={(word) => deleteWord(word)}
              search={search} onSearch={setSearch}
              onTest={() => setView('test')}
              onDictation={() => openDictation('plan')}
              onWordbook={() => setView('wordbook')}
              practiceOnly={practiceOnly}
            />
          )}
          {view === 'test' && unit && <TestView unit={unit} units={units} onUnit={setUnitId} onBack={() => setView('study')} onAnswer={(word, kind, correct) => updateWordById(word.id, live => recordQuizAnswer(live, kind, correct))} />}
          {view === 'dictation' && unit && (
            <Suspense fallback={<div className="wide-empty compact"><b>加载中…</b></div>}>
              <DictationView
                key={`${dictationMode}-${dictationSeed.length}-${dictationSeed[0]?.id || unit.id}`}
                unit={unit} units={units} mode={dictationMode} seedWords={dictationSeed}
                autoStart={dictationMode === 'errors' && dictationSeed.length > 0}
                onUnit={setUnitId}
                onBack={() => setView(dictationMode === 'errors' ? 'errorbook' : 'study')}
                onCorrect={(word) => updateWordById(word.id, (live) => ({
                  ...recordQuizAnswer(live, 'listening', true),
                  ...(dictationMode === 'errors' ? { errorReviewed: true } : {}),
                }))}
                onMiss={(word) => updateWordById(word.id, (live) => ({
                  ...recordQuizAnswer(live, 'listening', false),
                  wrongBook: true,
                  dictationMisses: Math.min(99, (live.dictationMisses || 0) + 1),
                  ...(dictationMode === 'errors' ? { errorReviewed: true } : {}),
                }))}
                onMaster={(word) => updateWordById(word.id, (live) => ({ mastered: true, ...scheduleReview(live, true) }))}
                onOpenErrorBook={() => nav('errorbook')}
                onOpenTest={() => nav('test')}
                onOpenStudy={() => nav('study')}
              />
            </Suspense>
          )}
          {view === 'wordbook' && (
            <WordbookView
              units={units}
              practiceOnly={practiceOnly}
              onOpenStudy={() => setView('study')}
              onUpdate={(wordId, targetUnitId, changes) => updateWord(wordId, changes, targetUnitId)}
              onRemove={(wordId, targetUnitId) => { updateWord(wordId, { starred: false }, targetUnitId); setToast('已移出生词本') }}
            />
          )}
          {view === 'errorbook' && (
            <Suspense fallback={<div className="wide-empty compact"><b>加载中…</b></div>}>
              <ErrorBookView
                units={units}
                onBack={() => nav('study')}
                onStart={(words) => openDictation('errors', words)}
                onRemove={(wordId, targetUnitId) => { updateWord(wordId, { wrongBook: false, dictationMisses: 0, errorReviewed: false }, targetUnitId); setToast('已移出错词本') }}
                onMaster={(word, targetUnitId) => { updateWord(word.id, { mastered: true, ...scheduleReview(word, true) }, targetUnitId); setToast('已标记掌握') }}
              />
            </Suspense>
          )}
          {view === 'review' && (
            <ReviewView
              units={units}
              onOpenGrammar={() => { setGrammarFocus(null); setView('grammar') }}
              onReview={(word, targetUnitId, remembered) => {
                updateWord(word.id, { ...scheduleReview(word, remembered) }, targetUnitId)
                setToast(remembered ? '已安排下一次复习' : '10 分钟后会再次提醒')
              }}
            />
          )}
          {view === 'grammar' && (
            <Suspense fallback={<div className="wide-empty compact"><b>加载中…</b></div>}>
              <GrammarView
                practiceOnly={practiceOnly}
                initialLessonId={grammarFocus?.lessonId}
                initialLessonNo={grammarFocus?.lessonNo}
              />
            </Suspense>
          )}
          {view === 'passage' && (
            <Suspense fallback={<div className="wide-empty compact"><b>加载中…</b></div>}>
              <PassageView
                onOpenStudy={(lessonName) => {
                  const target = units.find((item) => canonicalLessonName(item.name) === canonicalLessonName(lessonName))
                  if (!target) {
                    setToast('当前课时还没有对应的单词单元，请先导入本课单词')
                    return
                  }
                  setUnitId(target.id)
                  setSearch('')
                  nav('study')
                }}
                onOpenGrammar={(opts) => {
                  setGrammarFocus(opts?.lessonNo ? { lessonNo: opts.lessonNo } : null)
                  setView('grammar')
                }}
                onImportLessonWords={importLessonWords}
              />
            </Suspense>
          )}
          {view === 'settings' && (
            <SettingsView
              settings={settings}
              onChange={setSettings}
              starredCount={starredCount}
              errorBookCount={errorBookCount}
              onView={nav}
              onSyncVocab={() => { void pullServerVocab({ reason: 'manual' }) }}
            />
          )}
        </main>
      </div>
      <MobileTabBar view={view} reviewCount={reviewCount} onView={nav} />

      {!practiceOnly && importOpen && importUnit && <ImportModal unit={importUnit} onClose={() => setImportOpen(false)} onImported={(words, description) => addImportedWords(importUnit, words, description)} />}
      {!practiceOnly && newUnitOpen && <NewUnitModal onClose={() => setNewUnitOpen(false)} onCreate={addUnit} />}
      {!practiceOnly && pendingDeleteUnit && <ConfirmDeleteUnitModal unit={pendingDeleteUnit} onlyUnit={units.length <= 1} onClose={() => setPendingDeleteUnit(null)} onConfirm={() => deleteUnit(pendingDeleteUnit)} />}
      {toast && <div className="toast"><CheckCircle2 size={18} />{toast}</div>}
      {mobileNav && <button className="mobile-overlay" onClick={() => setMobileNav(false)} aria-label="关闭菜单" />}
    </div>
    </SettingsContext.Provider>
  )
}

export default App

