# Test only the handoff predicates, never the top-level Task Scheduler operation.
$ErrorActionPreference = 'Stop'
$tokens = $errors = $null
$source = [Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $PSScriptRoot 'legacy-task.ps1'), [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors -join [Environment]::NewLine) }
foreach ($name in 'Test-ArchiveUser','Test-ArchiveUpgradeRunner','Get-ArchiveRunner',
                  'Get-ArchiveWorkers','Get-ArchiveInstance') {
  $functionAst = $source.EndBlock.Statements | Where-Object {
    $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq $name
  }
  if (!$functionAst) { throw "Missing handoff function $name" }
  $functionText = $functionAst.Extent.Text.Replace('[Diagnostics.Process]::GetCurrentProcess().SessionId', '42')
  . ([scriptblock]::Create($functionText))
}

function Assert-Result($Actual, $Expected, [string]$Case) {
  if (![object]::Equals($Actual, $Expected)) {
    throw "$Case expected '$Expected', got '$Actual'"
  }
}

# Mock every source of machine-specific data used by the predicates.
function Get-ArchiveConfigOverride([string]$Scope) { $overrides[$Scope] }
function Get-ArchiveUpgradeLines([string]$Runner) {
  if ($Runner -ne $companyPath) { throw 'Unexpected wrapper read outside the upgrade directory' }
  return $wrapperLines
}
function Get-CimInstance([string]$ClassName, [string]$Filter) {
  if ($ClassName -ne 'Win32_Process') { throw "Unexpected class $ClassName" }
  switch ($Filter) {
    "Name='node.exe'" { return $nodes }
    'ProcessId=101' { return $shell }
    'ParentProcessId=101' { return $children }
    default { throw "Unexpected process lookup: $Filter" }
  }
}

$userSid = 'S-1-5-21-1001-1002-1003-1004'
$config = 'F:\Users\Test Account\.config\ai-archive\openclaw-sync.json'
$runner = 'F:\Portable Tools\sync-local-windows-background.ps1'
$legacy = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '"'
$explicit = $legacy + ' -ConfigPath "' + $config + '"'
$overrides = @{}

function New-ArchiveDefinition([string]$Arguments) {
  # COM action and trigger collections have one-based Item() access.
  [pscustomobject]@{
    Principal = [pscustomobject]@{ UserId = $userSid; LogonType = 3; RunLevel = 0 }
    Triggers = @{ 1 = [pscustomobject]@{ UserId = $userSid; Enabled = $true; Type = 9 } }
    Actions = @{ 1 = [pscustomobject]@{
      Type = 0; Path = 'powershell.exe'; WorkingDirectory = ''; Arguments = $Arguments
    } }
  }
}

$old = New-ArchiveDefinition $legacy
$new = New-ArchiveDefinition $explicit
Assert-Result (Get-ArchiveRunner $old $config) $runner 'V2.4.12 and V2.5.2'
Assert-Result (Get-ArchiveRunner $new $config) $runner 'V2.5.8 through V2.8.9'
foreach ($scope in 'Process','User','Machine') {
  $overrides[$scope] = $config
  Assert-Result (Get-ArchiveRunner $old $config) $runner "$scope default path"
  $overrides[$scope] = 'F:\Other\openclaw-sync.json'
  Assert-Result (Get-ArchiveRunner $old $config) $null "$scope custom path"
  Assert-Result (Get-ArchiveRunner $new $config) $runner 'Explicit default takes precedence'
  $overrides[$scope] = $config
}
$overrides.Clear()

# The V2.3.3 history updater installed this exact wrapper. Keep it as data.
$companyPath = [IO.Path]::Combine($env:LOCALAPPDATA,
  'AIArchive\LocalSync\V2.3.3-20260101-105959-1234abcd\company-sync-background.ps1')
$companyArgs = $legacy.Replace($runner, $companyPath)
$company = New-ArchiveDefinition $companyArgs
$template = @(
  "`$env:AI_ARCHIVE_SYNC_CONFIG = '$config'"
  "`$env:PATH = 'F:\Node JS;' + `$env:PATH"
  "& (Join-Path `$PSScriptRoot 'sync-local-windows-background.ps1')"
  'exit $LASTEXITCODE'
)
$wrapperLines = $template.Clone()
Assert-Result (Get-ArchiveRunner $company $config) $companyPath 'V2.3.3 history updater'
$quotedConfig = $config.Replace('Test Account', "O'Neil")
$wrapperLines[0] = $template[0].Replace('Test Account', "O''Neil")
$wrapperLines[1] = $template[1].Replace('Node JS', "O''Neil\Node JS")
Assert-Result (Get-ArchiveRunner $company $quotedConfig) $companyPath 'Escaped path apostrophes'
foreach ($change in @(
  { $wrapperLines[0] = "`$env:AI_ARCHIVE_SYNC_CONFIG = 'F:\Other\openclaw-sync.json'" },
  { $wrapperLines[1] = $template[1].Replace('F:\Node JS', '\\share\tools') },
  { $wrapperLines[1] = $template[1].Replace('Node JS', ('Node' + [char]0x2019 + 'JS')) },
  { $wrapperLines[1] = "`$env:PATH = 'F:\Other;F:\Node JS;' + `$env:PATH" },
  { $wrapperLines[1] = "`$env:PATH = 'F:\Node'; Write-Output 'extra;' + `$env:PATH" },
  { $wrapperLines[2] = "& (Join-Path `$PSScriptRoot 'other.ps1')" },
  { $wrapperLines[3] = 'exit 0' },
  { $wrapperLines += 'Write-Output extra' }
)) {
  $wrapperLines = $template.Clone()
  . $change
  Assert-Result (Get-ArchiveRunner $company $config) $null "Changed wrapper $change"
}
$wrapperLines = $template

