export type PlayerAction = 'toggle' | 'time' | 'passage' | 'cover' | 'find' | 'wave'
type Binding = Exclude<PlayerAction, 'find' | 'wave'> | 'guide'

type Key = Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'defaultPrevented' | 'isComposing'>

const keys: Record<string, Binding> = { KeyK: 'toggle', KeyT: 'time', KeyB: 'passage', KeyC: 'cover' }

/** Physical keys keep working in a Cyrillic layout. No bare letters, AltGr,
 * unmodified Space on a button, or ownership of the existing find shortcut. */
export function playerBinding(event: Key): Binding | null {
  if (event.defaultPrevented || event.isComposing || event.shiftKey) return null
  if (event.ctrlKey || event.metaKey) {
    if (event.altKey || (event.ctrlKey && event.metaKey)) return null
    return event.code === 'Slash' || event.code === 'NumpadDivide' ? 'guide' : null
  }
  if (!event.altKey || !Object.hasOwn(keys, event.code)) return null
  return keys[event.code]
}
