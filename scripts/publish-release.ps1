#requires -Version 7.4
[CmdletBinding(DefaultParameterSetName='Joint')]
param(
    [Parameter(Mandatory)][long]$RunId,
    [Parameter(Mandatory)][string]$ReviewFile,
    [Parameter(ParameterSetName='WindowsFirst')][switch]$WindowsFirst,
    # The ID of a complete hidden draft whose last call failed.
    [Parameter(ParameterSetName='Joint')][Parameter(ParameterSetName='WindowsFirst')]
    [ValidateRange('Positive')][long]$FinishDraft,
    [Parameter(ParameterSetName='MacOnly')][switch]$MacOnly
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$IsWindows -or $env:CI) { throw 'Use the local Windows publisher.' }
$review = Get-Content -LiteralPath $ReviewFile -Raw | ConvertFrom-Json
Set-Location "$PSScriptRoot/.."
$repo = 'raythurnvoid/only-whispers'
$sha = git rev-parse HEAD
if (git status --porcelain) { throw 'Use a clean checkout of the release commit.' }
if (!$MacOnly -and (git ls-remote --refs "https://github.com/$repo.git" refs/heads/main) -cne "$sha`trefs/heads/main") {
    throw 'The release commit must be current main.'
}
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$tag = "v$version"
$api = "repos/$repo/actions/runs/$RunId"
$run = gh api $api | ConvertFrom-Json
$attempt = $review.run_attempt
$result = if ($WindowsFirst) { 'failure' } else { 'success' }
if ($review.run_id -isnot [long] -or $review.run_id -ne $RunId -or $review.head_sha -isnot [string] -or $review.head_sha -cne $sha -or
    $attempt -isnot [long] -or $attempt -lt 1 -or $run.id -ne $RunId -or $run.run_attempt -ne $attempt -or
    $run.path -cne '.github/workflows/release.yml' -or $run.event -cne 'workflow_dispatch' -or
    $run.head_branch -cne 'main' -or $run.head_sha -cne $sha -or $run.status -cne 'completed' -or
    $run.conclusion -cne $result) {
    throw 'Expected the reviewed Release attempt on main at this commit.'
}
$jobs = (gh api "$api/attempts/$attempt/jobs" | ConvertFrom-Json).jobs
foreach ($name in 'windows', 'macos') {
    if ($MacOnly -and $name -eq 'windows') { continue }
    $job = @($jobs | Where-Object name -CEQ $name)
    $expected = if ($name -eq 'macos') { $result } else { 'success' }
    # GitHub cancels a job that never got a runner. It has runner ID 0 and no steps.
    if ($WindowsFirst -and $name -eq 'macos' -and $job[0].conclusion -ceq 'cancelled' -and
        $job[0].runner_id -is [long] -and $job[0].runner_id -eq 0 -and
        $job[0].steps -is [array] -and !$job[0].steps.Count) {
        $expected = 'cancelled'
    }
    if ($job.Count -ne 1 -or $job[0].run_id -ne $RunId -or $job[0].run_attempt -ne $attempt -or
        $job[0].head_sha -cne $sha -or $job[0].status -cne 'completed' -or $job[0].conclusion -cne $expected) {
        throw "Unexpected $name job."
    }
}

# Bind the downloads to an independent record from the build review.
$platforms = if ($MacOnly) { 'macos' } elseif ($WindowsFirst) { 'windows' } else { 'windows', 'macos' }
$list = gh api "$api/artifacts" | ConvertFrom-Json
if ($list.total_count -ne $list.artifacts.Count -or ($platforms.Count -eq 2 -and $list.total_count -ne 2) -or
    $review.artifacts -isnot [array] -or $review.artifacts.Count -ne $platforms.Count -or
    @($review.artifacts.id | Sort-Object -Unique).Count -ne $platforms.Count) {
    throw 'Unexpected artifact list.'
}
$artifacts = @{}
foreach ($name in $platforms) {
    $approved = @($review.artifacts | Where-Object name -CEQ $name)
    $fresh = @($list.artifacts | Where-Object name -CEQ $name)
    if ($approved.Count -ne 1 -or $fresh.Count -ne 1) { throw "Expected one reviewed $name artifact." }
    $record = $approved[0]
    $current = $fresh[0]
    if ($record.id -isnot [long] -or $record.id -le 0 -or $record.size_in_bytes -isnot [long] -or $record.size_in_bytes -le 0 -or
        $record.digest -isnot [string] -or $record.digest -cnotmatch '^sha256:[0-9a-f]{64}$' -or
        !$record.id.Equals($current.id) -or !$record.size_in_bytes.Equals($current.size_in_bytes) -or
        !$record.digest.Equals($current.digest) -or $current.expired -isnot [bool] -or $current.expired -or
        $current.workflow_run.id -ne $RunId -or $current.workflow_run.head_sha -cne $sha) {
        throw "Changed $name artifact."
    }
    $artifacts[$name] = $record
}
$installer = "only-whispers Setup $version.exe"
$mac = "only-whispers-$version-arm64"
$files = @{}
$digests = @{}

