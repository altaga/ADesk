param(
  [Parameter(Mandatory = $true)]
  [string]$PairCode,

  [string]$NodeName = "adesk-local-node",

  [string]$RelayUrl = "https://adesk-relay.your-subdomain.workers.dev"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$emuDir = Join-Path $repoRoot "apps\node-emu"
$envPath = Join-Path $emuDir ".env"

$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$localToken = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""

$envLines = @(
  "ADESK_NODE_NAME=$NodeName",
  "ADESK_LOCAL_TOKEN=$localToken",
  "ADESK_RELAY_URL=$($RelayUrl.TrimEnd('/'))",
  "ADESK_PAIR_CODE=$($PairCode.Trim().ToUpper())",
  "ADESK_CREDS_FILE=/data/node.json"
)
Set-Content -Path $envPath -Value $envLines -Encoding UTF8

Push-Location $emuDir
try {
  docker compose down -v --remove-orphans 2>$null | Out-Null
  docker compose up -d --build
  if ($LASTEXITCODE -ne 0) {
    throw "docker compose up failed with exit code $LASTEXITCODE"
  }
  Start-Sleep -Seconds 3
  docker compose logs --tail 20 adesk-node-emu
} finally {
  Pop-Location
}
