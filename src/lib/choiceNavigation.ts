/** Roving focus for horizontal controls. Vertical arrows remain available to scroll unless explicitly enabled. */
export function choiceIndex(key: string, current: number, length: number, vertical = false): number | null {
  if (length <= 0 || current < 0 || current >= length) return null
  if (key === 'Home') return 0
  if (key === 'End') return length - 1
  if (key === 'ArrowRight' || (vertical && key === 'ArrowDown')) return (current + 1) % length
  if (key === 'ArrowLeft' || (vertical && key === 'ArrowUp')) return (current + length - 1) % length
  return null
}
