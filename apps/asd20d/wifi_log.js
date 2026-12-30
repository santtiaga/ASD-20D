'use strict';
// SPDX-License-Identifier: MIT
// Read-only Wi-Fi diagnostic & AVB log HTTP server for BMW HU_MGU (iDrive 7/8).
// Serves full engine log, AVB deep diagnostic dump, mediaconfig snippets, and
// Audio Bus Probe JSON over BMW Wi-Fi (wlan_bridge, port 18895).
// Strictly Node 8 / ES2017 compatible (no optional chaining, nullish coalescing, or spread).
var fs = require('fs');
var http = require('http');
var os = require('os');
var path = require('path');
var url = require('url');
var zlib = require('zlib');
var crypto = require('crypto');

var DEFAULT_PORT = 18895;
var FALLBACK_HOST = '172.16.222.97';

var MAX_FILE_BYTES = 4 * 1024 * 1024;
var MAX_TOTAL_BYTES = 16 * 1024 * 1024;
var MAX_SYSTEM_FILE_BYTES = 24 * 1024 * 1024;
var MAX_SYSTEM_TOTAL_BYTES = 256 * 1024 * 1024;
var MAX_FILES = 128;
var MAX_SYSTEM_FILES = 1500;
var MAX_SCAN_PER_ROOT = 16384;
var SAFE_NAME_RE = /^[A-Za-z0-9_.-]{1,120}$/;

var ALLOW_DIRS = [
    { tag: 'audiomanager', dir: '/usr/share/audiomanager', exts: ['.bin', '.xml', '.cfg', '.json'] },
    { tag: 'mediaconfig',  dir: '/etc/mediaconfig',         exts: ['.xml', '.cfg'] },
    { tag: 'alsa',         dir: '/usr/share/alsa/alsa.conf.d', exts: ['.conf'] }
];

// Exact read-only allowlist for AVB / AudioManager / SOME-IP / SmartX runtime inspection.
// Tar entries keep the original relative filesystem tree layout.
var SYSTEM_BINARIES = [
    { path: '/usr/bin/AudioManager', archivePath: 'usr/bin/AudioManager' },
    { path: '/usr/bin/AVBSourceSinkController', archivePath: 'usr/bin/AVBSourceSinkController' },
    { path: '/usr/bin/avb_streamhandler_app_someip', archivePath: 'usr/bin/avb_streamhandler_app_someip' },
    { path: '/usr/bin/AlsaRoutingAdapters', archivePath: 'usr/bin/AlsaRoutingAdapters' },
    { path: '/usr/bin/narrowwidebandcontroller', archivePath: 'usr/bin/narrowwidebandcontroller' },
    { path: '/usr/bin/handsfreeaudio', archivePath: 'usr/bin/handsfreeaudio' },
    { path: '/usr/bin/simplehandsfree', archivePath: 'usr/bin/simplehandsfree' },
    { path: '/usr/bin/oapcontroller', archivePath: 'usr/bin/oapcontroller' },
    { path: '/usr/sbin/gptp_daemon', archivePath: 'usr/sbin/gptp_daemon' },
    { path: '/usr/bin/gptp_daemon', archivePath: 'usr/bin/gptp_daemon' },
    { path: '/usr/bin/vsomeipd', archivePath: 'usr/bin/vsomeipd' },
    { path: '/usr/bin/routingmanagerd', archivePath: 'usr/bin/routingmanagerd' },
    { path: '/usr/bin/mediaengine', archivePath: 'usr/bin/mediaengine' },
    { path: '/usr/bin/mediaddpserver', archivePath: 'usr/bin/mediaddpserver' },
    { path: '/usr/bin/jackd', archivePath: 'usr/bin/jackd' },
    { path: '/usr/lib/audiomanager/control/libPluginControlInterfaceBMW.so', archivePath: 'usr/lib/audiomanager/control/libPluginControlInterfaceBMW.so' },
    { path: '/usr/lib/libias-audio-smartx.so.4.0.23', archivePath: 'usr/lib/libias-audio-smartx.so.4.0.23' },
    { path: '/usr/lib/pluginias-audio-modules.so', archivePath: 'usr/lib/pluginias-audio-modules.so' },
    { path: '/usr/lib/libschedconfig.so.1', archivePath: 'usr/lib/libschedconfig.so.1' },
    { path: '/usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu_harman.so', archivePath: 'usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu_harman.so' },
    { path: '/usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges', archivePath: 'usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges' },
    { path: '/usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu.so', archivePath: 'usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu.so' },
    { path: '/usr/lib/alsa-lib/libasound_module_pcm_smartx.so', archivePath: 'usr/lib/alsa-lib/libasound_module_pcm_smartx.so' },
    { path: '/usr/lib/alsa-lib/libasound_module_rate_smartx.so', archivePath: 'usr/lib/alsa-lib/libasound_module_rate_smartx.so' },
    { path: '/usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so', archivePath: 'usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so' },
    { path: '/usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so', archivePath: 'usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so' },
    { path: '/usr/share/audiomanager/DOMAIN_RAM.bin', archivePath: 'usr/share/audiomanager/DOMAIN_RAM.bin' },
    { path: '/usr/share/audiomanager/DOMAIN_MGU.bin', archivePath: 'usr/share/audiomanager/DOMAIN_MGU.bin' },
    { path: '/usr/share/audiomanager/DOMAIN_MGU_ENCODED.bin', archivePath: 'usr/share/audiomanager/DOMAIN_MGU_ENCODED.bin' },
    { path: '/usr/share/audiomanager/DOMAIN_AVB.bin', archivePath: 'usr/share/audiomanager/DOMAIN_AVB.bin' },
    { path: '/usr/share/audiomanager/domains.bin', archivePath: 'usr/share/audiomanager/domains.bin' },
    { path: '/usr/share/audiomanager/SmartXMGU.bin', archivePath: 'usr/share/audiomanager/SmartXMGU.bin' },
    { path: '/usr/share/audiomanager/AVBSourceSinkMGU.bin', archivePath: 'usr/share/audiomanager/AVBSourceSinkMGU.bin' },
    { path: '/usr/share/audiomanager/CodingFlags.bin', archivePath: 'usr/share/audiomanager/CodingFlags.bin' },
    { path: '/usr/share/audiomanager/logInfo.bin', archivePath: 'usr/share/audiomanager/logInfo.bin' },
    { path: '/usr/share/audiomanager/AVBConfig.bin', archivePath: 'usr/share/audiomanager/AVBConfig.bin' },
    { path: '/etc/asound.conf', archivePath: 'etc/asound.conf' },
    { path: '/etc/dlt.conf', archivePath: 'etc/dlt.conf' },
    { path: '/etc/commonapi.ini', archivePath: 'etc/commonapi.ini' },
    { path: '/etc/commonapi-someip.ini', archivePath: 'etc/commonapi-someip.ini' },
    { path: '/etc/vsomeip.json', archivePath: 'etc/vsomeip.json' },
    { path: '/etc/sysconfig/avb', archivePath: 'etc/sysconfig/avb' },
    { path: '/etc/sysconfig/avbstreamhandler_someip', archivePath: 'etc/sysconfig/avbstreamhandler_someip' },
    { path: '/etc/sysconfig/avbstreamhandler', archivePath: 'etc/sysconfig/avbstreamhandler' },
    { path: '/etc/dbus-1/commonapi4dbus.ini', archivePath: 'etc/dbus-1/commonapi4dbus.ini' }
];

var SEC_HEADERS = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
};

function bareIp(ip) {
    return String(ip || '').replace(/^::ffff:/, '');
}

function privateAddress(ip) {
    var clean = bareIp(ip);
    if (clean === '::1' || clean === '127.0.0.1') return true;
    var m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(clean);
    if (!m) return false;
    var a = Number(m[1]);
    var b = Number(m[2]);
    var c = Number(m[3]);
    var d = Number(m[4]);
    if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
}

function ownAddresses() {
    var ifaces;
    try {
        ifaces = os.networkInterfaces();
    } catch (e) {
        return { primary: FALLBACK_HOST, all: [FALLBACK_HOST] };
    }
    var wlan = [];
    var bmw172 = [];
    var others = [];
    var names = Object.keys(ifaces || {});
    for (var i = 0; i < names.length; i++) {
        var name = names[i];
        var list = ifaces[name] || [];
        for (var j = 0; j < list.length; j++) {
            var info = list[j];
            if (!info || info.family !== 'IPv4' || info.internal) continue;
            if (!privateAddress(info.address)) continue;
            if (name === 'wlan_bridge') wlan.push(info.address);
            else if (info.address.indexOf('172.16.222.') === 0) bmw172.push(info.address);
            else others.push(info.address);
        }
    }
    var merged = [];
    var seen = {};
    var src = wlan.concat(bmw172, others);
    for (var k = 0; k < src.length; k++) {
        if (!seen[src[k]]) {
            seen[src[k]] = true;
            merged.push(src[k]);
        }
    }
    if (!merged.length) merged.push(FALLBACK_HOST);
    return { primary: merged[0], all: merged };
}

function escapeHtml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function sendText(res, status, body, contentType, extraHeaders) {
    var hdrs = { 'Content-Type': contentType || 'text/plain; charset=utf-8' };
    var k;
    for (k in SEC_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(SEC_HEADERS, k)) hdrs[k] = SEC_HEADERS[k];
    }
    if (extraHeaders) {
        for (k in extraHeaders) {
            if (Object.prototype.hasOwnProperty.call(extraHeaders, k)) hdrs[k] = extraHeaders[k];
        }
    }
    res.writeHead(status, hdrs);
    res.end(body);
}

function sendBytes(res, status, buf, contentType, extraHeaders) {
    var payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
    var hdrs = {
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Length': payload.length
    };
    var k;
    for (k in SEC_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(SEC_HEADERS, k)) hdrs[k] = SEC_HEADERS[k];
    }
    if (extraHeaders) {
        for (k in extraHeaders) {
            if (Object.prototype.hasOwnProperty.call(extraHeaders, k)) hdrs[k] = extraHeaders[k];
        }
    }
    res.writeHead(status, hdrs);
    res.end(payload);
}

function hasAllowedExt(name, exts) {
    var low = String(name || '').toLowerCase();
    for (var i = 0; i < exts.length; i++) {
        var ext = exts[i];
        if (low.length > ext.length && low.slice(low.length - ext.length) === ext) {
            return true;
        }
    }
    return false;
}

function collectConfigFiles(opts) {
    var o = opts || {};
    var fsMod = o.fsMod || fs;
    var pHelper = typeof o.pathHelper === 'function' ? o.pathHelper : function (p) { return p; };
    var files = [];
    var skipped = [];
    var totalBytes = 0;

    for (var d = 0; d < ALLOW_DIRS.length; d++) {
        var spec = ALLOW_DIRS[d];
        var dirPath = pHelper(spec.dir);
        var entries;
        try {
            entries = fsMod.readdirSync(dirPath);
        } catch (e) {
            continue;
        }
        if (!Array.isArray(entries)) continue;
        for (var i = 0; i < entries.length; i++) {
            var name = String(entries[i] || '');
            if (!name || name === '.' || name === '..' || name.indexOf('..') !== -1) continue;
            if (!SAFE_NAME_RE.test(name)) continue;
            if (!hasAllowedExt(name, spec.exts)) continue;
            var fullPath = path.join(dirPath, name);
            var origPath = spec.dir + '/' + name;
            var st;
            try {
                st = fsMod.statSync(fullPath);
            } catch (e2) {
                skipped.push({ id: spec.tag + '/' + name, origPath: origPath, reason: 'stat_failed' });
                continue;
            }
            if (!st || !st.isFile || !st.isFile()) continue;
            var size = typeof st.size === 'number' ? st.size : 0;
            if (size > MAX_FILE_BYTES) {
                skipped.push({ id: spec.tag + '/' + name, origPath: origPath, size: size, reason: 'too_large' });
                continue;
            }
            if (files.length >= MAX_FILES) {
                skipped.push({ id: spec.tag + '/' + name, origPath: origPath, size: size, reason: 'max_files' });
                continue;
            }
            if (totalBytes + size > MAX_TOTAL_BYTES) {
                skipped.push({ id: spec.tag + '/' + name, origPath: origPath, size: size, reason: 'max_total_bytes' });
                continue;
            }
            files.push({
                id: spec.tag + '/' + name,
                tag: spec.tag,
                name: name,
                origPath: origPath,
                fullPath: fullPath,
                size: size,
                mtimeSec: st.mtime ? Math.floor(st.mtime.getTime() / 1000) : 0
            });
            totalBytes += size;
        }
    }

    files.sort(function (a, b) {
        if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
        if (a.name !== b.name) return a.name < b.name ? -1 : 1;
        return 0;
    });

    return {
        files: files,
        skipped: skipped,
        totalBytes: totalBytes
    };
}

