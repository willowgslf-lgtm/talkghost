# 一键出包（Windows / PowerShell）
#
# 作用：检查环境 → 同步 web 层 → cap copy → gradlew assembleDebug → 打印 APK 路径
# 用法：powershell -ExecutionPolicy Bypass -File scripts/build-apk.ps1
#      可选开关：-Release（需要 android/keystore.properties 已配置）

param(
  [switch]$Release,
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

function Fail($msg) {
  Write-Host ""
  Write-Host "[X] $msg" -ForegroundColor Red
  exit 1
}

Write-Host "== 1/5 检查环境 ==" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "未找到 node，请安装 Node.js 20/22 LTS" }

$javaHome = $env:JAVA_HOME
if (-not $javaHome -or -not (Test-Path (Join-Path $javaHome 'bin\java.exe'))) {
  Fail "未设置 JAVA_HOME（需要 JDK 21）。在『系统环境变量』里指到 JDK 根目录。"
}
$javaVer = & (Join-Path $javaHome 'bin\java.exe') -version 2>&1 | Select-Object -First 1
Write-Host "  JAVA_HOME = $javaHome"
Write-Host "  $javaVer"
if ("$javaVer" -notmatch '"(2[1-9]|[3-9][0-9])') {
  Write-Host "  [!] 提示：build.gradle 使用 VERSION_21，JDK 低于 21 可能编译失败" -ForegroundColor Yellow
}

$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (-not $sdk -or -not (Test-Path $sdk)) {
  Fail "未设置 ANDROID_HOME / ANDROID_SDK_ROOT（需要 Android SDK）。最快方式是装 Android Studio 后在 SDK Manager 勾选 API 36。"
}
Write-Host "  ANDROID_HOME = $sdk"
if (-not (Test-Path (Join-Path $sdk 'platforms'))) {
  Fail "SDK 里没有 platforms/ 目录：请在 SDK Manager 安装 Android 16 (API 36)"
}
$platforms = (Get-ChildItem (Join-Path $sdk 'platforms') -Directory | Select-Object -ExpandProperty Name) -join ', '
Write-Host "  platforms = $platforms"

Write-Host ""
Write-Host "== 2/5 安装依赖（首次会比较慢）==" -ForegroundColor Cyan
if (-not $SkipInstall) {
  if (-not (Test-Path (Join-Path $root 'node_modules'))) {
    npm install
    if ($LASTEXITCODE -ne 0) { Fail "npm install 失败" }
  } else {
    Write-Host "  node_modules 已存在，跳过"
  }
}

Write-Host ""
Write-Host "== 3/5 同步 web 层到 web/ ==" -ForegroundColor Cyan
node scripts/sync-web.mjs
if ($LASTEXITCODE -ne 0) { Fail "sync-web 失败" }

Write-Host ""
Write-Host "== 4/5 cap copy android ==" -ForegroundColor Cyan
npx cap copy android
if ($LASTEXITCODE -ne 0) { Fail "cap copy 失败（检查 capacitor.config.ts 的 webDir 是否为 web）" }

Write-Host ""
Write-Host "== 5/5 Gradle 构建 ==" -ForegroundColor Cyan
Set-Location (Join-Path $root 'android')
if ($Release) {
  if (-not (Test-Path 'keystore.properties')) {
    Fail "release 构建需要 android/keystore.properties（详见 docs/build-apk.md §4）"
  }
  .\gradlew.bat assembleRelease
  $task = 'assembleRelease'
  $apk = 'app\build\outputs\apk\release\app-release.apk'
} else {
  .\gradlew.bat assembleDebug
  $task = 'assembleDebug'
  $apk = 'app\build\outputs\apk\debug\app-debug.apk'
}
if ($LASTEXITCODE -ne 0) { Fail "$task 失败，先看上面的 Gradle 报错" }

Set-Location $root
if (Test-Path (Join-Path 'android' $apk)) {
  $full = Join-Path $root ('android\' + $apk)
  $size = [math]::Round((Get-Item $full).Length / 1MB, 2)
  Write-Host ""
  Write-Host "[OK] 构建成功：$full（$size MB）" -ForegroundColor Green
  if (-not $Release) {
    Write-Host "     安装： adb install -r `"$full`""
  }
  Write-Host "     发布： 把该文件复制为 update/app.apk，并把 update/version.json 的 versionCode 递增（见 docs/build-apk.md §5）"
} else {
  Fail "构建结束但未找到产物：$apk"
}
