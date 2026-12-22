# E1 模型下载助手：从 hf-mirror.com 镜像下载 bge-small-zh-v1.5 ONNX（q8 量化）到家族共享模型目录。
# 用法：powershell -File scripts/download-embedding-model.ps1
# 模型加载方：scripts/probe-embedding.ts（env.localModelPath = modelsDir()/embed）

$ErrorActionPreference = 'Stop'
$base = 'https://hf-mirror.com/onnx-community/bge-small-zh-v1.5-ONNX/resolve/main'
$dest = Join-Path $env:APPDATA 'MoFamily\models\embed\onnx-community\bge-small-zh-v1.5-ONNX'
$files = @(
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_quantized.onnx',
  'onnx/model_quantized.onnx_data'
)

foreach ($f in $files) {
  $target = Join-Path $dest $f
  New-Item (Split-Path $target) -ItemType Directory -Force | Out-Null
  if ((Test-Path $target) -and ((Get-Item $target).Length -gt 0)) {
    Write-Output "已存在，跳过: $f"
    continue
  }
  $ok = $false
  for ($i = 1; $i -le 5; $i++) {
    curl.exe -sL --fail -A 'Mozilla/5.0' -o "$target.tmp" "$base/$f"
    if ($LASTEXITCODE -eq 0) {
      Move-Item "$target.tmp" $target -Force
      $ok = $true
      Write-Output "OK: $f"
      break
    }
    Write-Output "retry ${i}: $f (exit $LASTEXITCODE)"
    Start-Sleep -Seconds (3 * $i)
  }
  if (-not $ok) { throw "下载失败: $f" }
}

Get-ChildItem $dest -Recurse -File | Select-Object FullName, Length
