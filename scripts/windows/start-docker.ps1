[CmdletBinding()]
param(
  [switch]$Build,
  [switch]$Down
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root

if ($Down) {
  Write-Host "Stopping VR Control Center Docker container..." -ForegroundColor Yellow
  docker compose down
  return
}

# 1. Detect currently active physical Wi-Fi or Ethernet IPv4 address (Office, Home, Mobile Hotspot)
Write-Host "Detecting active network IP on host..." -ForegroundColor Cyan
$candidateIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
    $_.IPAddress -notlike "127.*" -and
    $_.IPAddress -notlike "169.254.*" -and
    $_.InterfaceAlias -notmatch "vEthernet|WSL|Hyper-V|VirtualBox|VMware|Docker|Tailscale|ZeroTier|Loopback"
} | Sort-Object { if ($_.InterfaceAlias -match "Wi-Fi|Wireless|WLAN") { 0 } else { 1 } }

$activeIp = $candidateIps | Select-Object -First 1 -ExpandProperty IPAddress

if (-not $activeIp) {
    Write-Host "No active physical network adapter detected. Falling back to 127.0.0.1." -ForegroundColor Yellow
    $activeIp = "127.0.0.1"
} else {
    $adapterName = ($candidateIps | Select-Object -First 1).InterfaceAlias
    Write-Host "Connected via: $adapterName (Current IP: $activeIp)" -ForegroundColor Green
}

# 2. Check and regenerate TLS certificates if the current IP is not in the SAN list
$certPath = Join-Path $root 'storage\certs\gateway.crt'
$keyPath = Join-Path $root 'storage\certs\gateway.key'
$needTlsRefresh = $true

if ((Test-Path $certPath) -and (Test-Path $keyPath)) {
    try {
        $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certPath)
        $sanList = ($cert.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.17" }).Format($false)
        if ($sanList -match [regex]::Escape($activeIp)) {
            $needTlsRefresh = $false
        }
    } catch {
        $needTlsRefresh = $true
    }
}

if ($needTlsRefresh) {
    Write-Host "Network changed! Regenerating local TLS certificate for $activeIp..." -ForegroundColor Cyan
    node (Join-Path $root 'scripts\development\setup-tls.mjs')
}

# 3. Export dynamic environment for Docker
$env:PUBLIC_GATEWAY_URL = "https://$($activeIp):5000"

Write-Host "Starting Docker container with dynamic Player URL: https://$($activeIp):5000/player/" -ForegroundColor Green
if ($Build) {
    docker compose up -d --build
} else {
    docker compose up -d
}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  VR Control Center is running in Docker!" -ForegroundColor Green
Write-Host "  Current Network IP: $activeIp" -ForegroundColor Green
Write-Host "  Admin Dashboard:    https://localhost:5000/admin" -ForegroundColor White
Write-Host "  Headset Player:     https://$($activeIp):5000/player/" -ForegroundColor White
Write-Host "==========================================================" -ForegroundColor Cyan
