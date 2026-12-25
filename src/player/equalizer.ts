import { create } from 'zustand'
import { journal } from '../lib/journal'
import { debouncedSaver, loadJSON } from '../lib/persist'

import { createEqGraph, setParamSmooth } from './eqGraph'
import { channelPulsePower } from './playbackPulse'

export { DEFAULT_EQ_RATE, computeAutoGainDb, eqLevels, EQ_FREQUENCIES, sampleResponseCurveDb } from './eqResponse'
export const EQ_BAND_LABELS = ['32', '64', '125', '250', '500', '1К', '2К', '4К', '8К', '16К'] as const

export type EqPresetId =
  | 'flat'
  | 'bass'
  | 'phonk'
  | 'electronic'
  | 'vocal'
  | 'rock'
  | 'night'
  | 'club'
  | 'custom'

export type EqBands = [number, number, number, number, number, number, number, number, number, number]

export interface EqPreset {
  id: Exclude<EqPresetId, 'custom'>
  label: string
  bands: EqBands
  bassBoost: number
  clarity: number
  stereoWidth: number
  reverb: number
}

export const EQ_PRESETS: readonly EqPreset[] = [
  {
    id: 'flat',
    label: 'По умолчанию',
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bassBoost: 0,
    clarity: 0,
    stereoWidth: 100,
    reverb: 0,
  },
  {
    id: 'bass',
    label: 'Мощный бас',
    bands: [6, 5.5, 4, 1.5, -0.5, 0, 1, 2, 2.5, 2],
    bassBoost: 4.5,
    clarity: 1.5,
    stereoWidth: 108,
    reverb: 0,
  },
  {
    id: 'phonk',
    label: 'Фонк',
    bands: [7, 6.5, 3.5, -1.5, -2, 0.5, 2.5, 4, 4.5, 3.5],
    bassBoost: 5.5,
    clarity: 3,
    stereoWidth: 120,
    reverb: 8,
  },
  {
    id: 'electronic',
    label: 'Электроника',
    bands: [5, 4.5, 2, 0, -1.5, 0, 1.5, 3.5, 4.5, 5],
    bassBoost: 3,
    clarity: 2.5,
    stereoWidth: 125,
    reverb: 6,
  },
  {
    id: 'vocal',
    label: 'Вокал',
    bands: [-2, -1.5, 0, 1.5, 3, 4, 3.5, 2, 1, 0],
    bassBoost: 0,
    clarity: 3,
    stereoWidth: 105,
    reverb: 4,
  },
  {
    id: 'rock',
    label: 'Рок',
    bands: [4, 3.5, 2, -0.5, -1, 1, 3, 4, 3.5, 3],
    bassBoost: 2,
    clarity: 2.5,
    stereoWidth: 115,
    reverb: 5,
  },
  {
    id: 'night',
    label: 'Ночной',
    bands: [3.5, 3, 1.5, 0.5, 0, -0.5, -1.5, -2.5, -3, -4],
    bassBoost: 2.5,
    clarity: -2,
    stereoWidth: 110,
    reverb: 12,
  },
  {
    id: 'club',
    label: 'Клуб / Зал',
    bands: [5.5, 5, 3, 0, -1, 0, 1.5, 2.5, 3, 2.5],
    bassBoost: 4,
    clarity: 1.5,
    stereoWidth: 140,
    reverb: 28,
  },
] as const

export interface EqAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
}

export type EqMode = 'ready' | 'spotify' | 'drm'
export type SpeedPresetId = 'slowed' | 'nightcore'
export type SpeedChangeListener = (rate: number, preservesPitch: boolean) => void

interface EqPersisted {
  enabled: boolean
  presetId: EqPresetId
  preampDb: number
  autoGain: boolean
  bands: EqBands
  bassBoost: number
  clarity: number
  stereoWidth: number
  reverb: number
  playbackRate: number
  preservesPitch: boolean
}

