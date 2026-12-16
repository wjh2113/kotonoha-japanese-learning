import { useContext, useState } from 'react'
import { loadPassagesBundle } from './offline-cache'
import { SettingsContext } from './settings-context'
import { speakJapanese } from './speech'
import { exercises, modes, type Exercise } from './training'
import type { Word } from './types'
import './training.css'

type Props = {
  words: Word[]
  all: Word[]
  onAnswer: (word: Word, kind: 'meaning' | 'listening', correct: boolean) => void
}
export function Training({ words, all, onAnswer }: Props) {
  const { voiceGender } = useContext(SettingsContext)
  const [mode, setMode] = useState('')
  const [questions, setQuestions] = useState<Exercise[]>([])
  const [picks, setPicks] = useState<string[]>([])
  const [index, setIndex] = useState(0)
  const [loading, setLoading] = useState(false)
  const current = questions[index]
  const picked = picks[index]
  const wrong = questions.filter((q, i) => picks[i] && picks[i] !== q.answer)
  function start(name: string, items: Exercise[]) {
    setMode(name)
    setQuestions(items)
    setIndex(0)
    setPicks([])
  }
  async function open(name: string) {
    setLoading(true)
    try {
      const cached = name === '课文填词' ? await loadPassagesBundle() : null
      start(name, exercises(name, words, all, cached?.passages ?? []))
    } finally { setLoading(false) }
  }
  return <section className="training">
    <header><h2>{mode || '专项训练'}</h2>
      {mode && <button onClick={() => setMode('')}>返回专项列表</button>}
    </header>
    {!mode ? <>
      <p>汉字与假名练习使用当前单元。课文和错词练习覆盖全部单元。</p>
      <div className="training-grid">{modes.map(name =>
        <button disabled={loading} key={name} onClick={() => void open(name)}>{name}</button>)}</div>
    </> : !questions.length ? <p role="status">{mode === '课文填词'
      ? '没有匹配的课文原句。请先联网打开课文，同步包含词库单词的课文。'
      : mode === '历史错词' ? '暂无可练习的历史错词。' : '请添加带假名读音的汉字词，至少需要两个不同读音。'}</p>
    : current ? <>
      <p>第 {index + 1} / {questions.length} 题 · 答对 {picks.length - wrong.length} 题</p>
      <h3>{current.prompt}</h3>
      {current.audio && <button className="primary-button" onClick={() => void speakJapanese(current.audio!, voiceGender)}>播放读音</button>}
      <div className="training-grid">{current.options.map(option =>
        <button key={option} disabled={!!picked} data-result={picked && (option === current.answer ? 'right' : option === picked ? 'wrong' : '')}
          onClick={() => {
            setPicks([...picks, option])
            if (current.word) onAnswer(current.word, 'meaning', option === current.answer)
          }}>{option}</button>)}</div>
      {picked && <div aria-live="polite">
        <p>{picked === current.answer ? '答对了' : '正确答案为 ' + current.answer} · {current.note}</p>
        <button className="primary-button" onClick={() => setIndex(index + 1)}>{index + 1 === questions.length ? '查看成绩' : '下一题'}</button>
      </div>}
    </> : <>
      <h3>答对 {questions.length - wrong.length} / {questions.length} 题</h3>
      {wrong.length > 0 && <button onClick={() => start(mode, wrong)}>重练本轮错题</button>}
      <button onClick={() => void open(mode)}>再练一轮</button>
    </>}
  </section>
}
