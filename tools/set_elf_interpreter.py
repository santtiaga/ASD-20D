#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Patch or verify PT_INTERP of an x86-64 ELF binary for BMW MGU (/lib/ld-linux-x86-64.so.2).

Usage: set_elf_interpreter.py FILE... [--check]
"""
import struct
import sys

MGU_LOADER = b"/lib/ld-linux-x86-64.so.2"


def find_interp(data: bytes):
    if data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
        raise ValueError("not a 64-bit little-endian ELF file")
    (phoff,) = struct.unpack_from("<Q", data, 0x20)
    phentsize, phnum = struct.unpack_from("<HH", data, 0x36)
    for i in range(phnum):
        p_type, _, p_offset, _, _, p_filesz = struct.unpack_from("<IIQQQQ", data, phoff + i * phentsize)
        if p_type == 3:  # PT_INTERP
            return p_offset, p_filesz
    return None


def read_interp(path: str):
    with open(path, "rb") as f:
        data = f.read()
    found = find_interp(data)
    if not found:
        return None
    off, size = found
    return data[off : off + size].split(b"\0", 1)[0]


def patch_interp(path: str) -> bool:
    with open(path, "rb") as f:
        data = bytearray(f.read())
    found = find_interp(data)
    if not found:
        return False
    off, size = found
    if len(MGU_LOADER) + 1 > size:
        raise ValueError(f"{path}: PT_INTERP segment too small ({size} bytes)")
    data[off : off + size] = MGU_LOADER + b"\0" * (size - len(MGU_LOADER))
    with open(path, "wb") as f:
        f.write(data)
    return True


def main() -> int:
    check_only = "--check" in sys.argv
    files = [a for a in sys.argv[1:] if a != "--check"]
    if not files:
        print(__doc__, file=sys.stderr)
        return 2
    rc = 0
    for path in files:
        if check_only:
            cur = read_interp(path)
            if cur not in (None, MGU_LOADER):
                print(f"{path}: {cur.decode()} (expected {MGU_LOADER.decode()})", file=sys.stderr)
                rc = 1
            else:
                print(f"{path}: OK ({(cur or b'static').decode()})")
        else:
            patch_interp(path)
            cur = read_interp(path)
            print(f"{path}: {(cur or b'static').decode()}")
    return rc


if __name__ == "__main__":
    sys.exit(main())
