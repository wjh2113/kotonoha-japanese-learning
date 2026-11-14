import { useContext, useEffect, useRef, useState } from 'react'
import {
  BookOpen, Bot, ChevronDown, ChevronLeft, ChevronRight, ClipboardList, Copy, FileText, Headphones, LoaderCircle, Mic, Pause, Play,
  RefreshCw, Repeat, RotateCcw, ScrollText, SquarePen, Sprout, Trash2, UploadCloud, Volume2, X,
} from 'lucide-react'
import { apiFetch, readApiJson } from './api'
import { isPracticeOnlyClient } from './device'
import { readPassageSource } from './docx'
import { isPassagePlaceholder, looksLikeErrorDocument, publicApiMessage } from './error-text'
import { loadPassagesBundle, savePassagesBundle } from './offline-cache'
import {
  canonicalLessonName, chapterOptionLabel, flattenPassageWordNotes, grammarHighlightTerms, hasChineseTranslation, highlightGrammarInText, isTransientPassage,
  listCatalogLessons, mergePassageBooks, mergePassageLessons, normalizePassageSentence, normalizePassageWordNotes, MAX_PASSAGES,
  orderPassagesByCatalog, passageLessonKey, parsePassageHandbook, recordSentenceDictation, recordSentenceScore,
  recoverInterruptedIngest, sentenceNeedsAnalysis, splitLessonHandbook, withGrammarImportMeta,
} from './passage'
import { PassageIntensive } from './PassageIntensive'
import { PronunciationPractice } from './PronunciationPractice'
import { parseGrammarMarkdown } from './grammar'
import { uploadGrammarLesson } from './grammar-store'
import { SettingsContext } from './settings-context'
import { speakJapanese, speakJapaneseQueue, stopSpeaking, unlockSpeech } from './speech'
import { spokenJapanese } from './tts-text'
import type { Passage, PassageBook, PassageLesson, PassageSentence, PassageWordNote, VoiceGender, Word } from './types'

function WordNoteCards({
  notes,
  voiceGender,
}: {
  notes: PassageWordNote[]
  voiceGender: VoiceGender
}) {
  if (!notes.length) return null
  return (
    <div className="passage-wordnotes-cards">
      {notes.map((note, index) => (
        <article key={`${note.surface}-${index}`}>
          <header>
            <button
              type="button"
              className="passage-wordnote-speak"
              aria-label={`播放 ${note.surface}`}
              onPointerDown={() => unlockSpeech()}
              onClick={(event) => {
                event.stopPropagation()
                const line = spokenJapanese(note.reading || note.surface)
                if (!line.trim()) return
                void speakJapanese(line, voiceGender, { sentence: true })
              }}
            >
              <b className="jp">{note.surface}</b>
              {note.reading ? <small>{note.reading}</small> : null}
              <Volume2 size={14} strokeWidth={1.8} aria-hidden />
            </button>
            {note.partOfSpeech ? <code>{note.partOfSpeech}</code> : null}
          </header>
          <p>{note.explanation}</p>
        </article>
      ))}
    </div>
  )
}
import { makeFallbackWord, parseVocabularyMarkdownTable, uid } from './utils'

type Mode = 'source' | 'intensive' | 'shadow'

function passageTitle(value?: string, fallback = '课文') {
  return String(value || '').trim().slice(0, 80) || fallback
}

function isSpeakableJapanese(text: string) {
  return /[\u3040-\u30ff\u3400-\u9fffー]/.test(text)
}

function extractPassageLessonNo(passage?: Passage | null) {
  const raw = `${passage?.lessonName || ''} ${passage?.title || ''}`
  const match = raw.match(/第\s*0*(\d+)\s*课/) || raw.match(/第\s*0*(\d+)\s*課/)
  return match ? Number(match[1]) : undefined
}

function renderPassageJp(
  item: PassageSentence,
  grammarTerms: string[],
  onSpeakWord?: (text: string) => void,
) {
  const tokens = Array.isArray(item.tokens) ? item.tokens : []
  if (tokens.length) {
    return tokens.map((token, index) => {
      const surface = String(token.surface || '').trim()
      if (!surface) return null
      const reading = String(token.reading || '').trim()
      const showRuby = Boolean(reading && reading !== surface && /[\u4e00-\u9fff]/.test(surface))
      const hit = grammarTerms.some((term) => term && surface.includes(term))
      const body = showRuby ? <ruby>{surface}<rt>{reading}</rt></ruby> : surface
      const speakText = spokenJapanese({ text: surface, reading })
      const canSpeak = Boolean(onSpeakWord && isSpeakableJapanese(speakText))
      const className = [hit ? 'grammar-hit' : '', canSpeak ? 'passage-word-token' : '']
        .filter(Boolean)
        .join(' ')
      if (canSpeak) {
        return (
          <button
            key={`${item.id}-tk-${index}`}
            type="button"
            className={className}
            aria-label={`朗读 ${surface}`}
            onClick={(event) => {
              event.stopPropagation()
              unlockSpeech()
              onSpeakWord!(speakText)
            }}
          >
            {body}
          </button>
        )
      }
      return (
        <span key={`${item.id}-tk-${index}`} className={className || undefined}>
          {body}
        </span>
      )
    })
  }
  return highlightGrammarInText(item.reading || item.text, grammarTerms).map((part, partIndex) => {
    const hitClass = part.hit ? 'grammar-hit' : ''
    const canSpeak = Boolean(onSpeakWord && isSpeakableJapanese(part.text))
    if (canSpeak) {
      return (
        <button
          key={`${item.id}-t-${partIndex}`}
          type="button"
          className={[hitClass, 'passage-word-token'].filter(Boolean).join(' ')}
          aria-label={`朗读 ${part.text}`}
          onClick={(event) => {
            event.stopPropagation()
            onSpeakWord!(spokenJapanese(part.text))
          }}
        >
          {part.text}
        </button>
      )
    }
    return part.hit
      ? <span key={`${item.id}-g-${partIndex}`} className="grammar-hit">{part.text}</span>
      : <span key={`${item.id}-t-${partIndex}`}>{part.text}</span>
  })
}

function hydrateProgress(value: unknown) {
  if (!value || typeof value !== 'object') return {}
  const next: NonNullable<Passage['progress']> = {}
  for (const [id, row] of Object.entries(value as Record<string, any>)) {
    if (!id || !row || typeof row !== 'object') continue
    next[id] = {
      attempts: Math.max(0, Number(row.attempts) || 0),
      lastScore: Math.max(0, Math.min(100, Number(row.lastScore) || 0)),
      bestScore: Math.max(0, Math.min(100, Number(row.bestScore) || 0)),
      ...(typeof row.dictation === 'string' ? { dictation: row.dictation.slice(0, 2000) } : {}),
    }
  }
  return next
}

function hydratePassage(item: unknown): Passage | null {
  if (!item || typeof item !== 'object') return null
  const record = item as Partial<Passage> & { sentences?: unknown[]; sentenceCount?: number }
  const id = String(record.id || '').trim()
  if (!id) return null
  const sentences = Array.isArray(record.sentences) ? record.sentences : []
  const status = record.status === 'processing' || record.status === 'error' ? record.status : 'ready'
  const sentenceCount = Number.isFinite(Number(record.sentenceCount))
    ? Math.max(0, Number(record.sentenceCount))
    : undefined
  const wordNotes = normalizePassageWordNotes((record as Passage).wordNotes)
  const hydrated: Passage = {
    id,
    title: passageTitle(record.title),
    sourceText: String(record.sourceText || ''),
    createdAt: Number(record.createdAt) || Date.now(),
    bookId: String(record.bookId || '').trim(),
    bookName: String(record.bookName || '').trim(),
    lessonId: String(record.lessonId || '').trim(),
    lessonName: String(record.lessonName || '').trim(),
    progress: hydrateProgress(record.progress),
    status,
    statusText: String(record.statusText || ''),
    ...(sentenceCount !== undefined ? { sentenceCount } : {}),
    ...(wordNotes.length ? { wordNotes } : {}),
    sentences: sentences.map((sentence) => {
      const next = normalizePassageSentence(sentence, uid())
      return { ...next, id: next.id || uid() }
    }).filter((sentence) => sentence.text),
  }
  // Light list rows omit sentences/sourceText — do not treat them as failed OCR ingest.
  if (!hydrated.sentences.length && (hydrated.sentenceCount || 0) > 0) return hydrated
  return recoverInterruptedIngest(hydrated)
}

