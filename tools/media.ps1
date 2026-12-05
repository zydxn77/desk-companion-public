# 媒体桥 —— SMTC（读播放状态/控制）+ Core Audio（每个应用的音量）
#
# 输出一律 JSON Lines（一行一个对象）：
#   -Once            打印一次 {ts, sessions:[...]} 就退
#   -Watch           每 N ms 打一份（中枢当轮询用）
#   -Command status  同上
#   -Command playPause|next|prev -App <关键词>
#   -Command setVolume -App <关键词> -Percent <0-100>
#
# 为什么用 PowerShell 子进程：SMTC 是 WinRT、per-app 音量是 Core Audio COM，
# Node 侧没有成熟的绑定；架构 §4 已经裁决走 PS/C# 桥。

param(
  [switch]$Watch,
  [switch]$Once,
  [int]$IntervalMs = 1500,
  [string]$Command = 'status',
  [string]$App = '',
  [int]$Percent = -1,
  [long]$PositionMs = -1
)

$ErrorActionPreference = 'Stop'

# —— Core Audio（C# 互操作，放 DeskAudio.cs，别塞 here-string）——
if (-not ('DeskAudio' -as [type])) {
  Add-Type -Path (Join-Path $PSScriptRoot 'DeskAudio.cs') -ErrorAction Stop
}

# —— WinRT 的 await（PS 5.1 没有 await 语法）——
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($op, $type) {
  $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $task.GetAwaiter().GetResult()
}

$mgrType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]

