# Windows updates

The Windows publisher signs update metadata. Windows may still show an unknown publisher warning for the installer. Only versions with the public key in `src/helpers/windows-update.pem` check this signature. An older client gets its first upgrade through its existing GitHub and checksum checks.

## Release

Check compatibility first. A private build using the public feed can take a higher public version, even if it loses features. Do not publish a conflicting release until those clients are on a compatible build or a separate feed and cache.

1. Use a new stable version in `package.json`. Check the Test run for that commit on main. Run `gh workflow run release.yml --ref main` to build only. Check both jobs and the Mac signing checks. Review the Windows installer, Mac arm64 ZIP and DMG, all three blockmaps and both feeds. Compare each downloaded archive's size and SHA-256 with its upload record.
2. The run-wide artifact list has no attempt number. Before creating the review file, match each archive's ID, name, size and SHA-256 to the upload log for its platform job in the reviewed attempt. Stop if any link is missing or differs. Never mix attempts in one review.
   Save the approved values in a trusted local JSON file outside Git. Include numeric `run_id` and `run_attempt`, the full commit `head_sha` and an `artifacts` array with one record each for `windows` and `macos`. Each record needs `name`, numeric `id` and `size_in_bytes`, and `digest` (`sha256:` followed by 64 lowercase hex digits). Keep this record independent of the live list. A new commit or attempt requires a new review.
3. Use a clean checkout of that exact main commit on the trusted Windows publisher with Node 24, pnpm, PowerShell 7.4 or newer and GitHub CLI. Run `vp env exec pnpm install --frozen-lockfile`.
4. After approval, run `pwsh -NoProfile -File scripts/publish-release.ps1 -RunId <run-id> -ReviewFile <absolute-path-to-review.json>`. This requires both successful jobs from that attempt and both approved archives. It replaces spaces with hyphens in the Windows installer and blockmap names, checks the installer, signs and rechecks `latest.yml`. Only that feed changes bytes. It checks the draft ID, tag, commit and all eight uploaded names, sizes and hashes before marking it Latest in the same call.

If interrupted, check the release state first. Keep an incomplete draft hidden. Have the release owner resolve it and check the tag before starting a fresh draft. Never publish it by hand.

If only the last call failed, a complete draft stays hidden. Do not run the script again, since it would sign the feed again and start a second draft. Finish this draft instead:

1. Check the whole draft. It must have the expected ID, tag name and commit, and it must not be a prerelease. All eight files must be there, with state `uploaded`. Compare the size and SHA-256 of seven of them with the files from the reviewed archives. Download `latest.yml`. It must match the reviewed feed plus an `updateSignature` that the public key in the app accepts.
2. Check that the tag does not exist yet, that main is still at the release commit and that there is no other draft.
3. Get approval from the release owner for this draft ID and this one call.
4. Repeat steps 1 and 2, then send only the last call of the script: `gh api repos/raythurnvoid/only-whispers/releases/<draft-id> -X PATCH -F draft=false -f make_latest=true`.
5. Read the release state, also if this call reports an error. Check the public files without a login.

### Separate release after a Mac failure

Only with separate approval, if Windows succeeded and the Mac job failed, use the command in step 4 with `-WindowsFirst` and only the approved Windows record in `artifacts`. A missing Mac archive alone does not qualify. A Mac job that GitHub cancelled because it never got a runner also qualifies. It has runner ID 0 and no steps.

Run `gh run rerun <run-id> --failed`. It also restarts a Mac job that was cancelled without a runner. After the Mac checks pass, review the new attempt and its Mac archive. Use the same clean tagged commit and run ID with `-MacOnly` and a new review file containing only the approved Mac record. It reuses matching uploads and adds the Mac feed last. After an interruption, repeat that recovery command. If a file is incomplete or differs, stop and ask the release owner to resolve it.

## Identity and recovery

The existing identity lives under the Windows LocalApplicationData folder in `ElectronUpdateSigning/only-whispers/windows-v1.dpapi`. Windows DPAPI protects it for the publisher account. Only the public key belongs in Git. Never run setup for each release. The one-time setup script refuses an existing identity folder or pin.

Keep recovery of the original Windows account, DPAPI profile and protected file separate from development. If the key is unavailable, stop releases. Restore the original identity through the publisher's recovery process and check the public key against the pin. A fresh key cannot update existing clients. If recovery is impossible, distribute a separately trusted manual installer with a new pin. Do not add an unsigned fallback.

## Format

The top-level `updateSignature` in `latest.yml` is a base64 P-256 ECDSA signature using SHA-256 and 64-byte IEEE P1363 encoding. The UTF-8 input has one line each for `electron-windows-update-v1`, `only-whispers`, the version without the tag prefix, the exact installer name, the decimal byte count and the base64 SHA-512. Each line ends with LF. The blockmap helps Electron download parts of the file. The updater checks the complete result and checks again before install.
