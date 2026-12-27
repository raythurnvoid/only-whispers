# Windows updates

The Windows publisher signs update metadata. Windows may still show an unknown publisher warning for the installer. Only versions with the public key in `src/helpers/windows-update.pem` check this signature. An older client gets its first upgrade through its existing GitHub and checksum checks.

## Release

Check compatibility first. A private build using the public feed can take a higher public version, even if it loses features. Do not publish a conflicting release until those clients are on a compatible build or a separate feed and cache.

1. Use a new stable version in `package.json`. Check the Test run for that commit on main. Run `gh workflow run release.yml --ref main`. This builds artifacts only. Check the Windows job and the Mac signing checks.
2. On the trusted Windows publisher, use a clean checkout of that exact commit with Node 24, pnpm, PowerShell 7.4 or newer and GitHub CLI. Run `vp env exec pnpm install --frozen-lockfile`.
3. To publish, run `pwsh -NoProfile -File scripts/publish-release.ps1 -RunId <run-id>`. It checks the workflow commit and artifact hashes, renames the installer and blockmap to match the feed, checks the installer, signs and rechecks the feed. It checks the draft ID, tag, commit and all uploaded files before marking it latest. If interrupted, check the release state first. Keep an incomplete draft hidden. Have the release owner resolve it and check the tag before starting a fresh draft. Never publish it by hand.
4. If the Mac job failed, Windows can go first. Run `gh run rerun <run-id> --failed`. After the Mac checks pass, repeat step 3 with `-MacOnly` to add just the Mac files to that tag. After an interruption, repeat the same command. It reuses matching files and adds the Mac feed last. If a file is incomplete or differs, stop and ask the release owner to resolve it.

## Identity and recovery

The existing identity lives under the Windows LocalApplicationData folder in `ElectronUpdateSigning/only-whispers/windows-v1.dpapi`. Windows DPAPI protects it for the publisher account. Only the public key belongs in Git. Never run setup for each release. The one-time setup script refuses an existing identity folder or pin.

Keep recovery of the original Windows account, DPAPI profile and protected file separate from development. If the key is unavailable, stop releases. Restore the original identity through the publisher's recovery process and check the public key against the pin. A fresh key cannot update existing clients. If recovery is impossible, distribute a separately trusted manual installer with a new pin. Do not add an unsigned fallback.

## Format

The top-level `updateSignature` in `latest.yml` is a base64 P-256 ECDSA signature using SHA-256 and 64-byte IEEE P1363 encoding. The UTF-8 input has one line each for `electron-windows-update-v1`, `only-whispers`, the version without the tag prefix, the exact installer name, the decimal byte count and the base64 SHA-512. Each line ends with LF. The blockmap helps Electron download parts of the file. The updater checks the complete result and checks again before install.
