#Requires -Version 5.1
<#
.SYNOPSIS
  墨家族一键清理 npm 依赖并按 lockfile 精确重装（npm 多项目制，非 monorepo）。

.DESCRIPTION
  家族形态：G:\15_mofamily 下每个产品是独立 npm 项目（mokernel/mohub/momemo/mokb/molens/mochannel/mofamily-mcp），
  产品间经 file: 本地依赖互引（@mofamily/kernel、@mofamily/mokb）。

  删除范围（精确白名单，绝不触碰源码/配置）：
    - 各产品 node_modules（递归扫描，嵌套去重）
    - 各产品 *.tsbuildinfo（TS 增量编译账本，默认清理）
    - [-Deep] 额外清理构建产物（各产品 dist / out；mokernel dist 重装后自动重建）

  重装策略（v2，2026-12-04 修正）：
    - npm ci 失败（lock 与 package.json 不同步，如 mokb 新增 @vicons 后）→ 自动降级 npm install
    - 单个项目失败【不中断】后续项目——继续装完，失败的自动重试一轮
    - 结束时汇总失败清单；mokernel 无论何时失败都会重点提示（兄弟项目依赖其 dist）

.PARAMETER ScanOnly
  只列出将被删除的清单与重装顺序，不做任何删除/安装（预览用）。

.PARAMETER Deep
  额外清理构建产物（各产品 dist / out）。mokernel 的 dist 会在重装后自动重建。

.PARAMETER Mirror
  Electron 二进制走 npmmirror 镜像（国内网络慢时的提速开关，只影响本次下载）。

.PARAMETER Yes
  跳过确认提示（谨慎使用）。

.EXAMPLE
  .\reinstall-deps.ps1                # 交互：清 node_modules + TS 账本 + 按序重装 + 重建 kernel dist
  .\reinstall-deps.ps1 -ScanOnly      # 只预览清单
  .\reinstall-deps.ps1 -Deep          # 额外清各产品 dist / out
  .\reinstall-deps.ps1 -Deep -Mirror  # 全量深度清理 + Electron 走镜像
#>
param(
  [switch]$ScanOnly,
  [switch]$Deep,
  [switch]$Mirror,
  [switch]$Yes
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

# 家族产品清单（重装顺序即依赖拓扑：内核最先——其余项目 file: 依赖它的 dist）
$projects = @("mokernel", "mohub", "momemo", "mokb", "molens", "mochannel", "mofamily-mcp")

# ---------- 防呆 1：必须在墨家族根（放错位置直接拒绝，防误删） ----------
if (-not (Test-Path -LiteralPath (Join-Path $root "docs\README.md")) -or
    -not (Test-Path -LiteralPath (Join-Path $root "mokernel\package.json"))) {
  Write-Host "[X] root missing docs\README.md or mokernel\package.json -- put this script in G:\15_mofamily !" -ForegroundColor Red
  exit 1
}
Write-Host "family root  : $root"
Write-Host "projects     : $($projects -join ' -> ') (kernel first, others depend on its dist via file:)"

# ---------- 收集 node_modules（嵌套去重：先入选者覆盖其子树，避免数万内部路径拖慢扫描） ----------
$targetsRaw = New-Object System.Collections.Generic.List[string]
$scan = Get-ChildItem -LiteralPath $root -Recurse -Directory -Filter "node_modules" -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch "\\.git\\" }
foreach ($d in ($scan | Sort-Object { $_.FullName.Length })) {
  $p = $d.FullName
  $insideExisting = $false
  foreach ($t in $targetsRaw) {
    if ($p.StartsWith($t + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { $insideExisting = $true; break }
  }
  if (-not $insideExisting) { $targetsRaw.Add($p) }
}

# ---------- TS 增量编译账本（默认清理；dist 被清后残留账本会让 tsc 误判"无需输出"） ----------
$buildInfos = Get-ChildItem -LiteralPath $root -Recurse -File -Filter "*.tsbuildinfo" -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch "\\(node_modules|release|build|out|dist)\\" }
foreach ($f in $buildInfos) { $targetsRaw.Add($f.FullName) }

# ---------- [-Deep] 构建产物（mokernel dist 会自动重建；其余产品的 dist/out 重建由各自 build 负责） ----------
if ($Deep) {
  foreach ($filter in @("dist", "out")) {
    $dirs = Get-ChildItem -LiteralPath $root -Recurse -Directory -Filter $filter -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -notmatch "\\node_modules\\" -and $_.FullName -notmatch "\\.git\\" }
    foreach ($d in $dirs) { $targetsRaw.Add($d.FullName) }
  }
}

