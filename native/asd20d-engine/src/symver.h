/* SPDX-License-Identifier: MIT
 * Pin dynamic-loader and pthread/clock symbols to <= GLIBC_2.17 on x86-64.
 */
#ifndef ASD20D_SYMVER_H
#define ASD20D_SYMVER_H
#if defined(__x86_64__) && defined(__linux__)
__asm__(".symver dlopen, dlopen@GLIBC_2.2.5");
__asm__(".symver dlsym, dlsym@GLIBC_2.2.5");
__asm__(".symver dlerror, dlerror@GLIBC_2.2.5");
__asm__(".symver dlclose, dlclose@GLIBC_2.2.5");
__asm__(".symver pthread_create, pthread_create@GLIBC_2.2.5");
__asm__(".symver pthread_detach, pthread_detach@GLIBC_2.2.5");
__asm__(".symver pthread_setschedparam, pthread_setschedparam@GLIBC_2.2.5");
__asm__(".symver clock_gettime, clock_gettime@GLIBC_2.17");
#endif
#endif
