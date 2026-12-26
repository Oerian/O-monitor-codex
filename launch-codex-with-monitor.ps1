<#
.SYNOPSIS
  以完整 MSIX 身份并附带 --remote-debugging-port=0 启动 OpenAI Codex Desktop，
  同时确保 O-monitor for Codex 应用内胶囊守护在后台运行（无黑窗、无外部悬浮窗、不弹外部浏览器）。
#>
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$daemonEntry = Join-Path $scriptDir "sidecars\panel\standalone.mjs"

# 1. 确保 O-monitor 守护服务已在 8788 端口运行
$listening = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
  Start-Process -FilePath "node" -ArgumentList @(('"{0}"' -f $daemonEntry), "--port", "8788") -WindowStyle Hidden
}

# 2. 通过 Windows 官方 IApplicationActivationManager 以完整 MSIX 身份带 --remote-debugging-port=0 启动 Codex Desktop
Add-Type @"
using System;
using System.Runtime.InteropServices;
public enum CodexLaunchOpts { None = 0x00000000 }
[ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICodexLaunchMgr {
    IntPtr ActivateApplication([In] String appUserModelId, [In] String arguments, [In] CodexLaunchOpts options, [Out] out UInt32 processId);
}
[ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
public class CodexLaunchMgrClass {}
public static class CodexLaunchHelper {
    public static uint Launch(string aumid, string args) {
        var mgr = (ICodexLaunchMgr)(new CodexLaunchMgrClass());
        uint pid;
        mgr.ActivateApplication(aumid, args, CodexLaunchOpts.None, out pid);
        return pid;
    }
}
"@

[CodexLaunchHelper]::Launch("OpenAI.Codex_2p2nqsd0c76g0!App", "--remote-debugging-port=0") | Out-Null