export interface EqualizerState extends EqPersisted {
  popoverOpen: boolean
  anchorRect: EqAnchorRect | null
  eqMode: EqMode
  /** Null until a source is loaded; false for streams routed straight to the audio element. */
  attached: boolean | null
  sampleRate: number | null
  setEnabled(enabled: boolean): void
  applyPreset(presetId: Exclude<EqPresetId, 'custom'>): void
  setBand(index: number, db: number): void
  setBassBoost(db: number): void
  setClarity(db: number): void
  setStereoWidth(pct: number): void
  setReverb(pct: number): void
  setPreampDb(db: number): void
  setAutoGain(autoGain: boolean): void
  setPlaybackRate(rate: number): void
  setPreservesPitch(preserve: boolean): void
  toggleSlowedReverb(): void
  toggleNightcore(): void
  resetSpeed(): void
  resetEqualizer(): void
  setEqMode(eqMode: EqMode, attached?: boolean | null): void
  openPopover(anchorRect?: EqAnchorRect | null): void
  closePopover(): void
  togglePopover(anchorRect?: EqAnchorRect | null): void
}

const KEY_EQ = 'eq-settings-v1'
const eqSaver = debouncedSaver(KEY_EQ, 250)
let editRevision = 0

function clampStep(v: number, min: number, max: number, decimals = 1, fallback = 0): number {
  const num = Number.isFinite(v) ? v : fallback
  const clamped = Math.min(max, Math.max(min, num))
  const scale = 10 ** decimals
  return Math.round(clamped * scale) / scale
}

export const clampBandDb = (v: number): number => clampStep(v, -12, 12, 1, 0)
export const clampPreampDb = (v: number): number => clampStep(v, -12, 12, 1, 0)
export const clampBassBoost = (v: number): number => clampStep(v, 0, 12, 1, 0)
export const clampClarity = (v: number): number => clampStep(v, -6, 10, 1, 0)
export const clampStereoWidth = (v: number): number => clampStep(v, 0, 200, 0, 100)
export const clampReverb = (v: number): number => clampStep(v, 0, 100, 0, 0)
export const clampPlaybackRate = (v: number): number => clampStep(v, 0.5, 1.5, 2, 1)

export function activeSpeedPreset(
  st: Pick<EqualizerState, 'playbackRate' | 'preservesPitch' | 'reverb'>,
): SpeedPresetId | null {
  if (Math.abs(st.playbackRate - 0.85) < 0.015 && !st.preservesPitch && st.reverb >= 25) {
    return 'slowed'
  }
  if (Math.abs(st.playbackRate - 1.25) < 0.015 && !st.preservesPitch) {
    return 'nightcore'
  }
  return null
}

function normalizeBands(raw: unknown): EqBands {
  const arr = Array.isArray(raw) ? raw : []
  const out = new Array<number>(10)
  for (let i = 0; i < 10; i++) out[i] = clampBandDb(Number(arr[i] ?? 0))
  return out as EqBands
}

export function isEqualizerActive(st: {
  enabled: boolean
  presetId: EqPresetId
  preampDb: number
  bands: readonly number[]
  bassBoost: number
  clarity: number
  stereoWidth: number
  reverb: number
  playbackRate?: number
  preservesPitch?: boolean
}): boolean {
  if ((st.playbackRate !== undefined && Math.abs(st.playbackRate - 1) > 0.005) || st.preservesPitch === false) {
    return true
  }
  if (!st.enabled) return false
  if (Math.abs(st.preampDb) > 0.05 || st.bassBoost > 0.05 || Math.abs(st.clarity) > 0.05) return true
  if (Math.abs(st.stereoWidth - 100) > 0.5 || st.reverb > 0.5) return true
  return st.bands.some((b) => Math.abs(b) > 0.05)
}

const DEFAULT_STATE: EqPersisted = {
  enabled: true,
  presetId: 'flat',
  preampDb: 0,
  autoGain: true,
  bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bassBoost: 0,
  clarity: 0,
  stereoWidth: 100,
  reverb: 0,
  playbackRate: 1,
  preservesPitch: true,
}

