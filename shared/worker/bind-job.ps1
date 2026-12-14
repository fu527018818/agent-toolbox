# A short-lived helper. The dedicated Node wrapper owns the only lasting job
# handle. Bind before launching either CLI so even early descendants join the job.
param([Parameter(Mandatory)][int]$WorkerPid)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class WorkerJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target,
        out IntPtr copy, int access, bool inherit, int options);

    public static void Bind(int pid) {
        // PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_DUP_HANDLE
        IntPtr worker = OpenProcess(0x100 | 1 | 0x40, false, pid);
        if (worker == IntPtr.Zero) throw new Win32Exception();
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags
        byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
        IntPtr copy;
        if (!SetInformationJobObject(job, 9, limits, limits.Length) ||
            !DuplicateHandle(new IntPtr(-1), job, worker, out copy, 0, false, 2) ||
            !AssignProcessToJobObject(job, worker)) throw new Win32Exception();
        // Helper handles close with PowerShell. The worker copy is non-inheritable.
    }
}
'@
[WorkerJob]::Bind($WorkerPid)