function collectSystemBinaryFiles(opts) {
    var o = opts || {};
    var fsMod = o.fsMod || fs;
    var pHelper = typeof o.pathHelper === 'function' ? o.pathHelper : function (p) { return p; };
    var files = [];
    var skipped = [];
    var totalBytes = 0;

    for (var i = 0; i < SYSTEM_BINARIES.length; i++) {
        var spec = SYSTEM_BINARIES[i];
        var fullPath = pHelper(spec.path);
        var st;
        try {
            st = fsMod.statSync(fullPath);
        } catch (e) {
            skipped.push({
                id: 'system/' + spec.archivePath,
                origPath: spec.path,
                reason: e && e.code === 'ENOENT' ? 'not_found' : 'stat_failed'
            });
            continue;
        }
        if (!st || !st.isFile || !st.isFile()) {
            skipped.push({ id: 'system/' + spec.archivePath, origPath: spec.path, reason: 'not_regular_file' });
            continue;
        }

        var size = typeof st.size === 'number' ? st.size : 0;
        if (size > MAX_SYSTEM_FILE_BYTES) {
            skipped.push({ id: 'system/' + spec.archivePath, origPath: spec.path, size: size, reason: 'too_large' });
            continue;
        }
        if (totalBytes + size > MAX_SYSTEM_TOTAL_BYTES) {
            skipped.push({ id: 'system/' + spec.archivePath, origPath: spec.path, size: size, reason: 'max_total_bytes' });
            continue;
        }

        files.push({
            id: 'system/' + spec.archivePath,
            tag: 'system',
            name: path.basename(spec.path),
            origPath: spec.path,
            archivePath: spec.archivePath,
            fullPath: fullPath,
            size: size,
            mtimeSec: st.mtime ? Math.floor(st.mtime.getTime() / 1000) : 0
        });
        totalBytes += size;
    }

    // Discover JACK/CommonAPI/SOME-IP/IAS/AudioManager libraries, FIDL/FDEPL,
    // systemd units/drop-ins/init scripts, configs, and DBus policies.
    // Never follow symlinks into the archive; record matching lib symlinks instead.
    var LIB_RE = /^(lib(jack|jackserver)|libasound(_module_(pcm|rate)_(smartx|avb))?|libcom\.intel\.ias\.media_transport\.avb_control(\.[^/]+)?|libde\.bmw\.infotainment\.am(\.[^/]+)?|libcommonapi(-someip|-dbus)?|libvsomeip[^/]*|libias-[^/]*|libaudiomanager[^/]*|libaudioprotobufs[^/]*|libplugin[^/]*|libsmartx[^/]*|pluginias-[^/]*|lib(mgu|sphear|harman|logic7|dirac|dsp|mixer|audio|sound|asd|media|schedconfig|cinemo|tinyalsa|pulse|gst)[^/]*|plugin[^/]*)\.so([._-].*)?$/;
    var UNIT_KW_RE = /(jack|avb|smartx|alsa|audio|sound|audiomanager|someip|vsomeip|commonapi|media|ram|oap|asd|dlt|cinemo|routing|speech|narrow|wideband|handsfree|gptp)/;
    var BIN_AUDIO_RE = /(audio|sound|alsa|smartx|avb|mixer|dsp|media|narrow|wideband|handsfree|speech|oap|gptp|asd)/i;
    var OPT_SOUND_RE = /(audio|sound|smartx|avb|mixer|sphear|harman|logic7|dirac|eq|dsp|asd|ram|alsa|media|coding)/i;
    var CFG_EXT_RE = /\.(json|ini|conf|cfg|xml|bin|fidl|fdepl)$/;
    var DBUS_KW_RE = /(audio|avb|smartx|am|media|someip|vsomeip|bmw|harman|ias|oap|asd|sound)/;
    var BASE_OS_MAP_RE = /\/(libc-|libc\.so|libm-|libm\.so|libpthread|libdl\.|librt\.|libgcc_s|libstdc\+\+|ld-linux|libz\.|libsystemd|libcrypto|libssl|libglib|libdbus|libpcre|liblzma|libcap\.|libuuid)/;

    var scanRoots = [
        { root: '/usr/lib', mode: 'lib-top' },
        { root: '/usr/lib64', mode: 'lib-top' },
        { root: '/lib', mode: 'lib-top' },
        { root: '/usr/bin', mode: 'bin-audio' },
        { root: '/usr/sbin', mode: 'bin-audio' },
        { root: '/usr/lib/alsa-lib', mode: 'lib' },
        { root: '/usr/lib/audiomanager', mode: 'lib' },
        { root: '/usr/lib/avb', mode: 'lib' },
        { root: '/usr/lib/ias', mode: 'lib' },
        { root: '/usr/lib/commonapi', mode: 'lib' },
        { root: '/usr/lib/cinemo', mode: 'lib' },
        { root: '/usr/lib/gstreamer-1.0', mode: 'lib' },
        { root: '/opt/audio', mode: 'opt-audio-all' },
        { root: '/usr/lib/smartx', mode: 'opt-audio-all' },
        { root: '/opt/bmw', mode: 'sound-opt' },
        { root: '/opt/harman', mode: 'sound-opt' },
        { root: '/opt/harman-becker', mode: 'sound-opt' },
        { root: '/opt/intel', mode: 'sound-opt' },
        { root: '/opt/mediaservice', mode: 'sound-opt' },
        { root: '/opt/oap', mode: 'sound-opt' },
        { root: '/usr/share/commonapi', mode: 'fidl' },
        { root: '/usr/share/avb', mode: 'fidl' },
        { root: '/usr/share/ias', mode: 'fidl' },
        { root: '/usr/share/audiomanager', mode: 'fidl' },
        { root: '/usr/lib/commonapi', mode: 'fidl' },
        { root: '/usr/lib/avb', mode: 'fidl' },
        { root: '/usr/lib/ias', mode: 'fidl' },
        { root: '/usr/lib/systemd/system', mode: 'unit' },
        { root: '/lib/systemd/system', mode: 'unit' },
        { root: '/etc/systemd/system', mode: 'unit' },
        { root: '/run/systemd/system', mode: 'unit' },
        { root: '/etc/init.d', mode: 'unit' },
        { root: '/etc/sysconfig', mode: 'sysconfig' },
        { root: '/etc/vsomeip', mode: 'cfg' },
        { root: '/usr/share/vsomeip', mode: 'cfg' },
        { root: '/var/opt/vsomeip', mode: 'cfg' },
        { root: '/etc/commonapi', mode: 'cfg' },
        { root: '/etc/alsa', mode: 'cfg' },
        { root: '/usr/share/alsa/alsa.conf.d', mode: 'cfg' },
        { root: '/etc/smartx', mode: 'cfg' },
        { root: '/usr/share/smartx', mode: 'cfg' },
        { root: '/etc/avb', mode: 'cfg' },
        { root: '/etc/cinemo', mode: 'cfg' },
        { root: '/etc/mediaconfig', mode: 'cfg' },
        { root: '/etc/dlt', mode: 'cfg' },
        { root: '/etc/audio', mode: 'cfg' },
        { root: '/etc/sound', mode: 'cfg' },
        { root: '/etc/harman', mode: 'cfg' },
        { root: '/etc/bmw', mode: 'cfg' },
        { root: '/etc/oap', mode: 'cfg' },
        { root: '/usr/share/audio', mode: 'cfg' },
        { root: '/usr/share/sound', mode: 'cfg' },
        { root: '/usr/share/harman', mode: 'cfg' },
        { root: '/usr/share/bmw', mode: 'cfg' },
        { root: '/usr/share/media', mode: 'cfg' },
        { root: '/var/opt/audiomanager', mode: 'cfg' },
        { root: '/var/opt/audio', mode: 'cfg' },
        { root: '/var/data/audio', mode: 'cfg' },
        { root: '/etc/dbus-1/system.d', mode: 'dbus' },
        { root: '/usr/share/dbus-1/system.d', mode: 'dbus' }
    ];
    var discovered = {};
    var symlinks = [];
    var seenSymlinks = {};
    for (var di = 0; di < files.length; di++) discovered[files[di].origPath] = true;
    var scanCount = 0;
    function scanDir(root, rel, depth, mode) {
        if (depth > 5 || scanCount >= MAX_SCAN_PER_ROOT) return;
        var dirPath = rel ? path.join(root, rel) : root;
        var fullDir = pHelper(dirPath);
        var names;
        try { names = fsMod.readdirSync(fullDir); } catch (e) { return; }
        names.sort();
        for (var si = 0; si < names.length && scanCount < MAX_SCAN_PER_ROOT; si++) {
            var name = names[si];
            if (!name || name === '.' || name === '..') continue;
            var childRel = rel ? path.join(rel, name) : name;
            var childPath = path.join(root, childRel);
            var fullChild = pHelper(childPath);
            var lst;
            try {
                if (typeof fsMod.lstatSync === 'function') lst = fsMod.lstatSync(fullChild);
                else lst = fsMod.statSync(fullChild);
            } catch (e2) { continue; }
            scanCount++;
            var lower = name.toLowerCase();
            if (lst.isSymbolicLink && lst.isSymbolicLink()) {
                if ((((mode === 'lib-top' || mode === 'lib') && LIB_RE.test(lower)) || ((mode === 'opt-audio' || mode === 'opt-audio-all' || mode === 'sound-opt') && /\.so([._-].*)?$/.test(lower))) && !seenSymlinks[childPath]) {
                    var target = '';
                    try {
                        if (typeof fsMod.readlinkSync === 'function') target = String(fsMod.readlinkSync(fullChild) || '');
                    } catch (rlErr) { target = ''; }
                    seenSymlinks[childPath] = true;
                    symlinks.push({ path: childPath, target: target });
                }
                continue;
            }
            if (lst.isDirectory && lst.isDirectory()) {
                if (mode !== 'lib-top' && mode !== 'bin-audio') scanDir(root, childRel, depth + 1, mode);
                continue;
            }
            if (!lst.isFile || !lst.isFile()) continue;
            var lowerRel = childRel.toLowerCase();
            var match = false;
            if (mode === 'fidl') {
                match = /\.(fidl|fdepl)$/.test(lower);
            } else if (mode === 'unit') {
                match = (/\.(service|socket|target|conf)$/.test(lower) || root === '/etc/init.d') && UNIT_KW_RE.test(lowerRel);
            } else if (mode === 'opt-audio-all') {
                match = true;
            } else if (mode === 'sound-opt') {
                match = OPT_SOUND_RE.test(childPath);
            } else if (mode === 'bin-audio') {
                match = BIN_AUDIO_RE.test(name);
            } else if (mode === 'opt-audio') {
                match = /\.so([._-].*)?$/.test(lower) || CFG_EXT_RE.test(lower);
            } else if (mode === 'sysconfig') {
                match = UNIT_KW_RE.test(lowerRel) && !/\.(bak|orig|tmp|swp)$/.test(lower);
            } else if (mode === 'cfg') {
                match = CFG_EXT_RE.test(lower);
            } else if (mode === 'dbus') {
                match = /\.conf$/.test(lower) && DBUS_KW_RE.test(lower);
            } else {
                match = LIB_RE.test(lower);
            }
            if (!match || discovered[childPath]) continue;
            discovered[childPath] = true;
            var fileSize = typeof lst.size === 'number' ? lst.size : 0;
            var archiveName = childPath.replace(/^\/+/, '');
            if (fileSize > MAX_SYSTEM_FILE_BYTES || totalBytes + fileSize > MAX_SYSTEM_TOTAL_BYTES || files.length >= MAX_SYSTEM_FILES) {
                skipped.push({ id: 'system/' + archiveName, origPath: childPath, size: fileSize, reason: 'scan_limit' });
                continue;
            }
            files.push({
                id: 'system/' + archiveName,
                tag: 'system',
                name: name,
                origPath: childPath,
                archivePath: archiveName,
                fullPath: fullChild,
                size: fileSize,
                mtimeSec: lst.mtime ? Math.floor(lst.mtime.getTime() / 1000) : 0
            });
            totalBytes += fileSize;
        }
    }
    for (var sr = 0; sr < scanRoots.length; sr++) {
        scanCount = 0;
        scanDir(scanRoots[sr].root, '', 0, scanRoots[sr].mode);
    }

    // Helper for adding discovered mapped files from /proc/<pid>/maps (deduped, capped).
    function addMappedFile(origMappedPath) {
        if (!origMappedPath || origMappedPath.charAt(0) !== '/') return;
        if (origMappedPath.indexOf('..') !== -1) return;
        if (origMappedPath.indexOf('/dev/') === 0 || origMappedPath.indexOf('memfd:') === 0) return;
        if (origMappedPath.indexOf('/proc/') === 0 || origMappedPath.indexOf('/sys/') === 0) return;
        if (BASE_OS_MAP_RE.test(origMappedPath)) return;
        var isInteresting = (/\.so([._-].*)?$/.test(origMappedPath) ||
            origMappedPath.indexOf('/opt/') === 0 ||
            origMappedPath.indexOf('/usr/share/') === 0 ||
            origMappedPath.indexOf('/etc/') === 0);
        if (!isInteresting || discovered[origMappedPath]) return;
        var fullMapped = pHelper(origMappedPath);
        var mst;
        try { mst = fsMod.statSync(fullMapped); } catch (me) { return; }
        if (!mst || !mst.isFile || !mst.isFile()) return;
        discovered[origMappedPath] = true;
        var mSize = typeof mst.size === 'number' ? mst.size : 0;
        var mArchive = origMappedPath.replace(/^\/+/, '');
        if (mSize > MAX_SYSTEM_FILE_BYTES || totalBytes + mSize > MAX_SYSTEM_TOTAL_BYTES || files.length >= MAX_SYSTEM_FILES) {
            skipped.push({ id: 'system/' + mArchive, origPath: origMappedPath, size: mSize, reason: 'maps_limit' });
            return;
        }
        files.push({
            id: 'system/' + mArchive,
            tag: 'system',
            name: path.basename(origMappedPath),
            origPath: origMappedPath,
            archivePath: mArchive,
            fullPath: fullMapped,
            size: mSize,
            mtimeSec: mst.mtime ? Math.floor(mst.mtime.getTime() / 1000) : 0
        });
        totalBytes += mSize;
    }

    // Read-only snapshots of relevant audio/SOME-IP processes expose exact loaded .so versions
    // and cmdline flags. Match Linux 15-char truncated comm names. Deliberately exclude environ and fd.
    // Also auto-harvest every non-base-OS mapped file from /proc/<pid>/maps so vendor plugins
    // like mgu.mixer / sphearicol are guaranteed to be captured regardless of install path.
    var procRoot = pHelper('/proc');
    var procNames = [];
    try { procNames = fsMod.readdirSync(procRoot); } catch (procReadError) { procNames = []; }
    var procScanned = 0;
    for (var pi = 0; pi < procNames.length && procScanned < 4096; pi++) {
        var pid = String(procNames[pi] || '');
        if (!/^\d+$/.test(pid)) continue;
        procScanned++;
        var procBase = '/proc/' + pid;
        var commPath = pHelper(procBase + '/comm');
        var commText = '';
        try { commText = String(fsMod.readFileSync(commPath, 'utf8') || '').trim(); } catch (commError) { continue; }
        if (!/(AudioManager|AVBSourceSinkCo|avb_streamhandl|AlsaRoutingAdap|vsomeipd|routingmanager|mediaengine|mediaddpserver|mediaapp|jackd|asd20d-engine|dlt-daemon|narrowwideband|handsfree|oapcontroller|gptp|smartx|speech|cinemo|sound)/i.test(commText)) continue;
        var procLeaves = ['comm', 'cmdline', 'status', 'maps', 'limits', 'cgroup'];
        for (var pl = 0; pl < procLeaves.length; pl++) {
            var leaf = procLeaves[pl];
            var origProcPath = procBase + '/' + leaf;
            var fullProcPath = pHelper(origProcPath);
            var procStat;
            try { procStat = fsMod.statSync(fullProcPath); } catch (procStatError) { continue; }
            if (!procStat || !procStat.isFile || !procStat.isFile()) continue;
            var procSize = typeof procStat.size === 'number' ? procStat.size : 0;
            if (procSize > MAX_SYSTEM_FILE_BYTES || totalBytes + procSize > MAX_SYSTEM_TOTAL_BYTES || files.length >= MAX_SYSTEM_FILES) {
                skipped.push({ id: 'system/proc/' + pid + '/' + leaf, origPath: origProcPath, size: procSize, reason: 'process_snapshot_limit' });
                continue;
            }
            var procArchivePath = 'proc/' + pid + '/' + leaf + '.txt';
            files.push({
                id: 'system/' + procArchivePath, tag: 'system', name: leaf + '.txt',
                origPath: origProcPath, archivePath: procArchivePath, fullPath: fullProcPath,
                size: procSize, mtimeSec: procStat.mtime ? Math.floor(procStat.mtime.getTime() / 1000) : 0
            });
            totalBytes += procSize;
            if (leaf === 'maps') {
                var mapsText = '';
                try { mapsText = String(fsMod.readFileSync(fullProcPath, 'utf8') || ''); } catch (mapsErr) { mapsText = ''; }
                var mapLines = mapsText.split(/\r?\n/);
                for (var ml = 0; ml < mapLines.length; ml++) {
                    var line = mapLines[ml];
                    if (!line) continue;
                    var slashIdx = line.indexOf('/');
                    if (slashIdx < 0) continue;
                    var mappedPath = line.slice(slashIdx).replace(/\s*\(deleted\)\s*$/, '').trim();
                    addMappedFile(mappedPath);
                }
            }
        }
    }

    // Best-effort read-only inventory of key sound-stack directories & ALSA nodes for manifest.txt.
    var inventory = [];
    var invDirs = ['/opt/audio', '/usr/lib/audiomanager', '/usr/share/audiomanager', '/etc/sysconfig', '/run/smartx', '/dev/shm'];
    for (var idxi = 0; idxi < invDirs.length; idxi++) {
        var idir = invDirs[idxi];
        var entries;
        try {
            entries = fsMod.readdirSync(pHelper(idir));
        } catch (ie) {
            inventory.push('[' + idir + '] (unavailable)');
            continue;
        }
        entries.sort();
        inventory.push('[' + idir + '] (' + entries.length + ' entries): ' + entries.slice(0, 128).join(', '));
    }
    var invFiles = ['/proc/asound/pcm', '/proc/asound/cards'];
    for (var ifi = 0; ifi < invFiles.length; ifi++) {
        var ipath = invFiles[ifi];
        try {
            var itxt = String(fsMod.readFileSync(pHelper(ipath), 'utf8') || '').trim();
            inventory.push('[' + ipath + ']\n' + (itxt || '(empty)'));
        } catch (ife) {
            inventory.push('[' + ipath + '] (unavailable)');
        }
    }

    return { files: files, skipped: skipped, symlinks: symlinks, inventory: inventory, totalBytes: totalBytes };
}

