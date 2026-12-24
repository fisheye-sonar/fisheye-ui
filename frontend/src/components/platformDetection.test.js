import { describe, expect, it } from 'vitest'

import { describeDeviceReplaced, detectPlatform, resolvePlatform } from './platformDetection'
import { PLATFORM_PRESETS } from './platformPresets'

const ok = data => ({ ok: true, status: 200, json: async () => data })
const never = () => new Promise(() => {})

// Options that make a test run in milliseconds and record what was waited for.
function quick(overrides = {}) {
  const waits = []
  return {
    waits,
    options: {
      timeoutMs: 20,
      sleep: async ms => { waits.push(ms) },
      ...overrides,
    },
  }
}

const MAC = { device: 'mps', os: 'darwin', available_devices: ['cpu', 'mps'] }
const WINDOWS_NVIDIA = { device: 'cuda', os: 'windows', available_devices: ['cpu', 'cuda'] }
const LINUX_NVIDIA = { device: 'cuda', os: 'linux', available_devices: ['cpu', 'cuda'] }
const WINDOWS_NO_GPU = { device: 'cpu', os: 'windows', available_devices: ['cpu'] }

describe('detectPlatform', () => {
  it('returns what the backend reported', async () => {
    const { options, waits } = quick()
    let calls = 0
    const result = await detectPlatform({ ...options, fetchFn: async () => { calls++; return ok(MAC) } })
    expect(result).toEqual({ data: MAC })
    expect(calls).toBe(1)
    expect(waits).toEqual([])
  })

  it('asks for /platform', async () => {
    const { options } = quick()
    const urls = []
    await detectPlatform({ ...options, fetchFn: async url => { urls.push(url); return ok(MAC) } })
    expect(urls).toEqual(['/platform'])
  })

  it('tries again after a failure and uses a later success', async () => {
    const { options, waits } = quick()
    let calls = 0
    const result = await detectPlatform({
      ...options,
      fetchFn: async () => {
        if (calls++ === 0) throw new TypeError('Failed to fetch')
        return ok(MAC)
      },
    })
    expect(result).toEqual({ data: MAC })
    expect(calls).toBe(2)
    expect(waits).toEqual([500])
  })

  it('gives up after three attempts and says why the last one failed', async () => {
    const { options } = quick()
    let calls = 0
    const result = await detectPlatform({
      ...options,
      fetchFn: async () => { calls++; return { ok: false, status: 503 } },
    })
    expect(calls).toBe(3)
    expect(result).toEqual({ error: 'the server answered with HTTP 503' })
  })

  it('does not wait after the last attempt', async () => {
    // It used to sleep for a second and a half before showing the warning,
    // with nothing left to wait for.
    const { options, waits } = quick()
    await detectPlatform({ ...options, fetchFn: async () => { throw new TypeError('Failed to fetch') } })
    expect(waits).toEqual([500, 1000])
  })

  it('gives up on a request that never answers', async () => {
    // Without a time limit on each request, one that hangs never reaches
    // the retry limit and the form never says detection failed.
    const { options } = quick()
    let calls = 0
    const result = await detectPlatform({ ...options, fetchFn: () => { calls++; return never() } })
    expect(calls).toBe(3)
    expect(result).toEqual({ error: 'the server did not answer within 0.02 seconds' })
  })

  it('cancels a request that ran out of time', async () => {
    const { options } = quick()
    const signals = []
    await detectPlatform({ ...options, attempts: 1, fetchFn: (url, init) => { signals.push(init.signal); return never() } })
    expect(signals).toHaveLength(1)
    expect(signals[0].aborted).toBe(true)
  })

  it('gives up on an answer whose body never arrives', async () => {
    const { options } = quick()
    const result = await detectPlatform({
      ...options,
      attempts: 1,
      fetchFn: async () => ({ ok: true, status: 200, json: never }),
    })
    expect(result).toEqual({ error: 'the server did not answer within 0.02 seconds' })
  })

  it('reports an answer that is not JSON', async () => {
    const { options } = quick()
    const result = await detectPlatform({
      ...options,
      attempts: 1,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') } }),
    })
    expect(result).toEqual({ error: 'the request failed: Unexpected token <' })
  })

  it('includes the reason a request failed', async () => {
    const { options } = quick()
    const result = await detectPlatform({ ...options, attempts: 1, fetchFn: async () => { throw new TypeError('Failed to fetch') } })
    expect(result).toEqual({ error: 'the request failed: Failed to fetch' })
  })

  it('stops between attempts once it has been cancelled', async () => {
    const stop = new AbortController()
    let calls = 0
    const result = await detectPlatform({
      timeoutMs: 20,
      sleep: async () => { stop.abort() },
      signal: stop.signal,
      fetchFn: async () => { calls++; return { ok: false, status: 500 } },
    })
    expect(result).toEqual({ cancelled: true })
    expect(calls).toBe(1)
  })

  it('does not report a result that arrived after it was cancelled', async () => {
    const stop = new AbortController()
    const result = await detectPlatform({
      timeoutMs: 20,
      signal: stop.signal,
      fetchFn: async () => { stop.abort(); return ok(MAC) },
    })
    expect(result).toEqual({ cancelled: true })
  })
})

