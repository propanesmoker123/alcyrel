/** Public curve, automatic gain and Web Audio nodes use the same filter definitions. */
export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const
export const DEFAULT_EQ_RATE = 48_000

type Tone = { bands: readonly number[]; bassBoost: number; clarity: number }
type Gain = Tone & { preampDb: number; autoGain: boolean; stereoWidth?: number; reverb?: number }
export type EqDspState = Gain & { enabled: boolean; stereoWidth: number; reverb: number }
type Shape = 'lowshelf' | 'peaking' | 'highshelf'
export interface EqFilter { type: Shape; frequency: number; q: number; db: number }

const clamp = (n: number, min: number, max: number, fallback = 0) =>
  Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback

export function eqFilters(tone: Tone, rate: number): EqFilter[] {
  // Keep the index stable for the sliders. Never stack an out-of-range band on the top audible band.
  const filter = (type: Shape, hz: number, db: number, q = 1): EqFilter =>
    ({ type, frequency: Math.min(hz, rate * 0.495), db: hz < rate / 2 ? db : 0, q })
  const bass = clamp(tone.bassBoost, 0, 12)
  const presence = clamp(tone.clarity, -6, 10)
  return [
    filter('lowshelf', 75, bass),
    filter('peaking', 135, bass * 0.35, 1.1),
    ...EQ_FREQUENCIES.map((hz, i) => filter(i === 0 ? 'lowshelf' : i === EQ_FREQUENCIES.length - 1
      ? 'highshelf' : 'peaking', hz, clamp(tone.bands[i], -12, 12), 1.41)),
    filter('peaking', 3500, presence * 0.55, 1.2),
    filter('highshelf', 9000, presence * 0.65),
  ]
}

/**
 * Magnitude squared of the actual digital biquads. Bilinear prewarp keeps the 16 kHz shelf
 * accurate at 44.1 kHz. Web Audio's shelves have slope S = 1; Q only applies to the bells.
 * Reference: https://www.w3.org/TR/audio-eq-cookbook/
 */
function response(filters: EqFilter[], rate: number) {
  const biquads = filters.filter(f => f.db !== 0).map(f => ({
    type: f.type, amp: 10 ** (f.db / 20), q2: f.q ** 2,
    center: Math.tan(Math.PI * f.frequency / rate),
  }))
  return (frequency: number) => {
    const omega = Math.tan(Math.PI * clamp(frequency, 0, rate / 2) / rate)
    let power = 1
    for (const { type, amp, q2, center } of biquads) {
      const u2 = (omega / center) ** 2
      if (type === 'peaking') {
        const detune = (1 - u2) ** 2 * q2
        power *= (detune + u2 * amp) / (detune + u2 / amp)
      } else {
        const u4 = u2 * u2
        const numerator = u4 + amp
        const denominator = u4 * amp + 1
        power *= amp * (type === 'lowshelf' ? numerator / denominator : denominator / numerator)
      }
    }
    return 10 * Math.log10(power)
  }
}

export function sampleResponseCurveDb(freqsHz: readonly number[], tone: Tone & { enabled: boolean }, rate = DEFAULT_EQ_RATE) {
  if (!tone.enabled) return new Float32Array(freqsHz.length)
  return Float32Array.from(freqsHz, response(eqFilters(tone, rate), rate))
}

export function stereoMatrix(width: number) {
  const ratio = clamp(width, 0, 200, 100) / 100
  return { direct: (1 + ratio) / 2, cross: (1 - ratio) / 2 }
}

/** Worst sine gain plus M/S and room allowances. This isn't a loudness or true-peak meter. */
export function eqLevels(params: Gain, rate = DEFAULT_EQ_RATE) {
  const base = clamp(params.preampDb, -12, 12)
  const filters = eqFilters(params, rate)
  const at = response(filters, rate)
  let tone = Math.max(at(0), at(rate / 2))
  if (filters.some(f => f.db !== 0)) {
    // Include centers, DC, Nyquist and inter-band peaks on a 1/24 octave grid.
    for (const { frequency } of filters) tone = Math.max(tone, at(frequency))
    for (let hz = 12; hz < rate / 2; hz *= 2 ** (1 / 24)) tone = Math.max(tone, at(hz))
  }
  const { direct, cross } = stereoMatrix(params.stereoWidth ?? 100)
  const stereo = 20 * Math.log10(direct + Math.abs(cross))
  const room = 20 * Math.log10(1 + clamp(params.reverb ?? 0, 0, 100) * 0.0037)
  const peak = tone + stereo + room
  const limit = peak > 0.001 ? -peak - 0.65 : -Math.max(0, peak)
  const effective = params.autoGain ? Math.min(base, limit) : base
  return { tone, effective: effective || 0, peak: peak + effective, limited: effective < base - 0.05 }
}

export function computeAutoGainDb(params: Gain, rate = DEFAULT_EQ_RATE): number {
  return eqLevels(params, rate).effective
}
