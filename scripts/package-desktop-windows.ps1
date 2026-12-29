param(
  [string]$NodeHome = "",
  [string]$MakeNsis = "",
  [string]$SigningThumbprint = $env:CHATARCHIVE_SIGNING_THUMBPRINT,
  [switch]$Unsigned
)

$ErrorActionPreference = "Stop"
# A parent pnpm process may inherit PowerShell 7 modules ahead of Windows PowerShell's.
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
if (-not $MakeNsis) {
  $MakeNsis = Join-Path ([Environment]::GetFolderPath("ProgramFilesX86")) "NSIS\makensis.exe"
}
$MakeNsis = (Resolve-Path -LiteralPath $MakeNsis).Path
$timestamp = "http://timestamp.digicert.com"
if (-not $Unsigned) {
  if ($SigningThumbprint -notmatch '^[0-9a-fA-F]{40}$') {
    throw "Specify -SigningThumbprint from Cert:\CurrentUser\My, or -Unsigned for a separate test build."
  }
  $certificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$SigningThumbprint"
  if (-not $certificate.HasPrivateKey -or $certificate.EnhancedKeyUsageList.ObjectId -notcontains "1.3.6.1.5.5.7.3.3" -or
      $certificate.NotAfter -lt (Get-Date) -or $certificate.NotBefore -gt (Get-Date)) {
    throw "No current code signing certificate with a private key for that thumbprint"
  }
  $certStream = [IO.MemoryStream]::new($certificate.RawData)
  try { $signerSha256 = (Get-FileHash -InputStream $certStream -Algorithm SHA256).Hash }
  finally { $certStream.Dispose() }
  Write-Host "Signing certificate SHA256 $signerSha256"
  $kits = Join-Path ([Environment]::GetFolderPath("ProgramFilesX86")) "Windows Kits\10\bin"
  $signTool = Get-ChildItem -Path "$kits\*\x64\signtool.exe" -File |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
  if (-not $signTool) { throw "Install the Windows SDK signing tools." }
}

function Set-DesktopSignature([string]$Path) {
  & $signTool sign /fd SHA256 /sha1 $SigningThumbprint /tr $timestamp /td SHA256 $Path
  if ($LASTEXITCODE -ne 0) { throw "Signing or timestamping failed: $Path" }
  & (Join-Path $PSScriptRoot "verify-desktop-signature.ps1") -Path $Path -SignerSha256 $signerSha256
}

if (-not $NodeHome) { $NodeHome = Split-Path -Parent (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source }
$NodeHome = (Resolve-Path -LiteralPath $NodeHome).Path
$node = Join-Path $NodeHome "node.exe"
$nodeLicense = Join-Path $NodeHome "LICENSE"
if (-not (Test-Path -LiteralPath $nodeLicense -PathType Leaf)) {
  throw "Supply -NodeHome pointing to the extracted official Node.js 24 Windows x64 distribution with LICENSE."
}
$runtime = & $node -p "process.platform + '/' + process.arch + '/' + process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or $runtime -cne "win32/x64/24") { throw "Expected Windows x64 Node.js 24, got $runtime" }

$originalPath = $env:PATH
Push-Location -LiteralPath $root
try {
  $env:PATH = "$NodeHome;$originalPath"
  $version = (Get-Content -Raw -LiteralPath "package.json" | ConvertFrom-Json).version
  $syncVersion = (Get-Content -Raw -LiteralPath "apps/local-sync/package.json" | ConvertFrom-Json).version
  $manifest = "apps/desktop/Cargo.toml"
  $metadata = cargo metadata --format-version 1 --no-deps --locked --manifest-path $manifest | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0) { throw "Cannot read Rust package metadata" }
  $desktop = $metadata.packages | Where-Object { $_.name -ceq "chatarchive-desktop" }
  if ($version -cnotmatch '^(0|[1-9]\d*)\.\d\.\d$' -or $desktop.version -ne $version -or $syncVersion -ne $version) {
    throw "Desktop, sync agent and workspace must share one release version"
  }
  pnpm --filter @chatarchive/contracts build
  if ($LASTEXITCODE -ne 0) { throw "Contracts build failed" }
  pnpm --filter @chatarchive/local-sync build
  if ($LASTEXITCODE -ne 0) { throw "Sync agent build failed" }

  # Cargo reports the exact binary even for a custom CARGO_TARGET_DIR.
  $exe = $null
  cargo build --release --locked --manifest-path $manifest --bin ChatArchive --message-format=json-render-diagnostics |
    ForEach-Object {
      $event = $_ | ConvertFrom-Json
      if ($event.reason -eq "compiler-artifact" -and $event.target.name -ceq "ChatArchive" -and $event.executable) {
        $exe = $event.executable
      }
    }
  if ($LASTEXITCODE -ne 0 -or -not $exe) { throw "ChatArchive.exe build failed" }
  $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($exe))
  try {
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
      throw "The desktop client must be a Windows x64 executable"
    }
  } finally { $reader.Dispose() }
  $sysroot = rustc --print sysroot
  if ($LASTEXITCODE -ne 0) { throw "Cannot locate the Rust standard library license" }
  & $node scripts/desktop-notices.mjs --check
  if ($LASTEXITCODE -ne 0) { throw "Refresh licenses with node scripts/desktop-notices.mjs" }
  $guide = @(Get-ChildItem -LiteralPath "docs" -File -Filter "14-Windows*.md")
  if ($guide.Count -ne 1) { throw "Expected a single Windows desktop guide in docs/14-Windows*.md" }
  $sources = [ordered]@{
    "ChatArchive.exe" = $exe
    "runtime/node.exe" = $node
    "runtime/local-sync.cjs" = Join-Path $root "apps/local-sync/dist/index.cjs"
    "runtime/worker.cjs" = Join-Path $root "apps/desktop/worker.cjs"
    "runtime/LICENSE-node.txt" = $nodeLicense
    "runtime/LICENSE-rust.html" = Join-Path $sysroot "share/doc/rust/COPYRIGHT-library.html"
    "THIRD-PARTY-NOTICES.txt" = Join-Path $root "apps/desktop/THIRD-PARTY-NOTICES.txt"
    "README.md" = $guide[0].FullName
  }
} finally {
  $env:PATH = $originalPath
  Pop-Location
}