# ---------- 去重（双保险） ----------
$targets = New-Object System.Collections.Generic.List[string]
foreach ($u in ($targetsRaw | Sort-Object -Unique)) { $targets.Add($u) }

# ---------- 防呆 2：所有目标必须在家族根内 ----------
foreach ($t in $targets) {
  if (-not $t.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
    Write-Host "[X] path outside family root, refusing: $t" -ForegroundColor Red
    exit 1
  }
}

# ---------- 清单 ----------
Write-Host ""
if ($targets.Count -eq 0) {
  Write-Host "nothing to delete (no node_modules found). install only." -ForegroundColor Yellow
} else {
  Write-Host ("will DELETE ({0} item(s)):" -f $targets.Count) -ForegroundColor Yellow
  foreach ($t in $targets) { Write-Host "  DEL  $t" }
  Write-Host ""
  Write-Host "NEVER touched: package.json / package-lock.json / src / .git / docs" -ForegroundColor Green
}

if ($ScanOnly) {
  Write-Host ""
  Write-Host "[ScanOnly] preview only -- nothing deleted, nothing installed." -ForegroundColor Cyan
  exit 0
}

# ---------- 确认 ----------
if (-not $Yes) {
  Write-Host ""
  $confirm = Read-Host "delete above and reinstall all projects via npm? (Y/N)"
  if ($confirm -notin @("Y", "y")) {
    Write-Host "cancelled. nothing changed."
    exit 0
  }
}

# ---------- 可选：Electron 二进制镜像（国内网络提速） ----------
if ($Mirror) {
  $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
  Write-Host "ELECTRON_MIRROR = $env:ELECTRON_MIRROR (this run only)" -ForegroundColor Cyan
}

# ---------- 删除（Node.js fs.rmSync 加速：比 PowerShell Remove-Item 快数倍） ----------
$fail = 0
foreach ($t in $targets) {
  try {
    # fs.rmSync 递归删除，Node.js 内置无需额外依赖
    node -e "require('fs').rmSync(process.argv[1],{recursive:true,force:true})" $t 2>$null
    if (Test-Path -LiteralPath $t) {
      # Node.js 失败时回退到 Remove-Item（可能是非 node_modules 的小目录或权限问题）
      Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction Stop
    }
    Write-Host "[OK] removed  $t" -ForegroundColor Green
  } catch {
    $fail++
    Write-Host "[FAIL] $t" -ForegroundColor Red
    Write-Host "       $($_.Exception.Message)" -ForegroundColor DarkRed
  }
}
if ($fail -gt 0) {
  Write-Host ""
  Write-Host "[X] $fail path(s) failed to delete -- usually locked by VSCode / terminal / electron process." -ForegroundColor Red
  Write-Host "    Close apps using these projects (esp. running electron apps), then re-run this script." -ForegroundColor Red
  exit 1
}

