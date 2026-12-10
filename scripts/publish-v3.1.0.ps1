$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$git = 'C:\Users\46904\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe'
$tokenFile = 'C:\Users\46904\.workbuddy\github-token.txt'
if (-not (Test-Path $git)) { throw "Git not found: $git" }
if (-not (Test-Path $tokenFile)) { throw "Token file not found: $tokenFile" }

$token = (Get-Content $tokenFile -Raw).Trim()
$credFile = Join-Path $env:USERPROFILE '.git-credentials'
Set-Content -Path $credFile -Value "https://willowgslf-lgtm:$token@github.com" -NoNewline -Encoding ascii
& $git config --global credential.helper store

Write-Host '===== TalkGhost v3.1.0 publish ====='
Write-Host '1/4 staging'
& $git add -A

Write-Host '2/4 commit'
& $git diff --cached --quiet
if ($LASTEXITCODE -ne 0) {
  & $git commit -m 'v3.1.0: FB feed, unified compose, complete comments, badges, diag logs, splash animation'
} else {
  Write-Host 'Nothing to commit.'
}

Write-Host '3/4 push main'
& $git push origin main
if ($LASTEXITCODE -ne 0) { throw 'push main failed' }

Write-Host '4/4 tag and push'
& $git tag -f v3.1.0
& $git push -f origin v3.1.0
if ($LASTEXITCODE -ne 0) { throw 'push tag failed' }

Write-Host '===== DONE: cloud build starts on tag push ====='
