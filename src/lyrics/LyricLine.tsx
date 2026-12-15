import { Fragment, memo, type RefObject } from 'react'
import { formatTime } from '../lib/format'
import type { LyricsLine } from '../vk/models'
import type { AnalyzedLine } from './effects'
import type { TimedWord } from './timing'
import { motifAt } from './meaning'
import { audioClock } from './offset'
import { WordArt } from './WordArt'
import art from './WordArt.module.css'
import k from './Karaoke.module.css'
import s from './AnimatedLyrics.module.css'

interface Props {
  line: LyricsLine
  index: number
  active: boolean
  past: boolean
  distance: number
  canSeek: boolean
  tabStop: boolean
  words: TimedWord[]
  shift: number
  analysis?: AnalyzedLine
  lineRefs: RefObject<Map<number, HTMLButtonElement>>
  wordRefs: RefObject<Map<string, HTMLSpanElement>>
  onSeek: (index: number) => void
}

/** One line change only updates its neighbours. Keep the word elements (and inline
 *  progress written by the audio clock) mounted across those changes. */
const Words = memo(function Words({ index, active, words, analysis, wordRefs }: Pick<Props, 'index' | 'active' | 'words' | 'analysis' | 'wordRefs'>) {
  return words.map((word, wi) => {
    const key = index + ':' + wi
    // Keep each glyph mounted. Only a current line may carry inline artwork.
    const motif = active && analysis ? motifAt(words, wi) : undefined
    const accent = active && analysis ? analysis.wordFx.get(wi) : undefined
    return (
      <Fragment key={key}>
        <span className={s.word + ' ' + k.glyph + ' ' + art.paint}
          data-accent={accent} data-motif={motif}
          ref={el => {
            if (el) wordRefs.current.set(key, el)
            else wordRefs.current.delete(key)
          }}>{word.text}{motif && <WordArt motif={motif} />}</span>
        {wi < words.length - 1 ? ' ' : ''}
      </Fragment>
    )
  })
})

// Line-only sources get one illustration for the whole line, never a fake word cursor.
function rowMotif(text: string) {
  const tokens = text.split(/\s+/u).map(text => ({ text }))
  for (let i = 0; i < tokens.length; i++) {
    const motif = motifAt(tokens, i)
    if (motif) return motif
  }
}

export const LyricLine = memo(function LyricLine({
  line, index, active, past, distance, canSeek, tabStop, words, analysis, lineRefs, wordRefs, onSeek, shift,
}: Props) {
  if (!canSeek) return <p className={s.line} data-line={index} tabIndex={-1} dir="auto">{line.text}</p>
  const cueArt = !words.length && active && analysis ? rowMotif(line.text) : undefined
  return (
    <button type="button" className={s.line} data-active={active || undefined} data-past={past || undefined}
      data-dist={distance} data-line-mode={analysis?.mode} data-line={index} tabIndex={tabStop ? 0 : -1}
      aria-current={active || undefined} aria-label={line.text}
      title={'Перейти к ' + formatTime(audioClock(line.begin ?? 0, shift) / 1000)}
      ref={el => {
        if (el) lineRefs.current.set(index, el)
        else lineRefs.current.delete(index)
      }}
      onClick={() => onSeek(index)}>
      <span className={active ? s.lineInner + ' ' + k.active : s.lineInner} dir="auto">
        {cueArt && <span className={s.lineArt} data-cue-art={cueArt} aria-hidden><WordArt motif={cueArt} /></span>}
        {words.length ? <Words index={index} active={active} words={words} analysis={analysis} wordRefs={wordRefs} /> : line.text}
      </span>
    </button>
  )
})