function writeOctal(buf, off, len, val) {
    var s = Math.max(0, Math.floor(Number(val) || 0)).toString(8);
    var width = len - 1;
    while (s.length < width) s = '0' + s;
    if (s.length > width) s = s.slice(s.length - width);
    buf.write(s, off, width, 'ascii');
    buf[off + width] = 0;
}

function isPureAscii(str) {
    var s = String(str || '');
    for (var i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) > 0x7f) return false;
    }
    return true;
}

function splitUstarPath(entryName) {
    var s = String(entryName || '');
    if (s.length <= 100) return { prefix: '', base: s, fits: true };
    var idx = s.lastIndexOf('/');
    while (idx > 0) {
        var prefix = s.slice(0, idx);
        var base = s.slice(idx + 1);
        if (prefix.length <= 155 && base.length <= 100) {
            return { prefix: prefix, base: base, fits: true };
        }
        idx = s.lastIndexOf('/', idx - 1);
    }
    var lastSlash = s.lastIndexOf('/');
    var fbBase = lastSlash >= 0 ? s.slice(lastSlash + 1) : s;
    var fbPrefix = lastSlash > 0 ? s.slice(0, lastSlash) : '';
    return {
        prefix: fbPrefix.slice(0, 155),
        base: fbBase.slice(0, 100),
        fits: false
    };
}

function makeAsciiFallback(str, maxLen) {
    var s = String(str || '');
    var out = '';
    for (var i = 0; i < s.length && out.length < maxLen; i++) {
        var code = s.charCodeAt(i);
        out += (code >= 0x20 && code <= 0x7e) ? s.charAt(i) : '_';
    }
    return out;
}

function makePaxRecord(key, value) {
    var body = String(key) + '=' + String(value) + '\n';
    var bodyLen = Buffer.byteLength(body, 'utf8');
    var totalLen = bodyLen + String(bodyLen).length + 1;
    while (true) {
        var cand = String(totalLen) + ' ' + body;
        var actual = Buffer.byteLength(cand, 'utf8');
        if (actual === totalLen) return Buffer.from(cand, 'utf8');
        totalLen = actual;
    }
}

function makeTarHeader(entryName, size, mtimeSec, opts) {
    var o = opts || {};
    var typeflag = o.typeflag ? String(o.typeflag) : '0';
    var isSymlink = (typeflag === '2');
    var mode = (typeof o.mode === 'number' && !isNaN(o.mode)) ? (o.mode & 511) : (isSymlink ? 511 : 420);
    var entrySize = isSymlink ? 0 : size;
    var hdr = Buffer.alloc(512, 0);
    var nameStr = String(entryName || '');
    var split = splitUstarPath(nameStr);
    if (split.prefix) {
        Buffer.from(makeAsciiFallback(split.prefix, 155), 'ascii').copy(hdr, 345, 0, Math.min(155, split.prefix.length));
    }
    var baseAscii = makeAsciiFallback(split.base, 100);
    Buffer.from(baseAscii, 'ascii').copy(hdr, 0, 0, Math.min(100, baseAscii.length));
    writeOctal(hdr, 100, 8, mode);        /* default 0644, symlink 0777 */
    writeOctal(hdr, 108, 8, 0);           /* uid */
    writeOctal(hdr, 116, 8, 0);           /* gid */
    writeOctal(hdr, 124, 12, entrySize);  /* size */
    writeOctal(hdr, 136, 12, mtimeSec);   /* mtime */
    hdr.fill(0x20, 148, 156);             /* checksum field as spaces */
    hdr[156] = typeflag.charCodeAt(0);    /* '0' file, '2' symlink, 'x' PAX */
    if (isSymlink && o.linkname !== undefined) {
        var lnAscii = makeAsciiFallback(String(o.linkname || ''), 100);
        Buffer.from(lnAscii, 'ascii').copy(hdr, 157, 0, Math.min(100, lnAscii.length));
    }
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');

    var sum = 0;
    for (var i = 0; i < 512; i++) sum += hdr[i];
    var chk = sum.toString(8);
    while (chk.length < 6) chk = '0' + chk;
    if (chk.length > 6) chk = chk.slice(chk.length - 6);
    hdr.write(chk, 148, 6, 'ascii');
    hdr[154] = 0;
    hdr[155] = 0x20;
    return hdr;
}

function makeTarHeaderBuffers(entryName, size, mtimeSec, opts) {
    var o = opts || {};
    var typeflag = o.typeflag ? String(o.typeflag) : '0';
    var isSymlink = (typeflag === '2');
    var nameStr = String(entryName || '');
    var linkStr = isSymlink ? String(o.linkname || '') : '';
    var split = splitUstarPath(nameStr);
    var needPathPax = (!split.fits || !isPureAscii(nameStr));
    var needLinkPax = (isSymlink && (linkStr.length > 100 || !isPureAscii(linkStr)));
    var ustarHdr = makeTarHeader(nameStr, isSymlink ? 0 : size, mtimeSec, o);
    if (!needPathPax && !needLinkPax) {
        return [ustarHdr];
    }
    var paxParts = [];
    if (needPathPax) paxParts.push(makePaxRecord('path', nameStr));
    if (needLinkPax) paxParts.push(makePaxRecord('linkpath', linkStr));
    var paxData = Buffer.concat(paxParts);
    var paxHdr = makeTarHeader('PaxHeaders.0/entry', paxData.length, mtimeSec, { mode: 420, typeflag: 'x' });
    var rem = paxData.length % 512;
    if (rem !== 0) {
        return [paxHdr, paxData, Buffer.alloc(512 - rem, 0), ustarHdr];
    }
    return [paxHdr, paxData, ustarHdr];
}

function appendTarEntry(chunks, entryName, dataBuf, mtimeSec) {
    var data = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf || '');
    chunks.push(makeTarHeader(entryName, data.length, mtimeSec || 0));
    if (data.length > 0) {
        chunks.push(data);
        var rem = data.length % 512;
        if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
}

