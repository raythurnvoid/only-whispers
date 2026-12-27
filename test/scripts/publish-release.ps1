#requires -Version 7.4
param([Parameter(Mandatory)][string]$Node)
$ErrorActionPreference = 'Stop'
$root = $PWD.Path
$temp = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath())
if ([IO.Path]::GetFileName($temp) -notlike 'ow-publish-*') { throw 'Expected an isolated test directory.' }

# Replace external commands and the key store before running any publisher code.
$key = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
$env:TEST_PIN = $key.ExportSubjectPublicKeyInfoPem()
$sign = @'
const fs = require("node:fs");
const key = require("node:crypto").createPrivateKey({ key: fs.readFileSync(0), format: "der", type: "pkcs8" });
process.stdout.write(require("./scripts/sign-windows-update").signWindowsUpdate(process.argv[1], key, process.env.TEST_PIN));
'@
$check = 'require("./scripts/sign-windows-update").checkSignedUpdate(process.argv[1], process.argv[2], process.env.TEST_PIN)'
$code = Get-Content scripts/publish-release.ps1 -Raw
$code = $code.Replace('Set-Location "$PSScriptRoot/.."', 'Set-Location $root')
$code = $code.Replace("(vp env exec node -p 'process.execPath')", '$Node')
$code = $code.Replace('$start.ArgumentList.Add("$PSScriptRoot/sign-windows-update.js")', '$start.ArgumentList.Add("-e"); $start.ArgumentList.Add($sign)')
$code = $code -replace '(?m)^    \$store = .*$', '$state.sign++; foreach ($f in $files.Values) { Assert-Locked $f.Name }'
$code = $code -replace '(?m)^    \$secret = .*$', '$secret = $key.ExportPkcs8PrivateKey()'
$code = $code.Replace('"$PSScriptRoot/sign-windows-update.js" $win $signedFile', '-e $check $win $signedFile; foreach ($f in $files.Values) { Assert-Locked $f.Name }')
$code = $code.Replace('gh api "repos/$repo/releases/assets/$($asset[0].id)" -H ''Accept: application/octet-stream'' > $signedFile', 'Save-DraftFeed $asset[0].id $signedFile')
$code = $code.Replace('gh api "repos/$repo/actions/artifacts/$($artifact.id)/zip" > $zip', '[IO.File]::WriteAllBytes($zip, $packs[$artifact.id])')
$code = $code.Replace('$stream.Position = 0', 'Assert-Locked $zip; $stream.Position = 0')
$code = $code.Replace('gh api ', 'Invoke-FakeApi ').Replace('git ', 'Invoke-FakeGit ')
if ($code -match 'dpapi|ProtectedData|\bgh\b|\bgit\s|PSScriptRoot' -or !$code.Contains('$sign)')) { throw 'Unmocked publisher.' }
$publisher = [scriptblock]::Create($code)
$env:CI = $null

