param(
    [switch]$Background,
    [switch]$Stop,
    [ValidateRange(1, 65535)]
    [int]$Port = 18765
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$bridgeDir = Join-Path $repoRoot "bridge"
$serverJs = [System.IO.Path]::GetFullPath((Join-Path $bridgeDir "server.mjs"))
$pidMetaPath = Join-Path $bridgeDir ".bridge.pid.json"
$tokenPath = Join-Path $bridgeDir ".bridge-token"
$healthUrl = "http://127.0.0.1:$Port/v1/health"
$expectedService = "obsidian-writing-copilot-bridge"

function Split-WindowsArgs {
    param([string]$CmdLine)
    if (-not $CmdLine) { return @() }
    $tokens = New-Object System.Collections.Generic.List[string]
    $current = New-Object System.Text.StringBuilder
    $inQuotes = $false
    $hasToken = $false

    for ($i = 0; $i -lt $CmdLine.Length; $i++) {
        $ch = $CmdLine[$i]
        if ($ch -eq '"') {
            $inQuotes = -not $inQuotes
            $hasToken = $true
        } elseif ([char]::IsWhiteSpace($ch) -and -not $inQuotes) {
            if ($hasToken) {
                $tokens.Add($current.ToString())
                $null = $current.Clear()
                $hasToken = $false
            }
        } else {
            $null = $current.Append($ch)
            $hasToken = $true
        }
    }
    if ($hasToken) {
        $tokens.Add($current.ToString())
    }
    return $tokens.ToArray()
}

function Test-OwnedBridgeProcess {
    param(
        [int]$ProcessId,
        [string]$ExpectedStartTime = ""
    )
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
    if (-not $cim) { return $false }
    if ($cim.Name -ne "node.exe") { return $false }

    if ($ExpectedStartTime -and $cim.CreationDate) {
        try {
            $procStart = if ($cim.CreationDate -is [DateTime]) {
                $cim.CreationDate.ToUniversalTime()
            } else {
                [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$cim.CreationDate).ToUniversalTime()
            }
            $metaTime = [DateTime]::Parse($ExpectedStartTime).ToUniversalTime()
            if ([Math]::Abs(($procStart - $metaTime).TotalSeconds) -gt 30) {
                return $false
            }
        } catch {
            return $false
        }
    }

    $argv = Split-WindowsArgs -CmdLine $cim.CommandLine
    if ($argv.Count -lt 2) { return $false }

    for ($i = 1; $i -lt $argv.Count; $i++) {
        $arg = $argv[$i]
        if ($arg.StartsWith("-")) { continue }
        try {
            $candidates = @([System.IO.Path]::GetFullPath($arg))
            if (-not [System.IO.Path]::IsPathRooted($arg)) {
                $candidates += [System.IO.Path]::GetFullPath((Join-Path $bridgeDir $arg))
            }
            foreach ($cand in $candidates) {
                if ($cand.Equals($serverJs, [System.StringComparison]::OrdinalIgnoreCase)) {
                    return $true
                }
            }
            return $false
        } catch {
            return $false
        }
    }
    return $false
}

function Get-ListeningPidsOnPort {
    param([int]$TargetPort)
    $pids = @()
    $conns = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        if ($c.OwningProcess -and ($pids -notcontains [int]$c.OwningProcess)) {
            $pids += [int]$c.OwningProcess
        }
    }
    return $pids
}

function Invoke-AuthenticatedGracefulShutdown {
    param([int]$TargetPort)
    if (-not (Test-Path -LiteralPath $tokenPath)) { return $false }
    $serverMjsUri = [System.Uri]::new($serverJs).AbsoluteUri
    $jsCode = @'
const [serverUri, tokenPath, port] = process.argv.slice(1);
(async () => {
  const fs = await import("node:fs");
  const crypto = await import("node:crypto");
  const { computeHmacHex } = await import(serverUri);
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  const cNonce = crypto.randomBytes(16).toString("hex");
  const base = `http://127.0.0.1:${port}`;
  const chRes = await fetch(`${base}/v1/challenge?clientNonce=${cNonce}`, {
    redirect: "error",
    signal: AbortSignal.timeout(3000)
  });
  if (!chRes.ok) process.exit(2);
  const ch = await chRes.json();
  if (!ch.ok || !ch.serverNonce || !ch.serverProof) process.exit(3);
  const expSrv = computeHmacHex(token, `srv:${cNonce}:${ch.serverNonce}`);
  if (ch.serverProof.toLowerCase() !== expSrv.toLowerCase()) process.exit(4);
  const body = "{}";
  const bodyHash = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  const sig = computeHmacHex(token, `cli:${ch.serverNonce}:POST:/v1/shutdown:${bodyHash}`);
  const shutRes = await fetch(`${base}/v1/shutdown`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OWC-Challenge": ch.serverNonce, "X-OWC-Signature": sig },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(5000)
  });
  process.exit(shutRes.ok ? 0 : 5);
})().catch(() => process.exit(1));
'@
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & node -e $jsCode $serverMjsUri $tokenPath "$TargetPort" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Stop-VerifiedBridgeTree {
    param([int]$TargetPid)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & taskkill /PID $TargetPid /T /F 2>&1 | Out-Null
    } catch {
        # Ignore NativeCommandError if process already exited
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if ($proc) {
        Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
    }
}

