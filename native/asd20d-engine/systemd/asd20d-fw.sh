#!/bin/sh
# SPDX-License-Identifier: MIT
# Safe tagged nftables helper for ASD-20D read-only Wi-Fi log export (port 18895 on wlan_bridge).
# Touches ONLY rules carrying comment "asd20d-log". Always exits 0.

TAG="asd20d-log"
IFACE="wlan_bridge"
PORT="18895"
LOG="/run/asd20d-engine.log"

log_fw() {
    msg="asd20d-fw: $1"
    echo "$msg"
    if [ -w "$LOG" ] 2>/dev/null; then
        printf '%s\n' "$msg" >> "$LOG" 2>/dev/null || true
    fi
}

delete_tagged() {
    listing="$(nft -a list chain ip filter input 2>/dev/null)" || return 1
    handles="$(printf '%s\n' "$listing" | awk -v pat="comment \"$TAG\"" 'index($0, pat) > 0 { for (i = 1; i <= NF; i++) if ($i == "handle" && (i + 1) <= NF) print $(i + 1) }')"
    for h in $handles; do
        case "$h" in
            ""|*[!0-9]*) continue ;;
        esac
        nft delete rule ip filter input handle "$h" 2>/dev/null || true
    done
    return 0
}

cmd="${1:-}"
if ! command -v nft >/dev/null 2>&1; then
    log_fw "skipped (nft unavailable)"
    exit 0
fi

case "$cmd" in
    open)
        delete_tagged || { log_fw "open skipped (chain ip filter input absent)"; exit 0; }
        if nft insert rule ip filter input iifname "$IFACE" tcp dport "$PORT" accept comment "$TAG" 2>/dev/null; then
            log_fw "open ok ($IFACE tcp/$PORT)"
        else
            log_fw "open err (nft insert failed)"
        fi
        ;;
    close)
        if delete_tagged; then
            log_fw "close ok"
        else
            log_fw "close skipped"
        fi
        ;;
    *)
        log_fw "usage: $0 open|close"
        ;;
esac
exit 0
