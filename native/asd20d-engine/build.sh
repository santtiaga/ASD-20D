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

LIBDL=""
for cand in /lib/x86_64-linux-gnu/libdl.so.2 /usr/lib/x86_64-linux-gnu/libdl.so.2; do
    if [ -f "$cand" ]; then LIBDL="$cand"; break; fi
done

gcc -nostartfiles -no-pie -o "$OUT/asd20d-engine" \
    "$TMP/start.o" "$TMP/dsp.o" "$TMP/cp.o" "$TMP/svc.o" \
    -Wl,--no-as-needed $LIBDL -lpthread -Wl,--as-needed -s

python3 "$ROOT/tools/set_elf_interpreter.py" "$OUT/asd20d-engine"

# Verify zero libm dependency
if readelf -d "$OUT/asd20d-engine" | grep -q 'libm\.so'; then
    echo "ERROR: unexpected libm dependency!" >&2
    rm -f "$OUT/asd20d-engine"
    exit 1
fi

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
readelf -d "$OUT/asd20d-engine" | grep NEEDED

cp systemd/asd20d-engine.service "$OUT/asd20d-engine.service"
cp "$ROOT/LICENSE" "$OUT/LICENSE"
sha256sum src/protocol.h src/asd20d_dsp.h src/asd20d_dsp.c src/carplay_client.h src/carplay_client.c src/service.c src/glibc217.S src/symver.h systemd/asd20d-engine.service > "$OUT/SOURCE_SHA256"
echo "Built $OUT/asd20d-engine ($(wc -c < "$OUT/asd20d-engine") bytes)"
