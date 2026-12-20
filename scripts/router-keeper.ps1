# 保持可选路由 router.cjs 常驻：端口没人监听就拉起；路由崩了 5 秒后重新拉起，并记录崩溃原因。
# 用法（PowerShell，隐藏窗口）：
#   powershell -ExecutionPolicy Bypass -NoProfile -WindowStyle Hidden -File scripts\router-keeper.ps1 -Config C:\path\team.config.json
param(
  [string]$Config = $env:AGENT_TEAM_CONFIG,
  [int]$Port = 3090,
  [string]$LogDir = (Join-Path $env:USERPROFILE '.agent-team')
)
$ErrorActionPreference = 'Continue'
$router = Join-Path (Split-Path -Parent $PSScriptRoot) 'router.cjs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$log = Join-Path $LogDir 'router-keeper.log'
$errLog = Join-Path $LogDir 'router-keeper.err.log'
$errTmp = Join-Path $LogDir 'router-keeper.stderr.tmp'
if ($Config) { $env:AGENT_TEAM_CONFIG = $Config }
$mutex = New-Object System.Threading.Mutex($false, "Global\AgentTeamRouterKeeper$Port")
if (-not $mutex.WaitOne(0)) { exit 0 }   # 已有一个 keeper 在跑
while ($true) {
  $listening = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if (-not $listening) {
    Add-Content -Path $log -Value ("{0} start router" -f (Get-Date -Format s)) -Encoding UTF8
    $p = Start-Process -FilePath 'node' -ArgumentList "`"$router`"" -WindowStyle Hidden -PassThru -RedirectStandardError $errTmp
    $p.WaitForExit()
    # 把子进程 stderr 的最后 50 行（崩溃原因）追加到错误日志
    if (Test-Path $errTmp) {
      $tail = Get-Content -Path $errTmp -Tail 50 -Encoding UTF8 -ErrorAction SilentlyContinue
      if ($tail) {
        $head = ("---- {0} exit={1} ----" -f (Get-Date -Format s), $p.ExitCode)
        Add-Content -Path $errLog -Value $head, $tail -Encoding UTF8
      }
      Remove-Item $errTmp -Force -ErrorAction SilentlyContinue
    }
    Add-Content -Path $log -Value ("{0} router exited code={1}" -f (Get-Date -Format s), $p.ExitCode) -Encoding UTF8
  }
  Start-Sleep -Seconds 5
}
