param(
  [string]$TaskName = "AI Archive Local Sync",
  [string]$RunnerPath = "",
  [string]$AgentPath = ""
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($RunnerPath)) {
  $RunnerPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "sync-local-windows-background.ps1"
}
$RunnerPath = (Resolve-Path -LiteralPath $RunnerPath).Path
if (-not $AgentPath) {
  $AgentPath = Join-Path (Split-Path -Parent $RunnerPath) "openclaw-sync.cjs"
  if (-not (Test-Path -LiteralPath $AgentPath)) { $AgentPath = Join-Path $PSScriptRoot "..\apps\openclaw-sync\dist\index.cjs" }
}
$AgentPath = (Resolve-Path -LiteralPath $AgentPath).Path

$configPath = if ([string]::IsNullOrWhiteSpace($env:AI_ARCHIVE_SYNC_CONFIG)) {
  Join-Path $env:USERPROFILE ".config\ai-archive\openclaw-sync.json"
} else {
  $env:AI_ARCHIVE_SYNC_CONFIG
}

if (-not (Test-Path -LiteralPath $configPath)) {
  throw "Pairing config is missing: $configPath. Run sync-local-windows.bat once before installing the background task."
}

$configPath = (Resolve-Path -LiteralPath $configPath).Path
$runnerArguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$RunnerPath`""
if ((Split-Path -Leaf $RunnerPath) -eq "sync-local-windows-background.ps1") {
  $runnerArguments += " -ConfigPath `"$configPath`""
}
$action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument $runnerArguments
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$settings = New-ScheduledTaskSettingsSet `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited

try {
  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description "Zhiyan Guicang local conversation sync after user logon." `
    -Force | Out-Null

  # Re-registering updates the next action but leaves the previous instance alive.
  # IgnoreNew would silently keep that old binary when the user chooses install again.
  if ((Get-ScheduledTask -TaskPath "\" -TaskName $TaskName).State -eq "Running") {
    Stop-ScheduledTask -TaskPath "\" -TaskName $TaskName
    $stopDeadline = [DateTime]::UtcNow.AddSeconds(15)
    while ((Get-ScheduledTask -TaskPath "\" -TaskName $TaskName).State -eq "Running") {
      if ([DateTime]::UtcNow -ge $stopDeadline) { throw "The previous sync task did not stop." }
      Start-Sleep -Milliseconds 200
    }
  }
  $startedAt = Get-Date
  Start-ScheduledTask -TaskPath "\" -TaskName $TaskName
  $workerArgument = '(?i)(?:^|\s)"?' + [regex]::Escape($AgentPath) + '"?\s+"?run"?(?:\s|$)'
  $startDeadline = $startedAt.AddSeconds(20)
  do {
    $worker = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
      $_.CreationDate -ge $startedAt -and $_.CommandLine -match $workerArgument
    } | Select-Object -First 1
    if ($worker -and (Get-ScheduledTask -TaskPath "\" -TaskName $TaskName).State -eq "Running") { break }
    if ((Get-Date) -ge $startDeadline) { throw "Windows did not start the expected sync agent: $AgentPath" }
    Start-Sleep -Milliseconds 250
  } while ($true)
} catch {
  if ($_.Exception -is [UnauthorizedAccessException] -or
      $_.Exception.HResult -eq -2147024891 -or
      $_.FullyQualifiedErrorId -match "80070005" -or
      $_.Exception.Message -match "Access is denied|拒绝访问") {
    Write-Host "后台任务安装或启动被 Windows 拒绝（0x80070005）。" -ForegroundColor Yellow
    Write-Host "请由管理员检查同名任务的权限及公司策略，再安装登录后自动同步。"
    Write-Host "如需手动前台同步，请执行：.\sync-local-windows.bat run"
    Write-Host "前台模式需要保持终端打开，关闭窗口后同步停止。"
  }
  throw
}

$logDir = Join-Path $env:LOCALAPPDATA "AIArchive\Sync\Logs"
Write-Host "Installed and started scheduled task: $TaskName"
Write-Host "Logs: $logDir"
