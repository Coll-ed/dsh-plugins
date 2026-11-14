# hands.ps1 —— 给 dsh-hands 插件用的操作原语（截屏 / 鼠标 / 键盘 / 窗口）
# 设计：一个脚本一个入口，插件只负责拼参数。输出单行 JSON 供 JS 解析。
# 注意：坐标是"物理像素"，脚本开头先声明 DPI 感知，避免 125% 缩放下坐标偏移。
param(
  [Parameter(Mandatory = $true)][ValidateSet('screen','move','click','drag','scroll','type','key','focus','list','info')]
  [string]$Action,
  [int]$X = -1,
  [int]$Y = -1,
  [int]$X2 = -1,
  [int]$Y2 = -1,
  [string]$Text = '',
  [string]$Button = 'left',
  [string]$Title = '',
  [int]$Scroll = 0,
  [string]$Out = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Hands {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr FindWindow(string cls, string name);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public struct POINT { public int X, Y; }
  public struct RECT { public int Left, Top, Right, Bottom; }
}
'@

[void][Hands]::SetProcessDPIAware()

# 鼠标事件常量（user32）
$MOUSEEVENTF = @{
  leftdown  = 0x0002; leftup   = 0x0004
  rightdown = 0x0008; rightup  = 0x0010
  middledown= 0x0020; middleup = 0x0040
  wheel     = 0x0800
}

function Get-Cursor {
  $p = New-Object 'Hands+POINT'
  [void][Hands]::GetCursorPos([ref]$p)
  return $p
}

function Do-Click([string]$btn) {
  $down = $MOUSEEVENTF[($btn + 'down')]
  $up = $MOUSEEVENTF[($btn + 'up')]
  [Hands]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 24
  [Hands]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
}

function Out-Result([hashtable]$obj) {
  $obj | ConvertTo-Json -Compress -Depth 5
}

switch ($Action) {

  'info' {
    $p = Get-Cursor
    $screens = [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
      @{ device = $_.DeviceName; primary = $_.Primary; bounds = @{ x = $_.Bounds.X; y = $_.Bounds.Y; w = $_.Bounds.Width; h = $_.Bounds.Height } }
    }
    Out-Result @{ ok = $true; action = 'info'; cursor = @{ x = $p.X; y = $p.Y }; screens = @($screens) }
  }

  'screen' {
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bmp.Size)
    $g.Dispose()
    $path = $Out
    if ([string]::IsNullOrWhiteSpace($path)) {
      $dir = Join-Path $env:TEMP 'dsh-hands'
      if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      $path = Join-Path $dir ('shot-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.png')
    } else {
      $parent = Split-Path $path -Parent
      if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    }
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $w = $bmp.Width; $h = $bmp.Height
    $bmp.Dispose()
    Out-Result @{ ok = $true; action = 'screen'; path = $path; width = $w; height = $h; originX = $bounds.X; originY = $bounds.Y }
  }

  'move' {
    if ($X -lt 0 -or $Y -lt 0) { throw 'move 需要 -X -Y' }
    $ok = [Hands]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 16
    $p = Get-Cursor
    Out-Result @{ ok = $ok; action = 'move'; cursor = @{ x = $p.X; y = $p.Y } }
  }

  'click' {
    if ($X -ge 0 -and $Y -ge 0) { [void][Hands]::SetCursorPos($X, $Y); Start-Sleep -Milliseconds 16 }
    Do-Click $Button
    $p = Get-Cursor
    Out-Result @{ ok = $true; action = 'click'; button = $Button; cursor = @{ x = $p.X; y = $p.Y } }
  }

  'drag' {
    if ($X -lt 0 -or $Y -lt 0 -or $X2 -lt 0 -or $Y2 -lt 0) { throw 'drag 需要 -X -Y -X2 -Y2' }
    [void][Hands]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 16
    [Hands]::mouse_event($MOUSEEVENTF[($Button + 'down')], 0, 0, 0, [UIntPtr]::Zero)
    $steps = 12
    for ($i = 1; $i -le $steps; $i++) {
      $nx = [int]($X + ($X2 - $X) * $i / $steps)
      $ny = [int]($Y + ($Y2 - $Y) * $i / $steps)
      [void][Hands]::SetCursorPos($nx, $ny)
      Start-Sleep -Milliseconds 12
    }
    [Hands]::mouse_event($MOUSEEVENTF[($Button + 'up')], 0, 0, 0, [UIntPtr]::Zero)
    Out-Result @{ ok = $true; action = 'drag'; from = @{ x = $X; y = $Y }; to = @{ x = $X2; y = $Y2 } }
  }

  'scroll' {
    if ($X -ge 0 -and $Y -ge 0) { [void][Hands]::SetCursorPos($X, $Y); Start-Sleep -Milliseconds 16 }
    $amount = if ($Scroll -eq 0) { -120 } else { $Scroll }
    [Hands]::mouse_event($MOUSEEVENTF['wheel'], 0, 0, $amount, [UIntPtr]::Zero)
    Out-Result @{ ok = $true; action = 'scroll'; amount = $amount }
  }

  'type' {
    if ([string]::IsNullOrEmpty($Text)) { throw 'type 需要 -Text' }
    [System.Windows.Forms.SendKeys]::SendWait($Text)
    Out-Result @{ ok = $true; action = 'type'; length = $Text.Length }
  }

  'key' {
    if ([string]::IsNullOrEmpty($Text)) { throw 'key 需要 -Text（SendKeys 语法，例如 ^s 表示 Ctrl+S）' }
    [System.Windows.Forms.SendKeys]::SendWait($Text)
    Out-Result @{ ok = $true; action = 'key'; keys = $Text }
  }

  'focus' {
    if ([string]::IsNullOrEmpty($Title)) { throw 'focus 需要 -Title' }
    $h = [Hands]::FindWindow($null, $Title)
    if ($h -eq [IntPtr]::Zero) {
      # 退一步：按标题子串匹配可见窗口
      Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class HandsEnum {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static IntPtr Find(string needle) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      var t = sb.ToString();
      if (t.Length > 0 && t.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
      $h = [HandsEnum]::Find($Title)
    }
    if ($h -eq [IntPtr]::Zero) { Out-Result @{ ok = $false; action = 'focus'; error = ('找不到窗口: ' + $Title) }; exit 1 }
    [void][Hands]::ShowWindow($h, 9)   # SW_RESTORE
    [void][Hands]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 120
    Out-Result @{ ok = $true; action = 'focus'; title = $Title; foreground = ([Hands]::GetForegroundWindow() -eq $h) }
  }

  'list' {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class HandsList {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static string[] Titles() {
    var list = new System.Collections.Generic.List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      var t = sb.ToString();
      if (t.Length > 0) {
        RECT r; GetWindowRect(h, out r);
        list.Add(t + "\t" + (r.Right - r.Left) + "x" + (r.Bottom - r.Top) + "\t" + h.ToInt64());
      }
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
}
'@
    $rows = [HandsList]::Titles() | ForEach-Object {
      $p = $_ -split "`t"
      @{ title = $p[0]; size = $p[1]; handle = $p[2] }
    }
    Out-Result @{ ok = $true; action = 'list'; count = @($rows).Count; windows = @($rows) }
  }
}
