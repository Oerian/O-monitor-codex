<#
.SYNOPSIS
  O-monitor for Codex — Windows 原生无焦点透明贴窗胶囊宿主 (CodexOverlayHost.ps1)

.DESCRIPTION
  当 Codex Desktop 通过 MSIX 默认启动（未开启 CDP 调试端口）时，提供零侵入贴窗悬浮体验：
  - 使用 WPF 透明无边框置顶窗口，按 Win32 API 实时追踪 Codex 主窗口坐标与前台状态；
  - 像素级复刻 O-monitor 顶栏/输入框停靠胶囊（环形配额进度、实时 tok/s、TTFT、上下文占比、运行中绿点）；
  - 悬停自动显示速览，左键原地展开 O-monitor 完整四标签监控面板，右键强制刷新，切窗或最小化自动隐藏。
#>
param(
  [int]$Port = 8788,
  [string]$Token = "",
  [ValidateSet("dual", "composer", "sidebar")]
  [string]$MountMode = "dual"
)

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class CodexWinTracker {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const int WS_EX_TOOLWINDOW = 0x00000080;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    public static bool TryFindCodexWindow(out RECT outRect, out bool isForeground) {
        outRect = new RECT();
        isForeground = false;
        IntPtr fg = GetForegroundWindow();
        var procs = System.Diagnostics.Process.GetProcessesByName("ChatGPT");
        var pids = new System.Collections.Generic.HashSet<uint>();
        foreach (var p in procs) {
            try { pids.Add((uint)p.Id); } catch {}
        }
        if (pids.Count == 0) return false;

        IntPtr found = IntPtr.Zero;
        RECT bestRect = new RECT();
        int bestArea = 0;

        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (!pids.Contains(pid)) return true;
            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w < 420 || h < 320) return true;
            int area = w * h;
            if (area > bestArea) {
                bestArea = area;
                bestRect = r;
                found = hWnd;
            }
            return true;
        }, IntPtr.Zero);

        if (found == IntPtr.Zero) return false;
        outRect = bestRect;
        isForeground = (fg == found);
        return true;
    }
}
"@

$baseUrl = "http://127.0.0.1:$Port"

# 像素级复刻 O-monitor 胶囊样式（暗色毛玻璃胶囊 + 环形额度指示 + 三槽位指标 + 运行中指示灯）
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" SizeToContent="WidthAndHeight"
        ResizeMode="NoResize">
  <Border x:Name="CapsuleBorder"
          CornerRadius="13" Padding="9,4,10,4" Margin="4"
          Background="#EA18191D" BorderBrush="#38FFFFFF" BorderThickness="1"
          Cursor="Hand">
    <Border.Effect>
      <DropShadowEffect BlurRadius="12" ShadowDepth="2" Opacity="0.38" Color="#000000"/>
    </Border.Effect>
    <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
      <Ellipse x:Name="LiveDot" Width="6" Height="6" Fill="#10B981" Margin="0,0,6,0" Visibility="Collapsed"/>
      <Grid Width="15" Height="15" Margin="0,0,6,0">
        <Ellipse Stroke="#30FFFFFF" StrokeThickness="2"/>
        <Ellipse x:Name="QuotaRing" Stroke="#10B981" StrokeThickness="2"/>
        <TextBlock x:Name="QuotaRingText" Text="·" FontSize="7" Foreground="#E5E7EB"
                   HorizontalAlignment="Center" VerticalAlignment="Center"/>
      </Grid>
      <TextBlock x:Name="SlotSpeed" Text="-- tok/s" FontFamily="Consolas, Segoe UI" FontSize="11.5"
                 Foreground="#F3F4F6" VerticalAlignment="Center"/>
      <TextBlock Text=" · " FontSize="11" Foreground="#6B7280" VerticalAlignment="Center"/>
      <TextBlock x:Name="SlotTtft" Text="--s" FontFamily="Consolas, Segoe UI" FontSize="11.5"
                 Foreground="#D1D5DB" VerticalAlignment="Center"/>
      <TextBlock Text=" · " FontSize="11" Foreground="#6B7280" VerticalAlignment="Center"/>
      <TextBlock x:Name="SlotCtx" Text="0%" FontFamily="Consolas, Segoe UI" FontSize="11.5"
                 Foreground="#38BDF8" VerticalAlignment="Center"/>
    </StackPanel>
  </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)

$capsuleBorder = $window.FindName("CapsuleBorder")
$liveDot       = $window.FindName("LiveDot")
$quotaRing     = $window.FindName("QuotaRing")
$slotSpeed     = $window.FindName("SlotSpeed")
$slotTtft      = $window.FindName("SlotTtft")
$slotCtx       = $window.FindName("SlotCtx")

# 设置无焦点扩展样式，不抢占 Codex 输入焦点
$window.Add_SourceInitialized({
  $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper $window).Handle
  $ex = [CodexWinTracker]::GetWindowLong($hwnd, [CodexWinTracker]::GWL_EXSTYLE)
  [CodexWinTracker]::SetWindowLong($hwnd, [CodexWinTracker]::GWL_EXSTYLE, ($ex -bor [CodexWinTracker]::WS_EX_NOACTIVATE -bor [CodexWinTracker]::WS_EX_TOOLWINDOW)) | Out-Null
})

