param(
    [Parameter(Mandatory = $true)]
    [string]$VaultPath,
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"

$obsidianDir = Join-Path $VaultPath ".obsidian"
if (-not (Test-Path -LiteralPath $obsidianDir)) {
    throw "未在 '$VaultPath' 找到 .obsidian 目录，请确认输入的是有效的 Obsidian Vault 根目录。"
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$pluginSrcDir = Join-Path $repoRoot "plugin"
$bridgeDir = Join-Path $repoRoot "bridge"

if (-not $SkipBuild) {
    Write-Host "[writing-copilot] 正在构建 Obsidian 插件..." -ForegroundColor Cyan
    Push-Location -LiteralPath $pluginSrcDir
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if (-not (Test-Path -LiteralPath (Join-Path $pluginSrcDir "node_modules"))) {
            & npm install 2>&1 | Out-Host
            if ($LASTEXITCODE -ne 0) { throw "npm install 失败" }
        }
        & npm run build 2>&1 | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "npm run build 失败" }
    } finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }
}

$artifactFiles = @("manifest.json", "main.js", "styles.css")
$allManagedFiles = @("manifest.json", "main.js", "styles.css", "data.json")
$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("owc-stage-" + [System.Guid]::NewGuid().ToString("N"))
$backupDir = Join-Path ([System.IO.Path]::GetTempPath()) ("owc-bak-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

$targetDir = Join-Path $obsidianDir "plugins\obsidian-writing-copilot"
$targetDirExisted = Test-Path -LiteralPath $targetDir
$retainBackup = $false

try {
    # 1. Stage built plugin artifacts
    foreach ($f in $artifactFiles) {
        $src = Join-Path $pluginSrcDir $f
        if (-not (Test-Path -LiteralPath $src)) {
            throw "缺少构建产物：$src"
        }
        $dst = Join-Path $stageDir $f
        Copy-Item -LiteralPath $src -Destination $dst -Force
        if ((Get-Item -LiteralPath $dst).Length -le 0) {
            throw "构建产物为空：$dst"
        }
    }

    # 2. Load or create bridge/.bridge-token safely via process.argv
    $serverMjsUri = [System.Uri]::new((Join-Path $bridgeDir "server.mjs")).AbsoluteUri
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $rawTokenOut = & node -e "import(process.argv[1]).then(m => console.log(m.loadOrCreateBridgeToken()))" $serverMjsUri
        $nodeExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $bridgeToken = ($rawTokenOut | Out-String).Trim()
    if ($nodeExit -ne 0 -or -not $bridgeToken) {
        throw "生成或读取 bridge/.bridge-token 失败"
    }

    # 3. Parse existing data.json strictly BEFORE touching target directory
    $existingDataPath = Join-Path $targetDir "data.json"
    $settingsObj = [ordered]@{}
    if (Test-Path -LiteralPath $existingDataPath) {
        $rawData = [System.IO.File]::ReadAllText($existingDataPath, [System.Text.Encoding]::UTF8)
        if ($rawData.Trim()) {
            try {
                $parsed = $rawData | ConvertFrom-Json
                if ($null -eq $parsed -or $parsed -is [System.Array] -or $parsed -is [string] -or $parsed -is [ValueType]) {
                    throw "data.json 根节点不是 JSON 对象"
                }
                foreach ($prop in $parsed.PSObject.Properties) {
                    $settingsObj[$prop.Name] = $prop.Value
                }
            } catch {
                throw "无法解析现有配置 $existingDataPath ：$($_.Exception.Message)。已中止安装以保护原有配置。"
            }
        }
    }
    $settingsObj["bridgeToken"] = $bridgeToken

    $stagedDataPath = Join-Path $stageDir "data.json"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($stagedDataPath, ($settingsObj | ConvertTo-Json -Depth 10), $utf8NoBom)
    if ((Get-Item -LiteralPath $stagedDataPath).Length -le 0) {
        throw "生成暂存 data.json 失败"
    }

    # 4. Back up exact original bytes before modifying target
    $existedBefore = @{}
    foreach ($f in $allManagedFiles) {
        $destFile = Join-Path $targetDir $f
        if (Test-Path -LiteralPath $destFile) {
            $existedBefore[$f] = $true
            [System.IO.File]::Copy($destFile, (Join-Path $backupDir $f), $true)
        } else {
            $existedBefore[$f] = $false
        }
    }

    if (-not $targetDirExisted) {
        New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    }

    # 5. Commit with independent per-file rollback (never discard backup on failed restore)
    $attempted = @()
    try {
        foreach ($f in $allManagedFiles) {
            $attempted += $f
            [System.IO.File]::Copy((Join-Path $stageDir $f), (Join-Path $targetDir $f), $true)
        }
    } catch {
        $commitErr = $_.Exception.Message
        $rollbackErrors = @()
        foreach ($f in $attempted) {
            $destFile = Join-Path $targetDir $f
            $bakFile = Join-Path $backupDir $f
            try {
                if ($existedBefore[$f] -and (Test-Path -LiteralPath $bakFile)) {
                    [System.IO.File]::Copy($bakFile, $destFile, $true)
                } elseif (-not $existedBefore[$f] -and (Test-Path -LiteralPath $destFile)) {
                    Remove-Item -LiteralPath $destFile -Force -ErrorAction Stop
                }
            } catch {
                $rollbackErrors += "$f : $($_.Exception.Message)"
            }
        }
        if (-not $targetDirExisted -and (Test-Path -LiteralPath $targetDir)) {
            $remaining = Get-ChildItem -LiteralPath $targetDir -Force -ErrorAction SilentlyContinue
            if (-not $remaining) {
                Remove-Item -LiteralPath $targetDir -Force -ErrorAction SilentlyContinue
            }
        }
        if ($rollbackErrors.Count -gt 0) {
            $retainBackup = $true
            throw "安装失败（$commitErr），且部分文件回滚失败（$($rollbackErrors -join '; ')）。原始备份已保留于：$backupDir"
        }
        throw
    }
} finally {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    if (-not $retainBackup) {
        Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "`n[安装成功] 插件与本地认证令牌已同步至：$targetDir" -ForegroundColor Green
Write-Host "请在 Obsidian 中按以下 3 步启用（若已启用按 Ctrl+R 重载即可）：" -ForegroundColor Cyan
Write-Host "1. 打开 Obsidian 设置 -> 第三方插件，确认已关闭安全/限制模式（Turn on community plugins）"
Write-Host "2. 刷新已安装插件列表并开启 'Multi-Agent Writing Copilot'"
Write-Host "3. 确保本地网关已启动：powershell -ExecutionPolicy Bypass -File `"$repoRoot\scripts\start-bridge.ps1`" -Background"