function snapshotPersisted(s: EqualizerState): EqPersisted {
  return {
    enabled: s.enabled,
    presetId: s.presetId,
    preampDb: s.preampDb,
    autoGain: s.autoGain,
    bands: [...s.bands] as EqBands,
    bassBoost: s.bassBoost,
    clarity: s.clarity,
    stereoWidth: s.stereoWidth,
    reverb: s.reverb,
    playbackRate: s.playbackRate,
    preservesPitch: s.preservesPitch,
  }
}

const speedListeners = new Set<SpeedChangeListener>()

function notifySpeedChange(st: Pick<EqualizerState, 'playbackRate' | 'preservesPitch'>): void {
  for (const listener of speedListeners) {
    try {
      listener(st.playbackRate, st.preservesPitch)
    } catch {
      // keep equalizer state updates isolated from subscriber errors
    }
  }
}

/**
 * Registers a callback fired whenever `playbackRate` or `preservesPitch` changes
 * (including after `initEqualizer()` hydrates persisted settings).
 */
export function onSpeedChange(listener: SpeedChangeListener): () => void {
  speedListeners.add(listener)
  return () => {
    speedListeners.delete(listener)
  }
}

/**
 * Applies the current equalizer speed & pitch immediately via `apply`, and re-applies
 * on every subsequent change (including post-hydration from `initEqualizer()`).
 */
export function applyEqualizerSpeedToEngine(apply: SpeedChangeListener): () => void {
  const { playbackRate, preservesPitch } = useEqualizer.getState()
  try {
    apply(playbackRate, preservesPitch)
  } catch {
    // isolate initial apply errors
  }
  return onSpeedChange(apply)
}

export const useEqualizer = create<EqualizerState>((set, get) => {
  const commit = (patch: Partial<EqualizerState>) => {
    const prev = get()
    editRevision++
    set(patch)
    const next = get()
    syncDspFromState(next)
    if (prev.playbackRate !== next.playbackRate || prev.preservesPitch !== next.preservesPitch) {
      notifySpeedChange(next)
    }
    eqSaver.save(snapshotPersisted(next))
  }

  return {
    ...DEFAULT_STATE,
    popoverOpen: false,
    anchorRect: null,
    eqMode: 'ready',
    attached: null,
    sampleRate: null,

    setEnabled(enabled) {
      commit({ enabled })
    },

    applyPreset(presetId) {
      const preset = EQ_PRESETS.find((p) => p.id === presetId) ?? EQ_PRESETS[0]
      commit({
        enabled: true,
        presetId: preset.id,
        bands: [...preset.bands] as EqBands,
        bassBoost: preset.bassBoost,
        clarity: preset.clarity,
        stereoWidth: preset.stereoWidth,
        reverb: preset.reverb,
      })
    },

    setBand(index, db) {
      if (!Number.isInteger(index) || index < 0 || index >= 10) return
      const bands = [...get().bands] as EqBands
      bands[index] = clampBandDb(db)
      commit({ bands, presetId: 'custom' })
    },

    setBassBoost(db) {
      commit({ bassBoost: clampBassBoost(db), presetId: 'custom' })
    },

    setClarity(db) {
      commit({ clarity: clampClarity(db), presetId: 'custom' })
    },

    setStereoWidth(pct) {
      commit({ stereoWidth: clampStereoWidth(pct), presetId: 'custom' })
    },

    setReverb(pct) {
      commit({ reverb: clampReverb(pct), presetId: 'custom' })
    },

    setPreampDb(db) {
      commit({ preampDb: clampPreampDb(db) })
    },

    setAutoGain(autoGain) {
      commit({ autoGain })
    },

    setPlaybackRate(rate) {
      commit({ playbackRate: clampPlaybackRate(rate) })
    },

    setPreservesPitch(preserve) {
      commit({ preservesPitch: Boolean(preserve) })
    },

    toggleSlowedReverb() {
      const cur = get()
      if (activeSpeedPreset(cur) === 'slowed') {
        const restoreSpace = cur.presetId === 'custom' || cur.reverb !== 0 || cur.stereoWidth !== 100
        commit({
          playbackRate: 1,
          preservesPitch: true,
          ...(restoreSpace ? { reverb: 0, stereoWidth: 100 } : {}),
        })
        return
      }
      commit({
        enabled: true,
        playbackRate: 0.85,
        preservesPitch: false,
        reverb: Math.max(cur.reverb, 42),
        stereoWidth: Math.max(cur.stereoWidth, 118),
        presetId: 'custom',
      })
    },

    toggleNightcore() {
      const cur = get()
      if (activeSpeedPreset(cur) === 'nightcore') {
        commit({
          playbackRate: 1,
          preservesPitch: true,
          clarity: 0,
        })
        return
      }
      commit({
        enabled: true,
        playbackRate: 1.25,
        preservesPitch: false,
        clarity: Math.max(cur.clarity, 2),
        reverb: 0,
        presetId: 'custom',
      })
    },

    resetSpeed() {
      commit({ playbackRate: 1, preservesPitch: true })
    },

    resetEqualizer() {
      commit({
        ...DEFAULT_STATE,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      })
    },

    setEqMode(eqMode, attached = null) {
      if (get().eqMode !== eqMode || get().attached !== attached) set({ eqMode, attached })
    },

    openPopover(anchorRect = null) {
      set({ popoverOpen: true, anchorRect: anchorRect ?? null })
    },

    closePopover() {
      set({ popoverOpen: false })
    },

    togglePopover(anchorRect = null) {
      const cur = get()
      if (cur.popoverOpen) set({ popoverOpen: false })
      else set({ popoverOpen: true, anchorRect: anchorRect ?? null })
    },
  }
})