# Only sign private staging copies. Never modify Cargo output or re-sign Node.js.
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$release = Join-Path $root "release"
[void][IO.Directory]::CreateDirectory($release)
$work = Join-Path $release (".tmp-chatarchive-desktop-" + [guid]::NewGuid().ToString("N"))
$payload = Join-Path $work "ChatArchive"
$base = "chatarchive-desktop-V$version-windows-x64"
if ($Unsigned) { $base += "-unsigned" }
$setup = Join-Path $work "$base-setup.exe"
$archive = Join-Path $work "$base.zip"
try {
  [void][IO.Directory]::CreateDirectory((Join-Path $payload "runtime"))
  foreach ($item in $sources.GetEnumerator()) {
    if (-not (Get-Item -LiteralPath $item.Value).Length) { throw "Empty component: $($item.Key)" }
    [IO.File]::Copy($item.Value, (Join-Path $payload $item.Key))
  }
  $icon = Join-Path $root "apps\web\public\favicon.ico"
  $options = @("/V2", "/WX", "/DAPP_VERSION=$version", "/DSOURCE_DIR=$payload", "/DOUTPUT_EXE=$setup", "/DAPP_ICON=$icon")
  $options += "/DWIZARD_IMAGE=$root\apps\desktop\setup.bmp"
  if (-not $Unsigned) {
    Set-DesktopSignature (Join-Path $payload "ChatArchive.exe")
    # NSIS signs the generated uninstaller before embedding it inside Setup.
    $options += @("/DSIGN_TOOL=$signTool", "/DSIGN_THUMBPRINT=$SigningThumbprint", "/DTIMESTAMP_URL=$timestamp")
  }
  & $MakeNsis @options (Join-Path $PSScriptRoot "desktop-installer.nsi")
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $setup -PathType Leaf)) { throw "Installer build failed" }
  if (-not $Unsigned) { Set-DesktopSignature $setup }

  # Both download formats contain exactly the same installer. Check before publishing.
  $name = [IO.Path]::GetFileName($setup)
  $zip = [IO.Compression.ZipFile]::Open($archive, [IO.Compression.ZipArchiveMode]::Create)
  try {
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $setup, $name, [IO.Compression.CompressionLevel]::NoCompression)
  } finally { $zip.Dispose() }
  $setupHash = (Get-FileHash -LiteralPath $setup).Hash
  $zip = [IO.Compression.ZipFile]::OpenRead($archive)
  try {
    if ($zip.Entries.Count -ne 1 -or $zip.Entries[0].FullName -cne $name) { throw "Unexpected ZIP contents" }
    $stream = $zip.Entries[0].Open()
    try { if ((Get-FileHash -InputStream $stream).Hash -ne $setupHash) { throw "Installer ZIP mismatch" } }
    finally { $stream.Dispose() }
  } finally { $zip.Dispose() }

  foreach ($file in @($setup, $archive)) {
    $name = [IO.Path]::GetFileName($file)
    $hash = (Get-FileHash -LiteralPath $file).Hash
    [IO.File]::WriteAllText("$file.sha256", "$hash  $name" + [Environment]::NewLine, [Text.Encoding]::ASCII)
    foreach ($entry in @($file, "$file.sha256")) {
      $target = Join-Path $release ([IO.Path]::GetFileName($entry))
      if ([IO.File]::Exists($target)) { [IO.File]::Replace($entry, $target, [NullString]::Value) }
      else { [IO.File]::Move($entry, $target) }
    }
    Write-Host "Created $name SHA256 $hash"
  }
} finally {
  foreach ($key in $sources.Keys) { [IO.File]::Delete((Join-Path $payload $key)) }
  foreach ($entry in @($setup, "$setup.sha256", $archive, "$archive.sha256")) { [IO.File]::Delete($entry) }
  foreach ($folder in @((Join-Path $payload "runtime"), $payload, $work)) {
    if ([IO.Directory]::Exists($folder)) { [IO.Directory]::Delete($folder, $false) }
  }
}
