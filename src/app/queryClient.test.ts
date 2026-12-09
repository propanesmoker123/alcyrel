import { describe, expect, test } from 'vitest'
import { ScApiError } from '../sc/errors'
import { VkError } from '../vk/errors'
import { queryClient } from './queryClient'

const retry = queryClient.getDefaultOptions().queries?.retry as (count: number, err: unknown) => boolean

describe('queryClient retry policy', () => {
  test('does not retry Spotify auth/session or invalid-ID errors', () => {
    for (const err of [
      'SIGNED_OUT',
      new Error('SIGNED_OUT'),
      'Spotify не открыт',
      'Вход в Spotify не выполнен',
      'Некорректный ID Spotify',
    ]) {
      expect(retry(0, err)).toBe(false)
    }
  })

  test('does not retry VK auth, captcha, invalid, or access-denied errors', () => {
    expect(retry(0, new VkError('auth', 'expired'))).toBe(false)
    expect(retry(0, new VkError('vk', 'captcha', 14))).toBe(false)
    expect(retry(0, new VkError('vk', 'denied', 201))).toBe(false)
    expect(retry(0, new VkError('invalid', 'bad'))).toBe(false)
  })

  test('retries transient network errors up to two times', () => {
    expect(retry(0, new VkError('network', 'timeout'))).toBe(true)
    expect(retry(1, new VkError('network', 'timeout'))).toBe(true)
    expect(retry(2, new VkError('network', 'timeout'))).toBe(false)

    expect(retry(0, new ScApiError('network', 'offline'))).toBe(true)
    expect(retry(2, new ScApiError('network', 'offline'))).toBe(false)
    expect(retry(0, new ScApiError('signedOut', 'out'))).toBe(false)
    expect(retry(0, new ScApiError('http', '404', 404))).toBe(false)
  })
})
