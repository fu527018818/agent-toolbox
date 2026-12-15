import fs from 'node:fs';
import { createRequire } from 'node:module';

function bindWindowsJob() {
  const require = createRequire(import.meta.url);
  let koffi;
  try {
    koffi = require('./node_modules/koffi');
    if (koffi.version !== require('./package.json').dependencies.koffi) {
      throw new Error('Unexpected Koffi version ' + koffi.version);
    }
  } catch (error) {
    throw new Error('Cannot load Koffi for Windows worker cancellation. ' +
      'Run npm ci --prefix shared/worker --ignore-scripts --include=optional in agent-toolbox. ' + error.message);
  }

  const kernel = koffi.load('kernel32.dll');
  const create = kernel.func('void * __stdcall CreateJobObjectW(void *, const char16_t *)');
  const setLimits = kernel.func('int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)');
  const current = kernel.func('void * __stdcall GetCurrentProcess()');
  const assign = kernel.func('int __stdcall AssignProcessToJobObject(void *, void *)');
  const close = kernel.func('int __stdcall CloseHandle(void *)');
  const lastError = kernel.func('uint32_t __stdcall GetLastError()');

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION: BasicLimitInformation (64/48),
  // IO_COUNTERS (48) and four SIZE_Ts. LimitFlags follows two LARGE_INTEGERs.
  const limits = Buffer.alloc(koffi.sizeof('void *') === 8 ? 144 : 112);
  limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  const job = create(null, null); // Unnamed, non-inheritable handle.
  if (!job) throw new Error(`CreateJobObjectW failed (Win32 ${lastError()}).`);
  try {
    if (!setLimits(job, 9, limits, limits.length)) { // JobObjectExtendedLimitInformation
      throw new Error(`SetInformationJobObject failed (Win32 ${lastError()}).`);
    }
    if (!assign(job, current())) {
      throw new Error(`AssignProcessToJobObject failed (Win32 ${lastError()}).`);
    }
  } catch (error) {
    close(job);
    throw error;
  }
  // The raw handle belongs to this process until exit. Closing it here or in
  // the polling timer's cleanup would also terminate this worker.
}

// Only a dedicated Windows CLI may own the job. The OS closes its last handle
// even when the host terminates the wrapper without running JS cleanup.
export function bindWorkerJob(host, interrupted, onInterrupt) {
  function check() {
    if (!interrupted()) return;
    if (onInterrupt) return onInterrupt();
    const message = { ok: false, outcome: 'failed', abortedReason: 'user_interrupt',
      error: host + ' interrupted this turn. Inspect changes before resuming.' };
    try { fs.writeSync(1, JSON.stringify(message) + '\n'); }
    finally { process.exit(1); }
  }

  check();
  if (process.platform === 'win32') bindWindowsJob();
  check();
  const timer = setInterval(check, 200).unref();
  return { check, close: () => clearInterval(timer) };
}
