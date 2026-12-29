param(
  [switch]$SkipInitialScan,
  [string]$ConfigPath = ""
)

$ErrorActionPreference = "Stop"

function Get-DefaultValue([string]$Name, [string]$Fallback) {
  $value = [Environment]::GetEnvironmentVariable($Name, "Process")
  if ([string]::IsNullOrWhiteSpace($value)) {
    return $Fallback
  }
  return $value
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$portableAgent = Join-Path $scriptDir "local-sync.cjs"
$repoAgent = Join-Path (Split-Path -Parent $scriptDir) "apps\local-sync\dist\index.cjs"

if (Test-Path -LiteralPath $portableAgent) {
  $agent = $portableAgent
} elseif (Test-Path -LiteralPath $repoAgent) {
  $agent = $repoAgent
} else {
  throw "Sync agent was not found. Build the agent first or keep local-sync.cjs next to this script."
}

$localAppData = Get-DefaultValue "LOCALAPPDATA" (Join-Path $env:USERPROFILE "AppData\Local")
$logDir = Join-Path $localAppData "ChatArchive\Sync\Logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logPath = Join-Path $logDir ("sync-{0}.log" -f (Get-Date -Format "yyyyMMdd"))

function Write-SyncLog([string]$Message) {
  Add-Content -LiteralPath $logPath -Encoding UTF8 -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message)
}

try {
  if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Get-DefaultValue "CHATARCHIVE_SYNC_CONFIG" (Join-Path $env:USERPROFILE ".config\chatarchive\local-sync.json")
  }
  $env:CHATARCHIVE_SYNC_CONFIG = $ConfigPath
  if (-not (Test-Path -LiteralPath $configPath)) {
    Write-SyncLog "Pairing config is missing: $configPath. Run sync-local-windows.bat once to pair this device before installing the background task."
    exit 2
  }

  $node = (Get-Command node -ErrorAction SilentlyContinue)
  if (-not $node) {
    Write-SyncLog "Node.js was not found in PATH. Install Node.js 22 or newer."
    exit 3
  }

  $env:NODE_OPTIONS = "--max-old-space-size=4096 $($env:NODE_OPTIONS)".Trim()
  $grokBuildRoot = Get-DefaultValue "CHATARCHIVE_GROK_BUILD_ROOT" (Get-DefaultValue "GROK_HOME" (Join-Path $env:USERPROFILE ".grok"))
  if (Test-Path -LiteralPath $grokBuildRoot -PathType Container) { $env:CHATARCHIVE_GROK_BUILD_ROOT = $grokBuildRoot }
  $recentDays = Get-DefaultValue "CHATARCHIVE_SAFE_RECENT_DAYS" "14"
  $maxFiles = Get-DefaultValue "CHATARCHIVE_SAFE_MAX_FILES" "60"
  $maxFileMb = Get-DefaultValue "CHATARCHIVE_SAFE_MAX_FILE_MB" "50"
  $maxMessages = Get-DefaultValue "CHATARCHIVE_SAFE_MAX_MESSAGES" "12000"
  $delayMs = Get-DefaultValue "CHATARCHIVE_SYNC_DELAY_MS" "750"

  $arguments = @(
    $agent,
    "run",
    "--recent-days", $recentDays,
    "--max-files", $maxFiles,
    "--max-file-mb", $maxFileMb,
    "--max-messages", $maxMessages,
    "--delay-ms", $delayMs
  )
  if ($SkipInitialScan -or (Get-DefaultValue "CHATARCHIVE_BACKGROUND_SKIP_INITIAL_SCAN" "") -match "^(1|true|yes)$") {
    $arguments += "--skip-initial-scan"
  }

  $canUpdate = $agent -eq $portableAgent
  $nextAgent = "$agent.next"
  $previousAgent = "$agent.previous"
  $readyMarker = "$agent.ready"
  $failedHash = "$agent.failed"
  if ($canUpdate) { $env:CHATARCHIVE_WINDOWS_UPDATE_SUPERVISOR = "1" }
  do {
    if ($canUpdate -and (Test-Path -LiteralPath $previousAgent) -and (Test-Path -LiteralPath $readyMarker)) {
      Remove-Item -LiteralPath $previousAgent -Force
    }
    if ($canUpdate -and (Test-Path -LiteralPath $readyMarker)) { Remove-Item -LiteralPath $readyMarker -Force }
    $trial = $canUpdate -and (Test-Path -LiteralPath $previousAgent)
    $env:CHATARCHIVE_WINDOWS_UPDATE_TRIAL = if ($trial) { "1" } else { "0" }
    Write-SyncLog "Starting background sync: node $($arguments -join ' ')"
    $previousErrorActionPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & $node.Source @arguments *>> $logPath
      $exitCode = if ($LASTEXITCODE -is [int]) { $LASTEXITCODE } else { 1 }
    } finally {
      $ErrorActionPreference = $previousErrorActionPreference
    }
    if ($trial) {
      if (-not (Test-Path -LiteralPath $readyMarker)) {
        (Get-FileHash -LiteralPath $agent -Algorithm SHA256).Hash | Set-Content -LiteralPath $failedHash -Encoding ascii
        [IO.File]::Replace($previousAgent, $agent, [NullString]::Value)
        Write-SyncLog "Windows sync update failed before startup completed (exit $exitCode). Restored the previous version."
        continue
      }
      Remove-Item -LiteralPath $previousAgent -Force
      Remove-Item -LiteralPath $readyMarker -Force
    }
    if (-not $canUpdate -or $exitCode -ne 42 -or -not (Test-Path -LiteralPath $nextAgent)) { break }
    try {
      [IO.File]::Replace($nextAgent, $agent, $previousAgent)
      Write-SyncLog "Installed verified Windows sync update; checking startup."
    } catch {
      if (Test-Path -LiteralPath $nextAgent) {
        (Get-FileHash -LiteralPath $nextAgent -Algorithm SHA256).Hash | Set-Content -LiteralPath $failedHash -Encoding ascii
      }
      Write-SyncLog "Could not switch to the Windows sync update: $($_.Exception.Message)"
    }
  } while ($true)
  Write-SyncLog "Background sync exited with code $exitCode"
  exit $exitCode
} catch {
  Write-SyncLog "Background sync failed: $($_.Exception.Message)"
  exit 1
}
