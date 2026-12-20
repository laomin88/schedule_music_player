#!/bin/bash
# Build the Linux x86-64 audio-only FFmpeg on the build host, never on the NAS.
set -euo pipefail
cache=$1
dest=$2
version=8.1.4
mkdir -p "$cache" "$dest"
recipe=$(shasum -a 256 "$0" | cut -d' ' -f1)
install_decoder() {
    install -m 755 "$cache/ffmpeg" "$dest/ffmpeg"
    install -m 644 "$cache/COPYING.LGPLv2.1" "$dest/FFmpeg-LICENSE"
    install -m 644 "$0" "$dest/build-alsa.sh"
}
if [[ -f "$cache/$recipe.sha256" ]] && (cd "$cache" && shasum -a 256 -c "$recipe.sha256"); then
    install_decoder
    exit 0
fi

download() {
    if [[ ! -f "$cache/$1" ]]; then
        curl -fsSL --retry 2 --max-time 240 "$2" -o "$work/$1"
        echo "$3  $work/$1" | shasum -a 256 -c -
        mv "$work/$1" "$cache/$1"
    fi
    echo "$3  $cache/$1" | shasum -a 256 -c -
}

work=$(mktemp -d "${TMPDIR:-/tmp}/tingyu-ffmpeg.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
download "ffmpeg-$version.tar.xz" "https://ffmpeg.org/releases/ffmpeg-$version.tar.xz" \
    8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
base=https://deb.debian.org/debian/pool/main/a/alsa-lib
download libasound2.deb "$base/libasound2_1.2.8-1+b1_amd64.deb" \
    44c77b076a7b11ae99712439022d822245b1994c435da564ebd320bb676faf4c
download libasound2-dev.deb "$base/libasound2-dev_1.2.8-1+b1_amd64.deb" \
    6eddd5b43c03cdd769f6b6f4506abcbc84c19d4bada2b3036d1fd921a9875d7a

# Link against the system libasound.so.2 ABI. Do not replace ALSA or its plugins.
mkdir "$work/root" "$work/tools"
for package in libasound2 libasound2-dev; do
    ar -p "$cache/$package.deb" data.tar.xz | tar -xJf - -C "$work/root"
done
tar -xJf "$cache/ffmpeg-$version.tar.xz" -C "$work"
if [[ $(zig version 2>/dev/null || true) != 0.13.0 ]]; then
    uv pip install --target "$work/compiler" ziglang==0.13.0
    export PATH="$work/compiler/ziglang:$PATH"
fi
export PATH="$work/tools:$PATH" TINGYU_SYSROOT="$work/root/usr"
unset CFLAGS CPPFLAGS LDFLAGS
cat > "$work/tools/tingyu-cc" <<'CC'
#!/bin/sh
case "$*" in
    -v|--version) exec zig cc -target x86_64-linux-gnu.2.31 --version ;;
    "-?"|--vsn) exit 1 ;;
esac
exec zig cc -target x86_64-linux-gnu.2.31 -I"$TINGYU_SYSROOT/include" \
    -L"$TINGYU_SYSROOT/lib/x86_64-linux-gnu" "$@"
CC
for tool in ar ranlib; do
    printf '#!/bin/sh\nexec zig %s "$@"\n' "$tool" > "$work/tools/tingyu-$tool"
done
chmod 755 "$work/tools"/tingyu-*
(
    cd "$work/ffmpeg-$version"
    ./configure --enable-cross-compile --target-os=linux --arch=x86_64 \
        --cc=tingyu-cc --ar=tingyu-ar --ranlib=tingyu-ranlib --pkg-config=false \
        --disable-autodetect --disable-asm --disable-doc --disable-debug --disable-stripping --extra-ldflags=-s \
        --disable-network --disable-ffprobe --disable-ffplay --disable-everything --enable-ffmpeg \
        --enable-alsa --enable-outdev=alsa --enable-protocol=file \
        --enable-demuxer=mp3,flac,ogg,wav,aac,mov,matroska,asf \
        --enable-parser=aac,aac_latm,ac3,flac,mpegaudio,opus,vorbis \
        --enable-decoder=mp1,mp2,mp3,mp3float,flac,vorbis,opus,aac,aac_latm,alac,ac3,eac3,wmav1,wmav2,wmapro,wmalossless,pcm_s16le,pcm_s24le,pcm_s32le,pcm_s16be,pcm_s24be,pcm_f32le,pcm_f64le,pcm_u8,pcm_alaw,pcm_mulaw,adpcm_ima_wav,adpcm_ms \
        --enable-encoder=pcm_s16le --enable-filter=aresample,volume,atempo
    # The target glibc exports an obsolete sysctl symbol without its header.
    sed -i.bak 's/^#define HAVE_SYSCTL 1$/#define HAVE_SYSCTL 0/' config.h
    grep -q '^#define CONFIG_ALSA_OUTDEV 1$' config_components.h
    make -j${JOBS:-4} ffmpeg
    cp ffmpeg COPYING.LGPLv2.1 "$cache/"
)
(cd "$cache" && shasum -a 256 ffmpeg COPYING.LGPLv2.1 > "$recipe.sha256")
install_decoder
