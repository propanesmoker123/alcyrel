import { expect, test } from 'vitest'
import { choiceIndex } from './choiceNavigation'

test('tab and radio controls wrap, jump and preserve unrelated keys', () => {
  expect(choiceIndex('ArrowLeft', 0, 6)).toBe(5)
  expect(choiceIndex('ArrowRight', 5, 6)).toBe(0)
  expect(choiceIndex('End', 1, 5)).toBe(4)
  expect(choiceIndex('Home', 4, 5)).toBe(0)
  expect(choiceIndex('ArrowDown', 1, 5)).toBeNull()
  expect(choiceIndex('ArrowDown', 1, 5, true)).toBe(2)
  expect(choiceIndex('ArrowUp', 0, 5, true)).toBe(4)
  for (const key of ['Tab', 'Escape', ' ', 'Enter']) expect(choiceIndex(key, 1, 5, true)).toBeNull()
  expect(choiceIndex('End', 0, 0)).toBeNull()
})
