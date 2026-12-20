import { describe, expect, test } from 'vitest'
import { likedSummary, nextLikesOffset } from './likedTracks'

describe('Spotify liked library', () => {
  test('continues past 500 and ignores backwards, repeated and out-of-snapshot cursors', () => {
    const pages = [{ total: 517 }]
    expect(nextLikesOffset({ total: 517, nextOffset: 500 }, pages, 450)).toBe(500)
    for (const nextOffset of [0, 450, 500, 517, 550, Infinity, NaN, 501.2]) {
      expect(nextLikesOffset({ total: 600, nextOffset }, pages, 500)).toBeUndefined()
    }
    expect(nextLikesOffset({ total: 517 }, pages, 500)).toBeUndefined()
  })

  test('sums milliseconds once across all 11 pages and works with a warm seconds-only page', () => {
    const pages = Array.from({ length: 11 }, (_, i) => ({
      total: 517,
      items: Array.from({ length: i < 10 ? 50 : 17 }, (_, j) => ({
        key: String(i * 50 + j), duration: 120, spotifyDurationMs: 120_490,
      })),
    }))
    expect(likedSummary(pages)).toMatchObject({ total: 517, seconds: 62_293.33, partial: false })
    expect(likedSummary([{ total: 1, items: [{ key: 'old', duration: 45 }] }]).seconds).toBe(45)
  })

  test('does not inflate duration with overlaps or present missing data as a complete sum', () => {
    const a = { key: 'a', duration: 60 }
    const b = { key: 'b', duration: 90 }
    expect(likedSummary([{ total: 3, items: [a] }, { total: 3, items: [a, b] }]))
      .toEqual({ tracks: [a, b], total: 3, seconds: 150, partial: true })
    expect(likedSummary([{ total: 2, items: [a, { key: 'c', duration: NaN }] }]))
      .toMatchObject({ seconds: 60, partial: true })
  })
})
