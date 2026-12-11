# Runs the runtime harness: bundle -> node_modules junction -> node.
# Usage: pwsh test/run.ps1
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$test = $PSScriptRoot

# 1. Bundle the extension, keeping @earendil-works/* external.
npx -y esbuild (Join-Path $repo "extensions/you-should-know.ts") `
    --bundle --platform=node --format=esm `
    --external:@earendil-works/* --external:node:* `
    --outfile="$(Join-Path $test 'ext.mjs')"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2. Junction test/node_modules at the newest pi install's node_modules.
$nodeModules = Join-Path $test "node_modules"
if (-not (Test-Path $nodeModules)) {
    $piNm = Get-ChildItem "$env:USERPROFILE\.pi\agent\install\releases" -Directory |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName "node_modules" } |
        Where-Object { Test-Path $_ } |
        Select-Object -First 1
    if (-not $piNm) { Write-Error "no pi install node_modules found"; exit 1 }
    New-Item -ItemType Junction -Path $nodeModules -Target $piNm | Out-Null
}

# 3. Throwaway agent dir for the extension's persistent store. Clean it every
# run: seen/known entries persist between runs and would silently suppress the
# scripted notes (markSeen keeps a topic dropped for 30 days).
$agent = Join-Path $test "agent"
if (Test-Path $agent) { Remove-Item -Recurse -Force $agent }
New-Item -ItemType Directory -Force $agent | Out-Null

node (Join-Path $test "ysk-harness.mjs")
exit $LASTEXITCODE
