import { describe, expect, it } from 'vitest'
import { chooseEffect } from './effectChoice'
import { KARAOKE_STYLES, PARTICLE_SCENES, QUEUE_EFFECTS } from './settings'

describe('effect dice', () => {
  for (const styles of [QUEUE_EFFECTS, PARTICLE_SCENES, KARAOKE_STYLES]) {
    it('can reach every other manual style of ' + styles[0], () => {
      for (const current of [...styles, 'unknown']) {
        const available = styles.filter(s => s !== current && s !== 'off' && s !== 'auto')
        const reached = available.map((_, i) => chooseEffect<string>(styles, current, () => (i + .5) / available.length))
        expect(reached).toEqual(available)
      }
    })
  }
  it('returns no action without alternatives', () => {
    expect(chooseEffect(['auto', 'off', 'rain'], 'rain')).toBeUndefined()
    expect(chooseEffect([], 'rain')).toBeUndefined()
  })
})