function Get-ReleaseFiles($Name) {
    $artifact = $artifacts[$Name]
    $zip = Join-Path $work "$Name.zip"
    gh api "repos/$repo/actions/artifacts/$($artifact.id)/zip" > $zip
    $stream = [IO.File]::OpenRead($zip)
    try {
        if ($stream.Length -ne $artifact.size_in_bytes -or "sha256:$((Get-FileHash -InputStream $stream).Hash)" -ne $artifact.digest) {
            throw "$Name archive checksum failed."
        }
        $stream.Position = 0
        $archive = [IO.Compression.ZipArchive]::new($stream)
        $expected = if ($Name -eq 'windows') {
            $installer, "$installer.blockmap", 'latest.yml'
        } else {
            "$mac.dmg", "$mac.dmg.blockmap", "$mac-mac.zip", "$mac-mac.zip.blockmap", 'latest-mac.yml'
        }
        if ($archive.Entries.Count -ne $expected.Count) { throw "Incomplete $Name archive." }
        $dir = [IO.Directory]::CreateDirectory((Join-Path $work $Name)).FullName
        foreach ($entry in $archive.Entries) {
            $file = $entry.FullName.Replace(' ', '-')
            if ($entry.FullName -cnotin $expected -or !$entry.Length -or $files.ContainsKey($file)) {
                throw "Unexpected $Name release file."
            }
            # Keep each new file locked against writes and deletion through upload.
            $output = [IO.File]::Open((Join-Path $dir $file), 'CreateNew', 'ReadWrite', 'Read')
            $files.Add($file, $output)
            $inputStream = $entry.Open()
            try { $inputStream.CopyTo($output) } finally { $inputStream.Dispose() }
            if ($output.Length -ne $entry.Length) { throw "Incomplete release file: $file." }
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
        $asset[0].size -isnot [long] -or $asset[0].size -ne $files[$Name].Length -or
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

# Read and check the whole draft, then make it public. Both ways to publish end here.
function Publish-Draft {
    Confirm-TagAbsent
    $draft = gh api "repos/$repo/releases/$id" | ConvertFrom-Json
    Confirm-Release $draft $true
    if ($draft.assets.Count -ne $count) { throw 'Unexpected draft assets.' }
    foreach ($name in $files.Keys) { Confirm-ReleaseFile $draft $name }
    gh api "repos/$repo/releases/$id" -X PATCH -F draft=false -f make_latest=true --silent
}

$temp = [IO.Directory]::CreateTempSubdirectory('only-whispers-release-')
$work = $temp.FullName
try {
    if (!$WindowsFirst) {
        $null = Get-ReleaseFiles 'macos'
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
    $count = if ($WindowsFirst) { 3 } else { 8 }
    if ($files.Count -ne $count) { throw 'Incomplete release files.' }

    if ($FinishDraft) {
        # Never sign, create or upload here. Keep the draft's signed feed and check it against the reviewed one.
        $id = $FinishDraft
        $draft = gh api "repos/$repo/releases/$id" | ConvertFrom-Json
        $asset = @($draft.assets | Where-Object name -CEQ 'latest.yml')
        if ($asset.Count -ne 1) { throw 'Expected one signed feed in the draft.' }
        $signedFile = Join-Path $work 'signed.yml'
        gh api "repos/$repo/releases/assets/$($asset[0].id)" -H 'Accept: application/octet-stream' > $signedFile
        $feed = [IO.File]::Open($signedFile, 'Open', 'Read', 'Read')
        $reviewed = $files['latest.yml']
        $files['latest.yml'] = $feed
        try { & (vp env exec node -p 'process.execPath') "$PSScriptRoot/sign-windows-update.js" $win $signedFile } finally { $reviewed.Dispose() }
        $digests['latest.yml'] = "sha256:$((Get-FileHash -InputStream $feed).Hash)"
        Publish-Draft
        return
    }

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
        $feed.Position = 0
        if ($feed.Length -ne $signed.Length -or "sha256:$((Get-FileHash -InputStream $feed).Hash)" -ne $digests['latest.yml']) {
            throw 'Signed feed changed.'
        }
    } finally {
        [Array]::Clear($secret)
    }
    # Use the ID returned by creation for every upload, check and publication.
    $draft = gh api "repos/$repo/releases" -f "tag_name=$tag" -f "target_commitish=$sha" -f "name=$version" -F draft=true | ConvertFrom-Json
    $id = $draft.id
    Confirm-Release $draft $true
    if ($draft.assets.Count) { throw 'Expected an empty draft.' }
    foreach ($name in $files.Keys) { Send-ReleaseFile $name }
    Publish-Draft
} finally {
    foreach ($file in $files.Values) { $file.Dispose() }
    if ($temp.Parent.FullName -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        $temp.Name.StartsWith('only-whispers-release-')) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
