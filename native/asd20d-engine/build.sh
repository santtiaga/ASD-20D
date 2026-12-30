#!/bin/sh
# SPDX-License-Identifier: MIT
# Build asd20d-engine for BMW MGU (Linux x86-64, GLIBC <= 2.17, zero libm).
set -eu
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
OUT="prebuilt"
mkdir -p "$OUT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

CFLAGS="-std=c11 -O2 -Wall -Wextra -Werror -fno-stack-protector -fno-pie -U_FORTIFY_SOURCE"

gcc -c -o "$TMP/start.o" src/glibc217.S
gcc -c $CFLAGS -Isrc -o "$TMP/dsp.o" src/asd20d_dsp.c
gcc -c $CFLAGS -Isrc -o "$TMP/cp.o" src/carplay_client.c
gcc -c $CFLAGS -Isrc -include src/symver.h -o "$TMP/svc.o" src/service.c

# Build versioned stub libraries so binaries linked on glibc 2.34+ hosts keep
# genuine DT_NEEDED / .gnu.version_r entries for libpthread.so.0 and libdl.so.2
# as required by BMW MGU (glibc 2.24-2.28).
cat > "$TMP/libpthread.ver" << 'EOF'
GLIBC_2.2.5 { global: pthread_create; pthread_detach; pthread_setschedparam; pthread_mutex_lock; pthread_mutex_unlock; pthread_self; local: *; };
GLIBC_2.3.2 { global: pthread_cond_wait; pthread_cond_signal; } GLIBC_2.2.5;
EOF
cat > "$TMP/libpthread_stub.c" << 'EOF'
void pthread_create(void) {}
void pthread_detach(void) {}
void pthread_setschedparam(void) {}
void pthread_mutex_lock(void) {}
void pthread_mutex_unlock(void) {}
void pthread_self(void) {}
void pthread_cond_wait(void) {}
void pthread_cond_signal(void) {}
EOF
gcc -shared -fPIC -nostdlib -Wl,-soname,libpthread.so.0 -Wl,--version-script="$TMP/libpthread.ver" \
    -o "$TMP/libpthread.so.0" "$TMP/libpthread_stub.c"

cat > "$TMP/libdl.ver" << 'EOF'
GLIBC_2.2.5 { global: dlopen; dlsym; dlerror; dlclose; local: *; };
EOF
cat > "$TMP/libdl_stub.c" << 'EOF'
void dlopen(void) {}
void dlsym(void) {}
void dlerror(void) {}
void dlclose(void) {}
EOF
gcc -shared -fPIC -nostdlib -Wl,-soname,libdl.so.2 -Wl,--version-script="$TMP/libdl.ver" \
    -o "$TMP/libdl.so.2" "$TMP/libdl_stub.c"

gcc -nostartfiles -no-pie -o "$OUT/asd20d-engine" \
    "$TMP/start.o" "$TMP/dsp.o" "$TMP/cp.o" "$TMP/svc.o" \
    -Wl,--no-as-needed "$TMP/libpthread.so.0" "$TMP/libdl.so.2" -Wl,--as-needed -s

python3 "$ROOT/tools/set_elf_interpreter.py" "$OUT/asd20d-engine"

DYN="$(readelf -d "$OUT/asd20d-engine")"
VERN="$(readelf -V "$OUT/asd20d-engine")"

# Verify zero libm dependency
if printf '%s\n' "$DYN" | grep -q 'libm\.so'; then
    echo "ERROR: unexpected libm dependency!" >&2
    rm -f "$OUT/asd20d-engine"
    exit 1
fi

# Verify no /tmp/ or RPATH/RUNPATH leaked
if printf '%s\n' "$DYN" | grep -qE '/tmp/|RPATH|RUNPATH'; then
    echo "ERROR: unexpected RPATH/RUNPATH or /tmp/ reference!" >&2
    printf '%s\n' "$DYN" >&2
    rm -f "$OUT/asd20d-engine"
    exit 1
fi

# Verify required DT_NEEDED entries
for lib in 'libpthread\.so\.0' 'libdl\.so\.2' 'libc\.so\.6'; do
    if ! printf '%s\n' "$DYN" | grep -q "Shared library: \[${lib}\]"; then
        echo "ERROR: missing NEEDED library matching ${lib}!" >&2
        printf '%s\n' "$DYN" >&2
        rm -f "$OUT/asd20d-engine"
        exit 1
    fi
