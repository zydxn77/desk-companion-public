# 系统音量 / 亮度小工具（给大脑的 exec 工具用）
#   -Get              输出 {volume, muted, brightness}
#   -SetVolume 0-100  设置系统主音量（IAudioEndpointVolume，真正的主音量）
#   -SetMute          静音切换
#   -SetBrightness 0-100 设置亮度（桌面显示器通常 unsupported）
param(
  [switch]$Get,
  [int]$SetVolume = -1,
  [switch]$SetMute,
  [int]$SetBrightness = -1
)

$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'DeskAudio.cs')

$changed = $false
if ($SetVolume -ge 0) {
  # 夹到 0-100：exec 那边已用 argPattern 挡越界，这里是第二道（直接跑脚本时也守住）
  if ($SetVolume -gt 100) { $SetVolume = 100 }
  [DeskAudio]::SetMasterVolume([float]($SetVolume / 100.0)) | Out-Null
  $changed = $true
}
if ($SetMute) {
  $muted = [DeskAudio]::GetMasterMute()
  [DeskAudio]::SetMasterMute(-not $muted) | Out-Null
  $changed = $true
}
if ($SetBrightness -ge 0) {
  try {
    $m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1
    if (-not $m) { throw 'no monitor brightness interface' }
    Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = 1; Brightness = [byte]$SetBrightness } | Out-Null
    $changed = $true
  } catch {
    '{"ok":false,"error":"brightness unsupported"}'
    exit 0
  }
}

if ($Get -or $changed) {
  $vol = [int][math]::Round([DeskAudio]::GetMasterVolume() * 100)
  $muted = [bool][DeskAudio]::GetMasterMute()
  $bright = $null
  try {
    $b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1
    if ($b) { $bright = [int]$b.CurrentBrightness }
  } catch { $bright = 'unsupported' }

  [pscustomobject]@{ ok = $true; volume = $vol; muted = $muted; brightness = $bright } | ConvertTo-Json -Compress
}
