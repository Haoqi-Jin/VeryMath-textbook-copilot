# VeryMath direct launcher
# The packaged exe is unsigned, so ShellExecute (double-click / start / explorer)
# triggers SmartScreen reputation blocking. CreateProcessW bypasses that layer.
# Electron hosts may inject ELECTRON_RUN_AS_NODE=1, which turns the exe into a
# Node CLI; both it and NODE_OPTIONS are removed before launch.
# DETACHED_PROCESS detaches the app from any console; BREAKAWAY_FROM_JOB keeps
# it alive after the launching shell/job exits (with fallback when disallowed).
#
# NOTE: the NSIS-installed exe under D:\aa\Optimization\VeryMath aborts with
# STATUS_BREAKPOINT (0x80000003) on this machine, while the byte-identical
# win-unpacked build starts normally. Always default to win-unpacked.
#
# Keep this file ASCII-only. PowerShell 5.1 reads BOM-less .ps1 as ANSI/GBK,
# so non-ASCII comments corrupt parsing before any code runs.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/launch-verymath.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/launch-verymath.ps1 -Exe "D:\somewhere\VeryMath.exe"
param(
    [string]$Exe,
    [string]$WorkingDirectory,
    [string]$LogPath
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
if (-not $Exe) {
    $unpacked = Join-Path $root 'release\win-unpacked'
    $Exe = Join-Path $unpacked 'VeryMath.exe'
}
if (-not $WorkingDirectory) { $WorkingDirectory = Split-Path -Parent $Exe }
if (-not $LogPath) {
    $appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HOME 'AppData\Roaming' }
    $LogPath = Join-Path $appData 'VeryMath\launcher.log'
}

function Write-LaunchLog($msg) {
    try {
        $dir = Split-Path -Parent $LogPath
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        Add-Content -Path $LogPath -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) -Encoding UTF8
    } catch { }
}

try {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue

    if (-not (Test-Path $Exe)) { Write-LaunchLog "ERROR exe missing: $Exe"; exit 1 }

    if (-not ('VMLaunch' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class VMLaunch {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);
}
'@
    }

    $flagSet = @([uint32](0x00000008 -bor 0x01000000), [uint32]0x00000008)
    $ok = $false
    foreach ($flags in $flagSet) {
        $si = [VMLaunch+STARTUPINFO]::new()
        $si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)
        $pi = [VMLaunch+PROCESS_INFORMATION]::new()
        $cmd = [System.Text.StringBuilder]::new('"' + $Exe + '"')
        $ok = [VMLaunch]::CreateProcessW($Exe, $cmd, [IntPtr]::Zero, [IntPtr]::Zero,
                                         $false, $flags, [IntPtr]::Zero, $WorkingDirectory,
                                         [ref]$si, [ref]$pi)
        if ($ok) {
            Write-LaunchLog "OK started PID=$($pi.dwProcessId) flags=0x$($flags.ToString('X8')) exe=$Exe"
            [VMLaunch]::CloseHandle($pi.hProcess) | Out-Null
            [VMLaunch]::CloseHandle($pi.hThread) | Out-Null
            break
        }
        $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        Write-LaunchLog "WARN flags=0x$($flags.ToString('X8')) failed Win32Error=$err, retrying"
    }
    if (-not $ok) {
        Write-LaunchLog "ERROR CreateProcessW failed for all flag sets exe=$Exe"
        exit 1
    }
    exit 0
} catch {
    Write-LaunchLog "EXCEPTION $($_.Exception.Message)"
    exit 1
}