describe('resolvePlatform', () => {
  it('takes the recommended device and its defaults when the user has changed nothing', () => {
    expect(resolvePlatform({ detected: LINUX_NVIDIA })).toEqual({
      device: 'cuda',
      os: 'linux',
      recommendedDevice: 'cuda',
      availableDevices: ['cpu', 'cuda'],
      settings: PLATFORM_PRESETS.cuda_linux.dataset,
      deviceReplaced: null,
    })
  })

  it('uses the Windows defaults for NVIDIA on Windows', () => {
    const result = resolvePlatform({ detected: WINDOWS_NVIDIA })
    expect(result.settings).toEqual(PLATFORM_PRESETS.cuda_windows.dataset)
    expect(result.settings.workers).toBe(0)
  })

  it('keeps a setting the user changed and still takes the other defaults', () => {
    // The reported case: "Frames per batch" lowered while detection was
    // still running. Keeping the whole form as it was would be wrong too:
    // it started on a guess (Apple Silicon), and NVIDIA on Windows needs
    // 0 dataloader workers.
    const result = resolvePlatform({ detected: WINDOWS_NVIDIA, fieldEdits: { batch_size: 4 } })
    expect(result.device).toBe('cuda')
    expect(result.settings).toEqual({ ...PLATFORM_PRESETS.cuda_windows.dataset, batch_size: 4 })
    expect(result.settings.workers).toBe(0)
    expect(result.settings.max_workers).toBe(8)
  })

  it('keeps every setting the user changed', () => {
    const fieldEdits = { batch_size: 8, workers: 2, use_multithreading: false, max_workers: 1 }
    const result = resolvePlatform({ detected: LINUX_NVIDIA, fieldEdits })
    expect(result.settings).toEqual({ ...PLATFORM_PRESETS.cuda_linux.dataset, ...fieldEdits })
  })

  it('keeps a device the user chose', () => {
    const result = resolvePlatform({ detected: LINUX_NVIDIA, chosenDevice: 'cpu' })
    expect(result.device).toBe('cpu')
    expect(result.settings).toEqual(PLATFORM_PRESETS.cpu.dataset)
    // The recommendation is still shown next to the right option.
    expect(result.recommendedDevice).toBe('cuda')
    expect(result.availableDevices).toEqual(['cpu', 'cuda'])
    expect(result.deviceReplaced).toBeNull()
  })

  it('gives a chosen device the defaults for the system that was detected', () => {
    // Chosen before the system was known, when NVIDIA meant the Linux
    // defaults (10 dataloader workers).
    const result = resolvePlatform({ detected: WINDOWS_NVIDIA, chosenDevice: 'cuda' })
    expect(result.device).toBe('cuda')
    expect(result.settings).toEqual(PLATFORM_PRESETS.cuda_windows.dataset)
  })

  it('keeps a chosen device together with the settings changed for it', () => {
    const result = resolvePlatform({ detected: WINDOWS_NVIDIA, chosenDevice: 'cuda', fieldEdits: { batch_size: 64 } })
    expect(result.settings).toEqual({ ...PLATFORM_PRESETS.cuda_windows.dataset, batch_size: 64 })
  })

  it('replaces a chosen device this computer does not have, and says so', () => {
    const result = resolvePlatform({ detected: WINDOWS_NO_GPU, chosenDevice: 'cuda' })
    expect(result.device).toBe('cpu')
    expect(result.settings).toEqual(PLATFORM_PRESETS.cpu.dataset)
    expect(result.deviceReplaced).toEqual({ from: 'cuda', to: 'cpu' })
  })

  it('keeps the settings the user changed when it replaces the device', () => {
    const result = resolvePlatform({ detected: MAC, chosenDevice: 'cuda', fieldEdits: { batch_size: 8 } })
    expect(result.device).toBe('mps')
    expect(result.settings).toEqual({ ...PLATFORM_PRESETS.mps.dataset, batch_size: 8 })
    expect(result.deviceReplaced).toEqual({ from: 'cuda', to: 'mps' })
  })

  it('does not replace a chosen device when the answer has no list of devices', () => {
    const result = resolvePlatform({ detected: { device: 'cpu', os: 'windows' }, chosenDevice: 'cuda' })
    expect(result.device).toBe('cuda')
    expect(result.availableDevices).toBeNull()
    expect(result.deviceReplaced).toBeNull()
  })

  it('ignores a recommended device the form has no defaults for', () => {
    const result = resolvePlatform({ detected: { device: 'xpu', os: 'linux', available_devices: ['cpu', 'xpu'] } })
    expect(result.device).toBe('cpu')
    expect(result.recommendedDevice).toBeNull()
    expect(result.settings).toEqual(PLATFORM_PRESETS.cpu.dataset)
  })

  describe('when detection failed', () => {
    it('falls back to CPU, the one device every computer has', () => {
      expect(resolvePlatform({ detected: null })).toEqual({
        device: 'cpu',
        os: null,
        recommendedDevice: null,
        availableDevices: null,
        settings: PLATFORM_PRESETS.cpu.dataset,
        deviceReplaced: null,
      })
    })

    it('keeps a setting the user changed', () => {
      const result = resolvePlatform({ detected: null, fieldEdits: { use_blur: false } })
      expect(result.settings).toEqual({ ...PLATFORM_PRESETS.cpu.dataset, use_blur: false })
    })

    it('keeps a device the user chose, and the settings changed for it', () => {
      const result = resolvePlatform({ detected: null, chosenDevice: 'cuda', fieldEdits: { batch_size: 16 } })
      expect(result.device).toBe('cuda')
      expect(result.settings).toEqual({ ...PLATFORM_PRESETS.cuda_linux.dataset, batch_size: 16 })
      expect(result.deviceReplaced).toBeNull()
    })
  })

  it('does not hand back the shared defaults object', () => {
    const result = resolvePlatform({ detected: MAC })
    expect(result.settings).not.toBe(PLATFORM_PRESETS.mps.dataset)
  })
})

describe('describeDeviceReplaced', () => {
  it('names the device that was chosen and the one now selected', () => {
    expect(describeDeviceReplaced({ from: 'cuda', to: 'cpu' })).toBe(
      'FishEye cannot use CUDA (NVIDIA GPU) on this computer, so the device has been changed to CPU, the recommended choice.'
    )
    expect(describeDeviceReplaced({ from: 'mps', to: 'cuda' })).toBe(
      'FishEye cannot use MPS (Apple Silicon) on this computer, so the device has been changed to CUDA (NVIDIA GPU), the recommended choice.'
    )
  })
})
