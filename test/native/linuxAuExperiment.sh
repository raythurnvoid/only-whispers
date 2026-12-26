#!/usr/bin/env bash
# One CI experiment. The only media is an invented AU sample.
set -euo pipefail
umask 077
ulimit -c 0
export LC_ALL=C
test "$(uname -m)" = x86_64
test "$(id -u)" != 0
test "$(cat .nvmrc)" = 24
repo=$PWD
root=$(mktemp -d "$(realpath "$RUNNER_TEMP")/au.XXXXXXXX")
[[ $root =~ ^/[a-zA-Z0-9_./-]+$ && $root != "$repo"/* ]]
empty="$root/empty"
mkdir "$empty"
check_packages() {
  local packages writes
  packages=$(find "$repo" "$root" -name node_modules -print -quit) || return 1
  writes=$(find "$empty" -mindepth 1 -print -quit) || return 1
  [[ -z "$packages$writes" ]] || return 1
  git -C "$repo" diff --quiet HEAD -- || return 1
  echo 'AU no app dependencies, empty working directory and clean tracked checkout'
}
trap 'result=$?; check_packages || exit 1; exit "$result"' EXIT
check_packages
unset NODE_PATH NODE_OPTIONS
vp=$(command -v vp)
[[ $vp == /* ]]
cd "$empty"
node_version=$("$vp" env exec --node 24.22.3 node --version)
test "$node_version" = v24.22.3
echo "AU Node $node_version"
check_packages
cd "$repo"
export TMPDIR="$root" GNUPGHOME="$root/keys"
mkdir -p "$GNUPGHOME" "$root/lab/test/native" "$root/checks"
harness="$root/lab/test/native/linuxPhoneImport.js"
# Use the original suite without the later diagnostic fallback.
test "$(git rev-parse HEAD^)" = 854d161e5acbea5e24178fc48ee40ffb47223836
test "$(git rev-parse HEAD~6)" = b3b0e65dd6682f5d08ee5d5baaba1471902b3f0e
git show b3b0e65dd6682f5d08ee5d5baaba1471902b3f0e:test/native/linuxPhoneImport.js > "$harness"
launcher=resources/linux-phone-import.c
probe=test/native/linuxPhoneImport.c

verify() {
  test "$(sha256sum "$1" | cut -d' ' -f1)" = "$2"
  echo "AU verified $(basename "$1") $(stat -c %s "$1") $2"
}
verify "$launcher" f6910fde85cc33e6d8f2288c3e4652ba3a43a3ade23b93b87e235cbbe3b18124
verify "$probe" 2b0565eb5cd91d77954b0c3eeeaad6cec8a4ce7765f37bc57dce2c31549117a4
verify "$harness" 23e589516396eb1116ba3f5d97c40b6e060d0256815cbdc39c9da867d5ad77d1
awk '
  /^    char \*const args\[\] = \{/ {skip=1; print "    char *const args[] = {\"ffmpeg\", \"-version\", NULL};"}
  /^    char \*const env\[\] = / {skip=0}
  !skip
' "$launcher" > "$root/startup.c"
verify "$root/startup.c" bee22ba97304c886742238af637d02535573fb41a1fddfa242c8bfbbf08dc156
cd "$root"

fetch() {
  local status
  status=$(curl -q -fsS --proto '=https' --max-filesize "$3" --max-time 60 -o "$2" -w '%{http_code}' "$1")
  test "$status" = 200
  test "$(stat -c %s "$2")" = "$3"
  verify "$2" "$4"
}

archive=ffmpeg-8.1.4.tar.xz
fetch https://ffmpeg.org/ffmpeg-devel.asc devel.asc 1709 397b3becedcd5a98769967ff1ff8501ddc89f8368b8f766e4701377d7dbaabe5
fetch "https://ffmpeg.org/releases/$archive.asc" "$archive.asc" 520 d794de75a9c52410b1c4bcebcd71ce1605e1745abcd210c3ffeb346f4ddce819
fetch "https://ffmpeg.org/releases/$archive" "$archive" 11782376 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
gpg --no-options --batch --no-autostart --dearmor -o "$root/devel.gpg" devel.asc
gpgv --keyring "$root/devel.gpg" --status-fd 1 "$archive.asc" "$archive" > release.status 2>release.err
awk '$2=="VALIDSIG" && $NF=="FCF986EA15E6E293A5644F10B4322F04D67658D8" {ok=1} END{exit !ok}' release.status
echo 'AU FFmpeg 8.1.4 release signature verified'

base=https://snapshot.ubuntu.com/ubuntu/20261201T000000Z
fetch "$base/dists/noble/InRelease" InRelease 255850 cdb2f31d809f589719a53c6ad15f255b27569c4059542ada282aaa21b8e164b0
gpgv --keyring /usr/share/keyrings/ubuntu-archive-keyring.gpg --status-fd 1 InRelease > noble.status 2>noble.err
awk '$2=="VALIDSIG" && $3=="F6ECB3762474EDA9D21B7022871920D1991BC93C" {ok=1} END{exit !ok}' noble.status
for field in 'Origin: Ubuntu' 'Suite: noble' 'Codename: noble'; do grep -Fxq "$field" InRelease; done
index=universe/binary-amd64/Packages.gz
digest=ce57756edcce0a5f7993ceb89057e1510148e04e3b85a066d780e4bc00485c8a
awk -v path="$index" -v hash="$digest" '$1==hash && $2==19315644 && $3==path {ok=1} END{exit !ok}' InRelease
echo 'AU Ubuntu noble archive signature and index reference verified'
fetch "$base/dists/noble/$index" Packages.gz 19315644 "$digest"
gzip -dc Packages.gz | awk -v RS='' '$1=="Package:" && $2~/^musl(-dev|-tools)?$/ {print > ($2 ".meta")}'
while read -r name size hash; do
  file="pool/universe/m/musl/${name}_1.2.4-2_amd64.deb"
  for field in "Package: $name" "Version: 1.2.4-2" "Architecture: amd64" "Filename: $file" "Size: $size" "SHA256: $hash"; do
    grep -Fxq "$field" "$name.meta"
  done
  if [[ $name != musl ]]; then grep -Fxq 'Source: musl' "$name.meta"; fi
  fetch "$base/$file" "$name.deb" "$size" "$hash"
done <<'PACKAGES'
musl 415772 9f0883c20b4b746e05e947bafd99cb933f5494ffaaa6fcd360cbe1fbcf264883
musl-dev 615590 4b451ecb6a0f8469883058cf22a807f3bd9cc16d115cc08b7efc35fe8eb44db2
musl-tools 5540 46c01d212d3eb3a1322693089037f0a5c92383a089d39c392db3c86c19ffb229
PACKAGES
echo 'AU musl 1.2.4-2 amd64 all signed records and files verified'
for name in musl musl-dev musl-tools; do dpkg-deb -x "$name.deb" toolchain; done
tar -xJf "$archive" --no-same-owner

# Relocate the package's compiler paths inside this job. Never install the packages.
spec=toolchain/usr/lib/x86_64-linux-musl/musl-gcc.specs
sed "s|/usr/|$root/toolchain/usr/|g" "$spec" > musl.specs
printf '%s\n' '#!/bin/sh' 'exec gcc "$@" -specs="'"$root"'/musl.specs" -static' > musl-cc
chmod 700 musl-cc
echo "AU compiler $(gcc -dumpmachine) $(gcc -dumpfullversion)"
echo "AU linker $(ld --version | sed -n '1p')"
cflags=(-std=c11 -O2 -Wall -Wextra -Werror)
cc "${cflags[@]}" "$repo/$launcher" -o launcher
cc "${cflags[@]}" startup.c -o startup
cc "${cflags[@]}" -static -pthread "$repo/$probe" -o probe
echo 'AU launcher, fixed startup helper and static probe compiled'
cd ffmpeg-8.1.4
flags=(--disable-autodetect --disable-network --disable-doc --disable-debug
       --disable-everything --disable-avdevice --disable-ffplay --disable-ffprobe
       --disable-x86asm --disable-shared --enable-static --extra-ldflags=-static
       --enable-pthreads --enable-protocol=fd,pipe --enable-demuxer=au
       --enable-decoder=pcm_s16be --enable-encoder=pcm_s16be --enable-muxer=pcm_s16be
       --enable-filter=aresample)
echo "AU configuration --cc=musl-cc ${flags[*]}"
start=$SECONDS
./configure --cc="$root/musl-cc" "${flags[@]}" > "$root/configure.log" 2>&1
awk '$1=="#define" && $3=="1" && $2~/^CONFIG_/ {print $2}' config_components.h | sort > "$root/enabled"
echo "AU enabled $(paste -sd, "$root/enabled")"
for part in FFMPEG STATIC SWRESAMPLE; do grep -Fxq "#define CONFIG_$part 1" config.h; done
for part in NETWORK SHARED GPL NONFREE AVDEVICE; do grep -Fxq "#define CONFIG_$part 0" config.h; done
for part in FD_PROTOCOL PIPE_PROTOCOL AU_DEMUXER PCM_S16BE_DECODER PCM_S16BE_ENCODER PCM_S16BE_MUXER ARESAMPLE_FILTER; do
  grep -Fxq "CONFIG_$part" "$root/enabled"
done
# The other eleven filters are selected by the command itself.
if grep -Ev '^CONFIG_((FD|PIPE)_PROTOCOL|AU_DEMUXER|PCM_S16BE_(DECODER|ENCODER|MUXER)|(ARESAMPLE|AFORMAT|ANULL|ATRIM|CROP|FORMAT|HFLIP|NULL|ROTATE|TRANSPOSE|TRIM|VFLIP)_FILTER)$' "$root/enabled"; then exit 1; fi
make -j2 ffmpeg > "$root/build.log" 2>&1
echo "AU build $((SECONDS-start)) seconds"
ffmpeg=$PWD/ffmpeg
echo "AU ffmpeg $(stat -c %s ffmpeg) bytes $(sha256sum ffmpeg | cut -d' ' -f1)"
readelf -W -h -l -d ffmpeg > "$root/layout"
grep -Eq 'Class: +ELF64$' "$root/layout"
grep -Eq 'Machine: +Advanced Micro Devices X86-64$' "$root/layout"
if grep -Eq 'INTERP|NEEDED' "$root/layout"; then exit 1; fi
echo "AU ELF64 AMD64 no INTERP or NEEDED, $(awk '/Type:/{print $2}' "$root/layout"), $(grep -c '^  LOAD ' "$root/layout") LOAD segments"

cd "$empty"
check_packages
failed=0
cat > "$root/direct.cjs" <<'JS'
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [root, ffmpeg] = process.argv.slice(2);
const cwd = root + "/checks";
const input = cwd + "/input";
const args = [
  "-hide_banner -nostdin -nostats -loglevel quiet -threads 1 -filter_threads 1",
  "-xerror -abort_on empty_output -protocol_whitelist fd -format_whitelist",
  "aac,ac3,aiff,amr,amrnb,amrwb,ape,asf,au,avi,caf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv",
  "-i fd: -map 0:a:0 -vn -sn -dn -map_metadata -1 -map_metadata:s:a -1",
  "-map_chapters -1 -threads 1 -ac 1 -ar 16000 -c:a pcm_s16be -f s16be pipe:1",
].join(" ").split(" ");
function measure(label, direct, pcm, reference) {
  const fd = fs.openSync(input, "r");
  const suite = !direct && !!pcm;
  const extra = suite ? fs.openSync(cwd + "/other", "r") : null;
  try {
    const file = direct ? ffmpeg : root + (suite ? "/launcher" : "/startup");
    const params = direct ? (pcm ? args : ["-version"]) : [ffmpeg];
    const r = spawnSync(file, params, {
      argv0: direct ? "ffmpeg" : file, cwd,
      env: suite ? { FIXTURE_ONLY: "must not reach decoder" } : {},
      stdio: suite ? [fd, "pipe", "pipe", extra] : [fd, "pipe", direct ? fd : "pipe"],
      timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    const output = r.stdout;
    const clean = !r.error && !r.signal && r.status === 0 && !r.stderr?.length && !!output?.length;
    const expected = pcm || reference;
    const equal = !!expected && !!output && output.equals(expected);
    const version = !pcm && !!output?.toString("latin1").startsWith("ffmpeg version 8.1.4 ") &&
      output.at(-1) === 10;
    const pass = clean && (pcm ? equal : version && (direct || equal));
    console.log("AU", label, "exit", r.status, "signal", r.signal, "error", !!r.error,
      "bytes", output?.length ?? -1, "stderr", r.stderr?.length ?? 0, "equal", direct && !pcm ? "reference" : equal, "pass", pass);
    if (!pass) process.exitCode = 1;
    return pass ? output : null;
  } finally {
    fs.closeSync(fd);
    if (extra !== null) fs.closeSync(extra);
  }
}
fs.writeFileSync(input, "", { flag: "wx" });
const reference = measure("direct version", true);
measure("protected version", false, null, reference);
const header = Buffer.from("2e736e6400000018ffffffff0000000300003e8000000001", "hex");
const pcm = Buffer.alloc(3200);
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16BE(i - 1600, i);
fs.writeFileSync(input, Buffer.concat([header, pcm]));
measure("direct sample", true, pcm);
fs.writeFileSync(cwd + "/other", "A", { flag: "wx" });
measure("protected sample", false, pcm);
JS
"$vp" env exec --node 24.22.3 node "$root/direct.cjs" "$root" "$ffmpeg" || failed=1
check_packages
if "$vp" env exec --node 24.22.3 node "$harness" "$root/launcher" "$root/probe" "$ffmpeg" "$root/checks" > "$root/check.log" 2>&1 &&
   grep -Fxq 'Linux phone import checks passed' "$root/check.log"; then
  echo 'AU original probes, refusals, cancellation, protected 3200 bytes and invalid input passed'
else
  echo 'AU original suite failed'
  grep -Eo 'linuxPhoneImport.js:[0-9]+:[0-9]+|SIG(SEGV|ABRT|KILL|SYS|ILL|BUS|PIPE)' "$root/check.log" || true
  failed=1
fi
exit "$failed"
