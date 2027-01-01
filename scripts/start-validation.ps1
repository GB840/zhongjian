# 一键启动真人验证环境
# 用法：powershell -ExecutionPolicy Bypass -File scripts\start-validation.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$port = 8787
$existing = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "端口 $port 已被占用，服务可能已在运行。" -ForegroundColor Yellow
} else {
  Write-Host '启动差旅改期演练服务...' -ForegroundColor Cyan
  Start-Process -FilePath 'node' -ArgumentList 'server/app.js' -WorkingDirectory $root -WindowStyle Minimized
  Start-Sleep -Seconds 2
}

Write-Host ''
Write-Host '服务地址：http://localhost:' + $port -ForegroundColor Green
Write-Host ''
Write-Host '被试入口链接（会自动清空该被试的授权，让他从零开始）：' -ForegroundColor Cyan
Write-Host '  S1  http://localhost:' + $port + '/start?t=li'
Write-Host '  S2  http://localhost:' + $port + '/start?t=wang'
Write-Host '  S3  http://localhost:' + $port + '/start?t=zhang'
Write-Host '  S4  http://localhost:' + $port + '/start?t=chen'
Write-Host '  S5  http://localhost:' + $port + '/start?t=liu'
Write-Host ''
Write-Host '主持人先读：docs\真人验证\00-主持人手册.md'
Write-Host '被试先读：docs\真人验证\01-被试须知与同意.md'
Write-Host ''
Write-Host '填完记录表后统计：'
Write-Host '  node scripts\tally-validation.js --csv docs\真人验证\记录表-2027-01.csv'
Write-Host ''
Start-Process 'http://localhost:' + $port