export function PassageView({
  onOpenGrammar,
  onOpenStudy,
  onImportLessonWords,
}: {
  onOpenStudy?: (lessonName: string) => void
  onOpenGrammar?: (opts?: { lessonNo?: number; lessonName?: string }) => void
  onImportLessonWords?: (lessonName: string, words: Word[]) => Promise<string>
}) {
  const { voiceGender } = useContext(SettingsContext)
  const practiceOnly = isPracticeOnlyClient()
  const [passages, setPassages] = useState<Passage[]>([])
  const [books, setBooks] = useState<PassageBook[]>([])
  const [lessons, setLessons] = useState<PassageLesson[]>([])
  const [ready, setReady] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const [mode, setMode] = useState<Mode>('source')
  const [sentenceIndex, setSentenceIndex] = useState(0)
  const [draftBookId, setDraftBookId] = useState('')
  const [draftLessonName, setDraftLessonName] = useState('')
  const [chapterPreview, setChapterPreview] = useState<string[]>([])
  const [sourceEditing, setSourceEditing] = useState(false)
  const [sourceDraft, setSourceDraft] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [uploadOpen, setUploadOpen] = useState(false)
  const [playingFull, setPlayingFull] = useState(false)
  const [shadowRetry, setShadowRetry] = useState(0)
  const [playSpeed, setPlaySpeed] = useState(1)
  const [playLoop, setPlayLoop] = useState(false)
  const [mobileCatalog, setMobileCatalog] = useState(false)
  const [grammarOpen, setGrammarOpen] = useState(true)
  const [wordNotesOpen, setWordNotesOpen] = useState(true)
  const persistError = useRef(false)
  const persistEnabled = useRef(false)
  const serverSyncEnabled = useRef(false)
  const persistBusy = useRef(false)
  const pendingFlush = useRef(false)
  const dirtyUpserts = useRef(new Set<string>())
  const dirtyProgress = useRef(new Set<string>())
  const dirtyBooks = useRef(false)
  const deletedIds = useRef(new Set<string>())
  const ingesting = useRef(false)
  const ingestingIds = useRef(new Set<string>())
  const detailLoading = useRef(new Set<string>())
  const passagesRef = useRef<Passage[]>([])
  const booksRef = useRef<PassageBook[]>([])
  const lessonsRef = useRef<PassageLesson[]>([])
  const activeSentenceRef = useRef<HTMLLIElement | null>(null)
  const playGenRef = useRef(0)
  const playingFullRef = useRef(false)
  playingFullRef.current = playingFull

  const haltPlayback = () => {
    playGenRef.current += 1
    setPlayingFull(false)
    stopSpeaking()
  }

  useEffect(() => () => {
    stopSpeaking()
  }, [])

  // Only follow the active line when the index changes — not on every render.
  // An inline callback ref would re-fire scrollIntoView after any state update and fight the wheel.
  useEffect(() => {
    activeSentenceRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [sentenceIndex, mode, selectedId])

  const durableCount = () => passagesRef.current.filter((item) => !isTransientPassage(item)).length

  const cacheLocal = () => {
    void savePassagesBundle(passagesRef.current, booksRef.current, lessonsRef.current)
  }

  const commitPassages = (next: Passage[]) => {
    passagesRef.current = next
    setPassages(next)
  }

  const commitBooks = (next: PassageBook[]) => {
    booksRef.current = next
    setBooks(next)
    dirtyBooks.current = true
  }

  const commitLessons = (next: PassageLesson[]) => {
    lessonsRef.current = next
    setLessons(next)
    dirtyBooks.current = true
  }

  const markUpsert = (id: string) => {
    dirtyUpserts.current.add(id)
    dirtyProgress.current.delete(id)
  }

  const markProgress = (id: string) => {
    if (!dirtyUpserts.current.has(id)) dirtyProgress.current.add(id)
  }

  const patchPassage = (id: string, changes: Partial<Passage>) => {
    commitPassages(passagesRef.current.map((item) => item.id === id ? { ...item, ...changes } : item))
    const keys = Object.keys(changes)
    if (keys.length === 1 && keys[0] === 'progress') markProgress(id)
    else markUpsert(id)
    cacheLocal()
  }

  const flushPersist = async (): Promise<boolean> => {
    if (!persistEnabled.current) return false
    cacheLocal()
    if (!serverSyncEnabled.current) return false
    pendingFlush.current = true
    while (persistBusy.current) {
      await new Promise((resolve) => window.setTimeout(resolve, 40))
    }
    if (!pendingFlush.current
      && !dirtyUpserts.current.size
      && !dirtyProgress.current.size
      && !dirtyBooks.current
      && !deletedIds.current.size) {
      return true
    }
    persistBusy.current = true
    try {
      while (
        pendingFlush.current
        || dirtyUpserts.current.size
        || dirtyProgress.current.size
        || dirtyBooks.current
        || deletedIds.current.size
      ) {
        pendingFlush.current = false
        const upsertIds = [...dirtyUpserts.current]
        const progressIds = [...dirtyProgress.current]
        const removeIds = [...deletedIds.current]
        const booksNeedSave = dirtyBooks.current
        dirtyUpserts.current.clear()
        dirtyProgress.current.clear()
        deletedIds.current.clear()
        dirtyBooks.current = false

        try {
          for (const id of removeIds) {
            const response = await apiFetch(`/api/passages/${encodeURIComponent(id)}`, { method: 'DELETE' })
            if (!response.ok && response.status !== 404) throw new Error('DELETE_FAILED')
          }

          for (const id of upsertIds) {
            const passage = passagesRef.current.find((item) => item.id === id)
            if (!passage || isTransientPassage(passage)) continue
            // 轻量列表行没有句子明细，禁止回写，避免把逐词解析等 analysis 清空
            if ((!passage.sentences || !passage.sentences.length) && (passage.sentenceCount || 0) > 0) {
              dirtyUpserts.current.add(id)
              continue
            }
            const response = await apiFetch(`/api/passages/${encodeURIComponent(id)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(passage),
            })
            if (!response.ok) throw new Error('UPSERT_FAILED')
          }

          for (const id of progressIds) {
            const passage = passagesRef.current.find((item) => item.id === id)
            if (!passage || isTransientPassage(passage)) continue
            const response = await apiFetch(`/api/passages/${encodeURIComponent(id)}/progress`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ progress: passage.progress || {} }),
            })
            if (!response.ok) throw new Error('PROGRESS_FAILED')
          }

          if (booksNeedSave) {
            const response = await apiFetch('/api/passage-books', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ books: booksRef.current, lessons: lessonsRef.current }),
            })
            if (!response.ok) throw new Error('BOOKS_FAILED')
          }
          persistError.current = false
          cacheLocal()
        } catch (error) {
          for (const id of upsertIds) dirtyUpserts.current.add(id)
          for (const id of progressIds) dirtyProgress.current.add(id)
          for (const id of removeIds) deletedIds.current.add(id)
          if (booksNeedSave) dirtyBooks.current = true
          throw error
        }
      }
      return true
    } catch {
      serverSyncEnabled.current = false
      if (!persistError.current) {
        persistError.current = true
        setNotice('课文改为本地缓存；联网后会再同步')
      }
      cacheLocal()
      return false
    } finally {
      persistBusy.current = false
    }
  }


  useEffect(() => {
    let cancelled = false
    const hydrate = async () => {
      const cached = await loadPassagesBundle()
      if (cancelled) return
      if (cached?.passages?.length) {
        const next = cached.passages.map(hydratePassage).filter((item): item is Passage => Boolean(item))
        commitPassages(next)
        const nextBooks = Array.isArray(cached.books) ? cached.books : []
        booksRef.current = nextBooks
        setBooks(nextBooks)
        const nextLessons = Array.isArray(cached.lessons) ? cached.lessons : []
        lessonsRef.current = nextLessons
        setLessons(nextLessons)
        setSelectedId((current) => next.some((item) => item.id === current) ? current : (next[0]?.id || ''))
      }
      try {
        const response = await apiFetch('/api/passages')
        const data = await readApiJson<{ passages?: unknown[]; books?: unknown[]; lessons?: unknown[]; error?: string }>(response)
        if (cancelled || !response.ok) throw new Error(publicApiMessage(data.error, '读取课文失败'))
        const next = (Array.isArray(data.passages) ? data.passages as unknown[] : []).map(hydratePassage).filter((item): item is Passage => Boolean(item))
        persistEnabled.current = true
        serverSyncEnabled.current = true
        const localKeep = passagesRef.current.filter((item) => (
          ingestingIds.current.has(item.id)
          || item.status === 'processing'
          || isTransientPassage(item)
        ))
        const merged = [
          ...localKeep.filter((item) => !next.some((row) => row.id === item.id)),
          ...next,
        ]
        if (merged.length > MAX_PASSAGES) {
          setNotice(`课文库最多 ${MAX_PASSAGES} 篇，已只保留最新 ${MAX_PASSAGES} 篇。`)
        }
        commitPassages(merged.slice(0, MAX_PASSAGES))
        const nextBooks = mergePassageBooks(Array.isArray(data.books) ? data.books as { id: string; name: string }[] : [], merged)
        booksRef.current = nextBooks
        setBooks(nextBooks)
        const nextLessons = mergePassageLessons(
          Array.isArray(data.lessons) ? data.lessons as PassageLesson[] : [],
          merged,
        )
        lessonsRef.current = nextLessons
        setLessons(nextLessons)
        dirtyBooks.current = false
        setSelectedId((current) => merged.some((item) => item.id === current) ? current : (merged[0]?.id || ''))
        cacheLocal()
        setReady(true)
        // Prefetch full details so offline TTS has sentences, not just light list rows.
        void (async () => {
          const light = passagesRef.current.filter((item) => (
            !isTransientPassage(item)
            && (!item.sentences || item.sentences.length === 0)
            && ((item.sentenceCount || 0) > 0 || item.status === 'ready')
          ))
          for (const item of light.slice(0, MAX_PASSAGES)) {
            if (cancelled) return
            try {
              const detail = await apiFetch(`/api/passages/${encodeURIComponent(item.id)}`)
              const payload = await readApiJson<{ passage?: unknown }>(detail)
              if (!detail.ok) continue
              const full = hydratePassage(payload.passage)
              if (!full) continue
              commitPassages(passagesRef.current.map((row) => row.id === full.id ? {
                ...row,
                ...full,
                progress: dirtyUpserts.current.has(full.id) || dirtyProgress.current.has(full.id)
                  ? row.progress
                  : full.progress,
              } : row))
            } catch { /* skip one */ }
          }
          if (!cancelled) cacheLocal()
        })()
      } catch {
        if (cancelled) return
        persistEnabled.current = true
        serverSyncEnabled.current = false
        if (cached?.passages?.length) {
          setNotice('离线模式：已加载本地课文，联网后自动同步')
        } else {
          setNotice('暂时无法读取已保存的课文，且没有本地缓存')
        }
        setReady(true)
      }
    }
    void hydrate()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const onOnline = () => {
      serverSyncEnabled.current = true
      persistError.current = false
      setNotice('已恢复联网，正在同步课文…')
      void flushPersist().then(() => setNotice('课文已同步'))
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  // Lazy-load full passage detail when the selected item only has a light list payload.
  useEffect(() => {
    if (!ready || !selectedId) return
    const current = passagesRef.current.find((item) => item.id === selectedId)
    if (!current) return
    const status = current.status === 'processing' || current.status === 'error' ? current.status : 'ready'
    const needsDetail = (!current.sentences || current.sentences.length === 0)
      && ((current.sentenceCount || 0) > 0 || status === 'ready' || status === 'processing' || status === 'error')
      && !ingestingIds.current.has(current.id)
      && !isTransientPassage(current)
    if (!needsDetail) return
    if (detailLoading.current.has(selectedId)) return
    detailLoading.current.add(selectedId)
    let cancelled = false
    void (async () => {
      try {
        const response = await apiFetch(`/api/passages/${encodeURIComponent(selectedId)}`)
        const data = await readApiJson<{ passage?: unknown; error?: string }>(response)
        if (cancelled || !response.ok) return
        const full = hydratePassage(data.passage)
        if (!full || cancelled) return
        commitPassages(passagesRef.current.map((item) => item.id === full.id ? {
          ...item,
          ...full,
          // Keep any in-flight local progress if newer upserts are pending.
          progress: dirtyUpserts.current.has(full.id) || dirtyProgress.current.has(full.id)
            ? item.progress
            : full.progress,
        } : item))
        cacheLocal()
      } catch { /* keep light row / offline cache */ }
      finally {
        detailLoading.current.delete(selectedId)
      }
    })()
    return () => { cancelled = true }
  }, [ready, selectedId])

  useEffect(() => {
    if (!ready || !persistEnabled.current) return
    const timer = window.setTimeout(() => { void flushPersist() }, 400)
    return () => window.clearTimeout(timer)
  }, [passages, books, lessons, ready])

  // Keep booksRef in sync when setBooks is used without commitBooks (legacy paths).
  useEffect(() => { booksRef.current = books }, [books])
  useEffect(() => { lessonsRef.current = lessons }, [lessons])

  // Upload modal defaults to the first textbook in the catalog.
  useEffect(() => {
    if (draftBookId) return
    const firstBookId = books[0]?.id
    if (firstBookId) setDraftBookId(firstBookId)
  }, [books, draftBookId])

  const passage = passages.find((item) => item.id === selectedId) || passages[0]
  const sentence = passage?.sentences[sentenceIndex]

  useEffect(() => {
    setSentenceIndex(0)
    setSourceEditing(false)
    setMode('source')
    setPlayingFull(false)
    haltPlayback()
  }, [selectedId])

  const queueHandbook = async (text: string) => {
    if (!ready) {
      setNotice('课文库还在加载，请稍后再试。')
      return
    }
    const { passageMarkdown, grammarMarkdown, vocabMarkdown } = splitLessonHandbook(text)
    const imported = parsePassageHandbook(passageMarkdown)
    if (!imported?.lessons.length) {
      setNotice('未识别到「课文整理」手册格式。请使用下载的 .md 模版（含 ## 课文N 与「原文 / 假名注音 / 中文解释」表）。')
      return
    }
    // 手册标题里的课号优先于输入框残留（避免还留着第007课却导入第009课手册）
    const fromDoc = canonicalLessonName(imported.documentTitle.trim())
    const fromDraft = canonicalLessonName(draftLessonName.trim())
    const lessonName = /^第\d{3}课$/.test(fromDoc) ? fromDoc : (fromDraft || fromDoc)
    if (!lessonName) {
      setNotice('请填写课时名称（例如：第007课）。也可在手册第一行写 # 【课文整理】第007课。')
      setChapterPreview(imported.lessons.map((item) => item.title))
      return
    }
    setDraftLessonName(lessonName)
    setChapterPreview(imported.lessons.map((item) => item.title))
    const room = MAX_PASSAGES - durableCount()
    if (room <= 0) {
      setNotice(`课文库已满（最多 ${MAX_PASSAGES} 篇），请先删除旧课文再导入。`)
      return
    }
    let chapterList = imported.lessons
    let truncated = false
    if (chapterList.length > room) {
      chapterList = chapterList.slice(0, room)
      truncated = true
    }
    const book = books.find((item) => item.id === draftBookId)
    let lesson = lessonsRef.current.find(
      (item) => item.bookId === (book?.id || '') && canonicalLessonName(item.name) === lessonName,
    )
    if (!lesson) {
      lesson = { id: uid(), bookId: book?.id || '', name: lessonName }
      commitLessons([...lessonsRef.current, lesson])
    } else {
      const nextBookId = book?.id || lesson.bookId
      if (lesson.name !== lessonName || (book?.id && lesson.bookId !== book.id)) {
        lesson = { ...lesson, name: lessonName, bookId: nextBookId }
        commitLessons(lessonsRef.current.map((item) => item.id === lesson!.id ? lesson! : item))
      }
    }
    // 倒序加入，使「课文1」排在列表最前并被选中；同课本同课时同标题则覆盖，避免章节下拉出现多份重复
    const chapters = [...chapterList].reverse()
    const created: Passage[] = []
    let selected = ''
    const bookId = book?.id || ''
    for (const chapter of chapters) {
      const incomplete = chapter.sentences.filter(sentenceNeedsAnalysis).length
      const title = passageTitle(chapter.title)
      const existing = passagesRef.current.find((item) => (
        String(item.bookId || '') === bookId
        && (
          item.lessonId === lesson.id
          || canonicalLessonName(String(item.lessonName || '')) === lessonName
        )
        && passageTitle(item.title) === title
      ))
      const stub: Passage = {
        id: existing?.id || uid(),
        title,
        sourceText: chapter.sourceText,
        createdAt: existing?.createdAt || Date.now(),
        status: incomplete ? 'error' : 'ready',
        statusText: incomplete
          ? `有 ${incomplete} 句缺少假名注音或中文解释，请补全模版后重新上传。`
          : '',
        bookId,
        bookName: book?.name || '',
        lessonId: lesson.id,
        lessonName: lesson.name,
        progress: existing?.progress || {},
        sentences: chapter.sentences,
        ...(chapter.wordNotes?.length ? { wordNotes: chapter.wordNotes } : {}),
      }
      persistEnabled.current = true
      commitPassages([stub, ...passagesRef.current.filter((item) => item.id !== stub.id)])
      markUpsert(stub.id)
      selected = stub.id
      created.push(stub)
    }
    if (selected) {
      setSelectedId(selected)
      setMode('source')
    }
    setBusy('正在保存到数据库…')
    const synced = await flushPersist()
    setBusy('')
    setUploadOpen(false)
    setChapterPreview([])
    const incompleteLessons = created.filter((item) => item.status !== 'ready')
    let grammarNote = ''
    if (synced && grammarMarkdown) {
      setBusy('正在导入语法课…')
      const packed = withGrammarImportMeta(grammarMarkdown, {
        course: book?.name || '',
        lessonName,
        title: lessonName,
      })
      const grammarLesson = parseGrammarMarkdown(packed, `${lessonName}.md`)
      if (!grammarLesson) {
        grammarNote = '手册里的「【语法课】」未能解析（需要「① 语法点」等标题）。课文已导入。'
      } else {
        try {
          await uploadGrammarLesson(grammarLesson, packed)
          grammarNote = `语法课「${grammarLesson.title}」已一并写入。`
        } catch {
          grammarNote = '课文已导入，语法课保存失败，可到「语法」页单独再传后半段。'
        }
      }
      setBusy('')
    }
    let vocabNote = ''
    if (synced && onImportLessonWords && vocabMarkdown.trim()) {
      const drafts = parseVocabularyMarkdownTable(vocabMarkdown)
      const words = drafts.map((draft) => makeFallbackWord(draft))
      if (words.length) {
        setBusy('正在导入本课单词…')
        vocabNote = await onImportLessonWords(lessonName, words)
        setBusy('')
      } else {
        vocabNote = '手册含【单词】但未识别到表格，请核对表头：单词、假名、词性、中文释义。'
      }
    }
    const extra = [grammarNote, vocabNote].filter(Boolean).join(' ')
    const tail = extra ? ` ${extra}` : ''
    if (!synced) {
      setNotice(`已导入「${lessonName}」共 ${chapterList.length} 个章节到本机，但未能写入服务器。请确认已登录且网络正常后，刷新页面会自动重试同步。`)
      return
    }
    if (truncated) {
      setNotice(`课文库最多 ${MAX_PASSAGES} 篇，本次仅导入 ${chapterList.length} / ${imported.lessons.length} 个章节。${incompleteLessons.length ? `其中 ${incompleteLessons.length} 篇核心列不完整。` : ''}${tail}`)
    } else if (incompleteLessons.length) {
      setNotice(`已导入 ${chapterList.length} 个章节到「${lessonName}」，但有 ${incompleteLessons.length} 篇缺少假名或中文解释，请按模版补全后重传。${tail}`)
    } else {
      setNotice(
        chapterList.length > 1
          ? `已导入课时「${lessonName}」下 ${chapterList.length} 个章节，内容已原样写入数据库。${tail}`
          : `已导入课时「${lessonName}」，内容已原样写入数据库。${tail}`,
      )
    }
  }

  const readUpload = async (file?: File) => {
    if (!file || ingesting.current) return
    if (!ready) { setNotice('课文库还在加载，请稍后再试。'); return }
    ingesting.current = true
    setBusy(file.name.toLowerCase().endsWith('.zip') ? '正在解压课时压缩包…' : '正在读取课文手册…')
    setNotice('')
    try {
      const source = await readPassageSource(file)
      await queueHandbook(source.text)
      if (source.packNote) setNotice((current) => (current ? `${current} ${source.packNote}` : source.packNote))
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : '课文读取失败。')
      setBusy('')
    } finally {
      ingesting.current = false
      setBusy('')
    }
  }

  const goSentence = (index: number, speak = false) => {
    if (!passage || index < 0 || index >= passage.sentences.length) return
    playGenRef.current += 1
    setPlayingFull(false)
    stopSpeaking()
    setSentenceIndex(index)
    const next = passage.sentences[index]
    if (speak) void speakJapanese(spokenJapanese(next), voiceGender, { sentence: true })
  }

  const playFrom = (startIndex = 0, options?: { forceRestart?: boolean }) => {
    if (!passage?.sentences.length) return
    if (playingFull && !options?.forceRestart) {
      playGenRef.current += 1
      stopSpeaking()
      setPlayingFull(false)
      return
    }
    const start = Math.max(0, Math.min(startIndex, passage.sentences.length - 1))
    const playGen = playGenRef.current + 1
    playGenRef.current = playGen
    if (options?.forceRestart) stopSpeaking()
    setPlayingFull(true)
    setSentenceIndex(start)
    const run = (from: number) => {
      void speakJapaneseQueue(
        passage.sentences.slice(from).map((item) => spokenJapanese(item)),
        voiceGender,
        {
          sentence: true,
          speed: playSpeed,
          shouldContinue: () => playGenRef.current === playGen,
          onIndex: (index) => setSentenceIndex(from + index),
          onAllEnd: () => {
            if (playGenRef.current !== playGen) return
            if (playLoop) run(0)
            else setPlayingFull(false)
          },
        },
      )
    }
    run(start)
  }

  const playAll = () => playFrom(0)

  /** 从头重新朗读全文（播放中也会中断并重来） */
  const replayAll = () => {
    unlockSpeech()
    playFrom(0, { forceRestart: true })
  }

  const playCurrentLine = () => {
    if (!passage?.sentences[sentenceIndex]) return
    if (playingFull) {
      haltPlayback()
      return
    }
    goSentence(sentenceIndex, true)
  }

  const copySource = async () => {
    if (!passage?.sourceText) return
    try {
      await navigator.clipboard.writeText(passage.sourceText)
      setNotice('原文已复制。')
    } catch {
      setNotice('复制失败，请手动选择原文。')
    }
  }

  const saveSource = () => {
    if (!passage) return
    const sourceText = sourceDraft.trim()
    if (!sourceText) { setNotice('原文不能为空。'); return }
    patchPassage(passage.id, { sourceText })
    setSourceEditing(false)
    setNotice('原文已保存。')
  }

  const createBook = (assignCurrent = false) => {
    const name = window.prompt('课本名称，例如：大家的日语 第1册', '大家的日语 第1册')?.trim().slice(0, 80)
    if (!name) return
    const next = { id: uid(), name }
    commitBooks([...booksRef.current, next])
    setDraftBookId(next.id)
    if (assignCurrent && passage) patchPassage(passage.id, { bookId: next.id, bookName: next.name })
  }

  const renameBook = (book: PassageBook) => {
    const name = window.prompt('课本名称', book.name)?.trim().slice(0, 80)
    if (!name) return
    commitBooks(booksRef.current.map((item) => item.id === book.id ? { ...item, name } : item))
    const nextPassages = passagesRef.current.map((item) => item.bookId === book.id ? { ...item, bookName: name } : item)
    commitPassages(nextPassages)
    nextPassages.filter((item) => item.bookId === book.id).forEach((item) => markUpsert(item.id))
  }

  const deleteBook = (book: PassageBook) => {
    if (!window.confirm(`删除课本「${book.name}」？课时与课文会回到未分组，不会被删。`)) return
    const affected = passagesRef.current.filter((item) => item.bookId === book.id).map((item) => item.id)
    const remaining = booksRef.current.filter((item) => item.id !== book.id)
    commitBooks(remaining)
    commitLessons(lessonsRef.current.filter((item) => item.bookId !== book.id))
    commitPassages(passagesRef.current.map((item) => item.bookId === book.id
      ? { ...item, bookId: '', bookName: '', lessonId: '', lessonName: '' }
      : item))
    affected.forEach((id) => markUpsert(id))
    if (draftBookId === book.id) setDraftBookId(remaining[0]?.id || '')
  }

  const movePassage = (bookId: string) => {
    if (!passage) return
    const book = books.find((item) => item.id === bookId)
    patchPassage(passage.id, {
      bookId: book?.id || '',
      bookName: book?.name || '',
      ...(book?.id ? {} : { lessonId: '', lessonName: '' }),
    })
  }

  const orderedPassages = orderPassagesByCatalog(books, lessons, passages)
  const catalogLessons = listCatalogLessons(books, lessons, passages)
  const selectedLessonKey = passage ? passageLessonKey(passage) : (catalogLessons[0]?.key || '')
  const chapterOptions = orderedPassages.filter((item) => passageLessonKey(item) === selectedLessonKey)
  const passageOrderIndex = passage ? orderedPassages.findIndex((item) => item.id === passage.id) : -1
  const nextPassage = passageOrderIndex >= 0 ? orderedPassages[passageOrderIndex + 1] : undefined
  const progressPct = passage?.sentences.length
    ? Math.round(((sentenceIndex + (playingFull ? 0.4 : 0)) / Math.max(passage.sentences.length, 1)) * 100)
    : 0
  const sentenceSecs = 7
  const audioElapsed = (() => {
    const sec = Math.max(0, sentenceIndex) * sentenceSecs
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  })()
  const audioTotal = (() => {
    const sec = Math.max(1, passage?.sentences.length || 1) * sentenceSecs
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  })()
  const lessonSuggestions = [...new Set(
    lessons
      .filter((item) => !draftBookId || item.bookId === draftBookId)
      .map((item) => canonicalLessonName(item.name) || item.name)
      .filter(Boolean),
  )]

  const chapterWordNotes = passage ? flattenPassageWordNotes(passage) : []
  const sentenceWordGroups = (passage?.sentences || [])
    .map((item, index) => ({
      index,
      text: item.text,
      notes: item.wordNotes || [],
    }))
    .filter((row) => row.notes.length)

  const grammarPoints = (() => {
    if (!passage) return [] as NonNullable<PassageSentence['grammar']>
    const seen = new Set<string>()
    return passage.sentences.flatMap((item) => item.grammar || []).filter((point) => {
      const key = `${point.name}|${point.pattern}`
      if (!point.name || seen.has(key)) return false
      seen.add(key)
      return true
    })
  })()
  const grammarTerms = grammarHighlightTerms(grammarPoints)

  const openUpload = () => {
    if (practiceOnly) {
      setNotice('手机端仅支持练习，请在电脑端上传课文')
      return
    }
    // 预填当前正在看的课本/课时；这是可编辑输入框，不是「只有这一课」
    const currentBookId = passage?.bookId || books[0]?.id || ''
    if (currentBookId) setDraftBookId(currentBookId)
    const currentLesson = canonicalLessonName(String(passage?.lessonName || '').trim())
    setDraftLessonName(currentLesson)
    setChapterPreview([])
    setUploadOpen(true)
  }

  const selectPassage = (id: string) => {
    if (!id || id === selectedId) {
      if (practiceOnly) setMobileCatalog(false)
      return
    }
    setSelectedId(id)
    setPlayingFull(false)
    haltPlayback()
    if (practiceOnly) setMobileCatalog(false)
  }

  const selectLesson = (lessonKey: string) => {
    if (!lessonKey || lessonKey === selectedLessonKey) return
    const first = orderedPassages.find((item) => passageLessonKey(item) === lessonKey)
    if (first) selectPassage(first.id)
  }

  return (
    <div className={`page hub-page passage-page passage-design${practiceOnly ? ' passage-mobile' : ''}`}>
      {(!practiceOnly || mobileCatalog || !passages.length) && (
        <section className="hub-hero passage-hero-compact">
          <div>
            <h1>课文学习</h1>
            <p>{practiceOnly ? '选择课时与章节后练习精听、跟读与朗读。' : '先选课时再选章节，可切换原文、精听与跟读。'}</p>
          </div>
          {!practiceOnly && (
            <div className="hero-actions">
              <button className="primary-button" disabled={!ready} onClick={openUpload}><UploadCloud size={17} strokeWidth={1.6} />导入课时</button>
            </div>
          )}
        </section>
      )}

      {notice && <div className="passage-notice">{notice}<button onClick={() => setNotice('')} aria-label="关闭"><X size={14} /></button></div>}

      {practiceOnly && mobileCatalog && passages.length > 0 && (
        <section className="passage-mobile-catalog">
          {books.map((book) => {
            const items = catalogLessons.filter((item) => item.bookId === book.id)
            if (!items.length) return null
            return (
              <div key={book.id} className="passage-mobile-book">
                <h2>{book.name}</h2>
                {items.map((lesson) => {
                  const chapters = orderedPassages.filter((item) => passageLessonKey(item) === lesson.key)
                  return (
                    <div key={lesson.key} className="passage-mobile-lesson">
                      <b>{lesson.lessonName}</b>
                      {chapters.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={item.id === selectedId ? 'active' : ''}
                          onClick={() => {
                            selectPassage(item.id)
                            setMode('source')
                            setSentenceIndex(0)
                          }}
                        >
                          <span>{chapterOptionLabel(item)}</span>
                          <ChevronRight size={16} strokeWidth={1.7} />
                        </button>
                      ))}
                    </div>
                  )
                })}
              </div>
            )
          })}
          {catalogLessons.filter((item) => !item.bookId || !books.some((book) => book.id === item.bookId)).length > 0 && (
            <div className="passage-mobile-book">
              <h2>未分组</h2>
              {catalogLessons
                .filter((item) => !item.bookId || !books.some((book) => book.id === item.bookId))
                .map((lesson) => {
                  const chapters = orderedPassages.filter((item) => passageLessonKey(item) === lesson.key)
                  return (
                    <div key={lesson.key} className="passage-mobile-lesson">
                      <b>{lesson.lessonName}</b>
                      {chapters.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={item.id === selectedId ? 'active' : ''}
                          onClick={() => {
                            selectPassage(item.id)
                            setMode('source')
                            setSentenceIndex(0)
                          }}
                        >
                          <span>{chapterOptionLabel(item)}</span>
                          <ChevronRight size={16} strokeWidth={1.7} />
                        </button>
                      ))}
                    </div>
                  )
                })}
            </div>
          )}
        </section>
      )}

      {passages.length && !(practiceOnly && mobileCatalog) ? (
        <div className="passage-workspace catalog-hidden">
          {passage ? (
            <section className="passage-stage">
              {practiceOnly && mode === 'source' ? (
                <header className="passage-mobile-top">
                  <button
                    type="button"
                    className="passage-mobile-back"
                    aria-label="返回目录"
                    onClick={() => {
                      setPlayingFull(false)
                      haltPlayback()
                      setMobileCatalog(true)
                    }}
                  >
                    <ChevronLeft size={22} strokeWidth={1.8} />
                  </button>
                  <h1>{passage.title}</h1>
                  <button
                    type="button"
                    className="passage-mobile-shadow-btn"
                    onClick={() => {
                      haltPlayback()
                      setMode('shadow')
                    }}
                  >
                    <Mic size={15} strokeWidth={1.8} />跟读
                  </button>
                  <Sprout className="passage-mobile-leaf" size={16} strokeWidth={1.8} aria-hidden />
                </header>
              ) : (
                <>
                  <div className="passage-picker">
                    <div className="passage-picker-selects">
                      <label className="passage-picker-select">
                        <BookOpen size={15} strokeWidth={1.6} />
                        <span>课时</span>
                        <select
                          value={selectedLessonKey}
                          aria-label="选择课时"
                          onChange={(event) => selectLesson(event.target.value)}
                        >
                          {books.map((book) => {
                            const items = catalogLessons.filter((item) => item.bookId === book.id)
                            if (!items.length) return null
                            return (
                              <optgroup key={book.id} label={book.name}>
                                {items.map((item) => (
                                  <option key={item.key} value={item.key}>{item.lessonName}</option>
                                ))}
                              </optgroup>
                            )
                          })}
                          {catalogLessons.some((item) => !item.bookId || !books.some((book) => book.id === item.bookId)) && (
                            <optgroup label="未分组">
                              {catalogLessons
                                .filter((item) => !item.bookId || !books.some((book) => book.id === item.bookId))
                                .map((item) => (
                                  <option key={item.key} value={item.key}>{item.lessonName}</option>
                                ))}
                            </optgroup>
                          )}
                        </select>
                      </label>
                      <label className="passage-picker-select">
                        <span>章节</span>
                        <select
                          value={passage.id}
                          aria-label="选择章节"
                          onChange={(event) => selectPassage(event.target.value)}
                        >
                          {chapterOptions.map((item) => (
                            <option key={item.id} value={item.id}>
                              {chapterOptionLabel(item)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="passage-picker-actions">
                      {!practiceOnly && (
                        <>
                          <button type="button" onClick={() => createBook(false)}>新建课本</button>
                          {passage.bookId && books.some((book) => book.id === passage.bookId) && (
                            <>
                              <button type="button" onClick={() => {
                                const book = books.find((item) => item.id === passage.bookId)
                                if (book) renameBook(book)
                              }}>改课本</button>
                              <button type="button" onClick={() => {
                                const book = books.find((item) => item.id === passage.bookId)
                                if (book) deleteBook(book)
                              }}>删课本</button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {passage.status === 'processing' && Date.now() - (passage.createdAt || 0) > 120_000 && (
                    <div className="passage-status error">
                      识别时间过长，可删除后重试，或改粘贴正文。
                      {!practiceOnly && <button type="button" onClick={openUpload}>重新添加</button>}
                    </div>
                  )}

                  <div className="passage-stage-head">
                    <label className="passage-title-label">
                      {!practiceOnly && <SquarePen size={14} strokeWidth={1.6} />}
                      <input
                        className="passage-title-input"
                        value={passage.title}
                        maxLength={80}
                        aria-label="课文标题"
                        readOnly={practiceOnly}
                        onChange={(event) => {
                          if (practiceOnly) return
                          patchPassage(passage.id, { title: event.target.value.slice(0, 80) })
                        }}
                        onBlur={(event) => {
                          if (practiceOnly) return
                          patchPassage(passage.id, { title: passageTitle(event.target.value) })
                        }}
                      />
                    </label>
                    {!practiceOnly && (
                      <div className="passage-toolbar-actions">
                        <button type="button" className="remove-word" onClick={() => {
                          if (!window.confirm(`删除课文「${passage.title}」？此操作不可恢复。`)) return
                          ingestingIds.current.delete(passage.id)
                          deletedIds.current.add(passage.id)
                          dirtyUpserts.current.delete(passage.id)
                          dirtyProgress.current.delete(passage.id)
                          const remaining = passagesRef.current.filter((item) => item.id !== passage.id)
                          commitPassages(remaining)
                          setSelectedId(remaining[0]?.id || '')
                        }}><Trash2 size={15} strokeWidth={1.6} />删除</button>
                      </div>
                    )}
                  </div>

                  <div className="passage-modes">
                    {([
                      ['source', '原文', BookOpen],
                      ['intensive', '精听', Headphones],
                      ['shadow', '跟读', Mic],
                    ] as const).map(([id, label, Icon]) => (
                      <button key={id} type="button" className={mode === id ? 'active' : ''} onClick={() => {
                        haltPlayback()
                        setMode(id)
                        if (id === 'source') {
                          setSourceDraft(passage.sourceText)
                          setSourceEditing(false)
                        }
                      }}><Icon size={14} strokeWidth={1.6} />{label}</button>
                    ))}
                  </div>
                </>
              )}

              {practiceOnly && mode === 'shadow' && (
                <header className="passage-mobile-top">
                  <button
                    type="button"
                    className="passage-mobile-back"
                    aria-label="返回原文"
                    onClick={() => {
                      haltPlayback()
                      setMode('source')
                    }}
                  >
                    <ChevronLeft size={22} strokeWidth={1.8} />
                  </button>
                  <h1>{(() => {
                    const lesson = catalogLessons.find((item) => item.key === selectedLessonKey)
                    const label = lesson?.lessonName || passage.title
                    return `${label} 跟读练习`
                  })()}</h1>
                  <button type="button" className="passage-mobile-shadow-btn" aria-current="page">
                    <Mic size={15} strokeWidth={1.8} />跟读
                  </button>
                  <Sprout className="passage-mobile-leaf" size={16} strokeWidth={1.8} aria-hidden />
                </header>
              )}

              <div className="passage-stage-body">
              {mode === 'intensive' ? (
                <PassageIntensive
                  passage={passage}
                  voiceGender={voiceGender}
                  sentenceIndex={sentenceIndex}
                  playing={playingFull}
                  onIndex={setSentenceIndex}
                  onPlaying={setPlayingFull}
                  onDictation={(sentenceId, text) => patchPassage(passage.id, {
                    progress: recordSentenceDictation(passage.progress, sentenceId, text),
                  })}
                  onBack={() => { haltPlayback(); setMode('source') }}
                />
              ) : mode === 'shadow' && sentence ? (
                <div className={`shadow-layout shadow-design${practiceOnly ? ' shadow-mobile' : ''}`}>
                  {!practiceOnly && (
                    <section className="shadow-list-card">
                      <header>
                        <b><FileText size={15} strokeWidth={1.6} />逐句原文</b>
                        <small>{sentenceIndex + 1} / {passage.sentences.length}</small>
                      </header>
                      <ol className="passage-sentences shadow-list">
                        {passage.sentences.map((item, index) => (
                          <li key={item.id}>
                            <button type="button" className={index === sentenceIndex ? 'active' : ''} onClick={() => { unlockSpeech(); goSentence(index, true) }}>
                              <em>{index + 1}</em>
                              <span className="intensive-line-play" aria-hidden><Play size={14} strokeWidth={1.6} /></span>
                              <span className="jp">{item.text}</span>
                            </button>
                          </li>
                        ))}
                      </ol>
                      <footer>
                        <button type="button" className="intensive-play-all" onClick={playAll}>
                          {playingFull ? <Pause size={15} strokeWidth={1.6} /> : <Play size={15} strokeWidth={1.6} />}
                          {playingFull ? '停止播放' : '播放全部'}
                        </button>
                      </footer>
                    </section>
                  )}
                  <article className="shadow-panel">
                    {practiceOnly && (
                      <div className="shadow-progress-pill" aria-label={`进度 ${sentenceIndex + 1} / ${passage.sentences.length}`}>
                        {sentenceIndex + 1} / {passage.sentences.length}
                      </div>
                    )}
                    <header>
                      <b><Bot size={15} strokeWidth={1.6} />AI 发音评估</b>
                      {!practiceOnly && <small>{sentenceIndex + 1} / {passage.sentences.length}</small>}
                    </header>
                    <h3 className="jp shadow-target">
                      {renderPassageJp(sentence, [], (text) => {
                        unlockSpeech()
                        void speakJapanese(text, voiceGender, { sentence: true })
                      })}
                    </h3>
                    {hasChineseTranslation(sentence.translation) && (
                      <p className="translation shadow-translation">{sentence.translation}</p>
                    )}
                    <PronunciationPractice
                      variant="shadow"
                      referenceText={sentence.text}
                      referenceReading={sentence.reading}
                      tokens={sentence.tokens}
                      resetKey={`${sentence.id}-${shadowRetry}`}
                      initialScore={passage.progress?.[sentence.id]?.lastScore}
                      bestScore={passage.progress?.[sentence.id]?.bestScore}
                      onScore={(score) => {
                        patchPassage(passage.id, { progress: recordSentenceScore(passage.progress, sentence.id, score) })
                        void flushPersist()
                      }}
                    />
                    <div className="shadow-footer">
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={sentenceIndex <= 0}
                        onClick={() => setSentenceIndex((i) => Math.max(0, i - 1))}
                      >
                        <ChevronLeft size={16} strokeWidth={1.6} />上一句
                      </button>
                      <button type="button" className="secondary-button" onClick={() => setShadowRetry((n) => n + 1)}>
                        <RefreshCw size={15} strokeWidth={1.6} />重新跟读
                      </button>
                      <button
                        type="button"
                        className="primary-button"
                        disabled={sentenceIndex >= passage.sentences.length - 1}
                        onClick={() => setSentenceIndex((i) => i + 1)}
                      >
                        下一句<ChevronRight size={16} strokeWidth={1.6} />
                      </button>
                    </div>
                  </article>
                </div>
              ) : mode === 'source' ? (
                <article className="passage-reader">
                  <div className="passage-audio-bar">
                    <button
                      type="button"
                      className="passage-audio-play"
                      onClick={() => {
                        unlockSpeech()
                        playFrom(sentenceIndex)
                      }}
                      aria-label={playingFull ? '暂停' : '播放'}
                    >
                      {playingFull ? <Pause size={18} strokeWidth={1.6} /> : <Play size={18} strokeWidth={1.6} />}
                    </button>
                    <div className="passage-audio-progress" aria-hidden>
                      <i style={{ width: `${Math.min(100, Math.max(0, progressPct))}%` }} />
                    </div>
                    <em className="passage-audio-time">{audioElapsed} / {audioTotal}</em>
                    <select
                      className="passage-speed"
                      value={playSpeed}
                      aria-label="播放速度"
                      onChange={(event) => setPlaySpeed(Number(event.target.value))}
                    >
                      <option value={0.75}>0.75x</option>
                      <option value={1}>1x</option>
                      <option value={1.25}>1.25x</option>
                      <option value={1.5}>1.5x</option>
                    </select>
                    <button
                      type="button"
                      className="passage-replay"
                      onClick={replayAll}
                      aria-label="重新朗读全文"
                      title="重新朗读全文"
                    >
                      <RotateCcw size={15} strokeWidth={1.6} />
                    </button>
                    <button
                      type="button"
                      className={`passage-loop ${playLoop ? 'active' : ''}`}
                      onClick={() => setPlayLoop((value) => !value)}
                      aria-label="循环播放"
                    >
                      <Repeat size={15} strokeWidth={1.6} />
                    </button>
                  </div>

                  {!practiceOnly && (
                    <div className="passage-source-actions">
                      <button type="button" onClick={() => { setSourceDraft(passage.sourceText); setSourceEditing(true) }}><SquarePen size={15} strokeWidth={1.6} />编辑原文</button>
                      <button type="button" disabled={!passage.sourceText} onClick={() => void copySource()}><Copy size={15} strokeWidth={1.6} />复制原文</button>
                      <label className="passage-book-assign">课本
                        <select value={passage.bookId || ''} onChange={(event) => movePassage(event.target.value)}>
                          <option value="">未分组</option>
                          {books.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
                        </select>
                      </label>
                    </div>
                  )}

                  {sourceEditing ? (
                    <>
                      <textarea className="passage-source-editor jp" value={sourceDraft} onChange={(event) => setSourceDraft(event.target.value)} rows={12} />
                      <div className="passage-source-actions">
                        <button type="button" className="primary-button" onClick={saveSource}>保存原文</button>
                        <button type="button" onClick={() => { setSourceEditing(false); setSourceDraft(passage.sourceText) }}>取消</button>
                      </div>
                    </>
                  ) : passage.sentences.length ? (
                    <>
                      <ol className="passage-bilingual">
                        {passage.sentences.map((item, index) => {
                          const active = index === sentenceIndex
                          return (
                            <li
                              key={item.id}
                              className={`${active ? 'active' : ''} ${playingFull && active ? 'speaking' : ''}`}
                              ref={active ? activeSentenceRef : undefined}
                            >
                              <div
                                className="passage-bilingual-row"
                                role="button"
                                tabIndex={0}
                                onClick={() => {
                                  unlockSpeech()
                                  goSentence(index, true)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    goSentence(index, true)
                                  }
                                }}
                              >
                                <em>{index + 1}</em>
                                <span className="passage-bilingual-jp">
                                  <span className="jp">{renderPassageJp(item, grammarTerms, (text) => {
                                    unlockSpeech()
                                    void speakJapanese(text, voiceGender, { sentence: true })
                                  })}</span>
                                </span>
                                {hasChineseTranslation(item.translation) && (
                                  <span className="passage-bilingual-tr">{item.translation}</span>
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ol>

                      <section className={`passage-grammar-block passage-wordnotes-block${wordNotesOpen ? ' open' : ''}`} aria-label="逐词解析">
                        <button
                          type="button"
                          className="passage-grammar-toggle"
                          onClick={() => setWordNotesOpen((open) => !open)}
                          aria-expanded={wordNotesOpen}
                        >
                          <span><BookOpen size={15} strokeWidth={1.6} />逐词解析</span>
                          <ChevronDown size={18} strokeWidth={1.7} />
                        </button>
                        {wordNotesOpen && (
                          sentenceWordGroups.length || chapterWordNotes.length ? (
                            <div className="passage-wordnotes-by-sentence">
                              {(sentenceWordGroups.length
                                ? sentenceWordGroups
                                : [{ index: -1, text: '', notes: chapterWordNotes }]
                              ).map((group) => (
                                <div key={`${group.index}-${group.text.slice(0, 12)}`} className="passage-wordnotes-sentence-group">
                                  {group.text ? (
                                    <h4>
                                      <em>{group.index + 1}</em>
                                      <span className="jp">{group.text}</span>
                                    </h4>
                                  ) : null}
                                  <WordNoteCards notes={group.notes} voiceGender={voiceGender} />
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="passage-grammar-empty">
                              本课暂无逐词解析。导入手册时在课文表后按「【原句】+ 词条」写「**逐词解析**」。
                            </p>
                          )
                        )}
                      </section>

                      <section className={`passage-grammar-block${grammarOpen ? ' open' : ''}`} aria-label="本课语法说明">
                        <button
                          type="button"
                          className="passage-grammar-toggle"
                          onClick={() => setGrammarOpen((open) => !open)}
                          aria-expanded={grammarOpen}
                        >
                          <span><ScrollText size={15} strokeWidth={1.6} />本课语法说明</span>
                          <ChevronDown size={18} strokeWidth={1.7} />
                        </button>
                        {grammarOpen && (
                          <>
                          {grammarPoints.length ? (
                            <div className="passage-grammar-cards">
                              {grammarPoints.map((point, index) => (
                                <article key={`${point.name}-${index}`}>
                                  <b>{index + 1}. {point.pattern || point.name}</b>
                                  {point.name && point.pattern && <code>{point.name}</code>}
                                  {point.explanation && (
                                    <div className="passage-grammar-tip">
                                      <span>用法提示</span>
                                      <em>{point.explanation}</em>
                                    </div>
                                  )}
                                </article>
                              ))}
                            </div>
                          ) : (
                            <p className="passage-grammar-empty">
                              {passage.status === 'processing' ? '语法点整理中，解析完成后会显示在这里。' : '本课暂无语法标注。'}
                            </p>
                          )}
                          {onOpenStudy && (
                            <button
                              type="button"
                              className="secondary-button passage-grammar-jump"
                              onClick={() => onOpenStudy(passage.lessonName || passage.title)}
                            >
                              <BookOpen size={15} strokeWidth={1.7} />
                              去学单词
                            </button>
                          )}
                          {onOpenGrammar && (
                            <button
                              type="button"
                              className="secondary-button passage-grammar-jump"
                              onClick={() => onOpenGrammar({
                                lessonNo: extractPassageLessonNo(passage),
                                lessonName: passage.lessonName || passage.title,
                              })}
                            >
                              <ClipboardList size={15} strokeWidth={1.7} />
                              去语法学习
                            </button>
                          )}
                          </>
                        )}
                      </section>
                    </>
                  ) : (
                    <pre className="jp passage-source">{passage.sourceText || '这篇课文还没有可点选的句子。可以点「编辑原文」补上内容。'}</pre>
                  )}
                </article>
              ) : null}
              </div>

              {!practiceOnly && (
                <footer className="passage-lesson-footer">
                  <b>{passage.title}</b>
                  <div className="passage-lesson-progress">
                    <span>{Math.min(sentenceIndex + 1, passage.sentences.length || 1)} / {Math.max(passage.sentences.length, 1)}</span>
                    <i><em style={{ width: `${Math.min(100, Math.max(0, progressPct))}%` }} /></i>
                  </div>
                  <button
                    type="button"
                    className="primary-button"
                    disabled={!nextPassage}
                    onClick={() => {
                      if (!nextPassage) return
                      setSelectedId(nextPassage.id)
                      setMode('source')
                      setSentenceIndex(0)
                      haltPlayback()
                    }}
                  >
                    下一课<ChevronRight size={16} strokeWidth={1.6} />
                  </button>
                </footer>
              )}
            </section>
          ) : (
            <div className="wide-empty compact"><ScrollText /><h2>请选择课文</h2><p>用上方课程目录下拉选择一篇课文开始学习。</p></div>
          )}
        </div>
      ) : !practiceOnly || !passages.length ? (
        <div className="wide-empty">
          <ScrollText />
          <h2>还没有课文</h2>
          <p>{practiceOnly
            ? '请先在电脑端上传课文手册，手机端联网同步后即可离线练习与朗读。'
            : '请上传课时手册 .md，或包含课文 / 单词 / 语法的 .zip。课时名称统一为第NNN课，信息勿拆丢。'}</p>
          {!practiceOnly && <button onClick={openUpload}>导入课时</button>}
        </div>
      ) : null}

      {!practiceOnly && uploadOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && !busy && setUploadOpen(false)}>
          <section className="modal import-modal">
            <button className="modal-close" onClick={() => !busy && setUploadOpen(false)}><X /></button>
            <span className="modal-icon"><FileText /></span>
            <span className="eyebrow">PASSAGE HANDBOOK</span>
            <h2>导入课时</h2>
            <p>上传 .md 或 .zip。可一份手册含课文+单词+语法，也可 zip 里分开放（如 课文.md + 单词.xlsx + 语法.md），课时名统一，内容勿漏。</p>
            <div className="import-template-row">
              <a className="secondary-button import-template-link" href="/templates/课文导入模版.md" download="课文导入模版.md">
                下载导入模版
              </a>
              <small>支持：单文件 .md，或 zip（课文 Markdown + 单词表 xlsx/md + 语法 md）。课时写成第009课这种格式。</small>
            </div>
            <label className="passage-add-title">课本
              <span className="passage-book-row">
                <select value={draftBookId} onChange={(event) => setDraftBookId(event.target.value)}>
                  <option value="">未分组</option>
                  {books.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
                </select>
                <button type="button" onClick={() => createBook(false)}>新建课本</button>
              </span>
            </label>
            <label className="passage-add-title">课时（第几课）
              <input
                list="passage-lesson-suggestions"
                value={draftLessonName}
                placeholder="输入或点选，例如：第009课"
                onChange={(event) => setDraftLessonName(event.target.value.slice(0, 80))}
              />
              <small className="passage-lesson-hint">可直接改成第009课 / 第010课；下拉建议来自已有课时，不是只有当前这一课。</small>
              <datalist id="passage-lesson-suggestions">
                {lessonSuggestions.map((name) => <option key={name} value={name} />)}
              </datalist>
            </label>
            {chapterPreview.length > 0 && (
              <div className="modal-notice">
                已识别 {chapterPreview.length} 个章节：{chapterPreview.join('；')}
              </div>
            )}
            <label
              className="drop-zone"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => { event.preventDefault(); if (!busy) void readUpload(event.dataTransfer.files[0]) }}
            >
              <input type="file" accept=".md,.markdown,.zip,text/markdown,text/x-markdown,application/zip" hidden disabled={Boolean(busy)} onChange={(event) => { void readUpload(event.target.files?.[0]); event.target.value = '' }} />
              {busy ? <span className="spinner dark" /> : <UploadCloud />}
              <b>{busy || '拖入或选择课时手册 .md / .zip'}</b>
              <span>不接受 Word / 图片 / 粘贴</span>
            </label>
            {notice && <div className="modal-notice">{notice}</div>}
          </section>
        </div>
      )}
    </div>
  )
}


