import type { EventCallback, UnlistenFn } from '@tauri-apps/api/event'

export const isNativeWindow = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** Browser demos and the separately compiled offline showcase have no app backend. */
export const isTauri = (): boolean => import.meta.env.MODE !== 'offline-showcase' && isNativeWindow()

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import('@tauri-apps/api/core')
  return core.invoke<T>(cmd, args)
}

export async function listen<T>(event: string, cb: EventCallback<T>): Promise<UnlistenFn> {
  if (!isTauri()) return () => {}
  const ev = await import('@tauri-apps/api/event')
  return ev.listen<T>(event, cb)
}

export async function emitTo(target: string, event: string, payload?: unknown): Promise<void> {
  if (!isTauri()) return
  const ev = await import('@tauri-apps/api/event')
  await ev.emitTo(target, event, payload)
}