done

# Verify separate .gnu.version_r File entries
for lib in 'libpthread\.so\.0' 'libdl\.so\.2' 'libc\.so\.6'; do
    if ! printf '%s\n' "$VERN" | grep -q "File: ${lib}"; then
        echo "ERROR: missing .gnu.version_r File entry matching ${lib}!" >&2
        printf '%s\n' "$VERN" >&2
        rm -f "$OUT/asd20d-engine"
        exit 1
    fi
done

# Verify all required GLIBC versions are <= 2.17
BAD=$(objdump -T "$OUT/asd20d-engine" | grep -o 'GLIBC_[0-9.]*' | sort -uV | awk -F'[_.]' '$2 > 2 || ($2 == 2 && $3 > 17)')
if [ -n "$BAD" ]; then
    echo "ERROR: binary requires GLIBC > 2.17:" >&2
    echo "$BAD" >&2
    rm -f "$OUT/asd20d-engine"
    exit 1
fi

echo "PT_INTERP: $(python3 "$ROOT/tools/set_elf_interpreter.py" --check "$OUT/asd20d-engine")"
echo "GLIBC versions: $(objdump -T "$OUT/asd20d-engine" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tr '\n' ' ')"
echo "NEEDED libs:"
printf '%s\n' "$DYN" | grep NEEDED
echo "VERNEED files:"
printf '%s\n' "$VERN" | grep 'File:'

if [ -e /lib/ld-linux-x86-64.so.2 ]; then
    "$OUT/asd20d-engine" --version
elif [ -e /lib64/ld-linux-x86-64.so.2 ]; then
    /lib64/ld-linux-x86-64.so.2 "$OUT/asd20d-engine" --version
fi

cp systemd/asd20d-engine.service "$OUT/asd20d-engine.service"
cp systemd/asd20d-smartx-boot.service "$OUT/asd20d-smartx-boot.service"
cp systemd/alsaroutingadapters-asd20d.conf "$OUT/alsaroutingadapters-asd20d.conf"
cp systemd/avbsourcesinkcontroller-asd20d.conf "$OUT/avbsourcesinkcontroller-asd20d.conf"
cp systemd/asd20d-smartx-boot.js "$OUT/asd20d-smartx-boot.js"
cp systemd/asd20d-engine-postinstall.sh "$OUT/asd20d-engine-postinstall.sh"
cp systemd/asd20d-fw.sh "$OUT/asd20d-fw.sh"
cp "$ROOT/tools/mgu-lowlat-patch.js" "$OUT/mgu-lowlat-patch.js"
cp "$ROOT/native/asd20d-smartx-plugin/prebuilt/libasd20d_smartx_plugin.so" "$OUT/libasd20d_smartx_plugin.so"
chmod 0755 "$OUT/asd20d-engine-postinstall.sh" "$OUT/asd20d-fw.sh" "$OUT/asd20d-smartx-boot.js" "$OUT/libasd20d_smartx_plugin.so"
chmod 0644 "$OUT/mgu-lowlat-patch.js" "$OUT/asd20d-smartx-boot.service" "$OUT/alsaroutingadapters-asd20d.conf" "$OUT/avbsourcesinkcontroller-asd20d.conf"
cp "$ROOT/LICENSE" "$OUT/LICENSE"
sha256sum src/protocol.h src/smartx_shm.h src/asd20d_dsp.h src/asd20d_dsp.c src/carplay_client.h src/carplay_client.c src/service.c src/glibc217.S src/symver.h systemd/asd20d-engine.service systemd/asd20d-smartx-boot.service systemd/alsaroutingadapters-asd20d.conf systemd/avbsourcesinkcontroller-asd20d.conf systemd/asd20d-smartx-boot.js systemd/asd20d-engine-postinstall.sh systemd/asd20d-fw.sh "$ROOT/tools/mgu-lowlat-patch.js" "$ROOT/native/asd20d-smartx-plugin/prebuilt/libasd20d_smartx_plugin.so" > "$OUT/SOURCE_SHA256"
echo "Built $OUT/asd20d-engine ($(wc -c < "$OUT/asd20d-engine") bytes)"
