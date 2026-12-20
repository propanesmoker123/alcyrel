import { stepBeatEnvelope } from '../lyrics/beats'

/** Recent energy, with a low-pass component to emphasize kicks and punchy low-mids over sustained vocals. */
export function channelPulsePower(samples: Float32Array, rate: number) {
  const count = Math.min(samples.length, Math.round(rate * .036))
  const alpha = 1 - Math.exp(-2 * Math.PI * 210 / rate)
  let bass = 0
  let sum = 0
  for (let i = samples.length - count; i < samples.length; i++) {
    const x = samples[i]
    bass += alpha * (x - bass)
    sum += .36 * x * x + .64 * bass * bass
  }
  return sum / count
}

export function createPlaybackPulse() {
  const pulse = { energy: 0, kick: 0, phase: 0 }
  let baseline = 0
  return {
    advance(level: number, beat: number, dtMs: number) {
      // Detect a new attack relative to the preceding music. A sustained note
      // raises the outline gently without firing repeated drum hits.
      const rise = Math.max(0, level - baseline * 1.025)
      const attack = Math.min(1, rise / (.042 + .16 * baseline))
      baseline += (level - baseline) * (1 - Math.exp(-dtMs / 125))
      stepBeatEnvelope(pulse, Math.max(attack, beat), level, dtMs)
      pulse.phase += dtMs * (.0028 * pulse.energy + .0115 * pulse.kick)
      return pulse
    },
  }
}