function buildTarGz(collection, fsMod, options) {
    var mod = fsMod || fs;
    var archiveOptions = options || {};
    var maxTotalBytes = typeof archiveOptions.maxTotalBytes === 'number' ? archiveOptions.maxTotalBytes : MAX_TOTAL_BYTES;
    var col = collection || { files: [], skipped: [], totalBytes: 0 };
    var list = Array.isArray(col.files) ? col.files : [];
    var skipped = Array.isArray(col.skipped) ? col.skipped.slice() : [];
    var chunks = [];
    var archivedLines = [];
    var usedBytes = 0;
    var nowSec = Math.floor(Date.now() / 1000);

    var fileEntries = [];
    for (var i = 0; i < list.length; i++) {
        var f = list[i];
        var data;
        try {
            data = mod.readFileSync(f.fullPath);
        } catch (e) {
            skipped.push({ id: f.id, origPath: f.origPath, size: f.size, reason: 'read_failed' });
            continue;
        }
        if (usedBytes + data.length > maxTotalBytes) {
            skipped.push({ id: f.id, origPath: f.origPath, size: data.length, reason: 'max_total_bytes' });
            continue;
        }
        usedBytes += data.length;
        fileEntries.push({ id: f.id, origPath: f.origPath, archivePath: f.archivePath || f.id, data: data, mtimeSec: f.mtimeSec || nowSec });
        var digest = crypto.createHash('sha256').update(data).digest('hex');
        archivedLines.push(f.id + '\t' + f.origPath + '\t' + data.length + ' B\tsha256=' + digest);
    }

    var manifest = [];
    manifest.push(archiveOptions.title || 'ASD-20D AudioManager & Config Archive');
    manifest.push('at: ' + new Date().toISOString());
    manifest.push('files: ' + fileEntries.length + ', bytes: ' + usedBytes);
    manifest.push('');
    manifest.push('=== ARCHIVED ===');
    if (archivedLines.length) {
        for (var j = 0; j < archivedLines.length; j++) manifest.push(archivedLines[j]);
    } else {
        manifest.push('(none)');
    }
    var symlinks = Array.isArray(col.symlinks) ? col.symlinks : [];
    if (symlinks.length) {
        manifest.push('');
        manifest.push('=== SYMLINKS ===');
        for (var s = 0; s < symlinks.length; s++) {
            var sl = symlinks[s];
            manifest.push(String(sl.path || '?') + ' -> ' + String(sl.target || '?'));
        }
    }
    var inventory = Array.isArray(col.inventory) ? col.inventory : [];
    if (inventory.length) {
        manifest.push('');
        manifest.push('=== SOUND STACK INVENTORY ===');
        for (var invIdx = 0; invIdx < inventory.length; invIdx++) {
            manifest.push(String(inventory[invIdx] || ''));
        }
    }
    if (skipped.length) {
        manifest.push('');
        manifest.push('=== SKIPPED ===');
        for (var k = 0; k < skipped.length; k++) {
            var sk = skipped[k];
            manifest.push(String(sk.id || '?') + '\t' + String(sk.origPath || '?') + '\t' + String(sk.reason || '?'));
        }
    }
    appendTarEntry(chunks, 'manifest.txt', Buffer.from(manifest.join('\n') + '\n', 'utf8'), nowSec);

    for (var m = 0; m < fileEntries.length; m++) {
        var fe = fileEntries[m];
        appendTarEntry(chunks, fe.archivePath, fe.data, fe.mtimeSec);
    }

    chunks.push(Buffer.alloc(1024, 0));
    return zlib.gzipSync(Buffer.concat(chunks), { level: 1 });
}

var STREAM_CHUNK_BYTES = 65536;
var PROC_READ_CAP_BYTES = 512 * 1024;

function buildManifestText(archiveOptions, col, archivedLines, archivedCount, usedBytes, skipped) {
    var manifest = [];
    manifest.push(archiveOptions.title || 'ASD-20D AudioManager & Config Archive');
    manifest.push('at: ' + new Date().toISOString());
    manifest.push('files: ' + archivedCount + ', bytes: ' + usedBytes);
    manifest.push('');
    manifest.push('=== ARCHIVED ===');
    if (archivedLines.length) {
        for (var j = 0; j < archivedLines.length; j++) manifest.push(archivedLines[j]);
    } else {
        manifest.push('(none)');
    }
    var symlinks = Array.isArray(col.symlinks) ? col.symlinks : [];
    if (symlinks.length) {
        manifest.push('');
        manifest.push('=== SYMLINKS ===');
        for (var s = 0; s < symlinks.length; s++) {
            var sl = symlinks[s];
            manifest.push(String(sl.path || '?') + ' -> ' + String(sl.target || '?'));
        }
    }
    var inventory = Array.isArray(col.inventory) ? col.inventory : [];
    if (inventory.length) {
        manifest.push('');
        manifest.push('=== SOUND STACK INVENTORY ===');
        for (var invIdx = 0; invIdx < inventory.length; invIdx++) {
            manifest.push(String(inventory[invIdx] || ''));
        }
    }
    if (skipped.length) {
        manifest.push('');
        manifest.push('=== SKIPPED ===');
        for (var k = 0; k < skipped.length; k++) {
            var sk = skipped[k];
            manifest.push(String(sk.id || '?') + '\t' + String(sk.origPath || '?') + '\t' + String(sk.reason || '?'));
        }
    }
    return manifest.join('\n') + '\n';
}

function streamTarGzToResponse(collection, fsMod, req, res, options) {
    var mod = fsMod || fs;
    var archiveOptions = options || {};
    var maxTotalBytes = typeof archiveOptions.maxTotalBytes === 'number' ? archiveOptions.maxTotalBytes : MAX_TOTAL_BYTES;
    var filename = archiveOptions.filename || 'archive.tar.gz';
    var col = collection || { files: [], skipped: [], totalBytes: 0 };
    var list = Array.isArray(col.files) ? col.files : [];
    var skipped = Array.isArray(col.skipped) ? col.skipped.slice() : [];
    var archivedLines = [];
    var archivedCount = 0;
    var usedBytes = 0;
    var nowSec = Math.floor(Date.now() / 1000);
    var zeroBuf = Buffer.alloc(512, 0);

    var hdrs = {
        'Content-Type': 'application/gzip',
        'Content-Disposition': 'attachment; filename="' + filename + '"'
    };
    var hk;
    for (hk in SEC_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(SEC_HEADERS, hk)) hdrs[hk] = SEC_HEADERS[hk];
    }
    if (req && typeof req.setTimeout === 'function') req.setTimeout(0);
    if (res && typeof res.setTimeout === 'function') res.setTimeout(0);
    res.writeHead(200, hdrs);

    var gzip = zlib.createGzip({ level: 1, memLevel: 4 });
    var aborted = false;
    var resFinished = false;
    var activeFd = -1;

    function closeActiveFd() {
        if (activeFd >= 0) {
            var fdToClose = activeFd;
            activeFd = -1;
            try { mod.close(fdToClose, function () {}); } catch (ce) {}
        }
    }

    function abortStream() {
        if (aborted) return;
        aborted = true;
        closeActiveFd();
        try {
            if (typeof gzip.destroy === 'function') gzip.destroy();
            else gzip.end();
        } catch (de) {}
    }

    res.on('finish', function () { resFinished = true; });
    res.on('close', function () { if (!resFinished) abortStream(); });
    res.on('error', abortStream);
    gzip.on('error', function () {
        abortStream();
        try { if (!resFinished) res.end(); } catch (ee) {}
    });
    gzip.pipe(res);

    function writeChunk(buf, cb) {
        if (aborted) return;
        if (!buf || buf.length === 0) return cb();
        var ok = true;
        try {
            ok = gzip.write(buf);
        } catch (we) {
            return abortStream();
        }
        if (ok) return cb();
        var onDrain = function () {
            gzip.removeListener('error', onErr);
            cb();
        };
        var onErr = function () {
            gzip.removeListener('drain', onDrain);
        };
        gzip.once('drain', onDrain);
        gzip.once('error', onErr);
    }

    function writePadding(size, cb) {
        var rem = size % 512;
        if (rem === 0) return cb();
        return writeChunk(zeroBuf.slice(0, 512 - rem), cb);
    }

    function writeZeroBytes(remaining, cb) {
        if (aborted) return;
        if (remaining <= 0) return cb();
        var take = remaining > 512 ? 512 : remaining;
        writeChunk(zeroBuf.slice(0, take), function () {
            writeZeroBytes(remaining - take, cb);
        });
    }

    function finishArchive() {
        if (aborted) return;
        var manifestBuf = Buffer.from(buildManifestText(archiveOptions, col, archivedLines, archivedCount, usedBytes, skipped), 'utf8');
        var hdr = makeTarHeader('manifest.txt', manifestBuf.length, nowSec);
        writeChunk(hdr, function () {
            writeChunk(manifestBuf, function () {
                writePadding(manifestBuf.length, function () {
                    writeChunk(Buffer.alloc(1024, 0), function () {
                        if (!aborted) {
                            try { gzip.end(); } catch (ee) {}
                        }
                    });
                });
            });
        });
    }

    function nextFile(idx) {
        if (aborted) return;
        if (idx >= list.length) return finishArchive();
        setImmediate(function () {
            if (aborted) return;
            var f = list[idx];
            var archivePath = f.archivePath || f.id;
            var isProc = (String(f.origPath || '').indexOf('/proc/') === 0);
            var estSize = typeof f.size === 'number' ? f.size : 0;

            if (isProc || estSize === 0) {
                mod.readFile(f.fullPath, function (rErr, data) {
                    if (aborted) return;
                    if (rErr || !data) {
                        skipped.push({ id: f.id, origPath: f.origPath, size: estSize, reason: 'read_failed' });
                        return nextFile(idx + 1);
                    }
                    if (data.length > PROC_READ_CAP_BYTES && isProc) {
                        data = data.slice(0, PROC_READ_CAP_BYTES);
                    }
                    if (usedBytes + data.length > maxTotalBytes) {
                        skipped.push({ id: f.id, origPath: f.origPath, size: data.length, reason: 'max_total_bytes' });
                        return nextFile(idx + 1);
                    }
                    var digest = crypto.createHash('sha256').update(data).digest('hex');
                    usedBytes += data.length;
                    archivedCount++;
                    archivedLines.push(f.id + '\t' + f.origPath + '\t' + data.length + ' B\tsha256=' + digest);
                    var hdr = makeTarHeader(archivePath, data.length, f.mtimeSec || nowSec);
                    writeChunk(hdr, function () {
                        writeChunk(data, function () {
                            writePadding(data.length, function () {
                                nextFile(idx + 1);
                            });
                        });
                    });
                });
                return;
            }

            mod.open(f.fullPath, 'r', function (oErr, fd) {
                if (aborted) {
                    if (!oErr && fd >= 0) { try { mod.close(fd, function () {}); } catch (ce) {} }
                    return;
                }
                if (oErr || fd < 0) {
                    skipped.push({ id: f.id, origPath: f.origPath, size: estSize, reason: 'open_failed' });
                    return nextFile(idx + 1);
                }
                activeFd = fd;
                mod.fstat(fd, function (sErr, st) {
                    if (aborted) return closeActiveFd();
                    if (sErr || !st || !st.isFile || !st.isFile()) {
                        closeActiveFd();
                        skipped.push({ id: f.id, origPath: f.origPath, size: estSize, reason: 'fstat_failed' });
                        return nextFile(idx + 1);
                    }
                    var fileSize = typeof st.size === 'number' ? st.size : 0;
                    if (usedBytes + fileSize > maxTotalBytes) {
                        closeActiveFd();
                        skipped.push({ id: f.id, origPath: f.origPath, size: fileSize, reason: 'max_total_bytes' });
                        return nextFile(idx + 1);
                    }
                    var hash = crypto.createHash('sha256');
                    var remaining = fileSize;
                    var offset = 0;
                    var hdr = makeTarHeader(archivePath, fileSize, f.mtimeSec || nowSec);

                    function doneEntry() {
                        closeActiveFd();
                        if (aborted) return;
                        usedBytes += fileSize;
                        archivedCount++;
                        archivedLines.push(f.id + '\t' + f.origPath + '\t' + fileSize + ' B\tsha256=' + hash.digest('hex'));
                        writePadding(fileSize, function () {
                            nextFile(idx + 1);
                        });
                    }

                    function readNextChunk() {
                        if (aborted) return closeActiveFd();
                        if (remaining <= 0) return doneEntry();
                        var toRead = remaining > STREAM_CHUNK_BYTES ? STREAM_CHUNK_BYTES : remaining;
                        var readBuf = Buffer.allocUnsafe(toRead);
                        mod.read(fd, readBuf, 0, toRead, offset, function (rdErr, bytesRead) {
                            if (aborted) return closeActiveFd();
                            if (rdErr) {
                                return writeZeroBytes(remaining, function () {
                                    doneEntry();
                                });
                            }
                            if (bytesRead <= 0) {
                                return writeZeroBytes(remaining, function () {
                                    doneEntry();
                                });
                            }
                            var slice = bytesRead === readBuf.length ? readBuf : readBuf.slice(0, bytesRead);
                            hash.update(slice);
                            offset += bytesRead;
                            remaining -= bytesRead;
                            writeChunk(slice, readNextChunk);
                        });
                    }

                    writeChunk(hdr, readNextChunk);
                });
            });
        });
    }

    nextFile(0);
}

