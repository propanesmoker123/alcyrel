import { computeAutoGainDb, eqFilters, stereoMatrix, type EqDspState } from './eqResponse'

/** Deterministic 1.8s smooth stereo room/hall impulse response for subtle spaciousness. */
function buildStudioImpulseResponse(ctx: BaseAudioContext, seconds = 1.75): AudioBuffer {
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

export const EQ_FFT_SIZE = 2048

const lastTarget = new WeakMap<AudioParam, number>()

export function setParamSmooth(param: AudioParam, target: number, ctx: BaseAudioContext, tc = 0.018) {
  if (target === lastTarget.get(param)) return
  lastTarget.set(param, target)
  const now = ctx.currentTime
  if (tc <= 0) {
    // A new GainNode starts at unity, even on the cross and wet buses. Never ramp from that value.
    param.value = target
    return
  }
  if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(now)
  else param.cancelScheduledValues(now)
  param.setTargetAtTime(target, now, tc)
}

/**
 * Zero look-ahead sample guard. Keep low signals linear; soften exceptional peaks near full scale.
 * A parallel bypass must have the same latency: a DynamicsCompressor adds delay and make-up gain
 * even when its threshold is never reached. This is not an inter-sample true-peak limiter.
 */
function sampleGuard(ctx: BaseAudioContext, signal: AudioNode) {
  const pad = ctx.createGain()
  pad.gain.value = 0.25
  const curve = new Float32Array(8193)
  for (let i = 0; i < curve.length; i++) {
    const v = 8 * i / (curve.length - 1) - 4
    const x = Math.abs(v)
    curve[i] = x <= 0.93 ? v : Math.sign(v) * (0.93 + 0.06 * (1 - Math.exp((0.93 - x) / 0.06)))
  }
  const node = ctx.createWaveShaper()
  node.curve = curve
  node.oversample = 'none'
  signal.connect(pad).connect(node)
  return node
}

/** Shared by the player and deterministic OfflineAudioContext rendering. */
export function createEqGraph<T extends BaseAudioContext>(ctx: T, initial: EqDspState) {
  const inputNode = ctx.createGain()
  // A ChannelSplitter sends mono to its first output only. Upmix once before metering or M/S.
  inputNode.channelCount = 2
  inputNode.channelCountMode = 'explicit'
  inputNode.channelInterpretation = 'speakers'
  const meters = [ctx.createAnalyser(), ctx.createAnalyser()]
  const meterSplit = ctx.createChannelSplitter(2)
  inputNode.connect(meterSplit)
  meters.forEach((meter, side) => {
    meter.fftSize = 4096
    meterSplit.connect(meter, side)
  })
  const normalization = ctx.createGain()
  const preamp = ctx.createGain()
  const clean = ctx.createGain()
  const processed = ctx.createGain()
  const analyser = ctx.createAnalyser()
  analyser.fftSize = EQ_FFT_SIZE
  analyser.smoothingTimeConstant = 0.78
  inputNode.connect(normalization)
  normalization.connect(clean).connect(analyser)
  normalization.connect(preamp)

  let tail: AudioNode = preamp
  const filters = eqFilters(initial, ctx.sampleRate).map(shape => {
    const node = ctx.createBiquadFilter()
    node.type = shape.type
    node.frequency.value = shape.frequency
    node.Q.value = shape.q
    tail.connect(node)
    tail = node
    return node
  })

  const split = ctx.createChannelSplitter(2)
  const merge = ctx.createChannelMerger(2)
  tail.connect(split)
  const matrix = [0, 1].map(side => {
    const main = ctx.createGain()
    const opposite = ctx.createGain()
    split.connect(main, side)
    main.connect(merge, 0, side)
    split.connect(opposite, 1 - side)
    opposite.connect(merge, 0, side)
    return { main, opposite }
  })
  const dry = ctx.createGain()
  const wet = ctx.createGain()
  const sum = ctx.createGain()
  merge.connect(dry).connect(sum)
  let send: GainNode | null = null
  let convolver: ConvolverNode | null = null
  let roomConnected = false
  let roomDisconnectTimer: ReturnType<typeof setTimeout> | null = null
  function enableRoom() {
    if (roomDisconnectTimer !== null) {
      clearTimeout(roomDisconnectTimer)
      roomDisconnectTimer = null
    }
    if (!send || !convolver) {
      const hp = ctx.createBiquadFilter()
      hp.type = 'highpass'
      hp.frequency.value = Math.min(220, ctx.sampleRate * 0.1)
      const lp = ctx.createBiquadFilter()
      lp.type = 'lowpass'
      lp.frequency.value = Math.min(7500, ctx.sampleRate * 0.45)
      convolver = ctx.createConvolver()
      convolver.normalize = true
      convolver.buffer = buildStudioImpulseResponse(ctx)
      send = ctx.createGain()
      send.gain.value = 0
      send.connect(hp).connect(lp).connect(convolver)
    }
    if (!roomConnected) {
      merge.connect(send)
      convolver.connect(wet)
      wet.connect(sum)
      roomConnected = true
    }
  }
  function disableRoom(immediate: boolean) {
    if (!roomConnected || !send || !convolver) return
    const detach = () => {
      roomDisconnectTimer = null
      if (!roomConnected || !send || !convolver) return
      try { merge.disconnect(send) } catch {}
      try { convolver.disconnect(wet) } catch {}
      try { wet.disconnect(sum) } catch {}
      roomConnected = false
    }
    if (immediate) {
      if (roomDisconnectTimer !== null) {
        clearTimeout(roomDisconnectTimer)
        roomDisconnectTimer = null
      }
      detach()
    } else if (roomDisconnectTimer === null) {
      roomDisconnectTimer = setTimeout(detach, 120)
    }
  }
  sampleGuard(ctx, sum).connect(processed).connect(analyser)
  analyser.connect(ctx.destination)

  function update(state: EqDspState, immediate = false) {
    const apply = (param: AudioParam, value: number, tc = 0.018) =>
      setParamSmooth(param, value, ctx, immediate ? 0 : tc)
    const shapes = eqFilters(state, ctx.sampleRate)
    const width = stereoMatrix(state.stereoWidth)
    const room = Math.min(1, Math.max(0, state.reverb / 100))
    const db = computeAutoGainDb(state, ctx.sampleRate)
    const active = state.enabled && (Math.abs(db) > 0.001 || room > 0 || width.cross !== 0 || shapes.some(f => f.db !== 0))
    const gain = 10 ** (db / 20)
    // Gain reduction leads a boost; restore it more slowly as the bands return to neutral.
    apply(preamp.gain, gain, gain < preamp.gain.value ? 0.007 : 0.036)
    filters.forEach((node, i) => apply(node.gain, shapes[i].db))
    for (const { main, opposite } of matrix) {
      apply(main.gain, width.direct)
      apply(opposite.gain, width.cross)
    }
    if (active && room > 0) {
      enableRoom()
      if (send) apply(send.gain, 1)
    } else if (send) {
      apply(send.gain, 0)
      disableRoom(immediate)
    }
    apply(dry.gain, 1 - room * 0.28)
    apply(wet.gain, room * 0.65)
    apply(clean.gain, active ? 0 : 1, 0.012)
    apply(processed.gain, active ? 1 : 0, 0.012)
  }
  update(initial, true)
  return { ctx, inputNode, normalization, meters, filters, analyser, update }
}
