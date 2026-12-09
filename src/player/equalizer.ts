import { create } from 'zustand'
import { journal } from '../lib/journal'
import { debouncedSaver, loadJSON } from '../lib/persist'

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const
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
}

export interface EqualizerState extends EqPersisted {
  popoverOpen: boolean
  anchorRect: EqAnchorRect | null
  eqMode: EqMode
  setEnabled(enabled: boolean): void
  applyPreset(presetId: Exclude<EqPresetId, 'custom'>): void
  setBand(index: number, db: number): void
  setBassBoost(db: number): void
  setClarity(db: number): void
  setStereoWidth(pct: number): void
  setReverb(pct: number): void
  setPreampDb(db: number): void
  setAutoGain(autoGain: boolean): void
  resetEqualizer(): void
  setEqMode(eqMode: EqMode): void
  openPopover(anchorRect?: EqAnchorRect | null): void
  closePopover(): void
  togglePopover(anchorRect?: EqAnchorRect | null): void
}

const KEY_EQ = 'eq-settings-v1'
const eqSaver = debouncedSaver(KEY_EQ, 250)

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

function normalizeBands(raw: unknown): EqBands {
  const arr = Array.isArray(raw) ? raw : []
  const out = new Array<number>(10)
  for (let i = 0; i < 10; i++) out[i] = clampBandDb(Number(arr[i] ?? 0))
  return out as EqBands
}

/**
 * Computes effective input preamp gain in dB; when `autoGain` is enabled, compensates for
 * positive EQ/Bass/Clarity boosts so heavy bass lines retain headroom into the safety limiter.
 */
export function computeAutoGainDb(params: {
  bands: readonly number[]
  bassBoost: number
  clarity: number
  preampDb: number
  autoGain: boolean
}): number {
  const base = clampPreampDb(params.preampDb)
  if (!params.autoGain) return base
  let maxBoost = 0
  for (let i = 0; i < Math.min(10, params.bands.length); i++) {
    const b = clampBandDb(params.bands[i] ?? 0)
    const bassContrib = i === 0 ? params.bassBoost : i === 1 ? params.bassBoost * 0.85 : i === 2 ? params.bassBoost * 0.45 : 0
    const clar = Math.max(0, params.clarity)
    const clarContrib = i >= 8 ? clar * 0.8 : i >= 6 ? clar * 0.5 : 0
    const total = b + bassContrib + clarContrib
    if (total > maxBoost) maxBoost = total
  }
  return Math.min(12, Math.max(-18, base - maxBoost * 0.55))
}

/**
 * Evaluates smooth frequency-response magnitude (dB) at `freqsHz` combining the 10-band EQ,
 * Bass shelf/punch, and Clarity presence/air filters for the live curve display.
 */
export function sampleResponseCurveDb(
  freqsHz: readonly number[],
  params: {
    enabled: boolean
    bands: readonly number[]
    bassBoost: number
    clarity: number
  },
): Float32Array {
  const out = new Float32Array(freqsHz.length)
  if (!params.enabled) return out

  const logCenters = EQ_FREQUENCIES.map((f) => Math.log2(f))
  const bassShelfLog = Math.log2(75)
  const bassPunchLog = Math.log2(135)
  const clarBellLog = Math.log2(3500)
  const clarShelfLog = Math.log2(9000)

  for (let k = 0; k < freqsHz.length; k++) {
    const f = Math.max(16, freqsHz[k] || 20)
    const lf = Math.log2(f)
    let db = 0

    for (let i = 0; i < EQ_FREQUENCIES.length; i++) {
      const gain = clampBandDb(params.bands[i] ?? 0)
      if (gain === 0) continue
      const diff = lf - logCenters[i]
      if (i === 0) {
        // Low shelf around 32 Hz: full gain below, smooth transition above
        db += gain / (1 + Math.exp((diff - 0.35) * 2.2))
      } else if (i === EQ_FREQUENCIES.length - 1) {
        // High shelf around 16 kHz
        db += gain / (1 + Math.exp((-diff - 0.35) * 2.2))
      } else {
        // Smooth peaking bell (~1 octave bandwidth)
        db += gain * Math.exp(-(diff * diff) / 0.92)
      }
    }

    if (params.bassBoost > 0) {
      db += params.bassBoost / (1 + Math.exp((lf - bassShelfLog) * 1.9))
      const pd = lf - bassPunchLog
      db += params.bassBoost * 0.35 * Math.exp(-(pd * pd) / 0.85)
    }

    if (params.clarity !== 0) {
      const cd = lf - clarBellLog
      db += params.clarity * 0.55 * Math.exp(-(cd * cd) / 0.95)
      db += (params.clarity * 0.65) / (1 + Math.exp(-(lf - clarShelfLog) * 1.9))
    }

    out[k] = Math.max(-16, Math.min(18, db))
  }
  return out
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
}): boolean {
  if (!st.enabled) return false
  if (st.presetId !== 'flat') return true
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
  }
}

