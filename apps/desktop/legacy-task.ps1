# Embedded by the desktop client. No paths, command lines or credentials leave
# this process. 0 = absent/disabled/restored, 11 = running, 12 = idle.
# 13 = check/stop failed, 14 = nonstandard task, 15 = conflict, 16 = restore failed.
$ErrorActionPreference = 'Stop'
$operation = $env:CHATARCHIVE_HANDOFF
$name = 'AI Archive Local Sync'
$rollback = 0

function Test-ArchiveUser([string]$Account) {
  if ($Account -match '^S-1-') { return $Account -eq $userSid }
  return ([Security.Principal.NTAccount]$Account).Translate([Security.Principal.SecurityIdentifier]).Value -eq $userSid
}

function Get-ArchiveConfigOverride([EnvironmentVariableTarget]$Scope) {
  return [Environment]::GetEnvironmentVariable('AI_ARCHIVE_SYNC_CONFIG', $Scope)
}

function Get-ArchiveUpgradeLines([string]$Runner) {
  $folder = [IO.Path]::GetDirectoryName($Runner)
  for ($dir = $folder; $dir; $dir = [IO.Path]::GetDirectoryName($dir)) {
    $item = Get-Item -LiteralPath $dir -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
  }
  foreach ($file in $Runner, (Join-Path $folder 'sync-local-windows-background.ps1')) {
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    if ($file -eq $Runner -and $item.Length -gt 8192) { return }
  }
  [IO.File]::ReadAllLines($Runner, [Text.UTF8Encoding]::new($false, $true))
}