// ── Web Audio Studio DSP Graph ────────────────────────────────────────────────

type EqGraph = ReturnType<typeof createEqGraph<AudioContext>>
let graph: EqGraph | null = null
const capturedSources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>()
const everCapturedElements = new WeakSet<HTMLAudioElement>()
let suspendTimer: ReturnType<typeof setTimeout> | null = null

function ensureGraph(): EqGraph | null {
  if (graph) return graph
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return null
  let ctx: AudioContext | undefined
  try {
    ctx = new AudioContext()
    graph = createEqGraph(ctx, useEqualizer.getState())
    useEqualizer.setState({ sampleRate: ctx.sampleRate })
    return graph
  } catch {
    // A browser without one of the nodes can still play through the ordinary media element.
    if (ctx) void ctx.close().catch(() => {})
    journal('player', 'equalizer: Web Audio graph unavailable')
    return null
  }
}

// Measure before EQ and volume correction. Ignore silence and limit gain changes
// so the meter doesn't amplify quiet gaps or undo the user's master volume.
export function normalizationGain(rms: number, previous: number) {
  if (!Number.isFinite(rms) || rms < 0.01) return previous
  const target = Math.max(0.5, Math.min(2, 0.126 / rms))
  return previous + (target - previous) * (target < previous ? 0.25 : 0.08)
}

const meterBuffer = new Float32Array(4096)
let correction = 1

/** Reuse the two pre-EQ meters even when the EQ is bypassed or its panel is closed.
 * A live reading of zero is silence. Only unavailable audio should use track data. */
export function readPlaybackLevel(): number | null {
  const { eqMode, attached } = useEqualizer.getState()
  if (eqMode !== 'ready' || !attached || !graph || graph.ctx.state !== 'running') return null
  let power = 0
  for (const meter of graph.meters) {
    meter.getFloatTimeDomainData(meterBuffer)
    power += channelPulsePower(meterBuffer, graph.ctx.sampleRate)
  }
  return Math.sqrt(power / graph.meters.length)
}

