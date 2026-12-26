import { AlertCircle, CheckCircle2, Download, FolderOpen, Square, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { cancelDownload, cancelQueued, clearFinished, revealDownload, useDownloads } from '../lib/downloads'
import { useSettings } from '../lib/settings'
import s from './DownloadTray.module.css'

export function DownloadTray() {
  const items = useDownloads((d) => d.items)
  const batch = useDownloads((d) => d.batch)
  const trayDismissed = useDownloads((d) => d.trayDismissed)
  const lowPower = useSettings((st) => st.lowPower)
  const reduced = Boolean(useReducedMotion()) || lowPower

  const downloading = items.filter((i) => i.status === 'downloading')
  const queued = items.filter((i) => i.status === 'queued')
  const activeCount = downloading.length + queued.length

  const showFinishedBatch = activeCount === 0 && Boolean(batch && batch.finished && batch.total > 1 && !trayDismissed)
  const visible = activeCount > 0 || showFinishedBatch

  const heading =
    activeCount > 0
      ? batch && !batch.finished && batch.total > 1
        ? `Скачивание · ${Math.min(batch.done + batch.failed + 1, batch.total)} из ${batch.total}`
        : downloading.length > 1
          ? `Скачивание (${downloading.length})`
          : 'Скачивание трека'
      : batch && batch.done === 0 && batch.failed > 0
        ? 'Загрузка не удалась'
        : 'Загрузка завершена'

  const sub =
    activeCount > 0
      ? queued.length > 0
        ? `В очереди ещё ${queued.length}`
        : batch && !batch.finished && batch.total > 1
          ? batch.label
          : undefined
      : batch
        ? batch.failed > 0
          ? `Сохранено ${batch.done} из ${batch.total} · ошибок: ${batch.failed}`
          : `Сохранено ${batch.done} из ${batch.total} · ${batch.label}`
        : undefined

  const batchAllFailed = Boolean(showFinishedBatch && batch && batch.done === 0 && batch.failed > 0)

  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.aside
          key="download-tray"
          className={s.tray}
          role="status"
          aria-live="polite"
          aria-label="Загрузки треков"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.96 }}
          animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.96 }}
          transition={reduced ? { duration: 0.01 } : { type: 'spring', stiffness: 460, damping: 34 }}
        >
          <div className={s.head}>
            <span
              className={s.icon}
              data-done={showFinishedBatch && !batchAllFailed ? 'true' : undefined}
              data-error={batchAllFailed ? 'true' : undefined}
              aria-hidden="true"
            >
              {activeCount > 0 ? (
                <Download size={15} strokeWidth={2.2} />
              ) : batchAllFailed ? (
                <AlertCircle size={15} strokeWidth={2.2} />
              ) : (
                <CheckCircle2 size={15} strokeWidth={2.2} />
              )}
            </span>

            <div className={s.headText}>
              <div className={`${s.heading} truncate`}>{heading}</div>
              {sub && <div className={`${s.sub} truncate`}>{sub}</div>}
            </div>

            <div className={s.actions}>
              {queued.length > 0 && (
                <button
                  type="button"
                  className={s.iconBtn}
                  aria-label="Отменить оставшиеся загрузки"
                  data-tip="Отменить очередь"
                  onClick={cancelQueued}
                >
                  <Square size={13} strokeWidth={2.3} />
                </button>
              )}
              {activeCount === 0 && (
                <button
                  type="button"
                  className={s.iconBtn}
                  aria-label="Скрыть панель загрузок"
                  data-tip="Скрыть"
                  onClick={clearFinished}
                >
                  <X size={15} strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>

          {downloading.length > 0 && (
            <div className={s.tracks}>
              {downloading.slice(0, 2).map((item) => {
                const name = item.artist ? `${item.artist} — ${item.title}` : item.title
                const pct = Math.min(100, Math.max(0, Math.round(item.percent)))
                return (
                  <div key={item.id} className={s.item}>
                    <div className={s.itemRow}>
                      <span className={`${s.trackName} truncate`} data-tip={name}>{name}</span>
                      <span className={s.pct}>{pct}%</span>
                      <button
                        type="button"
                        className={s.cancelBtn}
                        aria-label={`Отменить загрузку «${name}»`}
                        data-tip="Отменить"
                        onClick={() => cancelDownload(item.id)}
                      >
                        <X size={13} strokeWidth={2.2} aria-hidden="true" />
                      </button>
                    </div>
                    <div className={s.barTrack} role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                      <div className={s.barFill} style={{ width: `${Math.min(100, Math.max(4, pct))}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {showFinishedBatch && batch && batch.done > 0 && (
            <div className={s.footer}>
              <button
                type="button"
                className={s.openBtn}
                onClick={() => {
                  void revealDownload()
                  clearFinished()
                }}
              >
                <FolderOpen size={14} strokeWidth={2} />
                Открыть папку
              </button>
            </div>
          )}
        </motion.aside>
      )}
    </AnimatePresence>
  )
}