function filterSmartxPluginsCollection(col) {
    var src = col || { files: [], skipped: [], symlinks: [], inventory: [], totalBytes: 0 };
    var list = Array.isArray(src.files) ? src.files : [];
    var out = [];
    var total = 0;
    var ALLOW_RE = /^(opt\/audio\/|usr\/lib\/smartx\/|opt\/harman|etc\/sysconfig\/|etc\/systemd\/|lib\/systemd\/|usr\/lib\/systemd\/|usr\/share\/audiomanager\/|proc\/)/i;
    var PLUGIN_RE = /(smartx|mixer|sphear|pluginias|libias-audio|harman|logic7|dirac|dsp|asd|alsa|audio_module|libplugincontrol)/i;
    var LARGE_DAEMON_RE = /^usr\/(bin|sbin)\//;
    for (var i = 0; i < list.length; i++) {
        var f = list[i];
        var ap = String(f.archivePath || '');
        if (LARGE_DAEMON_RE.test(ap)) continue;
        var sz = typeof f.size === 'number' ? f.size : 0;
        if (ALLOW_RE.test(ap) || (PLUGIN_RE.test(ap) && sz <= 4 * 1024 * 1024)) {
            out.push(f);
            total += sz;
        }
    }
    return {
        files: out,
        skipped: Array.isArray(src.skipped) ? src.skipped : [],
        symlinks: Array.isArray(src.symlinks) ? src.symlinks : [],
        inventory: Array.isArray(src.inventory) ? src.inventory : [],
        totalBytes: total
    };
}

var HARD_EXCLUDED_ROOTS = [
    '/proc', '/sys', '/dev', '/run', '/tmp', '/var/tmp', '/mnt', '/media', '/lost+found'
];

var SYSROOT_DUMPS = [
    {
        id: 'etc-systemd',
        route: '/dump-etc-systemd.tar.gz',
        filename: 'mgu-dump-etc-systemd.tar.gz',
        title: 'ASD-20D MGU Sysroot Dump: /etc + systemd',
        label: '/etc + systemd (~5-20 MB)',
        roots: ['/etc', '/lib/systemd', '/usr/lib/systemd'],
        protectedRoots: [],
        maxFileBytes: 16 * 1024 * 1024,
        maxTotalBytes: 128 * 1024 * 1024,
        maxEntries: 30000,
        skipFileRe: /(^|\/)(shadow|gshadow|.*_key|.*\.key|.*\.p12|.*\.pfx)$/i
    },
    {
        id: 'opt-audio',
        route: '/dump-opt-audio.tar.gz',
        filename: 'mgu-dump-opt-audio.tar.gz',
        title: 'ASD-20D MGU Sysroot Dump: /opt audio + configs',
        label: '/opt audio + configs (no maps/media)',
        roots: [
            '/opt/audio', '/opt/harman', '/opt/harman-becker', '/opt/bmw',
            '/opt/intel', '/opt/mediaservice', '/opt/oap',
            '/usr/share/audiomanager', '/usr/share/alsa', '/var/opt'
        ],
        protectedRoots: ['/opt/audio', '/usr/share/audiomanager', '/usr/share/alsa'],
        maxFileBytes: 64 * 1024 * 1024,
        maxTotalBytes: 512 * 1024 * 1024,
        maxEntries: 40000,
        skipDirNameRe: /^(maps?|nav|navigation|gracenote|speechdata|tts|voices?|textures?|3dmodels?|videos?|movies?|music|cache|caches|logs?|tmp|__pycache__|node_modules|doc|docs|man|locale|locales)$/i,
        skipExtRe: /\.(mp4|mkv|avi|mov|webm|wav|mp3|flac|ogg|aac|m4a|png|jpg|jpeg|webp|bmp|tga|dds|ttf|otf|woff|woff2|psf|vbf|sqlite|sqlite3|db-wal|db-shm|iso|img|gz|xz|bz2|zip|tar)$/i
    },
    {
        id: 'sysroot-libs',
        route: '/dump-sysroot-libs.tar.gz',
        filename: 'mgu-dump-sysroot-libs.tar.gz',
        title: 'ASD-20D MGU Sysroot Dump: /lib + /usr/lib (chroot libs)',
        label: '/lib + /usr/lib (chroot libs + symlinks)',
        roots: ['/lib', '/lib64', '/usr/lib', '/usr/lib64', '/usr/libexec'],
        protectedRoots: ['/usr/lib/audiomanager', '/usr/lib/alsa-lib', '/usr/lib/smartx'],
        maxFileBytes: 64 * 1024 * 1024,
        maxTotalBytes: 768 * 1024 * 1024,
        maxEntries: 60000,
        skipPathRe: /^\/(usr\/)?lib\/(modules|firmware)(\/|$)/,
        skipDirNameRe: /^(locale|locales|gconv|perl|perl5|node_modules|__pycache__|test|tests|doc|docs|man|icons|fonts|terminfo|zoneinfo)$/i,
        skipExtRe: /\.(a|pyc|pyo|mp4|mkv|avi|mov|webm|wav|mp3|flac|ogg|aac|m4a|png|jpg|jpeg|webp|bmp|tga|dds|ttf|otf|woff|woff2|psf|vbf|iso|img)$/i
    },
    {
        id: 'usr-bin',
        route: '/dump-usr-bin.tar.gz',
        filename: 'mgu-dump-usr-bin.tar.gz',
        title: 'ASD-20D MGU Sysroot Dump: /bin + /sbin + /usr/bin + /usr/sbin',
        label: '/bin + /sbin + /usr/bin + /usr/sbin',
        roots: ['/bin', '/sbin', '/usr/bin', '/usr/sbin'],
        protectedRoots: [],
        maxFileBytes: 64 * 1024 * 1024,
        maxTotalBytes: 512 * 1024 * 1024,
        maxEntries: 30000,
        skipExtRe: /\.(pyc|pyo|iso|img)$/i
    }
];

function normalizeOrigPath(p) {
    var s = String(p || '');
    if (!s || s === '/') return '/';
    s = s.replace(/\/+/g, '/');
    if (s.charAt(0) !== '/') s = '/' + s;
    while (s.length > 1 && s.charAt(s.length - 1) === '/') s = s.slice(0, -1);
    return s;
}

function isHardExcludedPath(origPath) {
    var norm = normalizeOrigPath(origPath);
    for (var i = 0; i < HARD_EXCLUDED_ROOTS.length; i++) {
        var ex = HARD_EXCLUDED_ROOTS[i];
        if (norm === ex || norm.indexOf(ex + '/') === 0) return true;
    }
    return false;
}

function isProtectedPath(origPath, protectedRoots) {
    if (!Array.isArray(protectedRoots) || !protectedRoots.length) return false;
    var norm = normalizeOrigPath(origPath);
    for (var i = 0; i < protectedRoots.length; i++) {
        var pr = normalizeOrigPath(protectedRoots[i]);
        if (norm === pr || norm.indexOf(pr + '/') === 0) return true;
    }
    return false;
}

function joinOrigPath(dir, name) {
    if (dir === '/') return '/' + name;
    return dir + '/' + name;
}

function baseNameOf(origPath) {
    var idx = origPath.lastIndexOf('/');
    return idx >= 0 ? origPath.slice(idx + 1) : origPath;
}

