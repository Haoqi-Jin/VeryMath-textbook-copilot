# VeryMath 直接启动器
#
# 为什么需要它：打包出来的 exe 没有签名，双击走 ShellExecute 时会被 SmartScreen
# 信誉拦截；另外 Electron 宿主环境常带 ELECTRON_RUN_AS_NODE=1，会让 exe 退化成
# Node CLI 后静默退出。这里用 CreateProcessW 直接拉起（不经 ShellExecute 那一层），
# 并在启动前清掉这两个变量；DETACHED_PROCESS 让进程脱离控制台，关终端不会带走它。
#
# 用法（默认使用仓库内的解包构建，可用参数覆盖）：
#   powershell -ExecutionPolicy Bypass -File scripts/launch-verymath.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/launch-verymath.ps1 -Exe "D:\somewhere\VeryMath.exe"
#
# 提示：NSIS 安装目录里的那份 exe 在部分机器上会以 STATUS_BREAKPOINT
# (0x80000003) 立即退出，而 win-unpacked 里的同一版本可以正常启动。
# 遇到这种情况先用 win-unpacked 验证，再用 -Exe 指到安装目录复现。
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
    # Electron 宿主会注入这两个变量：前者让 exe 变成 Node CLI，后者可能改变启动行为。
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

    # DETACHED_PROCESS (0x8) 脱离控制台；BREAKAWAY_FROM_JOB (0x01000000) 让应用在
    # 启动它的终端/作业结束时继续存活。并非所有作业都允许 breakaway，故留一个回退。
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