function Assert-Locked($path) {
    if ($case -eq 'joint' -and [IO.Path]::GetFileName($path) -ceq 'windows.zip') {
        $changed = $data.Clone()
        $changed["$exe.blockmap"] = 'swapped'
        $swap = New-Pack $winNames $changed
        try { [IO.File]::WriteAllBytes($path, $swap) } catch [IO.IOException] {
            $state.locks++
            [Console]::WriteLine('Blocked full ZIP replacement after hashing windows.zip')
            return
        }
        throw 'Replaced the checked Windows ZIP before extraction.'
    }
    # Allow the publisher's open writer so only its lock can block this write.
    try { $writer = [IO.File]::Open($path, 'Append', 'Write', 'ReadWrite') } catch [IO.IOException] { $state.locks++; return }
    try { $writer.WriteByte(1) } finally { $writer.Dispose() }
    throw "Not locked: $path"
}
function Save-DraftFeed($assetId, $path) {
    if (($state.remote.assets | Where-Object id -EQ $assetId).name -cne 'latest.yml') { throw 'Wrong draft file.' }
    [IO.File]::WriteAllBytes($path, $feed)
}
function Get-Digest([byte[]]$bytes) {
    'sha256:' + [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}
function New-Pack($names, $contents = $data) {
    $buffer = [IO.MemoryStream]::new()
    $zip = [IO.Compression.ZipArchive]::new($buffer, 'Create', $true)
    foreach ($n in $names) {
        $entry = $zip.CreateEntry($n).Open()
        $entry.Write([Text.Encoding]::UTF8.GetBytes($contents[$n.Replace(' ','-')]))
        $entry.Dispose()
    }
    $zip.Dispose()
    return ,$buffer.ToArray()
}

$v = (Get-Content package.json -Raw | ConvertFrom-Json).version
$commit = 'a' * 40
$exe = "only-whispers-Setup-$v.exe"
$dmg = "only-whispers-$v-arm64.dmg"
$bundle = "only-whispers-$v-arm64-mac.zip"
$hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([Text.Encoding]::UTF8.GetBytes('synthetic')))
$data = @{
    $exe='synthetic'; "$exe.blockmap"='map'
    'latest.yml'=(@{version=$v;files=@(@{url=$exe;size=9;sha512=$hash});path=$exe;sha512=$hash} | ConvertTo-Json -Depth 4)
    $dmg='disk'; "$dmg.blockmap"='disk map'; $bundle='app'; "$bundle.blockmap"='zip map'; 'latest-mac.yml'='mac feed'
}
function Invoke-FakeGit {
    switch ($args[0]) {
        'rev-parse' { $commit }
        'status' { if ($case -eq 'dirty') { 'changed' } }
        'ls-remote' {
            if ($args -contains 'refs/heads/main') {
                if ($case -eq 'moved') { 'other' } else { "$commit`trefs/heads/main" }
            } elseif (++$state.tags -eq 2 -and $case -in 'late-tag','finish-tag') { 'tag exists' }
        }
        default { throw 'Unexpected git call.' }
    }
}
function Invoke-FakeApi($endpoint) {
    $base = 'repos/raythurnvoid/only-whispers'
    $remote = $state.remote
    switch ($endpoint) {
        "$base/actions/runs/101" { return $runInfo | ConvertTo-Json }
        "$base/actions/runs/101/attempts/$attempt/jobs" { return @{jobs=$jobList} | ConvertTo-Json -Depth 4 }
        "$base/actions/runs/101/artifacts" { return @{total_count=$live.Count;artifacts=$live} | ConvertTo-Json -Depth 5 }
        "$base/commits/v$v" { if ($case -eq 'mac-tag') { return 'wrong' }; return $commit }
        "$base/releases/tags/v$v" { return $remote | ConvertTo-Json -Depth 5 }
        "$base/releases" {
            $state.create++
            if ('draft=true' -notin $args -or "target_commitish=$commit" -notin $args -or "tag_name=v$v" -notin $args) { throw 'Wrong draft.' }
            if ($case -eq 'joint') { [Console]::WriteLine("draft=$($remote.id) tag=v$v commit=$commit") }
            return $remote | ConvertTo-Json -Depth 5
        }
        "$base/releases/901" {
            if ('PATCH' -in $args) {
                $state.publish++
                if (!$state.read -or 'make_latest=true' -notin $args -or 'draft=false' -notin $args) { throw 'Unchecked publish.' }
                return
            }
            $state.read++
            switch ($case) {
                'id' { $remote.id++ }
                'target' { $remote.target_commitish='other' }
                'duplicate' { $remote.assets[0]=$remote.assets[1] }
                'size' { $remote.assets[0].size++ }
                'digest' { ($remote.assets | Where-Object name -eq 'latest.yml').digest='changed' }
                'extra' { $remote.assets+=@{name='extra'} }
                'finish-late' { if ($state.read -eq 2) { ($remote.assets | Where-Object name -CEQ $dmg).digest='changed' } }
                'mac-lost' {
                    if ($state.read -eq 4) { ($remote.assets | Where-Object name -CEQ $state.sent[0]).digest='changed' }
                }
            }
            return $remote | ConvertTo-Json -Depth 5
        }
    }
    $prefix = "https://uploads.github.com/$base/releases/901/assets?name="
    if (!$endpoint.StartsWith($prefix) -or 'POST' -notin $args -or '--input' -notin $args) { throw "Unexpected API call $endpoint" }
    $n = $endpoint.Substring($prefix.Length)
    $path = $args[[array]::IndexOf($args, '--input') + 1]
    if ($n -cnotin $data.Keys -or [IO.Path]::GetFileName($path) -cne $n -or $n -in $remote.assets.name) { throw "Wrong upload $n" }
    if ($case -eq 'mac-interrupt' -and $state.sent.Count -eq 1) { throw 'Interrupted Mac upload.' }
    Assert-Locked $path
    $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
    try {
        $bytes = [byte[]]::new($stream.Length)
        $stream.ReadExactly($bytes)
    } finally { $stream.Dispose() }
    $state.sent += $n
    $digest = Get-Digest $bytes
    if ($n -ceq 'latest.yml') {
        $state.feed = $bytes
        [Text.Encoding]::UTF8.GetString($bytes) | & $Node -e '
          const info = require("js-yaml").load(require("fs").readFileSync(0, "utf8"));
          const file = require("./src/helpers/windows-update.cjs").verifyUpdate("only-whispers", info, process.env.TEST_PIN);
          if (file.sha512 !== process.argv[1]) throw Error("wrong installer");' $hash
        if ($LASTEXITCODE) { throw 'Wrong signed feed.' }
    } elseif ($digest -cne (Get-Digest ([Text.Encoding]::UTF8.GetBytes($data[$n])))) { throw "Changed bytes $n" }
    if ($case -eq 'joint') { [Console]::WriteLine("draft=901 $n $($bytes.Length) $digest") }
    $remote.assets += @{id=$state.sent.Count;name=$n;size=$bytes.Length;digest=$digest;state='uploaded'}
}

