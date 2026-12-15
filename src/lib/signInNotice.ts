/** A provider may return a technical payload rather than a user-facing sentence.
 * Never copy that payload to a toast, the status view or a diagnostic entry. */
export function signInNotice(error: unknown, fallback: string): string {
  const message = (typeof error === 'string' ? error : error instanceof Error ? error.message : '').trim()
  if (!message || message.length > 200 || /[\r\n{}<>?=&\\]|:\/\/|[A-Za-z0-9_-]{32,}/u.test(message) ||
    /(?:authorization|bearer|cookie|password|secret|token|пароль|токен|ключ доступа)/iu.test(message)) return fallback
  if (/expired|ист[её]к|timed? out|тайм-аут/iu.test(message)) return 'Время ожидания истекло. Начните вход ещё раз.'
  if (/unauthorized|^401$|not signed in/iu.test(message)) return 'Площадка не подтвердила вход. Попробуйте войти снова.'
  return message
}
