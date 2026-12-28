param(
  [int]$IntervalMs = 1000,
  [string]$AppName = 'QQ',
  [switch]$Replay,
  [int]$MaxSeconds = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

[Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.UI.Notifications.UserNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null

$asm = [System.Reflection.Assembly]::LoadFrom('C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Runtime.WindowsRuntime.dll')
$ext = $asm.GetType('System.WindowsRuntimeSystemExtensions')
$asTaskGeneric = ($ext.GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
$resultType = [System.Collections.Generic.IReadOnlyList[Windows.UI.Notifications.UserNotification]]
$asTask = $asTaskGeneric.MakeGenericMethod($resultType)

function Get-Toasts {
  $listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
  $op = $listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)
  $task = $asTask.Invoke($null, @($op))
  if (-not $task.Wait(5000)) { return @() }
  return $task.Result
}

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

$seen = @{}
$initialized = $false
$started = Get-Date
Emit @{ type = 'hello'; pid = $PID; app = $AppName; intervalMs = $IntervalMs }

while ($true) {
  if ($MaxSeconds -gt 0 -and ((Get-Date) - $started).TotalSeconds -gt $MaxSeconds) { break }
  $toasts = @()
  try { $toasts = Get-Toasts } catch {
    Emit @{ type = 'error'; message = ($_.Exception.Message) }
    Start-Sleep -Milliseconds $IntervalMs
    continue
  }

  # 第一轮：把历史全部记为已见，避免重启时把旧消息当成新指令（-Replay 可关闭）
  if (-not $initialized) {
    foreach ($n in $toasts) { $seen[[uint32]$n.Id] = $true }
    $initialized = $true
    Emit @{ type = 'baseline'; count = @($toasts).Count; replay = [bool]$Replay }
    if (-not $Replay) { Start-Sleep -Milliseconds $IntervalMs; continue }
  }

  foreach ($n in $toasts) {
    $id = [uint32]$n.Id
    if ($seen.ContainsKey($id)) { continue }
    $app = ''
    try { $app = [string]$n.AppInfo.DisplayInfo.DisplayName } catch { }
    $aumid = ''
    try { $aumid = [string]$n.AppInfo.AppUserModelId } catch { }
    if ($app -ne $AppName -and $aumid -notlike "*$AppName*") { $seen[$id] = $true; continue }

    $texts = @()
    try {
      foreach ($b in $n.Notification.Visual.Bindings) {
        foreach ($t in $b.GetTextElements()) { $texts += [string]$t.Text }
      }
    } catch { }

    $sender = ''
    $body = ''
    if ($texts.Count -ge 1) { $sender = $texts[0] }
    if ($texts.Count -ge 2) { $body = $texts[1] }
    if ($texts.Count -eq 1) { $body = $texts[0]; $sender = '' }

    $seen[$id] = $true
    Emit @{
      type = 'message'
      id = $id
      app = $app
      aumid = $aumid
      time = $n.CreationTime.ToString('o')
      sender = $sender
      body = $body
      texts = $texts
    }
  }
  Start-Sleep -Milliseconds $IntervalMs
}
Emit @{ type = 'bye'; seconds = [int]((Get-Date) - $started).TotalSeconds }
