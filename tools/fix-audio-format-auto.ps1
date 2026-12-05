param([ValidateSet('16', '24')][string]$Bits = '16')
$ErrorActionPreference = 'Stop'
$base = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render'

# WAVEFORMATEXTENSIBLE blobs. Only wValidBitsPerSample / nAvgBytesPerSec / blockAlign differ.
if ($Bits -eq '16') {
    $hex = '4100000001000000FEFF020080BB000000EE02000400100016001000030000000100000000001000800000AA00389B71'
} else {
    $hex = '4100000001000000FEFF020080BB000000DC05000800200016001800030000000100000000001000800000AA00389B71'
}
$bytes = 0..($hex.Length / 2 - 1) | ForEach-Object { [Convert]::ToByte($hex.Substring($_ * 2, 2), 16) }

# NOTE: no Chinese literals here on purpose. Windows PowerShell 5.1 reads UTF-8
# without BOM as ANSI, so Chinese string literals get garbled and fail to match.
$target = $null
$targetName = $null
Get-ChildItem $base | ForEach-Object {
    $props = Join-Path $_.PSPath 'Properties'
    $v = Get-ItemProperty -LiteralPath $props -ErrorAction SilentlyContinue
    if ($null -eq $v) { return }
    $friendly = [string]$v.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
    $desc = [string]$v.'{a45c254e-df1c-4efd-8020-67d146a850e0},2'
    $state = (Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue).DeviceState
    if ($friendly -like 'Realtek*' -and $state -eq 1 -and
        $desc -notlike '*Digital*' -and $desc -notlike '*S/PDIF*' -and
        $desc -notlike '*Headphone*' -and $desc -notlike '*AUX*') {
        $script:target = $_.PSChildName
        $script:targetName = "$friendly / $desc"
    }
}

if (-not $target) {
    Write-Error 'No active Realtek speaker endpoint found'
    exit 1
}

$key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\$target\Properties"
$name = '{f19f064d-082c-4e27-bc73-6882a1bb8e4c},0'
Set-ItemProperty -LiteralPath $key -Name $name -Value ([byte[]]$bytes) -Type Binary -ErrorAction Stop

$after = (Get-ItemProperty -LiteralPath $key).$name
$afterHex = ($after | ForEach-Object { $_.ToString('X2') }) -join ''
Write-Host ("APPLIED {0}bit/48kHz to: {1}" -f $Bits, $targetName)
Write-Host "GUID: $target"
Write-Host "Value: $afterHex"