function streamDirectoryDumpToResponse(spec, fsMod, pathHelper, req, res, onDone) {
    var mod = fsMod || fs;
    var pHelper = typeof pathHelper === 'function' ? pathHelper : function (p) { return p; };
    var roots = Array.isArray(spec && spec.roots) ? spec.roots : [];
    var protectedRoots = Array.isArray(spec && spec.protectedRoots) ? spec.protectedRoots : [];
    var maxFileBytes = (spec && typeof spec.maxFileBytes === 'number') ? spec.maxFileBytes : (64 * 1024 * 1024);
    var maxTotalBytes = (spec && typeof spec.maxTotalBytes === 'number') ? spec.maxTotalBytes : (512 * 1024 * 1024);
    var maxEntries = (spec && typeof spec.maxEntries === 'number') ? spec.maxEntries : 50000;
    var filename = (spec && spec.filename) ? spec.filename : 'mgu-dump.tar.gz';
    var title = (spec && spec.title) ? spec.title : 'ASD-20D MGU Sysroot Dump';
    var zeroBuf = Buffer.alloc(512, 0);
    var nowSec = Math.floor(Date.now() / 1000);

    var doneCalled = false;
    function notifyDone() {
        if (doneCalled) return;
        doneCalled = true;
        if (typeof onDone === 'function') {
            try { onDone(); } catch (de) {}
        }
    }

    var hdrs = {
        'Content-Type': 'application/gzip',
        'Content-Disposition': 'attachment; filename="' + filename + '"'
    };
    var hk;
    for (hk in SEC_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(SEC_HEADERS, hk)) hdrs[hk] = SEC_HEADERS[hk];
    }
    if (req && typeof req.setTimeout === 'function') req.setTimeout(0);
    if (res && typeof res.setTimeout === 'function') res.setTimeout(0);
    res.writeHead(200, hdrs);

    var gzip = zlib.createGzip({ level: 1, memLevel: 4 });
    var aborted = false;
    var resFinished = false;
    var activeFd = -1;

    function closeActiveFd() {
        if (activeFd >= 0) {
            var fdToClose = activeFd;
            activeFd = -1;
            try { mod.close(fdToClose, function () {}); } catch (ce) {}
        }
    }

    function abortStream() {
        if (aborted) {
            notifyDone();
            return;
        }
        aborted = true;
        closeActiveFd();
        try {
            if (typeof gzip.destroy === 'function') gzip.destroy();
            else gzip.end();
        } catch (de) {}
        notifyDone();
    }

    res.on('finish', function () {
        resFinished = true;
        notifyDone();
    });
    res.on('close', function () {
        if (!resFinished) abortStream();
        else notifyDone();
    });
    res.on('error', abortStream);
    gzip.on('error', function () {
        abortStream();
        try { if (!resFinished) res.end(); } catch (ee) {}
    });
    gzip.pipe(res);

    function writeChunk(buf, cb) {
        if (aborted) return;
        if (!buf || buf.length === 0) return cb();
        var ok = true;
        try {
            ok = gzip.write(buf);
        } catch (we) {
            return abortStream();
        }
        if (ok) return cb();
        var onDrain = function () {
            gzip.removeListener('error', onErr);
            cb();
        };
        var onErr = function () {
            gzip.removeListener('drain', onDrain);
        };
        gzip.once('drain', onDrain);
        gzip.once('error', onErr);
    }

    function writeBuffers(bufs, cb) {
        function step(i) {
            if (aborted) return;
            if (i >= bufs.length) return cb();
            writeChunk(bufs[i], function () {
                step(i + 1);
            });
        }
        step(0);
    }

    function writePadding(size, cb) {
        var rem = size % 512;
        if (rem === 0) return cb();
        return writeChunk(zeroBuf.slice(0, 512 - rem), cb);
    }

    function writeZeroBytes(remaining, cb) {
        if (aborted) return;
        if (remaining <= 0) return cb();
        var take = remaining > 512 ? 512 : remaining;
        writeChunk(zeroBuf.slice(0, take), function () {
            writeZeroBytes(remaining - take, cb);
        });
    }

    var seen = Object.create(null);
    var stack = [];
    var rootIdx = 0;
    var archivedFiles = 0;
    var archivedSymlinks = 0;
    var archivedSample = [];
    var skippedCount = 0;
    var skippedSample = [];
    var usedBytes = 0;
    var stopReason = '';
    var MAX_ARCHIVED_SAMPLE = 2000;
    var MAX_SKIPPED_SAMPLE = 1500;

    function recordSkip(origPath, reason) {
        skippedCount++;
        if (skippedSample.length < MAX_SKIPPED_SAMPLE) {
            skippedSample.push(origPath + '\t' + reason);
        }
    }

    function recordArchived(archivePath, isLink) {
        if (isLink) archivedSymlinks++;
        else archivedFiles++;
        if (archivedSample.length < MAX_ARCHIVED_SAMPLE) {
            archivedSample.push((isLink ? 'L ' : 'F ') + archivePath);
        }
    }

    function finishDump() {
        if (aborted) return;
        var lines = [];
        lines.push(title);
        lines.push('at: ' + new Date().toISOString());
        lines.push('roots: ' + roots.join(', '));
        lines.push('files: ' + archivedFiles + ', symlinks: ' + archivedSymlinks + ', bytes: ' + usedBytes + ', skipped: ' + skippedCount);
        if (stopReason) lines.push('stopped: ' + stopReason);
        lines.push('');
        lines.push('=== ARCHIVED (sample up to ' + MAX_ARCHIVED_SAMPLE + ') ===');
        if (archivedSample.length) {
            for (var ai = 0; ai < archivedSample.length; ai++) lines.push(archivedSample[ai]);
            if ((archivedFiles + archivedSymlinks) > archivedSample.length) {
                lines.push('... (' + ((archivedFiles + archivedSymlinks) - archivedSample.length) + ' more)');
            }
        } else {
            lines.push('(none)');
        }
        if (skippedSample.length) {
            lines.push('');
            lines.push('=== SKIPPED (sample up to ' + MAX_SKIPPED_SAMPLE + ') ===');
            for (var si = 0; si < skippedSample.length; si++) lines.push(skippedSample[si]);
            if (skippedCount > skippedSample.length) {
                lines.push('... (' + (skippedCount - skippedSample.length) + ' more)');
            }
        }
        var manifestBuf = Buffer.from(lines.join('\n') + '\n', 'utf8');
        var hdrBufs = makeTarHeaderBuffers('manifest.txt', manifestBuf.length, nowSec, { mode: 420, typeflag: '0' });
        writeBuffers(hdrBufs, function () {
            writeChunk(manifestBuf, function () {
                writePadding(manifestBuf.length, function () {
                    writeChunk(Buffer.alloc(1024, 0), function () {
                        if (!aborted) {
                            try { gzip.end(); } catch (ee) {}
                        }
                    });
                });
            });
        });
    }

    function processPath(origPath, isRoot, cb) {
        if (aborted) return;
        var norm = normalizeOrigPath(origPath);
        if (isHardExcludedPath(norm)) {
            recordSkip(norm, 'hard_excluded');
            return cb();
        }
        if (spec && spec.skipPathRe && spec.skipPathRe.test(norm)) {
            recordSkip(norm, 'skip_path');
            return cb();
        }
        if (seen[norm]) return cb();
        seen[norm] = true;

        var prot = isProtectedPath(norm, protectedRoots);
        var base = baseNameOf(norm);
        if (spec && spec.skipFileRe && spec.skipFileRe.test(norm)) {
            recordSkip(norm, 'skip_file');
            return cb();
        }
        if ((archivedFiles + archivedSymlinks) >= maxEntries) {
            if (!stopReason) stopReason = 'max_entries';
            recordSkip(norm, 'max_entries');
            return cb();
        }

        var fullPath = pHelper(norm);
        var archivePath = norm.replace(/^\/+/, '');
        if (!archivePath) return cb();

        mod.lstat(fullPath, function (err, st) {
            if (aborted) return;
            if (err || !st) {
                if (!isRoot) recordSkip(norm, err && err.code ? err.code : 'lstat_failed');
                return cb();
            }
            var mtimeSec = (st.mtime && typeof st.mtime.getTime === 'function')
                ? Math.floor(st.mtime.getTime() / 1000)
                : nowSec;
            if (st.isSymbolicLink && st.isSymbolicLink()) {
                mod.readlink(fullPath, function (rlErr, target) {
                    if (aborted) return;
                    if (rlErr || target === undefined || target === null) {
                        recordSkip(norm, 'readlink_failed');
                        return cb();
                    }
                    var linkBufs = makeTarHeaderBuffers(archivePath, 0, mtimeSec, {
                        typeflag: '2',
                        mode: 511,
                        linkname: String(target)
                    });
                    recordArchived(archivePath + ' -> ' + String(target), true);
                    writeBuffers(linkBufs, cb);
                });
                return;
            }
            if (st.isDirectory && st.isDirectory()) {
                if (!isRoot && !prot && spec && spec.skipDirNameRe && spec.skipDirNameRe.test(base)) {
                    recordSkip(norm, 'skip_dir');
                    return cb();
                }
                mod.readdir(fullPath, function (rdErr, names) {
                    if (aborted) return;
                    if (rdErr || !Array.isArray(names)) {
                        recordSkip(norm, rdErr && rdErr.code ? rdErr.code : 'readdir_failed');
                        return cb();
                    }
                    names.sort();
                    stack.push({ origDir: norm, fullDir: fullPath, entries: names, idx: 0 });
                    cb();
                });
                return;
            }
            if (!st.isFile || !st.isFile()) {
                recordSkip(norm, 'special_file');
                return cb();
            }
            if (!prot && spec && spec.skipExtRe && spec.skipExtRe.test(base)) {
                recordSkip(norm, 'skip_ext');
                return cb();
            }
            var stSize = typeof st.size === 'number' ? st.size : 0;
            if (stSize > maxFileBytes) {
                recordSkip(norm, 'max_file_bytes');
                return cb();
            }
            if (usedBytes + stSize > maxTotalBytes) {
                recordSkip(norm, 'max_total_bytes');
                return cb();
            }
            var fileMode = (typeof st.mode === 'number' && (st.mode & 511)) ? (st.mode & 511) : 420;
            mod.open(fullPath, 'r', function (oErr, fd) {
                if (aborted) {
                    if (!oErr && fd >= 0) { try { mod.close(fd, function () {}); } catch (ce) {} }
                    return;
                }
                if (oErr || fd < 0) {
                    recordSkip(norm, oErr && oErr.code ? oErr.code : 'open_failed');
                    return cb();
                }
                activeFd = fd;
                mod.fstat(fd, function (sErr, fst) {
                    if (aborted) return closeActiveFd();
                    if (sErr || !fst || !fst.isFile || !fst.isFile()) {
                        closeActiveFd();
                        recordSkip(norm, 'fstat_failed');
                        return cb();
                    }
                    var fileSize = typeof fst.size === 'number' ? fst.size : 0;
                    if (fileSize > maxFileBytes) {
                        closeActiveFd();
                        recordSkip(norm, 'max_file_bytes');
                        return cb();
                    }
                    if (usedBytes + fileSize > maxTotalBytes) {
                        closeActiveFd();
                        recordSkip(norm, 'max_total_bytes');
                        return cb();
                    }
                    var realMode = (typeof fst.mode === 'number' && (fst.mode & 511)) ? (fst.mode & 511) : fileMode;
                    var hdrBufs = makeTarHeaderBuffers(archivePath, fileSize, mtimeSec, {
                        typeflag: '0',
                        mode: realMode
                    });
                    var remaining = fileSize;
                    var offset = 0;

                    function doneEntry() {
                        closeActiveFd();
                        if (aborted) return;
                        usedBytes += fileSize;
                        recordArchived(archivePath, false);
                        writePadding(fileSize, cb);
                    }

                    function readNextChunk() {
                        if (aborted) return closeActiveFd();
                        if (remaining <= 0) return doneEntry();
                        var toRead = remaining > STREAM_CHUNK_BYTES ? STREAM_CHUNK_BYTES : remaining;
                        var readBuf = Buffer.allocUnsafe(toRead);
                        mod.read(fd, readBuf, 0, toRead, offset, function (rdErr, bytesRead) {
                            if (aborted) return closeActiveFd();
                            if (rdErr || bytesRead <= 0) {
                                return writeZeroBytes(remaining, doneEntry);
                            }
                            var slice = bytesRead === readBuf.length ? readBuf : readBuf.slice(0, bytesRead);
                            offset += bytesRead;
                            remaining -= bytesRead;
                            writeChunk(slice, readNextChunk);
                        });
                    }

                    writeBuffers(hdrBufs, readNextChunk);
                });
            });
        });
    }

    function pump() {
        if (aborted) return;
        if (stopReason === 'max_entries') return finishDump();
        setImmediate(function () {
            if (aborted) return;
            if (stack.length > 0) {
                var frame = stack[stack.length - 1];
                if (frame.idx >= frame.entries.length) {
                    stack.pop();
                    return pump();
                }
                var name = frame.entries[frame.idx++];
                if (!name || name === '.' || name === '..') return pump();
                var childPath = joinOrigPath(frame.origDir, name);
                return processPath(childPath, false, pump);
            }
            if (rootIdx < roots.length) {
                var rPath = roots[rootIdx++];
                return processPath(rPath, true, pump);
            }
            return finishDump();
        });
    }

    pump();
}

function formatOctalMode(mode) {
    var s = ((typeof mode === 'number' ? mode : 0) & 511).toString(8);
    while (s.length < 4) s = '0' + s;
    return s;
}

function streamFsIndexToResponse(fsMod, pathHelper, req, res, onDone) {
    var mod = fsMod || fs;
    var pHelper = typeof pathHelper === 'function' ? pathHelper : function (p) { return p; };
    var MAX_INDEX_ENTRIES = 200000;
    var BATCH_BYTES = 16384;

    var doneCalled = false;
    function notifyDone() {
        if (doneCalled) return;
        doneCalled = true;
        if (typeof onDone === 'function') {
            try { onDone(); } catch (de) {}
        }
    }

    var hdrs = {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="mgu-fs-index.txt"'
    };
    var hk;
    for (hk in SEC_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(SEC_HEADERS, hk)) hdrs[hk] = SEC_HEADERS[hk];
    }
    if (req && typeof req.setTimeout === 'function') req.setTimeout(0);
    if (res && typeof res.setTimeout === 'function') res.setTimeout(0);
    res.writeHead(200, hdrs);

    var aborted = false;
    var resFinished = false;
    function abortStream() {
        aborted = true;
        notifyDone();
    }
    res.on('finish', function () {
        resFinished = true;
        notifyDone();
    });
    res.on('close', function () {
        if (!resFinished) abortStream();
        else notifyDone();
    });
    res.on('error', abortStream);

    var outBuf = '';
    function writeText(chunk, cb) {
        if (aborted) return;
        if (!chunk) return cb();
        var ok = true;
        try {
            ok = res.write(chunk, 'utf8');
        } catch (we) {
            return abortStream();
        }
        if (ok) return cb();
        res.once('drain', cb);
    }

    function pushLine(line, cb) {
        outBuf += line + '\n';
        if (outBuf.length >= BATCH_BYTES) {
            var toSend = outBuf;
            outBuf = '';
            return writeText(toSend, cb);
        }
        return cb();
    }

    function flushBuf(cb) {
        if (!outBuf) return cb();
        var toSend = outBuf;
        outBuf = '';
        return writeText(toSend, cb);
    }

    function listFlatDir(origDir, cb) {
        var full = pHelper(origDir);
        mod.readdir(full, function (err, names) {
            if (aborted) return;
            pushLine('=== ' + origDir + ' ===', function () {
                if (err || !Array.isArray(names)) {
                    return pushLine('(unavailable: ' + (err && err.code ? err.code : 'error') + ')', cb);
                }
                names.sort();
                var i = 0;
                function next() {
                    if (aborted) return;
                    if (i >= names.length) return cb();
                    var nm = names[i++];
                    var ep = joinOrigPath(origDir, nm);
                    mod.lstat(pHelper(ep), function (se, st) {
                        if (aborted) return;
                        if (se || !st) return pushLine('? ---- - ' + ep, next);
                        var kind = (st.isSymbolicLink && st.isSymbolicLink()) ? 'l'
                            : (st.isDirectory && st.isDirectory()) ? 'd'
                            : (st.isFile && st.isFile()) ? 'f' : '?';
                        var sz = typeof st.size === 'number' ? st.size : 0;
                        var line = kind + ' ' + formatOctalMode(st.mode) + ' ' + sz + ' ' + ep;
                        if (kind === 'l') {
                            mod.readlink(pHelper(ep), function (rle, target) {
                                if (aborted) return;
                                if (!rle && target !== undefined && target !== null) line += ' -> ' + String(target);
                                pushLine(line, next);
                            });
                        } else {
                            pushLine(line, next);
                        }
                    });
                }
                next();
            });
        });
    }

    function startWalk() {
        var stack = [];
        var count = 0;
        var truncated = false;

        function pushRoot(cb) {
            mod.readdir(pHelper('/'), function (err, names) {
                if (aborted) return;
                if (err || !Array.isArray(names)) {
                    return pushLine('(cannot read /: ' + (err && err.code ? err.code : 'error') + ')', cb);
                }
                names.sort();
                stack.push({ origDir: '/', entries: names, idx: 0 });
                cb();
            });
        }

        function finishIndex() {
            var footer = '\n=== SUMMARY ===\nentries: ' + count + (truncated ? ' (truncated at ' + MAX_INDEX_ENTRIES + ')' : '') + '\n';
            pushLine(footer, function () {
                flushBuf(function () {
                    if (!aborted && !resFinished) {
                        try { res.end(); } catch (ee) {}
                    }
                });
            });
        }

        function pump() {
            if (aborted) return;
            if (count >= MAX_INDEX_ENTRIES) {
                truncated = true;
                return finishIndex();
            }
            setImmediate(function () {
                if (aborted) return;
                if (!stack.length) return finishIndex();
                var frame = stack[stack.length - 1];
                if (frame.idx >= frame.entries.length) {
                    stack.pop();
                    return pump();
                }
                var nm = frame.entries[frame.idx++];
                if (!nm || nm === '.' || nm === '..') return pump();
                var origPath = joinOrigPath(frame.origDir, nm);
                if (isHardExcludedPath(origPath)) {
                    count++;
                    return pushLine('d ---- 0 ' + origPath + ' [excluded]', pump);
                }
                mod.lstat(pHelper(origPath), function (se, st) {
                    if (aborted) return;
                    if (se || !st) {
                        count++;
                        return pushLine('? ---- - ' + origPath, pump);
                    }
                    count++;
                    var kind = (st.isSymbolicLink && st.isSymbolicLink()) ? 'l'
                        : (st.isDirectory && st.isDirectory()) ? 'd'
                        : (st.isFile && st.isFile()) ? 'f' : '?';
                    var sz = typeof st.size === 'number' ? st.size : 0;
                    var line = kind + ' ' + formatOctalMode(st.mode) + ' ' + sz + ' ' + origPath;
                    if (kind === 'l') {
                        return mod.readlink(pHelper(origPath), function (rle, target) {
                            if (aborted) return;
                            if (!rle && target !== undefined && target !== null) line += ' -> ' + String(target);
                            pushLine(line, pump);
                        });
                    }
                    if (kind === 'd') {
                        return pushLine(line, function () {
                            mod.readdir(pHelper(origPath), function (re, names) {
                                if (aborted) return;
                                if (!re && Array.isArray(names)) {
                                    names.sort();
                                    stack.push({ origDir: origPath, entries: names, idx: 0 });
                                }
                                pump();
                            });
                        });
                    }
                    return pushLine(line, pump);
                });
            });
        }

        pushLine('=== FILESYSTEM INDEX (/) ===', function () {
            pushRoot(pump);
        });
    }

    var cpuCount = 0;
    try { cpuCount = os.cpus().length; } catch (ce) {}
    var header = [
        '=== ASD-20D MGU FILESYSTEM INDEX ===',
        'at: ' + new Date().toISOString(),
        'platform: ' + os.platform() + ' ' + os.arch() + ' release=' + os.release(),
        'node: ' + process.version + ' cpus=' + cpuCount + ' totalmem=' + os.totalmem(),
        'hard_excluded: ' + HARD_EXCLUDED_ROOTS.join(', '),
        ''
    ].join('\n');

    pushLine(header, function () {
        mod.readFile(pHelper('/proc/mounts'), 'utf8', function (me, mountsTxt) {
            if (aborted) return;
            pushLine('=== /proc/mounts ===\n' + (me ? '(unavailable)' : String(mountsTxt || '').trim()) + '\n', function () {
                listFlatDir('/dev/shm', function () {
                    pushLine('', function () {
                        listFlatDir('/run/smartx', function () {
                            pushLine('', startWalk);
                        });
                    });
                });
            });
        });
    });
}

