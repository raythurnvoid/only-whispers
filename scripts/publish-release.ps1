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
$files = @{}
$digests = @{}

function Get-ReleaseFiles($Name) {
    $artifact = @($artifacts | Where-Object name -CEQ $Name)
    if ($artifact.Count -ne 1 -or $artifact[0].expired) { throw "Expected one $Name artifact." }
    $zip = Join-Path $work "$Name.zip"
    gh api "repos/$repo/actions/artifacts/$($artifact[0].id)/zip" > $zip
    $stream = [IO.File]::OpenRead($zip)
    try {
        if ("sha256:$((Get-FileHash -InputStream $stream).Hash)" -ne $artifact[0].digest) {
            throw "$Name archive checksum failed."
        }
        $stream.Position = 0
        $archive = [IO.Compression.ZipArchive]::new($stream)
        $dir = [IO.Directory]::CreateDirectory((Join-Path $work $Name)).FullName
        foreach ($entry in $archive.Entries) {
            $file = $entry.FullName
            if ($Name -eq 'windows') {
                if ($file -ceq "only-whispers Setup $version.exe" -or $file -ceq "only-whispers Setup $version.exe.blockmap") {
                    $file = $file.Replace(' ', '-')
                } elseif ($file -cne 'latest.yml') { throw 'Unexpected Windows release file.' }
            } elseif ($file -cnotmatch '^(latest-mac\.yml|[\w.-]+\.(zip|dmg)(\.blockmap)?)$') {
                throw 'Unexpected macOS release file.'
            }
            # Keep each new file locked against writes and deletion through upload.
            $output = [IO.File]::Open((Join-Path $dir $file), 'CreateNew', 'ReadWrite', 'Read')
            $files.Add($file, $output)
            $inputStream = $entry.Open()
            try { $inputStream.CopyTo($output) } finally { $inputStream.Dispose() }
            $output.Position = 0
            $digests[$file] = "sha256:$((Get-FileHash -InputStream $output).Hash)"
        }
        return $dir
    } finally {
        ${archive}?.Dispose()
        $stream.Dispose()
    }
}

function Confirm-Release($Release, [bool]$Draft) {
    if ($id -isnot [long] -or $id -le 0 -or $Release.id -isnot [long] -or $Release.id -ne $id -or
        $Release.draft -isnot [bool] -or $Release.draft -ne $Draft -or
        $Release.prerelease -isnot [bool] -or $Release.prerelease -or
        $Release.tag_name -isnot [string] -or $Release.tag_name -cne $tag -or
        $Release.target_commitish -isnot [string] -or $Release.target_commitish -cne $sha -or
        $Release.assets -isnot [array]) {
        throw 'Unexpected release identity.'
    }
}

function Confirm-ReleaseFile($Release, $Name) {
    $asset = @($Release.assets | Where-Object { $_.name -is [string] -and $_.name -ceq $Name })
    if ($asset.Count -ne 1 -or $asset[0].state -isnot [string] -or $asset[0].state -cne 'uploaded' -or
        $asset[0].digest -isnot [string] -or $asset[0].digest -ne $digests[$Name]) {
        throw "Missing or changed release file: $Name."
    }
}

function Send-ReleaseFile($Name) {
    $url = "https://uploads.github.com/repos/$repo/releases/$id/assets?name=$([Uri]::EscapeDataString($Name))"
    gh api $url -X POST -H 'Content-Type: application/octet-stream' --input $files[$Name].Name --silent
}

function Confirm-TagAbsent {
    if (git ls-remote --tags "https://github.com/$repo.git" "refs/tags/$tag") {
        throw 'This version already has a tag.'
    }
}