$reject = [ordered]@{
    'missing-mac'='artifact list'; 'swapped-mac'='Changed macos artifact'; 'duplicate-review'='artifact list'
    'expired'='Changed windows artifact'; 'wrong-size'='Changed macos artifact'; 'wrong-digest'='Changed windows artifact'
    'attempt'='reviewed Release'; 'run'='reviewed Release'; 'failed-job'='macos job'; 'missing-job'='windows job'
    'dirty'='clean checkout'; 'moved'='current main'; 'no-failure'='macos job'; 'failed-run'='reviewed Release'
    'damaged'='checksum'; 'no-map'='Incomplete macos'; 'duplicate-file'='Unexpected macos'; 'case'='Unexpected windows'
    'cancel-runner'='macos job'; 'cancel-step'='macos job'; 'cancel-missing'='macos job'; 'cancel-windows'='windows job'; 'cancel-joint'='macos job'
}
$draft = @{id='identity';target='identity';extra='draft assets';duplicate='changed release';digest='changed release';size='changed release';'late-tag'='already has'}
$finish = [ordered]@{
    'finish'='';'finish-first'='';'finish-tag'='already has';'finish-id'='identity';'finish-public'='identity';'finish-commit'='identity'
    'finish-none'='one signed feed';'finish-missing'='draft assets';'finish-file'='changed release';'finish-late'='changed release'
    'finish-feed'='non-zero exit';'finish-key'='non-zero exit';'finish-zero'='FinishDraft';'finish-mac'='Parameter set'
}
$complete = @{}
$cases = @('joint') + @($reject.Keys) + @($draft.Keys) + @('windows-first','no-runner','mac-cancel','mac-tag','mac-existing','mac-lost','mac-interrupt','mac-resume','mac-repeat') + @($finish.Keys)
foreach ($case in $cases) {
    $first = $case -in 'windows-first','no-failure','no-runner','cancel-runner','cancel-step','cancel-missing','cancel-windows','finish-first'
    $recover = $case.StartsWith('mac-')
    $attempt = if ($recover) { 2 } else { 1 }
    $options = @{}
    if ($first) { $options.WindowsFirst=$true }
    if ($recover) { $options.MacOnly=$true }
    if ($finish.Contains($case)) { $options.FinishDraft=if ($case -eq 'finish-zero') { 0 } else { 901 } }
    if ($case -eq 'finish-mac') { $options.MacOnly=$true }
    $runInfo = @{id=101;run_attempt=$attempt;head_sha=$commit;head_branch='main';status='completed';conclusion='success';event='workflow_dispatch';path='.github/workflows/release.yml'}
    $jobList = @(
        if (!$recover -and $case -ne 'missing-job') { @{name='windows';run_id=101;run_attempt=$attempt;head_sha=$commit;status='completed';conclusion='success';runner_id=1000004190;steps=@(@{name='Set up job'})} }
        @{name='macos';run_id=101;run_attempt=$attempt;head_sha=$commit;status='completed';conclusion='success';runner_id=1000004191;steps=@(@{name='Set up job'})}
    )
    if ($first -or $case -eq 'failed-run') { $runInfo.conclusion='failure' }
    if ($case -in 'failed-job','failed-run','windows-first','finish-first') { $jobList[-1].conclusion='failure' }
    # GitHub reports a job without a runner as cancelled, with runner ID 0 and an empty step list.
    $idle = if ($case -eq 'cancel-windows') { $jobList } elseif ($case -eq 'no-runner' -or $case -like '*cancel*') { $jobList[-1] }
    foreach ($j in $idle) { $j.conclusion='cancelled'; $j.runner_id=0; $j.steps=@() }
    if ($case -eq 'cancel-runner') { $jobList[-1].runner_id=1000004191 }
    if ($case -eq 'cancel-step') { $jobList[-1].steps=@(@{name='Set up job'}) }
    if ($case -eq 'cancel-missing') { $jobList=@($jobList[0]) }
    if ($case -eq 'attempt') { $runInfo.run_attempt++ }
    if ($case -eq 'run') { $runInfo.id++ }
    $winNames = @("only-whispers Setup $v.exe","only-whispers Setup $v.exe.blockmap",'latest.yml')
    $macNames = @($dmg,"$dmg.blockmap",$bundle,"$bundle.blockmap",'latest-mac.yml')
    if ($case -eq 'no-map') { $macNames = $macNames -cne "$bundle.blockmap" }
    if ($case -eq 'duplicate-file') { $macNames[1]=$dmg }
    if ($case -eq 'case') { $winNames[2]='Latest.yml' }
    $packs = @{[long]1=(New-Pack $winNames);[long]2=(New-Pack $macNames)}
    $live = @(foreach ($i in 1,2) {
        $p = $packs[[long]$i]
        @{name=@('windows','macos')[$i-1];id=$i;size_in_bytes=$p.Length;digest=(Get-Digest $p);expired=$false;workflow_run=@{id=101;head_sha=$commit}}
    })
    $records = if ($recover) { $live[1] } elseif ($first) { $live[0] } else { $live }
    if ($case -eq 'duplicate-review') { $records=@($live[0],$live[0]) }
    $reviewPath = Join-Path $temp 'review.json'
    @{run_id=101;head_sha=$commit;run_attempt=$attempt;artifacts=@($records)} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $reviewPath
    switch ($case) {
        'missing-mac' { $live=@($live[0]) }
        { $_ -in 'windows-first','no-runner','finish-first' } { $live=@($live[0]) }
        'swapped-mac' { $live[1].id=3; $packs[[long]3]=$packs[[long]2] }
        'expired' { $live[0].expired=$true }
        'wrong-size' { $live[1].size_in_bytes++ }
        'wrong-digest' { $live[0].digest=$live[1].digest }
        'damaged' { $packs[[long]2][0]=0 }
    }
    $remote = @{id=901;draft=$true;prerelease=$false;tag_name="v$v";target_commitish=$commit;assets=@()}
    if ($recover) { $remote=$prior; $remote.draft=$false }
    if ($case -in 'mac-tag','mac-existing','mac-lost') { $remote=$prior.Clone() }
    if ($case -eq 'mac-existing') { $remote.assets+=@{name=$bundle;size=3;state='uploaded';digest='changed'} }
    if ($finish.Contains($case)) {
        # Start from the complete draft of an earlier case.
        $remote, $feed = $complete[$(if ($first) { 'windows-first' } else { 'joint' })]
        $remote = $remote.Clone()
        $remote.assets = @($remote.assets | ForEach-Object { $_.Clone() })
        $text = [Text.Encoding]::UTF8.GetString($feed)
        switch ($case) {
            'finish-id' { $remote.id++ }
            'finish-public' { $remote.draft=$false }
            'finish-commit' { $remote.target_commitish='other' }
            'finish-none' { $remote.assets=@($remote.assets | Where-Object name -CNE 'latest.yml') }
            'finish-missing' { $remote.assets=@($remote.assets | Where-Object name -CNE $dmg) }
            'finish-file' { ($remote.assets | Where-Object name -CEQ $exe).digest='changed' }
            'finish-feed' { $text += "tag: v9.9.9`n" }
            'finish-key' { $text = $text -replace '(?m)^updateSignature: .*$', "updateSignature: $([Convert]::ToBase64String([byte[]](,1 * 64)))" }
        }
        $feed = [Text.Encoding]::UTF8.GetBytes($text)
    }
    $state = @{remote=$remote;sign=0;create=0;publish=0;read=0;sent=@();locks=0;tags=0}
    $errorText = $where = ''
    try { & $publisher -RunId 101 -ReviewFile $reviewPath @options } catch { $errorText=$_.Exception.Message; $where=$_.ScriptStackTrace }
    $sent = $state.sent.Count
    $trace = "$case sign=$($state.sign) draft=$($state.create) sent=$sent reads=$($state.read) published=$($state.publish) locks=$($state.locks) $errorText"
    if ($reject.Contains($case)) {
        if ($state.sign -or $state.create -or $sent -or $state.publish -or $errorText -notmatch $reject[$case]) { throw "Expected rejection before signing: $trace $where" }
    } elseif ($recover) {
        $expected = @{'mac-cancel'=0;'mac-tag'=0;'mac-existing'=0;'mac-lost'=4;'mac-interrupt'=1;'mac-resume'=4;'mac-repeat'=0}
        $trace += " files=$($state.sent -join ',')"
        if ($state.sign -or $state.create -or $state.publish -or $sent -ne $expected[$case] -or
            $state.read -ne $sent -or ($case -ne 'mac-resume' -and 'latest-mac.yml' -in $state.sent) -or
            ($case -eq 'mac-cancel' -and $errorText -ne 'Unexpected macos job.') -or
            ($case -eq 'mac-tag' -and $errorText -ne 'Wrong release tag.') -or
            ($case -eq 'mac-existing' -and $errorText -ne "Missing or changed release file: $bundle.") -or
            ($case -eq 'mac-lost' -and $errorText -ne "Missing or changed release file: $($state.sent[0]).") -or
            ($case -eq 'mac-interrupt' -and $errorText -ne 'Interrupted Mac upload.') -or
            ($case -in 'mac-resume','mac-repeat' -and ($errorText -or $remote.assets.Count -ne 8)) -or
            ($case -eq 'mac-resume' -and $state.sent[-1] -cne 'latest-mac.yml')) { throw "Recovery: $trace $where" }
    } elseif ($finish.Contains($case)) {
        $count = if ($first) { 3 } else { 8 }
        $public = [int]!$finish[$case]
        if ($state.sign -or $state.create -or $sent -or $state.publish -ne $public -or ($errorText -and $public) -or
            $errorText -notmatch $finish[$case] -or ($public -and ($state.read -ne 2 -or $state.tags -ne 2 -or
            $state.locks -ne ($count + $live.Count)))) { throw "Finish: $trace $where" }
    } else {
        $count = if ($first) { 3 } else { 8 }
        if ($state.sign -ne 1 -or $state.create -ne 1 -or $sent -ne $count -or $state.tags -ne 2) { throw "Wrong stage: $trace $where" }
        if ($draft.Contains($case)) {
            if ($state.publish -or $errorText -notmatch $draft[$case]) { throw "Expected draft rejection: $trace $where" }
        } elseif ($errorText -or $state.publish -ne 1 -or $state.locks -ne (2*$count + $live.Count)) { throw "Publish: $trace $where" }
        if ($first) { $prior=$remote }
        if (!$draft.Contains($case)) { $complete[$case]=$remote.Clone(), $state.feed }
    }
    if (Get-ChildItem -LiteralPath $temp -Filter 'only-whispers-release-*') { throw 'Left temporary files.' }
    "PASS $trace"
}
$key.Dispose()