function formatKb(bytes) {
    var kb = (Number(bytes) || 0) / 1024;
    if (kb < 10) return kb.toFixed(1) + ' KB';
    return Math.round(kb) + ' KB';
}

function buildHtml(data) {
    var ips = (data.addrs && data.addrs.length) ? data.addrs.join(', ') : FALLBACK_HOST;
    var engineLog = data.engineLog || '(empty)';
    var avbDiag = data.avbDiag || '(empty)';
    var ramAvbTestLog = data.ramAvbTestLog || '';
    var smartxStatus = data.smartxStatus || '';
    var bins = data.bins || { files: [], totalBytes: 0 };
    var binFiles = Array.isArray(bins.files) ? bins.files : [];
    var runtimeBins = data.runtimeBins || { files: [], skipped: [], totalBytes: 0 };
    var runtimeFiles = Array.isArray(runtimeBins.files) ? runtimeBins.files : [];
    var runtimeSkipped = Array.isArray(runtimeBins.skipped) ? runtimeBins.skipped : [];
    var runtimeByPath = {};
    var runtimeSkipByPath = {};
    for (var rb = 0; rb < runtimeFiles.length; rb++) runtimeByPath[runtimeFiles[rb].origPath] = runtimeFiles[rb];
    for (var rs = 0; rs < runtimeSkipped.length; rs++) runtimeSkipByPath[runtimeSkipped[rs].origPath] = runtimeSkipped[rs];
    var runtimeHtml = '<div class="list">';
    for (var rp = 0; rp < SYSTEM_BINARIES.length; rp++) {
        var runtimeSpec = SYSTEM_BINARIES[rp];
        var runtimeFile = runtimeByPath[runtimeSpec.path];
        var runtimeSkip = runtimeSkipByPath[runtimeSpec.path];
        var runtimeStatus = runtimeFile ? formatKb(runtimeFile.size) : (runtimeSkip ? runtimeSkip.reason : 'not_found');
        var runtimeClass = runtimeFile ? 'ok' : 'missing';
        runtimeHtml += '<div class="item"><span class="iname">' + escapeHtml(runtimeSpec.path) + '</span>' +
            '<span class="isize ' + runtimeClass + '">' + escapeHtml(runtimeStatus) + '</span></div>';
    }
    runtimeHtml += '</div>';
    var combined = '=== SMARTX STATUS ===\n' + (smartxStatus || '(not initialized)') + '\n\n=== ENGINE LOG ===\n' + engineLog + '\n\n=== AVB DIAG ===\n' + avbDiag + '\n\n=== RAM / AVB TEST ===\n' + ramAvbTestLog;

    var binsHtml = '';
    if (binFiles.length) {
        binsHtml = '<div class="list">';
        for (var i = 0; i < binFiles.length; i++) {
            var bf = binFiles[i];
            var href = '/bin/' + encodeURIComponent(bf.tag) + '/' + encodeURIComponent(bf.name);
            binsHtml += '<a class="item" href="' + href + '">' +
                '<span class="iname">' + escapeHtml(bf.id) + '</span>' +
                '<span class="isize">' + escapeHtml(formatKb(bf.size)) + '</span></a>';
        }
        binsHtml += '</div>';
    } else {
        binsHtml = '<pre>(none found)</pre>';
    }

    return '<!doctype html><html><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>ASD-20D Logs &amp; AVB Diagnostics</title>' +
        '<style>' +
        'body{margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0c1118;color:#eef2f7;}' +
        'h1{font-size:20px;margin:0 0 4px 0;color:#ffffff;}' +
        '.sub{font-size:12px;color:#8fa3ba;margin-bottom:14px;}' +
        '.row{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px;}' +
        'a.btn,button.btn{display:inline-block;padding:11px 14px;border-radius:8px;text-decoration:none;border:0;font-size:14px;font-weight:600;cursor:pointer;color:#fff;background:#1e2d40;}' +
        'a.primary{background:#1b73e8;}' +
        'a.bins{background:#6d3cc4;}' +
        'a.runtime{background:#8a5528;}' +
        'button.copy{background:#2d7d46;}' +
        'h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#6fb2ff;margin:16px 0 6px 0;}' +
        '.list{display:flex;flex-direction:column;gap:4px;background:#131b26;border:1px solid #263547;border-radius:8px;padding:8px;}' +
        'a.item,.list>div.item{display:flex;justify-content:space-between;align-items:center;padding:7px 10px;border-radius:6px;text-decoration:none;color:#d6e3f0;font-size:12px;background:#182230;}' +
        '.iname{font-family:monospace;word-break:break-all;}' +
        '.isize{color:#8fa3ba;font-size:11px;margin-left:10px;white-space:nowrap;}' +
        '.isize.ok{color:#7fd39a;}.isize.missing{color:#e5a36b;}' +
        'pre{margin:0;padding:12px;border-radius:8px;background:#131b26;border:1px solid #263547;color:#d6e3f0;font-size:11px;line-height:1.45;overflow-x:auto;white-space:pre-wrap;word-break:break-word;}' +
        '</style></head><body>' +
        '<h1>ASD-20D Diagnostics &amp; Logs</h1>' +
        '<div class="sub">BMW G31 LCI · HU_MGU ID7 · IP: ' + escapeHtml(ips) + ' · Read-only Wi-Fi export</div>' +
        '<div class="row">' +
        '<a class="btn primary" href="/bundle.txt?fresh=1">Download Full Bundle (asd20d-diag.txt)</a>' +
        '<a class="btn bins" href="/bins.tar.gz">Download .bin + XML Archive (asd20d-am-bins.tar.gz · ' + binFiles.length + ' files, ' + escapeHtml(formatKb(bins.totalBytes)) + ')</a>' +
        '<a class="btn runtime" href="/system-binaries.tar.gz">Download AVB + RAM Gateway Files (' + runtimeFiles.length + ' files ready)</a>' +
        '<a class="btn runtime" href="/smartx-plugins.tar.gz">Download SmartX Plugins &amp; Configs (fast)</a>' +
        '<button class="btn copy" type="button" onclick="copyAll()">Copy All</button>' +
        '<a class="btn" href="/smartx-status.json">SmartX Status JSON</a>' +
        '<a class="btn" href="/engine.log">Engine Log</a>' +
        '<a class="btn" href="/avb.txt">AVB Diag</a>' +
        '<a class="btn" href="/probe.json">Probe JSON</a>' +
        '<a class="btn" href="/ram-avb-test.log">Download RAM/AVB Test Log (' + (ramAvbTestLog ? 'ready' : 'not run') + ')</a>' +
        '<a class="btn" href="/bins.json">Bins JSON</a>' +
        '</div>' +
        '<h2>SmartX Plugin &amp; Low-Latency Status (/run/asd20d-smartx/status.json)</h2>' +
        '<pre id="sxstat">' + escapeHtml(smartxStatus || '(not initialized — reboot HU_MGU after installing v0.5.0)') + '</pre>' +
        '<h2>Full MGU Bench / Chroot Sysroot Dump (streaming, OOM-safe)</h2>' +
        '<div class="row">' +
        '<a class="btn" style="background:#1e5f74" href="/dump-fs-index.txt">FS Index (mgu-fs-index.txt)</a>' +
        (function () {
            var html = '';
            for (var di = 0; di < SYSROOT_DUMPS.length; di++) {
                var ds = SYSROOT_DUMPS[di];
                html += '<a class="btn" style="background:#1e5f74" href="' + escapeHtml(ds.route) + '">' + escapeHtml(ds.label) + '</a>';
            }
            return html;
        })() +
        '</div>' +
        '<h2>AudioManager .bin &amp; Config Files (' + binFiles.length + ')</h2>' +
        binsHtml +
        '<h2>AVB Runtime + RAM Gateway Files (' + runtimeFiles.length + ' files available)</h2>' +
        runtimeHtml +
        '<h2>Engine Log (/run/asd20d-engine.log)</h2>' +
        '<pre id="eng">' + escapeHtml(engineLog) + '</pre>' +
        '<h2>AVB Diagnostics (/run/asd20d-avb-diag.txt)</h2>' +
        '<pre id="avb">' + escapeHtml(avbDiag) + '</pre>' +
        '<h2>RAM / AVB Read-only Test</h2>' +
        '<pre id="ramtest">' + escapeHtml(ramAvbTestLog || '(run AUDIO PROBE in ASD-20D to create this log)') + '</pre>' +
        '<textarea id="allbuf" style="position:fixed;left:-9999px;top:-9999px;">' + escapeHtml(combined) + '</textarea>' +
        '<script>function copyAll(){var t=document.getElementById("allbuf");t.select();try{document.execCommand("copy");alert("Copied to clipboard!");}catch(e){alert("Tap Download Full Bundle instead");}}</script>' +
        '</body></html>';
}

function readDefaultSmartxStatus(fsMod, pathHelper) {
    try {
        var p = pathHelper('/run/asd20d-smartx/status.json');
        if (fsMod.existsSync(p)) return String(fsMod.readFileSync(p, 'utf8') || '').trim();
    } catch (e) {}
    return '';
}