# ---------- 单项目安装（v2：ci 失败自动降级 install；输出透传不进返回流） ----------
function Install-Project([string]$proj) {
  $dir = Join-Path $root $proj
  Push-Location -LiteralPath $dir
  try {
    if (Test-Path -LiteralPath (Join-Path $dir "package-lock.json")) {
      Write-Host "  npm ci ..." -ForegroundColor DarkGray
      & npm ci | Out-Host
      if ($LASTEXITCODE -ne 0) {
        Write-Host "  [!] npm ci 失败（exit $LASTEXITCODE）——lock 与 package.json 可能不同步（如新增依赖未更新 lock）→ 自动降级 npm install" -ForegroundColor Yellow
        & npm install | Out-Host
        if ($LASTEXITCODE -ne 0) { return $false }
      }
    } else {
      Write-Host "  (no package-lock.json -- using npm install)" -ForegroundColor DarkYellow
      & npm install | Out-Host
      if ($LASTEXITCODE -ne 0) { return $false }
    }
    return $true
  } finally {
    Pop-Location
  }
}

# ---------- 检查 npm ----------
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npm) {
  Write-Host "[X] npm not found in PATH. install Node.js first." -ForegroundColor Red
  exit 1
}

# ---------- 重装（依赖拓扑序；失败不中断——记入清单自动重试一轮） ----------
$pending = @($projects | Where-Object { Test-Path -LiteralPath (Join-Path $root "$_\package.json") })
$kernelBuilt = $false
$failedList = @()
$maxRounds = 2
$round = 0

while ($pending.Count -gt 0 -and $round -lt $maxRounds) {
  $round++
  if ($round -gt 1) {
    Write-Host ""
    Write-Host "=== 重试第 $round 轮（上轮失败：$($pending -join ', ')）===" -ForegroundColor Yellow
  }
  $stillFailed = @()
  foreach ($proj in $pending) {
    Write-Host ""
    Write-Host "=== [$proj] install (round $round) ===" -ForegroundColor Cyan
    $ok = Install-Project $proj
    if (-not $ok) {
      Write-Host "[FAIL] $proj install failed -- 继续装下一个（结束时自动重试）" -ForegroundColor Red
      $stillFailed += $proj
      continue
    }
    Write-Host "[OK] $proj" -ForegroundColor Green

    # mokernel：装完立即构建 dist（兄弟项目 file: 依赖的就是它）
    if ($proj -eq "mokernel" -and -not $kernelBuilt) {
      Write-Host "=== [mokernel] build dist (siblings depend on it) ===" -ForegroundColor Cyan
      Push-Location -LiteralPath (Join-Path $root "mokernel")
      & npm run build | Out-Host
      $buildExit = $LASTEXITCODE
      Pop-Location
      if ($buildExit -eq 0) { $kernelBuilt = $true }
      else { Write-Host "[!] mokernel build 失败（exit $buildExit）——不阻塞其他项目安装，结束后重点检查" -ForegroundColor Yellow }
    }
  }
  $pending = $stillFailed
}

# ---------- 汇总 ----------
Write-Host ""
if ($pending.Count -gt 0) {
  Write-Host "[X] 重装失败（重试 $maxRounds 轮后仍失败）：$($pending -join ', ')" -ForegroundColor Red
  if ($pending -contains "mokernel" -or -not $kernelBuilt) {
    Write-Host "    mokernel 未就绪——兄弟项目 typecheck/dev 会找不到 @mofamily/kernel，请单独修复：" -ForegroundColor Red
    Write-Host "    cd G:\15_mofamily\mokernel && npm install && npm run build" -ForegroundColor Red
  }
  Write-Host "    常见原因：网络超时（可加 -Mirror 重跑）/ Electron 下载失败 / 进程占用。修复单个项目可：cd <项目> && npm install" -ForegroundColor Yellow
  exit 1
}

Write-Host "=== DONE ===" -ForegroundColor Green
Write-Host "deps reinstalled, kernel-first per file: dependency order; mokernel dist rebuilt = $kernelBuilt."
if ($Deep) { Write-Host "build outputs (dist/out) were cleared -- run 'npm run build' in each app before 'npm start'." -ForegroundColor Yellow }
Write-Host "next: cd mokb && npm run dev  (or any family app)"