# 左键打开完整 O-monitor 面板，右键强制刷新遥测
$capsuleBorder.Add_MouseLeftButtonUp({
  Start-Process $baseUrl
})
$capsuleBorder.Add_MouseRightButtonUp({
  try {
    $headers = @{}
    if ($Token) { $headers["X-Usage-Monitor-Token"] = $Token }
    Invoke-RestMethod -Uri "$baseUrl/api/telemetry?force=1" -Headers $headers -TimeoutSec 4 | Out-Null
  } catch {}
})

# 窗口位置追踪定时器（150ms）
$posTimer = New-Object System.Windows.Threading.DispatcherTimer
$posTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$posTimer.Add_Tick({
  $rect = New-Object CodexWinTracker+RECT
  $isFg = $false
  $found = [CodexWinTracker]::TryFindCodexWindow([ref]$rect, [ref]$isFg)
  if (-not $found) {
    if ($window.IsVisible) { $window.Hide() }
    return
  }
  $source = [System.Windows.PresentationSource]::FromVisual($window)
  $dpiX = 1.0; $dpiY = 1.0
  if ($source -and $source.CompositionTarget) {
    $dpiX = $source.CompositionTarget.TransformToDevice.M11
    $dpiY = $source.CompositionTarget.TransformToDevice.M22
  }
  $leftDip = $rect.Left / $dpiX
  $topDip = $rect.Top / $dpiY
  $rightDip = $rect.Right / $dpiX
  $bottomDip = $rect.Bottom / $dpiY
  $w = [Math]::Max($window.ActualWidth, 195)

  if ($MountMode -eq "composer") {
    $window.Left = [Math]::Max($leftDip + 24, $rightDip - $w - 58)
    $window.Top  = [Math]::Max($topDip + 60, $bottomDip - 118)
  } else {
    # 停靠在 Codex 窗口右上角标题栏按钮组左侧
    $window.Left = [Math]::Max($leftDip + 24, $rightDip - $w - 154)
    $window.Top  = $topDip + 5
  }
  if (-not $window.IsVisible) { $window.Show() }
})

# 遥测数据轮询定时器（2000ms）
$dataTimer = New-Object System.Windows.Threading.DispatcherTimer
$dataTimer.Interval = [TimeSpan]::FromMilliseconds(2000)
$dataTimer.Add_Tick({
  try {
    $headers = @{}
    if ($Token) { $headers["X-Usage-Monitor-Token"] = $Token }
    $data = Invoke-RestMethod -Uri "$baseUrl/api/telemetry" -Headers $headers -TimeoutSec 3
    if ($data.settings.windowMountMode) {
      $script:MountMode = [string]$data.settings.windowMountMode
    }
    $ac = $data.activeConversation
    $tps = if ($null -ne $ac.latestTokPerSec) { "{0:N1} t/s" -f [double]$ac.latestTokPerSec } else { "-- t/s" }
    $ttftVal = if ($null -ne $ac.latestTtftSec) { $ac.latestTtftSec } else { $ac.lastKnownTtftSec }
    $ttft = if ($null -ne $ttftVal) { "{0:N2}s" -f [double]$ttftVal } else { "--s" }
    $ctxPct = if ($null -ne $ac.context.usedPct) { "{0:N0}%" -f [double]$ac.context.usedPct } else { "0%" }

    $slotSpeed.Text = $tps
    $slotTtft.Text  = $ttft
    $slotCtx.Text   = $ctxPct
    $liveDot.Visibility = if ($ac.isRunning -or ($data.runningConversations.Count -gt 0)) { "Visible" } else { "Collapsed" }

    $pool = $data.quotas.activePool
    $rem5h = if ($pool -and $null -ne $pool.remainingPct) { [double]$pool.remainingPct } else { 100.0 }
    $remWk = if ($pool -and $null -ne $pool.weeklyRemainingPct) { [double]$pool.weeklyRemainingPct } else { 100.0 }
    $minQ = [Math]::Min($rem5h, $remWk)
    if ($minQ -le 15) {
      $quotaRing.Stroke = [Windows.Media.Brushes]::Tomato
    } elseif ($minQ -le 30) {
      $quotaRing.Stroke = [Windows.Media.Brushes]::Orange
    } else {
      $quotaRing.Stroke = (New-Object System.Windows.Media.BrushConverter).ConvertFromString("#10B981")
    }
    $cost = if ($null -ne $ac.sessionCostUsd) { "$" + ("{0:N2}" -f [double]$ac.sessionCostUsd) } else { "$0.00" }
    $capsuleBorder.ToolTip = "O-monitor for Codex`n会话: $($ac.title)`n模型: $($ac.activeModelShort) | 费用: $cost`n5h 余量: $rem5h% | 每周余量: $remWk%`n左键打开四标签看板 · 右键强制刷新"
  } catch {}
})

$posTimer.Start()
$dataTimer.Start()
$window.ShowDialog() | Out-Null