function WifiLogServer(opts) {
    var o = opts || {};
    var self = this;
    this.port = typeof o.port === 'number' ? o.port : DEFAULT_PORT;
    this.bindHost = o.host || '0.0.0.0';
    this.actualPort = this.port;
    this.getBundle = o.getBundle || function () { return Promise.resolve(''); };
    this.getEngineLog = o.getEngineLog || function () { return ''; };
    this.getAvbDiag = o.getAvbDiag || function () { return ''; };
    this.getRamAvbTestLog = o.getRamAvbTestLog || function () { return ''; };
    this.getProbeJson = o.getProbeJson || function () { return '{}'; };
    this.pathHelper = typeof o.pathHelper === 'function' ? o.pathHelper : function (p) { return p; };
    this.fsMod = o.fsMod || fs;
    this.getSmartxStatus = typeof o.getSmartxStatus === 'function'
        ? o.getSmartxStatus
        : function () { return readDefaultSmartxStatus(self.fsMod, self.pathHelper); };
    this.resolveAddresses = o.resolveAddresses || ownAddresses;
    this.log = o.log || { info: function () {}, warn: function () {} };
    this.server = null;
    this.listening = false;
    this.error = '';
    this.lastAddr = FALLBACK_HOST;
    this._activeDump = '';
}

WifiLogServer.prototype.primaryHost = function () {
    var info = this.resolveAddresses();
    this.lastAddr = info.primary || FALLBACK_HOST;
    return this.lastAddr;
};

WifiLogServer.prototype.url = function () {
    return 'http://' + this.primaryHost() + ':' + this.actualPort;
};

WifiLogServer.prototype._handleRequest = function (req, res) {
    var remote = req && req.socket ? req.socket.remoteAddress : '';
    if (!privateAddress(remote)) {
        return sendText(res, 403, 'Local network only\n');
    }
    if (req.method !== 'GET') {
        return sendText(res, 405, 'Method not allowed\n', 'text/plain; charset=utf-8', { 'Allow': 'GET' });
    }
    var parsed = url.parse(req.url || '/', true);
    var pathname = parsed.pathname || '/';
    var self = this;

    if (pathname === '/favicon.ico') {
        res.writeHead(204, SEC_HEADERS);
        return res.end();
    }
    if (pathname === '/') {
        var addrInfo = this.resolveAddresses();
        var bins = collectConfigFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
        var runtimeBins = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
        var html = buildHtml({
            addrs: addrInfo.all,
            engineLog: this.getEngineLog(),
            avbDiag: this.getAvbDiag(),
            ramAvbTestLog: this.getRamAvbTestLog(),
            smartxStatus: this.getSmartxStatus(),
            bins: bins,
            runtimeBins: runtimeBins
        });
        return sendText(res, 200, html, 'text/html; charset=utf-8');
    }
    if (pathname === '/smartx-status.json') {
        var sxTxt = String(this.getSmartxStatus() || '').trim();
        return sendText(res, 200, sxTxt || '{"armed":false,"reason":"not_initialized"}', 'application/json; charset=utf-8');
    }
    if (pathname === '/engine.log') {
        return sendText(res, 200, String(this.getEngineLog() || ''), 'text/plain; charset=utf-8');
    }
    if (pathname === '/avb.txt') {
        return sendText(res, 200, String(this.getAvbDiag() || ''), 'text/plain; charset=utf-8');
    }
    if (pathname === '/ram-avb-test.log') {
        var ramTestText = String(this.getRamAvbTestLog() || '');
        if (!ramTestText) return sendText(res, 404, 'RAM / AVB test has not been run yet\\n');
        return sendText(res, 200, ramTestText, 'text/plain; charset=utf-8', {
            'Content-Disposition': 'attachment; filename="ram-avb-test.log"'
        });
    }
    if (pathname === '/probe.json') {
        return sendText(res, 200, String(this.getProbeJson() || '{}'), 'application/json; charset=utf-8');
    }
    if (pathname === '/bins.json') {
        var inv = collectConfigFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
        var pubFiles = [];
        for (var i = 0; i < inv.files.length; i++) {
            var it = inv.files[i];
            pubFiles.push({ id: it.id, tag: it.tag, name: it.name, origPath: it.origPath, size: it.size });
        }
        return sendText(res, 200, JSON.stringify({
            count: pubFiles.length,
            totalBytes: inv.totalBytes,
            files: pubFiles,
            skipped: inv.skipped
        }, null, 2), 'application/json; charset=utf-8');
    }
    if (pathname === '/system-binaries.json') {
        var runtimeInv = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
        var runtimePubFiles = [];
        for (var ri = 0; ri < runtimeInv.files.length; ri++) {
            var runtimeItem = runtimeInv.files[ri];
            runtimePubFiles.push({ id: runtimeItem.id, origPath: runtimeItem.origPath, archivePath: runtimeItem.archivePath, size: runtimeItem.size });
        }
        return sendText(res, 200, JSON.stringify({
            expected: SYSTEM_BINARIES.length,
            count: runtimePubFiles.length,
            totalBytes: runtimeInv.totalBytes,
            maxTotalBytes: MAX_SYSTEM_TOTAL_BYTES,
            files: runtimePubFiles,
            symlinks: Array.isArray(runtimeInv.symlinks) ? runtimeInv.symlinks : [],
            skipped: runtimeInv.skipped
        }, null, 2), 'application/json; charset=utf-8');
    }
    if (pathname === '/system-binaries.tar.gz') {
        try {
            var runtimeCol = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
            return streamTarGzToResponse(runtimeCol, this.fsMod, req, res, {
                title: 'ASD-20D AVB Runtime + RAM Gateway Files Archive',
                filename: 'asd20d-avb-runtime-binaries.tar.gz',
                maxTotalBytes: MAX_SYSTEM_TOTAL_BYTES
            });
        } catch (runtimeError) {
            return sendText(res, 500, 'Error building AVB runtime archive: ' + String(runtimeError && runtimeError.message ? runtimeError.message : runtimeError) + '\n');
        }
    }
    if (pathname === '/smartx-plugins.tar.gz') {
        try {
            var fullCol = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
            var pluginCol = filterSmartxPluginsCollection(fullCol);
            return streamTarGzToResponse(pluginCol, this.fsMod, req, res, {
                title: 'ASD-20D SmartX Plugins & Configs Archive',
                filename: 'asd20d-smartx-plugins.tar.gz',
                maxTotalBytes: MAX_SYSTEM_TOTAL_BYTES
            });
        } catch (pluginError) {
            return sendText(res, 500, 'Error building SmartX plugins archive: ' + String(pluginError && pluginError.message ? pluginError.message : pluginError) + '\n');
        }
    }
    if (pathname === '/dump-fs-index.txt') {
        if (this._activeDump) {
            return sendText(res, 429, 'Another MGU dump is already streaming (' + this._activeDump + '); wait for it to finish.\n');
        }
        this._activeDump = pathname;
        try {
            return streamFsIndexToResponse(this.fsMod, this.pathHelper, req, res, function () {
                if (self._activeDump === pathname) self._activeDump = '';
            });
        } catch (idxErr) {
            if (this._activeDump === pathname) this._activeDump = '';
            return sendText(res, 500, 'Error streaming filesystem index: ' + String(idxErr && idxErr.message ? idxErr.message : idxErr) + '\n');
        }
    }
    for (var sdi = 0; sdi < SYSROOT_DUMPS.length; sdi++) {
        var dumpSpec = SYSROOT_DUMPS[sdi];
        if (pathname === dumpSpec.route) {
            if (this._activeDump) {
                return sendText(res, 429, 'Another MGU dump is already streaming (' + this._activeDump + '); wait for it to finish.\n');
            }
            this._activeDump = pathname;
            try {
                return streamDirectoryDumpToResponse(dumpSpec, this.fsMod, this.pathHelper, req, res, function () {
                    if (self._activeDump === pathname) self._activeDump = '';
                });
            } catch (dumpErr) {
                if (this._activeDump === pathname) this._activeDump = '';
                return sendText(res, 500, 'Error streaming sysroot dump: ' + String(dumpErr && dumpErr.message ? dumpErr.message : dumpErr) + '\n');
            }
        }
    }
    if (pathname === '/bins.tar.gz') {
        try {
            var col = collectConfigFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
            return streamTarGzToResponse(col, this.fsMod, req, res, {
                title: 'ASD-20D AudioManager & Config Archive',
                filename: 'asd20d-am-bins.tar.gz',
                maxTotalBytes: MAX_TOTAL_BYTES
            });
        } catch (e) {
            return sendText(res, 500, 'Error building archive: ' + String(e && e.message ? e.message : e) + '\n');
        }
    }
    if (pathname.indexOf('/bin/') === 0) {
        var rawRel = pathname.slice(5);
        var parts = rawRel.split('/');
        if (parts.length !== 2) return sendText(res, 404, 'Not found\n');
        var tag;
        var fname;
        try {
            tag = decodeURIComponent(parts[0]);
            fname = decodeURIComponent(parts[1]);
        } catch (de) {
            return sendText(res, 404, 'Not found\n');
        }
        if (!SAFE_NAME_RE.test(tag) || !SAFE_NAME_RE.test(fname) ||
            tag.indexOf('..') !== -1 || fname.indexOf('..') !== -1) {
            return sendText(res, 404, 'Not found\n');
        }
        var targetId = tag + '/' + fname;
        var scan = collectConfigFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
        var match = null;
        for (var j = 0; j < scan.files.length; j++) {
            if (scan.files[j].id === targetId) { match = scan.files[j]; break; }
        }
        if (!match) return sendText(res, 404, 'Not found\n');
        try {
            var raw = this.fsMod.readFileSync(match.fullPath);
            return sendBytes(res, 200, raw, 'application/octet-stream', {
                'Content-Disposition': 'attachment; filename="' + match.name + '"'
            });
        } catch (re) {
            return sendText(res, 500, 'Error reading file\n');
        }
    }
    if (pathname === '/bundle.txt') {
        var fresh = parsed.query && (parsed.query.fresh === '1' || parsed.query.fresh === 'true');
        Promise.resolve().then(function () {
            return self.getBundle(fresh);
        }).then(function (txt) {
            sendText(res, 200, String(txt || ''), 'text/plain; charset=utf-8', {
                'Content-Disposition': 'attachment; filename="asd20d-diag.txt"'
            });
        }, function (err) {
            sendText(res, 500, 'Error building diagnostic bundle: ' + String(err && err.message ? err.message : err) + '\n');
        });
        return;
    }
    return sendText(res, 404, 'Not found\n');
};

WifiLogServer.prototype.start = function () {
    var self = this;
    if (this.server) return Promise.resolve(this.actualPort);
    this.error = '';
    return new Promise(function (resolve) {
        var srv = http.createServer(function (req, res) {
            self._handleRequest(req, res);
        });
        var settled = false;
        srv.on('error', function (err) {
            self.listening = false;
            self.error = err && err.message ? err.message : String(err);
            if (self.log && self.log.warn) self.log.warn('wifi_log: ' + self.error);
            if (self.server === srv) self.server = null;
            try { srv.close(); } catch (e) {}
            if (!settled) { settled = true; resolve(0); }
        });
        srv.on('listening', function () {
            var a = srv.address();
            if (a && typeof a.port === 'number') self.actualPort = a.port;
            self.listening = true;
            self.error = '';
            if (!settled) { settled = true; resolve(self.actualPort); }
        });
        self.server = srv;
        try {
            srv.listen(self.port, self.bindHost);
        } catch (e) {
            self.listening = false;
            self.error = e && e.message ? e.message : String(e);
            self.server = null;
            if (!settled) { settled = true; resolve(0); }
        }
    });
};

WifiLogServer.prototype.stop = function () {
    var self = this;
    var srv = this.server;
    this.server = null;
    this.listening = false;
    if (!srv) return Promise.resolve();
    return new Promise(function (resolve) {
        try {
            srv.close(function () { resolve(); });
        } catch (e) {
            resolve();
        }
    });
};

module.exports = {
    WifiLogServer: WifiLogServer,
    collectConfigFiles: collectConfigFiles,
    collectSystemBinaryFiles: collectSystemBinaryFiles,
    filterSmartxPluginsCollection: filterSmartxPluginsCollection,
    SYSROOT_DUMPS: SYSROOT_DUMPS,
    buildTarGz: buildTarGz,
    streamTarGzToResponse: streamTarGzToResponse,
    streamDirectoryDumpToResponse: streamDirectoryDumpToResponse,
    streamFsIndexToResponse: streamFsIndexToResponse,
    makeTarHeaderBuffers: makeTarHeaderBuffers,
    ownAddresses: ownAddresses,
    privateAddress: privateAddress,
    DEFAULT_PORT: DEFAULT_PORT
};