foreach ($invalid in @(
  $companyArgs.Replace($companyPath, 'F:\Other\company-sync-background.ps1'),
  $companyArgs.Replace('V2.3.3-20260101-105959-1234abcd', 'other-folder'),
  ($companyArgs + ' -ConfigPath "' + $config + '"'),
  ($legacy + ' -ConfigPath "F:\Other\openclaw-sync.json"'),
  ($legacy + ' -SkipInitialScan'),
  ($explicit + ' -SkipInitialScan'),
  ($legacy + "`n"),
  $legacy.Replace($runner, 'F:\Other\custom-background.ps1'),
  $legacy.Replace($runner, '\\share\tools\sync-local-windows-background.ps1')
)) {
  Assert-Result (Get-ArchiveRunner (New-ArchiveDefinition $invalid) $config) $null $invalid
}

foreach ($change in @(
  { $other.Principal.UserId = 'S-1-5-18' },
  { $other.Triggers[1].UserId = 'S-1-5-18' },
  { $other.Principal.RunLevel = 1 },
  { $other.Actions[1].Path = 'other.exe' },
  { $other.Actions[2] = $other.Actions[1] },
  { $other.Triggers[1].Enabled = $false }
)) {
  $other = New-ArchiveDefinition $legacy
  & $change
  Assert-Result (Get-ArchiveRunner $other $config) $null $change.ToString()
}

# An idle task cannot own an already running uploader.
$task = [pscustomobject]@{ State = 3 }
$task | Add-Member -MemberType ScriptMethod -Name GetInstances -Value {
  if ($this.State -eq 4) { return @{ 1 = @{ EnginePID = 101 } } }
  return @{}
}
foreach ($entry in 'openclaw-sync.cjs','local-sync.cjs','openclaw-sync\dist\index.cjs',
                   'local-sync\dist\index.cjs','ChatArchive\runtime\worker.cjs') {
  $nodes = @{ CommandLine = 'node.exe "F:\Portable Tools\' + $entry + '" run --recent-days 14' }
  Assert-Result (Get-ArchiveInstance) 15 "Independent $entry"
}
$nodes = @{ CommandLine = 'node.exe "F:\Portable Tools\openclaw-sync.cjs" mcp' }
Assert-Result (Get-ArchiveInstance) 12 'MCP bridge does not own the upload task'

# At logon, allow a bounded wait for the old launcher to become identifiable.
function Start-Sleep([int]$Milliseconds) {
  if (++$timing.Ticks -gt 20) { throw 'Unbounded startup wait' }
  if ($timing.Ready) { $task.State = 3 }
}
$timing = @{ Ticks = 0; Ready = $true }
$task.State = 2
Assert-Result (Get-ArchiveInstance -WaitForStart) 12 'Queued task became idle'
Assert-Result $timing.Ticks 1 'One recheck'
$timing = @{ Ticks = 0; Ready = $false }
$task.State = 4
Assert-Result (Get-ArchiveInstance -WaitForStart) 15 'No matching worker after timeout'
Assert-Result $timing.Ticks 20 'Bounded rechecks'

# A running task must own the only matching uploader in this session.
$task.State = 4
function Assert-RunningInstance($Definition, [int]$Expected, [scriptblock]$Change = {}) {
  $action = $Definition.Actions[1]
  $directory = [IO.Path]::GetDirectoryName((Get-ArchiveRunner $Definition $config))
  $agent = [IO.Path]::Combine($directory, 'openclaw-sync.cjs')
  $shell = @{
    SessionId = 42
    ExecutablePath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    CommandLine = '"powershell.exe" ' + $action.Arguments
  }
  $worker = @{
    Name = 'node.exe'; ProcessId = 102; ParentProcessId = 101
    ExecutablePath = 'F:\Node JS\node.exe'
    CommandLine = '"F:\Node JS\node.exe" "' + $agent + '" run --recent-days 14'
  }
  $nodes = @($worker)
  $children = @($worker, @{ Name = 'conhost.exe'; ProcessId = 103 })
  . $Change
  Assert-Result (Get-ArchiveInstance) $Expected "Running $($action.Arguments) $Change"
}
Assert-RunningInstance $old 11
Assert-RunningInstance $new 11
Assert-RunningInstance $company 11
Assert-RunningInstance $old 15 { $shell.SessionId = 43 }
Assert-RunningInstance $old 15 { $shell.ExecutablePath = 'F:\Other\powershell.exe' }
Assert-RunningInstance $old 15 { $shell.CommandLine += ' -Other' }
Assert-RunningInstance $old 15 { $worker.ParentProcessId = 200 }
Assert-RunningInstance $old 15 { $worker.CommandLine = 'node.exe "F:\Other\openclaw-sync.cjs" run' }
Assert-RunningInstance $old 15 { $nodes += @{ CommandLine = 'node.exe local-sync.cjs run' } }
Assert-RunningInstance $old 15 { $children += @{ Name = 'other.exe'; ProcessId = 104 } }
Write-Output 'Legacy task handoff checks passed.'
