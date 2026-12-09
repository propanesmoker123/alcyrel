/**
 * Lightweight zero-dependency mirror of the three platform auth phases.
 * Lets background utilities (such as lyrics fallback lookup) avoid triggering
 * signed-out services without creating circular imports or pulling WebView/Audio
 * modules into pure unit tests.
 */

export type VkPhase = 'pending' | 'none' | 'ready'
export type ScAuthPhase = 'checking' | 'signed-in' | 'signed-out'
export type SpotifyAuthPhase = 'checking' | 'signed-in' | 'signed-out'

interface SessionPhases {
  vk: VkPhase
  sc: ScAuthPhase
  spotify: SpotifyAuthPhase
}

const phases: SessionPhases = {
  vk: 'pending',
  sc: 'checking',
  spotify: 'checking',
}

export function getSessionPhases(): Readonly<SessionPhases> {
  return phases
}

export function setVkPhase(phase: VkPhase): void {
  phases.vk = phase
}

export function setScPhase(phase: ScAuthPhase): void {
  phases.sc = phase
}

export function setSpotifyPhase(phase: SpotifyAuthPhase): void {
  phases.spotify = phase
}
