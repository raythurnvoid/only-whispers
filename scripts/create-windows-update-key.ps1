# Run once on the Windows publisher, before the first build with a pin.
#requires -Version 7.4
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:CI) { throw 'Use the local Windows publisher.' }

$pin = Join-Path $PSScriptRoot '../src/helpers/windows-update.pem'
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ElectronUpdateSigning'
$folder = Join-Path $root 'only-whispers'
if ((Test-Path -LiteralPath $pin) -or (Test-Path -LiteralPath $folder)) {
    throw 'Only Whispers already has a pin or an identity folder. Do not replace it.'
}
[void][IO.Directory]::CreateDirectory($root)
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Use a local signing directory.'
}
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
[IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($folder), $acl)

$key = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
try {
    $secret = $key.ExportPkcs8PrivateKey()
    $sealed = [Security.Cryptography.ProtectedData]::Protect($secret, $null, 'CurrentUser')
    $file = [IO.File]::Open((Join-Path $folder 'windows-v1.dpapi'), 'CreateNew', 'Write', 'None')
    try { $file.Write($sealed) } finally { $file.Dispose() }
    $file = [IO.File]::Open($pin, 'CreateNew', 'Write', 'None')
    try { $file.Write([Text.Encoding]::ASCII.GetBytes($key.ExportSubjectPublicKeyInfoPem() + [char]10)) }
    finally { $file.Dispose() }
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($key.ExportSubjectPublicKeyInfo()))
} finally {
    if ($secret) { [Array]::Clear($secret) }
    $key.Dispose()
}
