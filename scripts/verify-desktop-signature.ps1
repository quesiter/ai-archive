param(
  [Parameter(Mandatory)][string[]]$Path,
  [Parameter(Mandatory)][ValidatePattern('^[0-9A-Fa-f]{64}$')][string]$SignerSha256
)

$ErrorActionPreference = "Stop"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
# Require a pinned signer even for certificates already trusted by this machine.
# 0x800B0109 is CERT_E_UNTRUSTEDROOT. Windows PowerShell reports this using
# the localized system message and a generic UnknownError status.
$untrusted = [ComponentModel.Win32Exception]::new(-2146762487).Message.Trim()
foreach ($file in $Path) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $cert = $signature.SignerCertificate
  if (-not $cert -or $signature.SignatureType -ne "Authenticode" -or -not $signature.TimeStamperCertificate) {
    throw "Missing embedded Authenticode signature or timestamp: $file"
  }
  $stream = [IO.MemoryStream]::new($cert.RawData)
  try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
  finally { $stream.Dispose() }
  if ($actual -ne $SignerSha256) { throw "Unexpected signing certificate: $file" }
  if ($signature.Status -eq "Valid") {
    Write-Host "Windows trusts the pinned signer: $file"
  } elseif ($cert.Subject -eq $cert.Issuer -and $signature.Status -eq "UnknownError" -and
            $signature.StatusMessage.Trim() -eq $untrusted) {
    Write-Warning "Pinned self-signed signature, Windows does not trust this publisher: $file"
  } else {
    throw "Invalid signature on $file ($($signature.Status)): $($signature.StatusMessage)"
  }
}
