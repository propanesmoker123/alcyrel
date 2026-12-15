import { describe, expect, it } from 'vitest'
import type { LyricsLine } from '../vk/models'
import { lineFindPlan, lineKeyTarget } from './lineFind'

const lines: LyricsLine[] = [
  { text: 'Туман над рекой', begin: 100, end: 1000 },
  { text: 'Свет прячется в твоих руках', begin: 1100, end: 2700 },
  { text: 'Ты не плачь, я здесь с тобой', begin: 2900, end: 4550 },
  { text: 'Слёзы на моих руках' },
  { text: '' },
  { text: 'Туман над рекой' },
  { text: 'Après la pluie — c’est la vie' },
  { text: 'Ближе к тебе' }, { text: 'Ближе к тебе' },
]

function find(query: string, rows = lines) {
  const plan = lineFindPlan(rows, query)
  if (!plan) return []
  const matches: number[][] = []
  for (let i = 0; i < plan.end; ++i) if (plan.accepts(i)) matches.push([i, plan.last(i)])
  return matches
}

describe('literal lyric search', () => {
  it('finds accents, ё and punctuation without changing source text', () => {
    expect(find('  слЕзы НА ')).toEqual([[3, 3]])
    expect(find("apres la pluie c'est la")).toEqual([[6, 6]])
    expect(find('плачь я')).toEqual([[2, 2]])
    expect(find('рекои')).toEqual([])
    expect(lines[3].text).toBe('Слёзы на моих руках')
  })
  it('allows a phrase to wrap over up to three consecutive lines', () => {
    expect(find('над рекой свет')).toEqual([[0, 1]])
    expect(find('рекой свет прячется в твоих руках ты')).toEqual([[0, 2]])
    expect(find('руках туман')).toEqual([])
    expect(find('руках свет')).toEqual([])
    expect(find('я здесь с тобой слезы')).toEqual([[2, 3]])
    expect(find('A B C D', ['A', 'B', 'C', 'D'].map(text => ({ text })))).toEqual([])
  })
  it('keeps duplicates as independent positions and counts matching lines, not words', () => {
    expect(find('Туман')).toEqual([[0, 0], [5, 5]])
    expect(find('Ближе к тебе')).toEqual([[7, 7], [8, 8]])
    expect(find('Ближе к тебе ближе')).toEqual([[7, 8]])
    expect(find('не', [{ text: 'Не уходи, не уходи' }])).toEqual([[0, 0]])
    expect(find('здесь я')).toEqual([])
  })
  it('does not cross a blank or long instrumental gap, or treat punctuation as a wildcard', () => {
    expect(find('один два', [{ text: 'один', end: 500 }, { text: 'два', begin: 13500 }])).toEqual([])
    expect(find('море берег', [{ text: 'море' }, { text: '♪' }, { text: 'берег' }])).toEqual([])
    expect(find('.*')).toEqual([])
    expect(lineFindPlan(lines, '   ')).toBeNull()
  })
})

describe('lyric row keys', () => {
  const tops = [null, 50, 80, 260, null, 390, 580, 840, null]
  const at = (key: string, index: number, height = 400) => lineKeyTarget(key, index, tops.length, height, i => tops[i])
  it('skips rows without real timing, keeping all movement inside the song', () => {
    expect(at('Home', 5)).toBe(1)
    expect(at('End', 2)).toBe(7)
    expect(at('ArrowUp', 1)).toBe(1)
    expect(at('ArrowDown', 3)).toBe(5)
    expect(at('ArrowDown', 7)).toBe(7)
    expect(at('Enter', 2)).toBeNull()
  })
  it('uses the rendered height, including wrapped lines, and moves at least one row', () => {
    expect(at('PageDown', 1)).toBe(3)
    expect(at('PageDown', 3)).toBe(6)
    expect(at('PageDown', 3, 95)).toBe(5)
    expect(at('PageUp', 6)).toBe(3)
    expect(at('PageUp', 1)).toBe(1)
    expect(at('PageDown', 7)).toBe(7)
  })
})
