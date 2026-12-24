// Known hardware errors and what the user can do about each.
//
// These arrive as raw exception text from PyTorch, which says what failed
// but not which setting on the form to change. Each entry matches part of a
// real message and gives advice in the form's own terms ("Frames per
// batch", "Device", "Dataloader workers").
//
// The patterns come from the messages in PyTorch 2.7.1, the version the app
// pins (c10/cuda/CUDACachingAllocator.cpp, c10/cuda/CUDAFunctions.cpp,
// c10/cuda/CUDAException.cpp, c10/core/impl/alloc_cpu.cpp,
// aten/src/ATen/mps/MPSAllocator.mm, aten/src/ATen/mps/MPSFallback.mm,
// aten/src/ATen/native/cudnn/Conv_v8.cpp, torch/cuda/__init__.py,
// torch/utils/data/dataloader.py), the CUDA runtime's own error strings,
// which follow "CUDA error: ", and Windows' out-of-memory messages. When
// torch is upgraded, check they still match.
//
// Order matters: the first match wins, so specific errors come before the
// catch-all for "CUDA error:".

const TRY_CPU = 'set Device to CPU, which is slower but works on any computer'
const LOWER_BATCH = 'under Advanced options, lower "Frames per batch"'

export const ERROR_ADVICE = [
  {
    id: 'gpu-not-supported',
    // "CUDA error: no kernel image is available for execution on the
    // device" is what an RTX 50-series card gave on a torch build without
    // kernels for it (#167). The second is torch's own warning for the
    // same situation.
    pattern: /no kernel image is available for execution on the device|is not compatible with the current PyTorch installation/i,
    advice: `This version of FishEye cannot use this computer's NVIDIA graphics card. Install the latest version of FishEye if you are not on it, or ${TRY_CPU}.`,
  },
  {
    id: 'gpu-out-of-memory',
    pattern: /CUDA out of memory|CUDA error: out of memory|Got 'out of memory' error while trying to initialize CUDA|CUBLAS_STATUS_ALLOC_FAILED|CUDNN_STATUS_ALLOC_FAILED/i,
    advice: `The NVIDIA graphics card ran out of memory. Start a new job and, ${LOWER_BATCH}. Closing other programs that use the graphics card also helps. If it still fails, ${TRY_CPU}.`,
  },
  {
    id: 'mps-out-of-memory',
    pattern: /MPS backend out of memory/i,
    advice: `This Mac ran out of graphics memory. Start a new job and, ${LOWER_BATCH}. Closing other apps also helps. If it still fails, ${TRY_CPU}.`,
  },
  {
    id: 'cudnn-no-engine',
    // cuDNN's way of failing a convolution it has no memory or no
    // implementation for. The second form is from older torch versions.
    pattern: /GET was unable to find an engine to execute this computation|Unable to find a valid cuDNN algorithm/i,
    advice: `The NVIDIA graphics card could not run this step, which usually means it ran out of memory. Start a new job and, ${LOWER_BATCH}. If it still fails, ${TRY_CPU}.`,
  },
  {
    id: 'system-out-of-memory',
    pattern: /DefaultCPUAllocator: (?:not enough memory|can't allocate memory)|paging file is too small|Not enough memory resources|Cannot allocate memory/i,
    advice: `The computer ran out of memory (RAM). Close other programs, then start a new job and, ${LOWER_BATCH} and set "Dataloader workers" to 0.`,
  },
  {
    // The operating system's limit on open files, not memory. Loader
    // workers pass frames between processes through open files, which is
    // the usual way to reach it, but the same text comes from failing to
    // open any file at all, such as an output CSV.
    id: 'too-many-open-files',
    pattern: /Too many open files|\[Errno 24\]|\bEMFILE\b/i,
    advice: `FishEye reached the system's limit on how many files a program can have open at once. Start a new job and, under Advanced options, set "Dataloader workers" to 0. If it happens again, restart FishEye first.`,
  },
  {
    id: 'dataloader-worker-died',
    pattern: /DataLoader worker \(pid(?:\(s\))? [^)]*\) (?:exited unexpectedly|is killed by signal)/i,
    advice: `A background process that loads the sonar frames stopped, which usually means the computer ran out of memory. Start a new job and, under Advanced options, set "Dataloader workers" to 0 and lower "Frames per batch".`,
  },
  {
    id: 'no-nvidia-driver',
    pattern: /Found no NVIDIA driver on your system/i,
    advice: `No NVIDIA graphics driver was found on this computer. Install the current driver from nvidia.com and restart the computer, or ${TRY_CPU}.`,
  },
  {
    id: 'nvidia-driver-too-old',
    pattern: /NVIDIA driver on your system is too old/i,
    advice: `The NVIDIA graphics driver on this computer is too old for FishEye. Update it from nvidia.com and restart the computer, or ${TRY_CPU}.`,
  },
  {
    id: 'cuda-not-in-this-build',
    pattern: /Torch not compiled with CUDA enabled|PyTorch was compiled without CUDA support/i,
    advice: 'This copy of FishEye was built without NVIDIA graphics card support, so CUDA cannot be used here. Set Device to CPU, or to Apple Silicon (MPS) on a newer Mac.',
  },
  {
    id: 'cuda-could-not-start',
    pattern: /CUDA unknown error|Unexpected error from cudaGetDeviceCount|invalid device ordinal|Invalid CUDA '?device/i,
    advice: `FishEye could not start the NVIDIA graphics card. Restart the computer and try again. If it keeps happening, update the NVIDIA driver from nvidia.com, or ${TRY_CPU}.`,
  },
  {
    id: 'mps-not-supported',
    pattern: /is not currently implemented for the MPS device|is not supported on MPS|MPS backend is supported on MacOS/i,
    advice: 'Apple Silicon (MPS) cannot run this step on this Mac. Set Device to CPU, which is slower but works on any computer. Updating macOS may also fix it.',
  },
  {
    id: 'cuda-other',
    // Anything else the CUDA runtime reports, e.g. "device-side assert
    // triggered" or "unspecified launch failure". Keep this last.
    pattern: /CUDA error:/i,
    advice: `The NVIDIA graphics card reported an error. Run the job again. If it keeps failing, restart the computer, update the NVIDIA driver from nvidia.com, or ${TRY_CPU}.`,
  },
]

// Advice for an error message, or null if it is not one of the known ones.
export function adviceForError(text) {
  if (typeof text !== 'string' || text === '') return null
  const match = ERROR_ADVICE.find(entry => entry.pattern.test(text))
  return match ? match.advice : null
}

// Advice for a list of errors, each piece once. A batch of files usually
// fails for a single reason, and the advice shouldn't be repeated per file.
export function adviceForErrors(texts) {
  const seen = new Set()
  for (const text of texts) {
    const advice = adviceForError(text)
    if (advice) seen.add(advice)
  }
  return [...seen]
}
