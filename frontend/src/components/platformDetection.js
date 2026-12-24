// Finding out what this computer supports, and deciding what that means
// for a form the user may already have started filling in. Plain functions,
// kept out of SubmitForm so they can be tested without a browser.

import { PLATFORM_PRESETS, presetKeyFor } from './platformPresets'

export const DETECTION_ATTEMPTS = 3

// How long one /platform request may take. Generous, because the first
// request after start-up makes the backend ask the graphics driver what is
// there, which can take several seconds on a cold machine.
export const DETECTION_TIMEOUT_MS = 15000

const DEVICE_LABELS = {
  mps: 'MPS (Apple Silicon)',
  cuda: 'CUDA (NVIDIA GPU)',
  cpu: 'CPU',
}

const realSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// One /platform request, given at most `timeoutMs`. Resolves with { data }
// or { reason } and never rejects.
async function askOnce(fetchFn, timeoutMs) {
  const controller = new AbortController()
  let timer
  // A race as well as an abort: the time limit has to hold even where the
  // request ignores the signal, or the answer's body never finishes.
  const outOfTime = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ reason: `the server did not answer within ${timeoutMs / 1000} seconds` })
    }, timeoutMs)
  })
  const request = (async () => {
    try {
      const res = await fetchFn('/platform', { signal: controller.signal })
      if (!res.ok) return { reason: `the server answered with HTTP ${res.status}` }
      return { data: await res.json() }
    } catch (err) {
      return { reason: err?.message ? `the request failed: ${err.message}` : 'the request failed' }
    }
  })()
  try {
    return await Promise.race([request, outOfTime])
  } finally {
    clearTimeout(timer)
  }
}

// Asks the backend what this computer supports. A few quick attempts, so a
// momentary hiccup does not put a warning on the form; each has a time
// limit, so a backend that never answers still ends in a result.
//
// Resolves with { data } (the /platform answer), { error } (why the last
// attempt failed, worded to follow "could not check ... (") or
// { cancelled: true } once `signal` has been aborted. Never rejects.
export async function detectPlatform({
  fetchFn = fetch,
  attempts = DETECTION_ATTEMPTS,
  timeoutMs = DETECTION_TIMEOUT_MS,
  sleep = realSleep,
  signal,
} = {}) {
  let reason = 'the request failed'
  for (let attempt = 0; attempt < attempts; attempt++) {
    const outcome = await askOnce(fetchFn, timeoutMs)
    if (signal?.aborted) return { cancelled: true }
    if (outcome.data) return { data: outcome.data }
    reason = outcome.reason
    // Nothing follows the last attempt, so there is nothing to wait for.
    if (attempt < attempts - 1) {
      await sleep(500 * (attempt + 1))
      if (signal?.aborted) return { cancelled: true }
    }
  }
  return { error: reason }
}

function hasPreset(device, os) {
  return typeof device === 'string' && Boolean(PLATFORM_PRESETS[presetKeyFor(device, os)])
}

// What the form should show once detection has finished.
//
//   detected      the /platform answer, or null if detection failed
//   chosenDevice  the device the user picked themselves, or null
//   fieldEdits    the advanced settings the user changed themselves, as
//                 { field: value }
//
// The form opens on a guess, so detection has to be able to correct it;
// but it can finish after the user has started making changes, and must
// not undo them. So:
//
//   - The recommendation and the list of available devices always follow
//     the answer.
//   - The device follows the recommendation unless the user chose one. A
//     chosen device this computer does not have is replaced by the
//     recommended one, and `deviceReplaced` says so ({ from, to }), since
//     a job on it could only fail.
//   - The settings are the defaults for that device on the detected
//     system, with each one the user changed put back on top. The defaults
//     depend on the system as well as the device (NVIDIA needs 0
//     dataloader workers on Windows and uses 10 on Linux), so they are
//     rebuilt even when the device stays the same.
//
// When detection failed, the device falls back to CPU, the one every
// computer has, unless the user chose one.
export function resolvePlatform({ detected, chosenDevice = null, fieldEdits = {} }) {
  const os = typeof detected?.os === 'string' ? detected.os : null
  const recommendedDevice = hasPreset(detected?.device, os) ? detected.device : null
  const availableDevices = Array.isArray(detected?.available_devices) ? detected.available_devices : null

  let device = chosenDevice ?? recommendedDevice ?? 'cpu'
  let deviceReplaced = null
  if (
    chosenDevice &&
    recommendedDevice &&
    recommendedDevice !== chosenDevice &&
    availableDevices &&
    !availableDevices.includes(chosenDevice)
  ) {
    device = recommendedDevice
    deviceReplaced = { from: chosenDevice, to: recommendedDevice }
  }

  return {
    device,
    os,
    recommendedDevice,
    availableDevices,
    settings: { ...PLATFORM_PRESETS[presetKeyFor(device, os)].dataset, ...fieldEdits },
    deviceReplaced,
  }
}

// The line shown under the device list when a chosen device was replaced.
export function describeDeviceReplaced({ from, to }) {
  const label = device => DEVICE_LABELS[device] ?? device
  return `FishEye cannot use ${label(from)} on this computer, so the device has been changed to ${label(to)}, the recommended choice.`
}
