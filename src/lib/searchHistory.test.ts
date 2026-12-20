import { beforeEach, describe, expect, test } from 'vitest'
import { filterSearchHistory, MAX_SEARCH_HISTORY, useSearchHistory } from './searchHistory'

describe('searchHistory', () => {
  beforeEach(() => {
    useSearchHistory.getState().clear()
  })

  test('records queries, dedupes case-insensitively, and enforces max length', () => {
    const st = useSearchHistory.getState()
    for (let i = 1; i <= MAX_SEARCH_HISTORY + 3; i++) {
      st.record(`query ${i}`, 10_000 * i)
    }
    expect(useSearchHistory.getState().entries).toHaveLength(MAX_SEARCH_HISTORY)
    expect(useSearchHistory.getState().entries[0]).toBe(`query ${MAX_SEARCH_HISTORY + 3}`)

    // Re-recording an existing entry (different case) moves it to the top without duplicating.
    st.record('QUERY 5', 999_999)
    expect(useSearchHistory.getState().entries[0]).toBe('QUERY 5')
    expect(useSearchHistory.getState().entries.filter((e) => e.toLowerCase() === 'query 5')).toHaveLength(1)
  })

  test('replaces shorter prefix when continuing to type within 5 seconds', () => {
    const st = useSearchHistory.getState()
    st.record('lil pe', 1000)
    st.record('lil peep', 3500)
    expect(useSearchHistory.getState().entries).toEqual(['lil peep'])
  })

  test('ignores too-short queries and genre tokens, supports remove/clear and filtering', () => {
    const st = useSearchHistory.getState()
    st.record('a', 1000)
    st.record('genre:rock', 2000)
    st.record('lil peep', 10_000)
    st.record('леро4ка', 20_000)
    expect(useSearchHistory.getState().entries).toEqual(['леро4ка', 'lil peep'])

    expect(filterSearchHistory(useSearchHistory.getState().entries, '')).toEqual(['леро4ка', 'lil peep'])
    expect(filterSearchHistory(useSearchHistory.getState().entries, 'lil')).toEqual(['lil peep'])
    expect(filterSearchHistory(useSearchHistory.getState().entries, 'lil peep')).toEqual([])

    st.remove('lil peep')
    expect(useSearchHistory.getState().entries).toEqual(['леро4ка'])

    st.clear()
    expect(useSearchHistory.getState().entries).toEqual([])
  })
})
