# Embedded by the desktop client. No paths, command lines or credentials leave
# this process. 0 = absent/disabled/restored, 11 = running, 12 = idle, 13 = unsafe.
$ErrorActionPreference = 'Stop'
$operation = $env:CHATARCHIVE_HANDOFF
$name = 'AI Archive Local Sync'
$rollback = 0

function Test-ArchiveUser([string]$Account) {
  if ($Account -match '^S-1-') { return $Account -eq $userSid }
  return ([Security.Principal.NTAccount]$Account).Translate([Security.Principal.SecurityIdentifier]).Value -eq $userSid
}

function Get-ArchiveWorkers {
  # Include portable and source launches. The MCP bridge is a different command.
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -match '(?:^|[\\/"\s])(?:[\w-]+-sync\.cjs|local-sync[\\/]dist[\\/]index\.cjs|ChatArchive[\\/]runtime[\\/]worker\.cjs)"?\s+"?run"?(?:\s|$)'
  }
}

function Get-ArchiveInstance {
  $instances = $task.GetInstances(0)
  $workers = @(Get-ArchiveWorkers)
  if ($instances.Count -eq 0 -and !$workers.Count -and $task.State -in 1,3) { return 12 }
  if ($instances.Count -ne 1 -or $workers.Count -ne 1 -or $task.State -ne 4) { return 13 }
  $engineId = $instances.Item(1).EnginePID
  $engine = Get-CimInstance Win32_Process -Filter "ProcessId=$engineId"
  $child = $workers[0]
  if ($engine.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
      $engine.ExecutablePath -ne (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -or
      $engine.CommandLine -notin @(('"powershell.exe" ' + $action.Arguments), ('powershell.exe ' + $action.Arguments), ('"' + $engine.ExecutablePath + '" ' + $action.Arguments)) -or
      $child.ParentProcessId -ne $engineId -or !$child.ExecutablePath -or
      $child.CommandLine -notmatch ('^(?:"' + [regex]::Escape($child.ExecutablePath) + '"|"?node(?:\.exe)?"?)\s+"?' + [regex]::Escape($agent) + '"?\s+"?run"?(?:\s|$)')) { return 13 }
  $extra = Get-CimInstance Win32_Process -Filter "ParentProcessId=$engineId" | Where-Object {
    $_.ProcessId -ne $child.ProcessId -and $_.Name -ne 'conhost.exe'
  }
  if ($extra) { return 13 }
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
  if ($tasks | Where-Object { $_.Name -ne $name -and $_.Enabled }) { exit 13 }
  $task = $tasks | Where-Object { $_.Name -ceq $name }
  if (!$task -or (!$task.Enabled -and !$restoring)) {
    if ($restoring -or (Get-ArchiveWorkers) -or ($task -and $task.GetInstances(0).Count)) { exit 13 }
    exit 0
  }

  # Only the stock, non-elevated, current-user logon task using the default
  # legacy config is eligible. Never invoke an arbitrary custom task on rollback.
  $definition = $task.Definition
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $trigger = $definition.Triggers.Item(1)
  $action = $definition.Actions.Item(1)
  $config = Join-Path $env:USERPROFILE '.config\ai-archive\openclaw-sync.json'
  if ($definition.Actions.Count -ne 1 -or $action.Type -ne 0 -or $action.Path -ne 'powershell.exe' -or
      $action.WorkingDirectory -or $definition.Principal.LogonType -ne 3 -or $definition.Principal.RunLevel -ne 0 -or
      $definition.Triggers.Count -ne 1 -or $trigger.Type -ne 9 -or !$trigger.Enabled -or
      !(Test-ArchiveUser $definition.Principal.UserId) -or !(Test-ArchiveUser $trigger.UserId) -or
      $action.Arguments -notmatch '^-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "([a-z]:\\[^"%]+\\sync-local-windows-background\.ps1)" -ConfigPath "([^"]+)"$' -or
      $Matches[2] -ne $config) { exit 13 }
  $runner = $Matches[1]
  $agent = Join-Path (Split-Path -Parent $runner) 'openclaw-sync.cjs'
  foreach ($path in @($runner, $agent, $config)) {
    $file = Get-Item -LiteralPath $path -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 13 }
  }

  $state = Get-ArchiveInstance
  if ($state -eq 13 -or $operation -eq 'probe') { exit $state }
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
  if ($rollback) { try { Restore-ArchiveTask $rollback } catch {} }
  exit 13
}