export function resetNormalization() {
  correction = 1
  if (graph) setParamSmooth(graph.normalization.gain, 1, graph.ctx, 0.1)
}

export function measureVolume(outputGain: number) {
  if (!graph || graph.ctx.state !== 'running' || outputGain < 0.0001) return
  let energy = 0
  // Square each channel first. Summing waveforms first would lose anti-phase material.
  for (const meter of graph.meters) {
    meter.getFloatTimeDomainData(meterBuffer)
    for (const sample of meterBuffer) energy += sample * sample
  }
  const rms = Math.sqrt(energy / (meterBuffer.length * graph.meters.length)) / outputGain
  correction = normalizationGain(rms, correction)
  setParamSmooth(graph.normalization.gain, correction, graph.ctx, 0.3)
}

function syncDspFromState(st: EqualizerState): void {
  if (!graph) return
  if (graph.ctx.state === 'suspended') resumeEqualizerContext()
  graph.update(st)
}

/**
 * Attaches an `HTMLAudioElement` to the shared Web Audio equalizer graph (idempotent per element).
 * Only invoke for CORS-clean streams (`hls.js` MSE blobs, `blob:` URLs, or `ytstream.localhost` range proxy).
 */
export function attachAudioToEqualizer(audio: HTMLAudioElement): boolean {
  if (capturedSources.has(audio)) {
    resumeEqualizerContext()
    return true
  }
  if (everCapturedElements.has(audio)) {
    return false
  }
  const g = ensureGraph()
  if (!g || typeof g.ctx.createMediaElementSource !== 'function') return false
  try {
    const src = g.ctx.createMediaElementSource(audio)
    src.connect(g.inputNode)
    capturedSources.set(audio, src)
    everCapturedElements.add(audio)
    resumeEqualizerContext()
    return true
  } catch (err) {
    journal('player', `equalizer: failed to attach audio element (${err instanceof Error ? err.name : String(err)})`)
    return false
  }
}

/** Disconnects a retired HTMLAudioElement's MediaElementAudioSourceNode from the AudioContext graph. */
export function detachAudioFromEqualizer(audio: HTMLAudioElement): void {
  const src = capturedSources.get(audio)
  if (!src) return
  capturedSources.delete(audio)
  try {
    src.disconnect()
  } catch {
    // node may already be disconnected
  }
}

export function isAudioCapturedByEq(audio: HTMLAudioElement): boolean {
  return everCapturedElements.has(audio)
}

export function resumeEqualizerContext(): void {
  if (suspendTimer !== null) {
    clearTimeout(suspendTimer)
    suspendTimer = null
  }
  if (!graph) return
  if (graph.ctx.state === 'suspended') {
    void graph.ctx.resume().catch(() => {})
  }
}

/** Suspends the AudioContext after a short grace period when playback is paused/stopped to save CPU. */
export function suspendEqualizerContext(delayMs = 1500): void {
  if (suspendTimer !== null) {
    clearTimeout(suspendTimer)
    suspendTimer = null
  }
  if (!graph || typeof graph.ctx.suspend !== 'function') return
  const run = () => {
    suspendTimer = null
    if (graph && graph.ctx.state === 'running') {
      void graph.ctx.suspend().catch(() => {})
    }
  }
  if (delayMs <= 0) {
    run()
  } else {
    suspendTimer = setTimeout(run, delayMs)
  }
}

export function readEqualizerSpectrum(target: Uint8Array<ArrayBuffer>): boolean {
  if (!graph || graph.ctx.state !== 'running') return false
  const bins = graph.analyser.frequencyBinCount
  if (target.length < bins) {
    const tmp = new Uint8Array(bins)
    graph.analyser.getByteFrequencyData(tmp)
    target.set(tmp.subarray(0, target.length))
  } else {
    graph.analyser.getByteFrequencyData(target)
  }
  return true
}

let initialized = false