$temp = [IO.Directory]::CreateTempSubdirectory('only-whispers-release-')
$work = $temp.FullName
try {
    if ($MacOnly -or 'macos' -cin $artifacts.name) {
        $null = Get-ReleaseFiles 'macos'
        if ('latest-mac.yml' -cnotin $files.Keys -or !($files.Keys -like '*.zip') -or !($files.Keys -like '*.dmg')) {
            throw 'Unexpected macOS release files.'
        }
    }
    if ($MacOnly) {
        if ((gh api "repos/$repo/commits/$tag" --jq .sha) -ne $sha) { throw 'Wrong release tag.' }
        # The release is public. Add the feed last and reuse matching uploads on retry.
        $release = gh api "repos/$repo/releases/tags/$tag" | ConvertFrom-Json
        $id = $release.id
        Confirm-Release $release $false
        $pending = $files.Keys | Where-Object { $_ -cnotin $release.assets.name }
        foreach ($name in $release.assets.name) {
            if ($name -cin $files.Keys) { Confirm-ReleaseFile $release $name }
        }
        foreach ($name in ($pending | Sort-Object { $_ -eq 'latest-mac.yml' }, { $_ })) {
            if ($name -eq 'latest-mac.yml') {
                foreach ($other in $files.Keys -cne $name) { Confirm-ReleaseFile $release $other }
            }
            Send-ReleaseFile $name
            $release = gh api "repos/$repo/releases/$id" | ConvertFrom-Json
            Confirm-Release $release $false
            Confirm-ReleaseFile $release $name
        }
        return
    }

    Confirm-TagAbsent
    $win = Get-ReleaseFiles 'windows'
    if (!$files['latest.yml'] -or !$files["only-whispers-Setup-$version.exe"] -or
        !$files["only-whispers-Setup-$version.exe.blockmap"]) { throw 'Incomplete Windows artifact.' }

    # Pass PKCS#8 bytes through a private pipe. Never put them on the command line.
    $store = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ElectronUpdateSigning/only-whispers/windows-v1.dpapi'
    $start = [Diagnostics.ProcessStartInfo]::new((vp env exec node -p 'process.execPath'))
    $start.ArgumentList.Add("$PSScriptRoot/sign-windows-update.js")
    $start.ArgumentList.Add($win)
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $secret = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($store), $null, 'CurrentUser')
    try {
        $signer = [Diagnostics.Process]::Start($start)
        $signer.StandardInput.BaseStream.Write($secret)
        $signer.StandardInput.Close()
        $signed = [IO.MemoryStream]::new()
        $signer.StandardOutput.BaseStream.CopyTo($signed)
        $signer.WaitForExit()
        if ($signer.ExitCode -or !$signed.Length) { throw 'Windows signing failed.' }
        # Write the exact verified UTF-8 bytes through the original locked handle.
        $feed = $files['latest.yml']
        $feed.SetLength(0)
        $signed.WriteTo($feed)
        $feed.Flush()
        $signed.Position = 0
        $digests['latest.yml'] = "sha256:$((Get-FileHash -InputStream $signed).Hash)"
    } finally {
        [Array]::Clear($secret)
    }
    # Use the ID returned by creation for every upload, check and publication.
    $draft = gh api "repos/$repo/releases" -f "tag_name=$tag" -f "target_commitish=$sha" -f "name=$version" -F draft=true | ConvertFrom-Json
    $id = $draft.id
    Confirm-Release $draft $true
    if ($draft.assets.Count) { throw 'Expected an empty draft.' }
    foreach ($name in $files.Keys) { Send-ReleaseFile $name }
    Confirm-TagAbsent
    $draft = gh api "repos/$repo/releases/$id" | ConvertFrom-Json
    Confirm-Release $draft $true
    if ($draft.assets.Count -ne $files.Count) { throw 'Unexpected draft assets.' }
    foreach ($name in $files.Keys) { Confirm-ReleaseFile $draft $name }
    gh api "repos/$repo/releases/$id" -X PATCH -F draft=false -f make_latest=true --silent
} finally {
    foreach ($file in $files.Values) { $file.Dispose() }
    if ($temp.Parent.FullName -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        $temp.Name.StartsWith('only-whispers-release-')) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