if ($Stop) {
    $stopped = $false
    $listeningPids = Get-ListeningPidsOnPort -TargetPort $Port

    foreach ($lpid in $listeningPids) {
        if (-not (Test-OwnedBridgeProcess -ProcessId $lpid)) {
            Write-Error "Port $Port is occupied by PID $lpid, which is NOT this writing-copilot bridge ($serverJs). Refusing to stop."
            exit 1
        }
        $graceful = Invoke-AuthenticatedGracefulShutdown -TargetPort $Port
        if ($graceful) {
            $waitDeadline = (Get-Date).AddSeconds(5)
            while ((Get-Date) -lt $waitDeadline) {
                if (-not (Get-Process -Id $lpid -ErrorAction SilentlyContinue)) { break }
                Start-Sleep -Milliseconds 150
            }
        }
        if (Get-Process -Id $lpid -ErrorAction SilentlyContinue) {
            Stop-VerifiedBridgeTree -TargetPid $lpid
        }
        Write-Host "[writing-copilot] Stopped bridge process tree (PID: $lpid, Port: $Port)" -ForegroundColor Yellow
        $stopped = $true
    }

    if (-not $stopped -and (Test-Path -LiteralPath $pidMetaPath)) {
        try {
            $meta = Get-Content -LiteralPath $pidMetaPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($meta.service -eq $expectedService -and [int]$meta.port -eq $Port -and $meta.pid) {
                $mpid = [int]$meta.pid
                if (Test-OwnedBridgeProcess -ProcessId $mpid -ExpectedStartTime $meta.startedAt) {
                    Stop-VerifiedBridgeTree -TargetPid $mpid
                    Write-Host "[writing-copilot] Stopped bridge process tree from pidfile (PID: $mpid, Port: $Port)" -ForegroundColor Yellow
                    $stopped = $true
                }
            }
        } catch {}
    }

    if ($stopped -and (Test-Path -LiteralPath $pidMetaPath)) {
        try {
            $meta = Get-Content -LiteralPath $pidMetaPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ([int]$meta.port -eq $Port) {
                Remove-Item -LiteralPath $pidMetaPath -Force -ErrorAction SilentlyContinue
            }
        } catch {}
    }

    if (-not $stopped) {
        Write-Host "[writing-copilot] No owned bridge process found on port $Port." -ForegroundColor Gray
    }
    exit 0
}

# Refuse if port is already occupied by an unrelated process
$existingPids = Get-ListeningPidsOnPort -TargetPort $Port
if ($existingPids.Count -gt 0) {
    $owned = $false
    foreach ($ep in $existingPids) {
        if (Test-OwnedBridgeProcess -ProcessId $ep) { $owned = $true }
    }
    if (-not $owned) {
        Write-Error "Port $Port is already in use by an unrelated process (PID: $($existingPids -join ', ')). Use -Port to choose another port."
        exit 1
    }
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2 -ErrorAction Stop
        if ($resp.ok -and $resp.service -eq $expectedService) {
            Write-Host "[writing-copilot] Bridge is already running on http://127.0.0.1:$Port (PID: $($existingPids -join ', '))" -ForegroundColor Green
            exit 0
        }
    } catch {}
    Write-Error "Port $Port is bound by a bridge process that failed health verification."
    exit 1
}

$env:PORT = "$Port"

if ($Background) {
    $proc = Start-Process -FilePath "node" -ArgumentList "`"$serverJs`"" -WorkingDirectory $bridgeDir -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(10)
    $healthy = $false

    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            Write-Error "Bridge process exited prematurely with code $($proc.ExitCode)."
            exit 1
        }
        $listeningPids = Get-ListeningPidsOnPort -TargetPort $Port
        $ownedListener = ($listeningPids -contains $proc.Id)
        if (-not $ownedListener) {
            foreach ($lpid in $listeningPids) {
                if (Test-OwnedBridgeProcess -ProcessId $lpid) {
                    $ownedListener = $true
                    break
                }
            }
        }
        if ($ownedListener) {
            try {
                $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2 -ErrorAction Stop
                if ($resp.ok -and $resp.service -eq $expectedService) {
                    $healthy = $true
                    break
                }
            } catch {}
        }
        Start-Sleep -Milliseconds 300
    }

    if (-not $healthy) {
        if (-not $proc.HasExited) {
            Stop-VerifiedBridgeTree -TargetPid $proc.Id
        }
        Write-Error "Bridge (PID: $($proc.Id)) failed to bind and become healthy on http://127.0.0.1:$Port within 10 seconds."
        exit 1
    }

    Write-Host "[writing-copilot] Bridge started in background (PID: $($proc.Id), Port: $Port)" -ForegroundColor Green
    exit 0
} else {
    Write-Host "[writing-copilot] Starting bridge in foreground on http://127.0.0.1:$Port ..." -ForegroundColor Cyan
    & node $serverJs
    exit $LASTEXITCODE
}