export async function initEqualizer(): Promise<void> {
  if (initialized) return
  initialized = true
  const revision = editRevision
  const saved = await loadJSON<Partial<EqPersisted>>(KEY_EQ)
  if (revision !== editRevision || !saved || typeof saved !== 'object') return

  const validPreset: EqPresetId =
    saved.presetId && (saved.presetId === 'custom' || EQ_PRESETS.some((p) => p.id === saved.presetId))
      ? saved.presetId
      : 'flat'

  const prev = useEqualizer.getState()
  useEqualizer.setState({
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : true,
    presetId: validPreset,
    preampDb: clampPreampDb(Number(saved.preampDb ?? 0)),
    autoGain: typeof saved.autoGain === 'boolean' ? saved.autoGain : true,
    bands: normalizeBands(saved.bands),
    bassBoost: clampBassBoost(Number(saved.bassBoost ?? 0)),
    clarity: clampClarity(Number(saved.clarity ?? 0)),
    stereoWidth: clampStereoWidth(Number(saved.stereoWidth ?? 100)),
    reverb: clampReverb(Number(saved.reverb ?? 0)),
    playbackRate: saved.playbackRate != null ? clampPlaybackRate(Number(saved.playbackRate)) : 1,
    preservesPitch: typeof saved.preservesPitch === 'boolean' ? saved.preservesPitch : true,
  })
  const next = useEqualizer.getState()
  syncDspFromState(next)
  if (prev.playbackRate !== next.playbackRate || prev.preservesPitch !== next.preservesPitch) {
    notifySpeedChange(next)
  }
}

export interface YtEqDockLayout {
  panelWidth: number
  rightMargin: number
  gap: number
  reserveRight: number
  panelLeft: number
  compact: boolean
}

/**
 * Side-by-side non-overlapping geometry used when EqualizerPopover opens alongside
 * YouTube's native child WebView2 player (`yt-player`). Guarantees >= 16px separation
 * between the video viewport and the Equalizer dialog so `yt-player` never parks
 * offscreen or freezes on the static poster.
 */
export function computeYtEqDockLayout(viewportWidth: number): YtEqDockLayout {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1240
  const rightMargin = 16
  const gap = 16
  const ideal = Math.round(vw * 0.42)
  const maxAllowed = Math.max(300, vw - 320 - rightMargin - gap)
  const panelWidth = Math.max(300, Math.min(620, Math.max(380, ideal), maxAllowed))
  const panelLeft = Math.max(rightMargin, vw - panelWidth - rightMargin)
  const reserveRight = panelWidth + rightMargin + gap
  return {
    panelWidth,
    rightMargin,
    gap,
    reserveRight,
    panelLeft,
    compact: panelWidth < 530,
  }
}

export function isYtWebviewEqDocked(opts: {
  eqOpen: boolean
  nowPlaying: boolean
  audioOnly: boolean
  currentService?: string | null
  currentUrl?: string | null
  metaAudioUrl?: string | null
  wasWebviewFallback?: boolean
  isLoading?: boolean
}): boolean {
  const directWebview = Boolean(
    opts.currentUrl?.startsWith('yt-webview:') || opts.metaAudioUrl?.startsWith('yt-webview:'),
  )
  const isWebview =
    directWebview ||
    Boolean(opts.isLoading && !opts.currentUrl && !opts.metaAudioUrl && opts.wasWebviewFallback)
  return Boolean(
    opts.eqOpen &&
      opts.nowPlaying &&
      !opts.audioOnly &&
      opts.currentService === 'youtube' &&
      isWebview,
  )
}

let lastOutsideDismissAt = -Infinity

export function markEqualizerOutsideDismiss(now = typeof performance !== 'undefined' ? performance.now() : Date.now()): void {
  lastOutsideDismissAt = now
}

export function wasEqualizerJustDismissed(
  now = typeof performance !== 'undefined' ? performance.now() : Date.now(),
  windowMs = 350,
): boolean {
  return now >= lastOutsideDismissAt && now - lastOutsideDismissAt <= windowMs
}
