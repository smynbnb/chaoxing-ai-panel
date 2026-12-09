# 启动 DSH 作业桥本地服务（双击运行，关掉窗口即停止）
$ErrorActionPreference = 'Stop'

$node = $null
$cmd = Get-Command node -ErrorAction SilentlyContinue
if ($cmd) { $node = $cmd.Source }
if (-not $node -and (Test-Path 'D:\Program Files\nodejs\node.exe')) { $node = 'D:\Program Files\nodejs\node.exe' }
if (-not $node) {
  Write-Host '没找到 node，请先安装 Node.js 或修改本脚本里的路径。' -ForegroundColor Red
  Read-Host '按回车退出'
  exit 1
}

$port = 8788
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($busy) {
  Write-Host "端口 $port 已被占用，可能服务已经在跑了。" -ForegroundColor Yellow
  Write-Host "直接访问 http://127.0.0.1:$port/health 确认。"
  Read-Host '按回车退出'
  exit 0
}

Write-Host "Node: $node"
Write-Host "服务地址: http://127.0.0.1:$port"
Write-Host '关闭这个窗口即停止服务。'
Write-Host ''
& $node "$PSScriptRoot\server.js" $port
