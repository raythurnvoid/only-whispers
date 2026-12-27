#requires -Version 7.4
param([Parameter(Mandatory)][long]$RunId, [switch]$MacOnly)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$IsWindows -or $env:CI) { throw 'Use the local Windows publisher.' }
Set-Location "$PSScriptRoot/.."
$repo = 'raythurnvoid/only-whispers'
$sha = git rev-parse HEAD
if (git status --porcelain) { throw 'Use a clean checkout of the release commit.' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$tag = "v$version"
$api = "repos/$repo/actions/runs/$RunId"
$run = gh api $api | ConvertFrom-Json
if ($run.path -cne '.github/workflows/release.yml' -or $run.event -ne 'workflow_dispatch' -or
    $run.head_branch -cne 'main' -or $run.head_sha -ne $sha -or $run.status -ne 'completed' -or
    $run.conclusion -notin 'success', 'failure') {
    throw 'Expected a completed Release run on main at this commit.'
}

# Check the archive bytes from this exact run before extracting any files.
$artifacts = (gh api "$api/artifacts" | ConvertFrom-Json).artifacts
function Confirm-ReleaseFile($Release, $File) {
    $asset = $Release.assets | Where-Object name -CEQ ([IO.Path]::GetFileName($File))
    if ("sha256:$((Get-FileHash -LiteralPath $File).Hash)" -ne $asset.digest) {
        throw "Uploaded file differs from $File."
    }
}

function Get-ReleaseFiles($Name) {
    $artifact = @($artifacts | Where-Object name -CEQ $Name)
    if ($artifact.Count -ne 1 -or $artifact[0].expired) { throw "Expected one $Name artifact." }
    $zip = Join-Path $work "$Name.zip"
    gh api "repos/$repo/actions/artifacts/$($artifact[0].id)/zip" > $zip
    if ("sha256:$((Get-FileHash -LiteralPath $zip).Hash)" -ne $artifact[0].digest) {
        throw "$Name archive checksum failed."
    }
    $dir = Join-Path $work $Name
    Expand-Archive -LiteralPath $zip -DestinationPath $dir
    return $dir
}

$temp = [IO.Directory]::CreateTempSubdirectory('only-whispers-release-')
$work = $temp.FullName
try {
    $files = @()
    if ($MacOnly -or 'macos' -cin $artifacts.name) {
        $mac = Get-ReleaseFiles 'macos'
        $assets = Get-ChildItem -LiteralPath $mac -File
        if ('latest-mac.yml' -cnotin $assets.Name -or !($assets.Name -like '*.zip') -or
            !($assets.Name -like '*.dmg') -or ($assets.Name -cnotmatch '^(latest-mac\.yml|[\w.-]+\.(zip|dmg)(\.blockmap)?)$')) {
            throw 'Unexpected macOS release files.'
        }
        $files += $assets.FullName
    }
    if ($MacOnly) {
        if ((gh api "repos/$repo/commits/$tag" --jq .sha) -ne $sha) { throw 'Wrong release tag.' }
        # The release is public. Add the feed last and reuse matching uploads on retry.
        $api = "repos/$repo/releases/tags/$tag"
        $release = gh api $api | ConvertFrom-Json
        foreach ($file in ($assets | Sort-Object { $_.Name -eq 'latest-mac.yml' })) {
            if ($file.Name -cnotin $release.assets.name) {
                gh release upload $tag $file.FullName --repo $repo
                $release = gh api $api | ConvertFrom-Json
            }
            Confirm-ReleaseFile $release $file.FullName
        }
        return
    }

    if (git ls-remote --tags "https://github.com/$repo.git" "refs/tags/$tag") {
        throw 'This version already has a tag.'
    }
    $win = Get-ReleaseFiles 'windows'
    foreach ($ext in '.exe', '.exe.blockmap') {
        Rename-Item -LiteralPath "$win/only-whispers Setup $version$ext" -NewName "only-whispers-Setup-$version$ext"
    }

    # Pass PKCS#8 bytes through a private pipe. Never put them on the command line.
    $store = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ElectronUpdateSigning/only-whispers/windows-v1.dpapi'
    $start = [Diagnostics.ProcessStartInfo]::new((vp env exec node -p 'process.execPath'))
    $start.ArgumentList.Add("$PSScriptRoot/sign-windows-update.js")
    $start.ArgumentList.Add($win)
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $secret = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($store), $null, 'CurrentUser')
    try {
        $signer = [Diagnostics.Process]::Start($start)
        $signer.StandardInput.BaseStream.Write($secret)
        $signer.StandardInput.Close()
        $signer.WaitForExit()
        if ($signer.ExitCode) { throw 'Windows signing failed.' }
    } finally {
        [Array]::Clear($secret)
    }
    $files += (Get-ChildItem -LiteralPath $win -File).FullName

    # Keep all assets hidden until the upload is complete.
    gh release create $tag @files --repo $repo --target $sha --draft --title $version
    $id = gh release view $tag --repo $repo --json databaseId --jq .databaseId
    $draft = gh api "repos/$repo/releases/$id" | ConvertFrom-Json
    if (!$draft.draft -or $draft.target_commitish -ne $sha -or $draft.assets.Count -ne $files.Count) {
        throw 'Unexpected release draft.'
    }
    foreach ($file in $files) { Confirm-ReleaseFile $draft $file }
    gh release edit $tag --repo $repo --draft=false --latest
} finally {
    if ($temp.Parent.FullName -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        $temp.Name.StartsWith('only-whispers-release-')) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
