/* SPDX-License-Identifier: MIT
 * Compatibility shim for GCC 13/glibc 2.39+ build hosts targeting BMW MGU (glibc 2.24-2.28).
 * Forces libstdc++ <ext/atomicity.h> to constant-fold to the thread-safe atomic path
 * without importing __libc_single_threaded@GLIBC_2.32.
 */
#ifndef ASD20D_COMPAT_SYS_SINGLE_THREADED_H
#define ASD20D_COMPAT_SYS_SINGLE_THREADED_H

static const char __libc_single_threaded = 0;

#endif /* ASD20D_COMPAT_SYS_SINGLE_THREADED_H */