function Test-ArchiveUpgradeRunner([string]$Runner, [string]$DefaultConfig) {
  # update-codex-history-windows.ps1 wrote a four-line launcher. Read it as
  # data only, and reject custom commands, config paths and extra statements.
  $base = [IO.Path]::Combine($env:LOCALAPPDATA, 'AIArchive\LocalSync')
  if ($Runner -notmatch ('^' + [regex]::Escape($base) + '\\V2\.3\.3-[0-9]{8}-[0-9]{6}-[a-f0-9]{8}\\company-sync-background\.ps1\z')) { return $false }
  $lines = @(Get-ArchiveUpgradeLines $Runner)
  $setting = '$env:AI_ARCHIVE_SYNC_CONFIG = ''{0}''' -f $DefaultConfig.Replace("'", "''")
  return ($lines.Count -eq 4 -and
    [string]::Equals($lines[0], $setting, [StringComparison]::OrdinalIgnoreCase) -and
    $lines[1] -cmatch '^\$env:PATH = ''[A-Za-z]:\\(?:[^''";\x00-\x1f\u2018-\u201b]|'''')+;'' \+ \$env:PATH\z' -and
    [string]::Equals($lines[2], '& (Join-Path $PSScriptRoot ''sync-local-windows-background.ps1'')') -and
    [string]::Equals($lines[3], 'exit $LASTEXITCODE'))
}

function Get-ArchiveRunner($Definition, [string]$DefaultConfig) {
  if ($Definition.Actions.Count -ne 1 -or $Definition.Triggers.Count -ne 1) { return $null }
  $trigger = $Definition.Triggers.Item(1)
  $action = $Definition.Actions.Item(1)
  if ($action.Type -ne 0 -or $action.Path -ne 'powershell.exe' -or $action.WorkingDirectory -or
      $Definition.Principal.LogonType -ne 3 -or $Definition.Principal.RunLevel -ne 0 -or
      $trigger.Type -ne 9 -or !$trigger.Enabled -or
      !(Test-ArchiveUser $Definition.Principal.UserId) -or !(Test-ArchiveUser $trigger.UserId) -or
      $action.Arguments -notmatch '^-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "([a-z]:\\[^"%\r\n]+\\(?:sync-local-windows|company-sync)-background\.ps1)"(?: -ConfigPath "([^"\r\n]+)")?\z') {
    return $null
  }
  $runner = $Matches[1]
  if ($runner.EndsWith('\company-sync-background.ps1', [StringComparison]::OrdinalIgnoreCase)) {
    if ($Matches.ContainsKey(2) -or !(Test-ArchiveUpgradeRunner $runner $DefaultConfig)) { return $null }
  } elseif ($Matches.ContainsKey(2)) {
    if (![string]::Equals($Matches[2], $DefaultConfig, [StringComparison]::OrdinalIgnoreCase)) { return $null }
  } else {
    # Before V2.5.8 the launcher inherited the config. A scheduled task may
    # inherit different settings from this desktop process.
    foreach ($scope in 'Process','User','Machine') {
      $override = Get-ArchiveConfigOverride $scope
      if ($null -ne $override -and ![string]::Equals($override, $DefaultConfig, [StringComparison]::OrdinalIgnoreCase)) {
        return $null
      }
    }
  }
  return $runner
}

function Get-ArchiveWorkers {
  # Include portable and source launches. The MCP bridge is a different command.
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -match '(?:^|[\\/"\s])(?:[\w-]+-sync\.cjs|(?:local|openclaw)-sync[\\/]dist[\\/]index\.cjs|ChatArchive[\\/]runtime[\\/]worker\.cjs)"?\s+"?run"?(?:\s|$)'
  }
}

function Get-ArchiveInstance([switch]$WaitForStart) {
  # Both apps may launch at logon. The task can be queued or running while
  # its PowerShell host is still starting Node. Never stop it in that gap.
  for ($attempt = 0; ; $attempt++) {
    $instances = $task.GetInstances(0)
    $workers = @(Get-ArchiveWorkers)
    if (!$WaitForStart -or $attempt -ge 20 -or $workers.Count -or
        $instances.Count -gt 1 -or $task.State -notin 2,4) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($instances.Count -eq 0 -and !$workers.Count -and $task.State -in 1,3) { return 12 }
  if ($instances.Count -ne 1 -or $workers.Count -ne 1 -or $task.State -ne 4) { return 15 }
  $engineId = $instances.Item(1).EnginePID
  $engine = Get-CimInstance Win32_Process -Filter "ProcessId=$engineId"
  $child = $workers[0]
  if ($engine.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
      $engine.ExecutablePath -ne (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -or
      $engine.CommandLine -notin @(('"powershell.exe" ' + $action.Arguments), ('powershell.exe ' + $action.Arguments), ('"' + $engine.ExecutablePath + '" ' + $action.Arguments)) -or
      $child.ParentProcessId -ne $engineId -or !$child.ExecutablePath -or
      $child.CommandLine -notmatch ('^(?:"' + [regex]::Escape($child.ExecutablePath) + '"|"?node(?:\.exe)?"?)\s+"?' + [regex]::Escape($agent) + '"?\s+"?run"?(?:\s|$)')) { return 15 }
  $extra = Get-CimInstance Win32_Process -Filter "ParentProcessId=$engineId" | Where-Object {
    $_.ProcessId -ne $child.ProcessId -and $_.Name -ne 'conhost.exe'
  }
  if ($extra) { return 15 }
  return 11
}

function Restore-ArchiveTask([int]$Previous) {
  $task.Enabled = $true
  if ($Previous -eq 11 -and $task.GetInstances(0).Count -eq 0 -and !(Get-ArchiveWorkers)) {
    [void]$task.Run($null)
  }
  for ($i = 0; $i -lt 20; $i++) {
    if ($task.Enabled -and (Get-ArchiveInstance) -eq $Previous) { return }
    Start-Sleep -Milliseconds 250
  }
  throw 'Task did not return to its previous state'
}

try {
  if ($operation -notin 'probe','stop','restore-running','restore-idle') { exit 13 }
  $restoring = $operation -like 'restore-*'
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $root = $scheduler.GetFolder('\')
  $tasks = @($root.GetTasks(1) | Where-Object { $_.Name -like '*Archive Local Sync' })
  if ($tasks | Where-Object { $_.Name -cne $name -and $_.Enabled }) { exit 15 }
  $task = $tasks | Where-Object { $_.Name -ceq $name }
  if (!$task -or (!$task.Enabled -and !$restoring)) {
    if ($restoring) { exit 16 }
    if ((Get-ArchiveWorkers) -or ($task -and $task.GetInstances(0).Count)) { exit 15 }
    exit 0
  }

  # Only the stock, non-elevated, current-user logon task using the default
  # legacy config is eligible. Never invoke an arbitrary custom task on rollback.
  $definition = $task.Definition
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $config = Join-Path $env:USERPROFILE '.config\ai-archive\openclaw-sync.json'
  $runner = Get-ArchiveRunner $definition $config
  if (!$runner) { exit 14 }
  $action = $definition.Actions.Item(1)
  $agent = Join-Path (Split-Path -Parent $runner) 'openclaw-sync.cjs'
  foreach ($path in @($runner, $agent, $config)) {
    $file = Get-Item -LiteralPath $path -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 14 }
  }

  $state = Get-ArchiveInstance -WaitForStart:(!$restoring)
  if ($state -notin 11,12) { exit 15 }
  if ($operation -eq 'probe') { exit $state }
  if ($restoring) {
    if ($operation -eq 'restore-running') { Restore-ArchiveTask 11 } else { Restore-ArchiveTask 12 }
    exit 0
  }
  # Disable before stopping so a restart trigger cannot race the final snapshot.
  # Keep the registration for rollback. Never terminate processes by name or PID.
  $rollback = $state
  $task.Enabled = $false
  if ($state -eq 11) { $task.Stop(0) }
  for ($i = 0; $i -lt 20; $i++) {
    if (!$task.Enabled -and (Get-ArchiveInstance) -eq 12) { exit $state }
    Start-Sleep -Milliseconds 250
  }
  throw 'Legacy sync did not stop'
} catch {
  if ($restoring) { exit 16 }
  if ($rollback) { try { Restore-ArchiveTask $rollback } catch { exit 16 } }
  exit 13
}
