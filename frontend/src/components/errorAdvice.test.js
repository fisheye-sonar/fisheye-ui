import { describe, expect, it } from 'vitest'
import { ERROR_ADVICE, adviceForError, adviceForErrors } from './errorAdvice'

// Messages as PyTorch 2.7.1 (and the CUDA runtime, and Windows) word them.
const REAL_MESSAGES = {
  'gpu-not-supported':
    'CUDA error: no kernel image is available for execution on the device\nCUDA kernel errors might be asynchronously reported at some other API call, so the stacktrace below might be incorrect.\nFor debugging consider passing CUDA_LAUNCH_BLOCKING=1\nCompile with `TORCH_USE_CUDA_DSA` to enable device-side assertions.\n',
  'gpu-out-of-memory':
    'CUDA out of memory. Tried to allocate 2.00 GiB. GPU 0 has a total capacity of 7.79 GiB of which 1.20 GiB is free. Including non-PyTorch memory, this process has 6.50 GiB memory in use. Of the allocated memory 5.90 GiB is allocated by PyTorch, and 300.00 MiB is reserved by PyTorch but unallocated.',
  'mps-out-of-memory':
    'MPS backend out of memory (MPS allocated: 17.80 GB, other allocations: 412.00 MB, max allowed: 18.13 GB). Tried to allocate 256.00 MB on private pool. Use PYTORCH_MPS_HIGH_WATERMARK_RATIO=0.0 to disable upper limit for memory allocations (may cause system failure).',
  'cudnn-no-engine': 'GET was unable to find an engine to execute this computation',
  'system-out-of-memory':
    '[enforce fail at alloc_cpu.cpp:114] data. DefaultCPUAllocator: not enough memory: you tried to allocate 8589934592 bytes.',
  'too-many-open-files':
    "Too many open files. Communication with the workers is no longer possible. Please increase the limit using `ulimit -n` in the shell or change the sharing strategy by calling `torch.multiprocessing.set_sharing_strategy('file_system')` at the beginning of your code",
  'dataloader-worker-died': 'DataLoader worker (pid(s) 12345, 12346) exited unexpectedly',
  'no-nvidia-driver':
    'Found no NVIDIA driver on your system. Please check that you have an NVIDIA GPU and installed a driver from http://www.nvidia.com/Download/index.aspx',
  'nvidia-driver-too-old':
    'The NVIDIA driver on your system is too old (found version 10010). Please update your GPU driver by downloading and installing a new version from the URL: http://www.nvidia.com/Download/index.aspx',
  'cuda-not-in-this-build': 'Torch not compiled with CUDA enabled',
  'cuda-could-not-start':
    'CUDA unknown error - this may be due to an incorrectly set up environment, e.g. changing env variable CUDA_VISIBLE_DEVICES after program start. Setting the available devices to be zero.',
  'mps-not-supported':
    "The operator 'aten::_upsample_bicubic2d_aa.out' is not currently implemented for the MPS device. If you want this op to be added in priority during the prototype phase of this feature, please comment on https://github.com/pytorch/pytorch/issues/77764.",
  'cuda-other':
    'CUDA error: device-side assert triggered\nCUDA kernel errors might be asynchronously reported at some other API call, so the stacktrace below might be incorrect.',
}

function idFor(text) {
  return ERROR_ADVICE.find(entry => entry.pattern.test(text))?.id ?? null
}

describe('adviceForError', () => {
  it('has a real message for every entry in the table', () => {
    expect(Object.keys(REAL_MESSAGES).sort()).toEqual(ERROR_ADVICE.map(entry => entry.id).sort())
  })

  it.each(Object.entries(REAL_MESSAGES))('recognizes %s', (id, message) => {
    expect(idFor(message)).toBe(id)
    expect(adviceForError(message)).toBe(ERROR_ADVICE.find(entry => entry.id === id).advice)
  })

  it('treats the other wordings of an out-of-memory error the same way', () => {
    expect(idFor('CUDA error: out of memory\nCUDA kernel errors might be asynchronously reported')).toBe('gpu-out-of-memory')
    expect(idFor("Got 'out of memory' error while trying to initialize CUDA. CUDA with multiprocessing is known to be non-deterministic")).toBe('gpu-out-of-memory')
    expect(idFor('CUDA error: CUBLAS_STATUS_ALLOC_FAILED when calling `cublasCreate(handle)`')).toBe('gpu-out-of-memory')
    expect(idFor("DefaultCPUAllocator: can't allocate memory: you tried to allocate 34359738368 bytes. Error code 12 (Cannot allocate memory)")).toBe('system-out-of-memory')
    expect(idFor('[WinError 1455] The paging file is too small for this operation to complete. Error loading "C:\\FishEye\\torch\\lib\\cudnn_cnn_infer64_8.dll" or one of its dependencies.')).toBe('system-out-of-memory')
    expect(idFor('DataLoader worker (pid 4242) is killed by signal: Killed. ')).toBe('dataloader-worker-died')
  })

  it('does not put running out of open files down to memory', () => {
    // The limit on open files, not RAM: it can be a loader worker, but the
    // same text comes from failing to open any file, such as a CSV.
    const csv = "[Errno 24] Too many open files: '/data/out/2026_job_clipA.csv'"
    for (const message of [REAL_MESSAGES['too-many-open-files'], csv, 'EMFILE: too many open files, open']) {
      expect(idFor(message)).toBe('too-many-open-files')
      expect(adviceForError(message)).toMatch(/limit on how many files/)
      expect(adviceForError(message)).not.toMatch(/ran out of memory/)
    }
  })

  it('recognizes torch\'s own warning for an unsupported card', () => {
    expect(
      idFor('NVIDIA GeForce RTX 5080 with CUDA capability sm_120 is not compatible with the current PyTorch installation.')
    ).toBe('gpu-not-supported')
  })

  it('names the settings on the form', () => {
    expect(adviceForError(REAL_MESSAGES['gpu-out-of-memory'])).toMatch(/"Frames per batch"/)
    expect(adviceForError(REAL_MESSAGES['gpu-out-of-memory'])).toMatch(/set Device to CPU/)
    expect(adviceForError(REAL_MESSAGES['dataloader-worker-died'])).toMatch(/"Dataloader workers" to 0/)
  })

  it('finds a known error inside a longer message', () => {
    expect(idFor(`None of the 4 files could be processed. Every file failed with the same error: ${REAL_MESSAGES['gpu-out-of-memory']}`)).toBe('gpu-out-of-memory')
  })

  it('returns null for errors it does not know', () => {
    expect(adviceForError('boom')).toBeNull()
    expect(adviceForError('Could not load /data/clip.aris')).toBeNull()
    expect(adviceForError('Low disk space on the drive containing /data: 0.50 GiB free (0.1%).')).toBeNull()
    expect(adviceForError('')).toBeNull()
    expect(adviceForError(null)).toBeNull()
  })
})

describe('adviceForErrors', () => {
  it('gives each piece of advice once', () => {
    const oom = REAL_MESSAGES['gpu-out-of-memory']
    expect(adviceForErrors([oom, oom, 'boom', null, REAL_MESSAGES['dataloader-worker-died']])).toEqual([
      adviceForError(oom),
      adviceForError(REAL_MESSAGES['dataloader-worker-died']),
    ])
  })

  it('is empty when nothing is recognized', () => {
    expect(adviceForErrors(['boom', undefined])).toEqual([])
  })
})
