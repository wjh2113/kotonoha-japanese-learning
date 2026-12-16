import type { Passage, Word } from './types'
import { shuffle, toHiragana } from './utils'

export type Exercise = {
  prompt: string
  answer: string
  options: string[]
  note: string
  audio?: string
  word?: Word
}
const examples: Record<string, string[][]> = {
  '长音・促音・拗音': [
    ['おばあさん','おばさん','长音「あ」多一拍，意思是奶奶。'],
    ['おじさん','おじいさん','短音，意思是叔叔。'],
    ['きって','きて','小「っ」占一拍。切手是邮票。'],
    ['さか','さっか','坂（坡）没有促音，作家有促音。'],
    ['びょういん','びよういん','病院的「びょ」合成一拍，美容院的「びよ」是两拍。'],
    ['りょこう','りよう','旅行的「りょ」合成一拍，利用读作りよう。'],
  ],
  '相似发音': [
    ['かぎ','かき','鍵（钥匙）第二拍是浊音。'],
    ['ちず','チーズ','地図（地图）没有长音。'],
    ['でんき','てんき','電気以浊音开头，天気以清音开头。'],
    ['はしる','はじる','走る（跑）用清音し，恥じる（羞愧）用浊音じ。'],
    ['きんこう','ぎんこう','近郊以清音开头，銀行以浊音开头。'],
  ],
  '动词变形': [
    ['書いて','書んで','五段动词以く结尾，通常变为いて。','書く → て形','書って'],
    ['行って','行いて','行く是例外，て形为行って。','行く → て形','行きて'],
    ['読んだ','読った','む、ぶ、ぬ结尾的五段动词变为んだ。','読む → た形','読みた'],
    ['食べない','食べらない','一段动词去掉る，加ない。','食べる → ない形','食べくない'],
    ['来ます','来ります','来る是不规则动词，来ます读作きます。','来る → ます形','来します'],
    ['しなかった','しないでした','する的普通体过去否定为しなかった。','する → 普通体过去否定','すらなかった'],
  ],
  '助词填空': [
    ['を','で','を标记动作的直接宾语。','水（　）飲みます。','に'],
    ['で','を','で表示动作发生的场所。','図書館（　）勉強します。','に'],
    ['に','で','に表示人或物存在的位置。','机の上（　）本があります。','を'],
    ['と','を','と表示共同参与动作的人。','友達（　）一緒に行きます。','で'],
    ['から','を','から表示起点，まで表示终点。','九時（　）五時まで働きます。','に'],
  ],
}

export const modes = ['汉字 → 假名', '假名 → 汉字', ...Object.keys(examples), '课文填词', '历史错词']
export function exercises(mode: string, words: Word[], all: Word[], passages: Passage[]): Exercise[] {
  if (examples[mode]) return shuffle(examples[mode]).map(([answer, other, note, prompt, extra]) => ({
    prompt: prompt || '听音选择正确的读音', answer, note, audio: prompt ? undefined : answer,
    options: shuffle(extra ? [answer, other, extra] : [answer, other]),
  }))
  const reverse = mode === '假名 → 汉字'
  const context = mode === '课文填词'
  const errors = mode === '历史错词'
  const label = (w: Word) => reverse || context ? w.term : toHiragana(w.reading)
  const usable = all.filter(w => /[一-龯々]/.test(w.term) && /^[ぁ-ゖー]+$/.test(toHiragana(w.reading)))
  const pool = new Set(usable.map(w => w.id))
  const sentences = context ? passages.flatMap(p => p.sentences || []) : []
  const questions: Exercise[] = []
  for (const word of shuffle(context || errors ? all : words)) {
    if (!pool.has(word.id)) continue
    if (errors && !(word.wrongBook || word.dictationMisses || word.listeningWrong || word.meaningWrong || word.memory?.lapses)) continue
    const answer = label(word)
    let prompt = reverse ? toHiragana(word.reading) : word.term
    let note = word.meaning
    if (context) {
      const sentence = sentences.find(s => s.text.includes(word.term))
      if (!sentence) continue
      prompt = sentence.text.replaceAll(word.term, '（　）')
      note = sentence.translation || note
    }
    const alternatives = shuffle(usable).filter(w => w.term !== word.term && toHiragana(w.reading) !== toHiragana(word.reading))
    const others = [...new Set(alternatives.map(label))].slice(0, 3)
    if (!others.length) continue
    questions.push({ prompt, answer, note, word, options: shuffle([answer, ...others]) })
    if (questions.length >= 12) break
  }
  return questions
}
