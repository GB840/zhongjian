# Rotate to a new GitHub token and push without exposing it in chat or command line history.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\set-github-token.ps1
# Optional: -Ephemeral (set process-level only, do not persist to User env var)
param([switch]$Ephemeral)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$tok = [Environment]::GetEnvironmentVariable('GITHUB_TOKEN', 'User')
if (-not $tok -and $env:GITHUB_TOKEN) { $tok = $env:GITHUB_TOKEN }
if (-not $tok) {
  $secure = Read-Host 'Paste new GitHub token (input hidden)' -AsSecureString
  if ($secure -is [System.Security.SecureString]) {
    $tok = (New-Object System.Net.NetworkCredential('', $secure)).Password
  }
}
if (-not $tok) { throw 'No token provided.' }
if ($tok -notmatch '^(ghp_|github_pat_)') {
  throw 'Unexpected token format (expected ghp_ or github_pat_).'
}

# Verify against api.github.com BEFORE persisting anything.
$headers = @{
  Authorization = "Bearer $tok"
  Accept        = 'application/vnd.github+json'
  'User-Agent'  = 'zhongjian-token-check'
}
try {
  $user = Invoke-RestMethod -Uri 'https://api.github.com/user' -Headers $headers -TimeoutSec 20
} catch {
  throw "Token verification failed: $($_.Exception.Message)"
}
Write-Host "Verified GitHub account: $($user.login)" -ForegroundColor Green

if ($Ephemeral) {
  $env:GITHUB_TOKEN = $tok
  Write-Host 'GITHUB_TOKEN set for this process only (not persisted).' -ForegroundColor Cyan
} else {
  [Environment]::SetEnvironmentVariable('GITHUB_TOKEN', $tok, 'User')
  $env:GITHUB_TOKEN = $tok
  Write-Host 'GITHUB_TOKEN saved to User environment variables.' -ForegroundColor Cyan
}
$tok = $null

node scripts/api-push.cjs
if ($LASTEXITCODE -ne 0) { throw "Push failed with exit code $LASTEXITCODE" }
Write-Host 'Done. To clear the persisted token later:' -ForegroundColor Green
Write-Host "  [Environment]::SetEnvironmentVariable('GITHUB_TOKEN', `$null, 'User')"