export const useEqualizer = create<EqualizerState>((set, get) => {
  const commit = (patch: Partial<EqualizerState>) => {
    set(patch)
    const next = get()
    syncDspFromState(next)
    eqSaver.save(snapshotPersisted(next))
  }

  return {
    ...DEFAULT_STATE,
    popoverOpen: false,
    anchorRect: null,
    eqMode: 'ready',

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
      if (index < 0 || index >= 10) return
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

    resetEqualizer() {
      commit({
        ...DEFAULT_STATE,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      })
    },

    setEqMode(eqMode) {
      if (get().eqMode !== eqMode) set({ eqMode })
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

interface EqGraph {
  ctx: AudioContext
  inputNode: GainNode
  preampGain: GainNode
  bassShelf: BiquadFilterNode
  bassPunch: BiquadFilterNode
  bandFilters: BiquadFilterNode[]
  clarityBell: BiquadFilterNode
  clarityShelf: BiquadFilterNode
  widenerLL: GainNode
  widenerLR: GainNode
  widenerRL: GainNode
  widenerRR: GainNode
  dryGain: GainNode
  wetGain: GainNode
  limiter: DynamicsCompressorNode
  analyser: AnalyserNode
}

let graph: EqGraph | null = null
const capturedElements = new WeakSet<HTMLAudioElement>()

/** Deterministic 1.8s smooth stereo room/hall impulse response for subtle spaciousness. */
function buildStudioImpulseResponse(ctx: AudioContext, seconds = 1.75): AudioBuffer {
  const sr = ctx.sampleRate || 44100
  const len = Math.max(1024, Math.floor(sr * seconds))
  const buf = ctx.createBuffer(2, len, sr)
  const attackSamples = Math.max(1, Math.floor(sr * 0.016))

  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch)
    let seed = ch === 0 ? 0x517cc1b7 : 0x2f6e2b11
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0
      const white = (seed / 0xffffffff) * 2 - 1
      const fadeIn = i < attackSamples ? i / attackSamples : 1
      const t = i / len
      const decay = Math.pow(1 - t, 2.5) * Math.exp(-3.4 * t)
      data[i] = white * fadeIn * decay
    }
  }
  return buf
}

function ensureGraph(): EqGraph | null {
  if (graph) return graph
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return null

  const ctx = new AudioContext()
  const inputNode = ctx.createGain()
  const preampGain = ctx.createGain()

  const bassShelf = ctx.createBiquadFilter()
  bassShelf.type = 'lowshelf'
  bassShelf.frequency.value = 75

  const bassPunch = ctx.createBiquadFilter()
  bassPunch.type = 'peaking'
  bassPunch.frequency.value = 135
  bassPunch.Q.value = 1.1

  const bandFilters = EQ_FREQUENCIES.map((freq, idx) => {
    const f = ctx.createBiquadFilter()
    f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQUENCIES.length - 1 ? 'highshelf' : 'peaking'
    f.frequency.value = freq
    f.Q.value = 1.41
    f.gain.value = 0
    return f
  })

  const clarityBell = ctx.createBiquadFilter()
  clarityBell.type = 'peaking'
  clarityBell.frequency.value = 3500
  clarityBell.Q.value = 1.2

  const clarityShelf = ctx.createBiquadFilter()
  clarityShelf.type = 'highshelf'
  clarityShelf.frequency.value = 9000

  // Mid/Side stereo matrix: Splitter(2) -> [LL, LR, RL, RR] -> Merger(2)
  const splitter = ctx.createChannelSplitter(2)
  const merger = ctx.createChannelMerger(2)
  const widenerLL = ctx.createGain()
  const widenerLR = ctx.createGain()
  const widenerRL = ctx.createGain()
  const widenerRR = ctx.createGain()

  // Dry / Wet ambient space
  const dryGain = ctx.createGain()
  const wetGain = ctx.createGain()
  const reverbHPF = ctx.createBiquadFilter()
  reverbHPF.type = 'highpass'
  reverbHPF.frequency.value = 220
  const reverbLPF = ctx.createBiquadFilter()
  reverbLPF.type = 'lowpass'
  reverbLPF.frequency.value = 7500
  const convolver = ctx.createConvolver()
  convolver.normalize = true
  convolver.buffer = buildStudioImpulseResponse(ctx)

  const sumNode = ctx.createGain()

  // Safety anti-clipping brickwall-style compressor before output
  const limiter = ctx.createDynamicsCompressor()
  limiter.threshold.value = -1.0
  limiter.knee.value = 6.0
  limiter.ratio.value = 12.0
  limiter.attack.value = 0.002
  limiter.release.value = 0.08

  const analyser = ctx.createAnalyser()
  analyser.fftSize = 1024
  analyser.smoothingTimeConstant = 0.82

  // Wire chain: input -> preamp -> bassShelf -> bassPunch -> [10 bands] -> clarityBell -> clarityShelf -> M/S -> Dry/Wet -> limiter -> analyser -> destination
  inputNode.connect(preampGain)
  preampGain.connect(bassShelf)
  bassShelf.connect(bassPunch)

  let tail: AudioNode = bassPunch
  for (const bf of bandFilters) {
    tail.connect(bf)
    tail = bf
  }
  tail.connect(clarityBell)
  clarityBell.connect(clarityShelf)
  clarityShelf.connect(splitter)

  splitter.connect(widenerLL, 0)
  splitter.connect(widenerRL, 0)
  splitter.connect(widenerLR, 1)
  splitter.connect(widenerRR, 1)

  widenerLL.connect(merger, 0, 0)
  widenerLR.connect(merger, 0, 0)
  widenerRL.connect(merger, 0, 1)
  widenerRR.connect(merger, 0, 1)

  merger.connect(dryGain)
  dryGain.connect(sumNode)

  merger.connect(reverbHPF)
  reverbHPF.connect(reverbLPF)
  reverbLPF.connect(convolver)
  convolver.connect(wetGain)
  wetGain.connect(sumNode)

  sumNode.connect(limiter)
  limiter.connect(analyser)
  analyser.connect(ctx.destination)

  graph = {
    ctx,
    inputNode,
    preampGain,
    bassShelf,
    bassPunch,
    bandFilters,
    clarityBell,
    clarityShelf,
    widenerLL,
    widenerLR,
    widenerRL,
    widenerRR,
    dryGain,
    wetGain,
    limiter,
    analyser,
  }
  syncDspFromState(useEqualizer.getState())
  return graph
}

function setParamSmooth(param: AudioParam, value: number, ctx: AudioContext, tc = 0.018): void {
  const now = ctx.currentTime
  if (typeof param.cancelScheduledValues === 'function') {
    param.cancelScheduledValues(now)
  }
  if (typeof param.setTargetAtTime === 'function') {
    param.setTargetAtTime(value, now, tc)
  } else {
    param.value = value
  }
}

function syncDspFromState(st: EqualizerState): void {
  if (!graph) return
  const { ctx } = graph
  if (ctx.state === 'suspended') {
    resumeEqualizerContext()
  }

  if (!st.enabled) {
    setParamSmooth(graph.preampGain.gain, 1, ctx)
    setParamSmooth(graph.bassShelf.gain, 0, ctx)
    setParamSmooth(graph.bassPunch.gain, 0, ctx)
    for (const bf of graph.bandFilters) setParamSmooth(bf.gain, 0, ctx)
    setParamSmooth(graph.clarityBell.gain, 0, ctx)
    setParamSmooth(graph.clarityShelf.gain, 0, ctx)
    setParamSmooth(graph.widenerLL.gain, 1, ctx)
    setParamSmooth(graph.widenerRR.gain, 1, ctx)
    setParamSmooth(graph.widenerLR.gain, 0, ctx)
    setParamSmooth(graph.widenerRL.gain, 0, ctx)
    setParamSmooth(graph.dryGain.gain, 1, ctx)
    setParamSmooth(graph.wetGain.gain, 0, ctx)
    return
  }

  const effPreampDb = computeAutoGainDb(st)
  const preampLin = Math.pow(10, effPreampDb / 20)
  setParamSmooth(graph.preampGain.gain, preampLin, ctx)

  setParamSmooth(graph.bassShelf.gain, st.bassBoost, ctx)
  setParamSmooth(graph.bassPunch.gain, st.bassBoost * 0.35, ctx)
  for (let i = 0; i < graph.bandFilters.length; i++) {
    setParamSmooth(graph.bandFilters[i].gain, clampBandDb(st.bands[i] ?? 0), ctx)
  }
  setParamSmooth(graph.clarityBell.gain, st.clarity * 0.55, ctx)
  setParamSmooth(graph.clarityShelf.gain, st.clarity * 0.65, ctx)

  const w = clampStereoWidth(st.stereoWidth) / 100
  const main = 0.5 * (1 + w)
  const cross = 0.5 * (1 - w)
  setParamSmooth(graph.widenerLL.gain, main, ctx)
  setParamSmooth(graph.widenerRR.gain, main, ctx)
  setParamSmooth(graph.widenerLR.gain, cross, ctx)
  setParamSmooth(graph.widenerRL.gain, cross, ctx)

  const reverbNorm = clampReverb(st.reverb) / 100
  setParamSmooth(graph.dryGain.gain, 1 - reverbNorm * 0.28, ctx)
  setParamSmooth(graph.wetGain.gain, reverbNorm * 0.65, ctx)
}

/**
 * Attaches an `HTMLAudioElement` to the shared Web Audio equalizer graph (idempotent per element).
 * Only invoke for CORS-clean streams (`hls.js` MSE blobs, `blob:` URLs, or `ytstream.localhost` range proxy).
 */
export function attachAudioToEqualizer(audio: HTMLAudioElement): boolean {
  if (capturedElements.has(audio)) {
    resumeEqualizerContext()
    return true
  }
  const g = ensureGraph()
  if (!g || typeof g.ctx.createMediaElementSource !== 'function') return false
  try {
    const src = g.ctx.createMediaElementSource(audio)
    src.connect(g.inputNode)
    capturedElements.add(audio)
    resumeEqualizerContext()
    return true
  } catch (err) {
    journal('player', `equalizer: failed to attach audio element (${err instanceof Error ? err.name : String(err)})`)
    return false
  }
}

export function isAudioCapturedByEq(audio: HTMLAudioElement): boolean {
  return capturedElements.has(audio)
}

export function resumeEqualizerContext(): void {
  if (!graph) return
  if (graph.ctx.state === 'suspended') {
    void graph.ctx.resume().catch(() => {})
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
  const saved = await loadJSON<Partial<EqPersisted>>(KEY_EQ)
  if (!saved || typeof saved !== 'object') return

  const validPreset: EqPresetId =
    saved.presetId && (saved.presetId === 'custom' || EQ_PRESETS.some((p) => p.id === saved.presetId))
      ? saved.presetId
      : 'flat'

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
  })
  syncDspFromState(useEqualizer.getState())
}
