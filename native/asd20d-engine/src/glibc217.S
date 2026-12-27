/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 * Minimal x86-64 entry stub pinning GLIBC symbol versions <= 2.17 so binaries
 * compiled on modern Ubuntu/Debian hosts run cleanly on BMW MGU (glibc 2.27/older).
 */
    .symver __libc_start_main, __libc_start_main@GLIBC_2.2.5
    .symver dlopen, dlopen@GLIBC_2.2.5
    .symver dlsym, dlsym@GLIBC_2.2.5
    .symver dlerror, dlerror@GLIBC_2.2.5
    .symver dlclose, dlclose@GLIBC_2.2.5
    .text
    .globl _start
    .type _start, @function
_start:
    xor %ebp, %ebp
    mov %rdx, %r9               /* rtld_fini */
    pop %rsi                    /* argc */
    mov %rsp, %rdx              /* argv */
    and $-16, %rsp
    push %rax
    push %rsp                   /* stack_end */
    xor %r8d, %r8d              /* fini */
    xor %ecx, %ecx              /* init */
    lea main(%rip), %rdi
    call __libc_start_main@PLT
    hlt
    .section .note.GNU-stack,"",@progbits
