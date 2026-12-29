# Exercise the real NSIS sections with a disposable payload, menu, and registry key.
param([string]$MakeNsis = "makensis.exe", [string]$TempRoot = "F:\CodexTemp")
$ErrorActionPreference = "Stop"
$compiler = (Get-Command $MakeNsis -CommandType Application | Select-Object -First 1).Source
$parent = Get-Item -LiteralPath $TempRoot
if (!$parent.PSIsContainer -or $parent.FullName -notmatch '^[A-Za-z]:\\[A-Za-z0-9 _\\.-]+$' -or
    ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unsafe test root" }
$id = "ChatArchiveTest_" + [Guid]::NewGuid().ToString("N")
$root = Join-Path $parent.FullName $id
$key = "Software\$id"
$reg = "HKCU:\$key"
if ((Test-Path -LiteralPath $reg) -or (Test-Path -LiteralPath $root)) { throw "Test path already exists" }
$source = Join-Path $root "mock"
$homeDir = Join-Path $root "Programs\ChatArchive"
$menu = Join-Path $root "Start Menu"
$setup = Join-Path $root "ChatArchive-smoke.exe"
$uninstall = Join-Path $homeDir "Uninstall.exe"
$log = Join-Path $root "commands.txt"
$icon = (Resolve-Path -LiteralPath "$PSScriptRoot\..\apps\web\public\favicon.ico").Path

function Invoke-TestInstaller([string]$Path, [bool]$ExpectFailure = $false) {
  $process = Start-Process -FilePath $Path -ArgumentList "/S" -WindowStyle Hidden -WorkingDirectory $root -Wait -PassThru
  if (($process.ExitCode -ne 0) -ne $ExpectFailure) {
    $reason = Get-Content "$root\error.ini" -ErrorAction SilentlyContinue
    throw "Unexpected exit $($process.ExitCode) from $Path at line $($MyInvocation.ScriptLineNumber). $reason"
  }
}

$previousTemp = $env:TEMP
$previousTmp = $env:TMP
try {
  [void][IO.Directory]::CreateDirectory("$source\runtime")
  $env:TEMP = $env:TMP = $root
  $script = [IO.File]::ReadAllText("$PSScriptRoot\desktop-installer.nsi")
  # Quote path variables before expanding them to literals with spaces.
  $script = $script -replace 'StrCmp (\$(?:LOCALAPPDATA|SMPROGRAMS)) ', 'StrCmp "$1" '
  $targets = @{
    '$LOCALAPPDATA' = $root
    '$SMPROGRAMS' = $menu
    'Software\Microsoft\Windows\CurrentVersion\Uninstall\ChatArchive' = $key
    'ChatArchiveTrayWindow' = "$id.Window"
    'Local\ChatArchive.Desktop.Setup' = "Local\$id.Setup"
  }
  foreach ($target in $targets.Keys) {
    if (!$script.Contains($target)) { throw "Installer changed. Review sandbox for $target" }
    $script = $script.Replace($target, $targets[$target])
  }
  if (!$script.Contains('!define HOME "' + $homeDir + '"') -or
      !$script.Contains('!define LINK "' + $menu + '\${PRODUCT}.lnk"') -or
      !$script.Contains('!define APPKEY "' + $key + '"') -or
      $script -match '\$(?:LOCALAPPDATA|APPDATA|SMPROGRAMS|SMDESKTOP|DESKTOP|PROGRAMFILES|STARTMENU)|\bHKLM\b|\bHKCU(?! "\$\{APPKEY\}")') {
    throw "Refusing to compile a non-isolated installer"
  }
  $script = $script -replace 'MessageBox MB_ICONSTOP "(.*)" /SD IDOK', ('WriteINIStr "' + $root + '\error.ini" "Failure" "Message" "$1"')
  [IO.File]::WriteAllText("$root\test.nsi", $script, [Text.Encoding]::UTF8)
  # A stub records startup requests without touching the user's Run key or real client.
  $stub = @'
Unicode true
RequestExecutionLevel user
OutFile "${SOURCE_DIR}\ChatArchive.exe"
SilentInstall silent
Section
  FileOpen $0 "${COMMANDS}" a
  FileSeek $0 0 END
  FileWrite $0 "$CMDLINE$\r$\n"
  FileClose $0
SectionEnd
'@
  [IO.File]::WriteAllText("$root\mock.nsi", $stub)
  & $compiler /V2 /WX /NOCONFIG "/DSOURCE_DIR=$source" "/DCOMMANDS=$log" "$root\mock.nsi"
  if ($LASTEXITCODE) { throw "Mock build failed" }
  foreach ($name in 'README.md','THIRD-PARTY-NOTICES.txt','runtime\node.exe','runtime\worker.cjs',
                     'runtime\local-sync.cjs','runtime\LICENSE-node.txt','runtime\LICENSE-rust.html') {
    [IO.File]::WriteAllText("$source\$name", "fixture")
  }
  & $compiler /V2 /WX /NOCONFIG /DAPP_VERSION=1.2.3 "/DAPP_ICON=$icon" "/DSOURCE_DIR=$source" "/DOUTPUT_EXE=$setup" "$root\test.nsi"
  if ($LASTEXITCODE) { throw "Test installer build failed" }

  Invoke-TestInstaller $setup
  $entry = Get-ItemProperty -LiteralPath $reg
  $link = Join-Path $menu ($entry.DisplayName + ".lnk")
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($link)
  if ($entry.InstallLocation -ne $homeDir -or $entry.DisplayVersion -ne "1.2.3" -or
      $entry.UninstallString -ne ('"' + $uninstall + '"') -or $shortcut.TargetPath -ne "$homeDir\ChatArchive.exe" -or
      $shortcut.Arguments -or !(Test-Path -LiteralPath $uninstall)) { throw "Start menu or uninstall registration invalid" }

  [IO.File]::WriteAllText("$homeDir\keep.txt", "keep")
  [IO.File]::WriteAllText("$homeDir\README.md", "old")
  $shortcut.TargetPath = "$source\ChatArchive.exe"
  $shortcut.Save()
  Invoke-TestInstaller $setup $true
  if ($shell.CreateShortcut($link).TargetPath -ne "$source\ChatArchive.exe" -or
      [IO.File]::ReadAllText("$homeDir\README.md") -ne "old") { throw "Overwrote a foreign shortcut or installation" }
  $shortcut.TargetPath = "$homeDir\ChatArchive.exe"
  $shortcut.Save()
  Invoke-TestInstaller $setup
  if ([IO.File]::ReadAllText("$homeDir\README.md") -ne "fixture") { throw "Upgrade did not replace files" }
  Invoke-TestInstaller $uninstall
  if ((Test-Path -LiteralPath $reg) -or (Test-Path -LiteralPath $link) -or (Test-Path -LiteralPath $uninstall) -or
      (Test-Path -LiteralPath "$homeDir\ChatArchive.exe") -or [IO.File]::ReadAllText("$homeDir\keep.txt") -ne "keep") {
    throw "Uninstall did not preserve only unrelated data"
  }
  # The older ZIP used four scripts and no uninstall registry entry.
  $legacy = "Install.cmd","Uninstall.cmd","install-chatarchive-desktop.ps1","uninstall-chatarchive-desktop.ps1"
  foreach ($name in $legacy) { [IO.File]::WriteAllText("$homeDir\$name", "fixture") }
  Copy-Item -LiteralPath "$source\ChatArchive.exe" -Destination $homeDir
  Invoke-TestInstaller $setup
  foreach ($name in $legacy) {
    if (Test-Path -LiteralPath "$homeDir\$name") { throw "Legacy file remained after upgrade: $name" }
  }
  Invoke-TestInstaller $uninstall
  $commands = (Get-Content -LiteralPath $log | ForEach-Object { ($_ -split ' ')[-1] }) -join ','
  if ($commands -ne '--enable-autostart,--background,--background,--disable-autostart,--background,--disable-autostart') {
    throw "Unexpected calls: $commands"
  }
  Write-Host "Passed isolated install, Start menu, shortcut collision, EXE and ZIP upgrades, autostart and uninstall checks."
} finally {
  $env:TEMP = $previousTemp
  $env:TMP = $previousTmp
  if (Test-Path -LiteralPath $reg) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($key) }
  $testPath = Get-Item -LiteralPath $root -Force
  if ($testPath.FullName -cne $root -or $testPath.Name -cne $id -or
      ($testPath.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unexpected test directory" }
  $items = @(Get-ChildItem -LiteralPath $root -Force -Recurse)
  foreach ($item in $items) {
    if (!$item.FullName.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase) -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unsafe test entry" }
  }
  foreach ($file in ($items | Where-Object { !$_.PSIsContainer })) { $file.Delete() }
  foreach ($dir in ($items | Where-Object PSIsContainer | Sort-Object { $_.FullName.Length } -Descending)) { $dir.Delete($false) }
  $testPath.Delete($false)
}