function Get-SmtcSessions {
  $mgr = Await ($mgrType::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  return @($mgr.GetSessions())
}

# 把 AUMID / 进程名归一化，用来把 SMTC 会话和音频会话对上
function Get-MatchKey([string]$s) {
  if (-not $s) { return '' }
  $k = $s.ToLower() -replace '^microsoft\.', '' -replace '\.exe$', ''
  return $k
}

function Get-MediaSnapshot {
  $audio = @()
  try { $audio = @([DeskAudio]::List()) } catch { $audio = @() }

  $out = @()
  foreach ($s in (Get-SmtcSessions)) {
    $app = [string]$s.SourceAppUserModelId
    $title = ''; $artist = ''; $kind = ''
    try {
      $info = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      $title = [string]$info.Title
      $artist = [string]$info.Artist
      # SMTC 自带 PlaybackType：Music / Video / Image / Unknown
      switch ([string]$info.PlaybackType) {
        'Video' { $kind = 'video' }
        'Music' { $kind = 'music' }
        'Image' { $kind = 'image' }
        default { $kind = '' }
      }
      # 有些播放器把视频报成 Music（PotPlayer 放 mp4 就是这样）；标题扩名能推翻它
      if ($title -match '\.(mp4|mkv|webm|mov|avi|flv|m4v|rmvb|ts)$') { $kind = 'video' }
    } catch { }
    $pb = $s.GetPlaybackInfo()
    $status = [string]$pb.PlaybackStatus
    $pos = 0; $dur = 0
    try {
      $tl = $s.GetTimelineProperties()
      $pos = [int]$tl.Position.TotalMilliseconds
      $dur = [int]$tl.EndTime.TotalMilliseconds
      # 有些播放器（网页/某些游戏）EndTime 是 0、只给 MaxSeekTime；别让进度条因此变死
      if ($dur -le 0) { $dur = [int]$tl.MaxSeekTime.TotalMilliseconds }
      if ($dur -le 0) { $dur = 0 }
      if ($pos -lt 0) { $pos = 0 }
      if ($dur -gt 0 -and $pos -gt $dur) { $pos = $dur }
    } catch { }

    $key = Get-MatchKey $app
    $vol = $null
    foreach ($a in $audio) {
      if (-not $a.Name) { continue }
      $ak = Get-MatchKey $a.Name
      if ($ak -eq $key -or ($key -and $ak.Contains($key)) -or ($ak -and $key.Contains($ak))) {
        $vol = [int][Math]::Round($a.Volume * 100)
        break
      }
    }

    $out += [pscustomobject]@{
      id         = $app
      app        = $app
      title      = $title
      artist     = $artist
      kind       = $kind
      playing    = ($status -eq 'Playing')
      status     = $status
      positionMs = $pos
      durationMs = $dur
      vol        = $vol
    }
  }

  $sysVol = $null
  try { $sysVol = [int][math]::Round([DeskAudio]::GetMasterVolume() * 100) } catch { $sysVol = $null }

  return [pscustomobject]@{
    ts        = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    systemVol = $sysVol
    sessions  = $out
  }
}

function Find-Session([string]$keyword) {
  $list = Get-SmtcSessions
  if (-not $keyword) { return ($list | Select-Object -First 1) }
  foreach ($s in $list) {
    if (Get-MatchKey ([string]$s.SourceAppUserModelId) -like "*$keyword*") { return $s }
  }
  return $null
}

# 控制台输出换成 UTF-8 —— 否则中文标题会按 GBK 出去，Node 端按 UTF-8 解就是乱码
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

function Write-Json($obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  [Console]::Out.WriteLine($json)
}

# —— 命令模式 ——
if ($Command -ne 'status' -and $Command -ne 'watch') {
  switch ($Command) {
    'playPause' {
      $s = Find-Session (Get-MatchKey $App)
      if (-not $s) { Write-Json ([pscustomobject]@{ ok = $false; error = "没有匹配的会话：$App" }); exit 1 }
      $ok = Await ($s.TryTogglePlayPauseAsync()) ([bool])
      Write-Json ([pscustomobject]@{ ok = $ok }); exit 0
    }
    'next' {
      $s = Find-Session (Get-MatchKey $App)
      if (-not $s) { Write-Json ([pscustomobject]@{ ok = $false; error = "没有匹配的会话：$App" }); exit 1 }
      $ok = Await ($s.TrySkipNextAsync()) ([bool])
      Write-Json ([pscustomobject]@{ ok = $ok }); exit 0
    }
    'prev' {
      $s = Find-Session (Get-MatchKey $App)
      if (-not $s) { Write-Json ([pscustomobject]@{ ok = $false; error = "没有匹配的会话：$App" }); exit 1 }
      $ok = Await ($s.TrySkipPreviousAsync()) ([bool])
      Write-Json ([pscustomobject]@{ ok = $ok }); exit 0
    }
    'seek' {
      if ($PositionMs -lt 0) { Write-Json ([pscustomobject]@{ ok = $false; error = '缺 -PositionMs' }); exit 1 }
      $s = Find-Session (Get-MatchKey $App)
      if (-not $s) { Write-Json ([pscustomobject]@{ ok = $false; error = "没有匹配的会话：$App" }); exit 1 }
      # WinRT 的 position 单位是 100ns
      $ok = Await ($s.TryChangePlaybackPositionAsync([long]($PositionMs * 10000))) ([bool])
      Write-Json ([pscustomobject]@{ ok = $ok; positionMs = $PositionMs }); exit 0
    }
    'setSysVolume' {
      try { [DeskAudio]::SetMasterVolume([float]($Percent / 100.0)) | Out-Null }
      catch { Write-Json ([pscustomobject]@{ ok = $false; error = "$_" }); exit 1 }
      Write-Json ([pscustomobject]@{ ok = $true; systemVol = $Percent }); exit 0
    }
    'setVolume' {
      if ($Percent -lt 0) { Write-Json ([pscustomobject]@{ ok = $false; error = '缺 -Percent' }); exit 1 }
      $hit = [DeskAudio]::SetVolume((Get-MatchKey $App), [float]($Percent / 100.0))
      Write-Json ([pscustomobject]@{ ok = $hit })
      if (-not $hit) { exit 1 } else { exit 0 }
    }
    default {
      Write-Json ([pscustomobject]@{ ok = $false; error = "未知命令 $Command" }); exit 1
    }
  }
}

# —— 输出模式 ——
if ($Once -or -not $Watch) {
  Write-Json (Get-MediaSnapshot)
  exit 0
}

while ($true) {
  try { Write-Json (Get-MediaSnapshot) } catch { }
  Start-Sleep -Milliseconds $IntervalMs
}
