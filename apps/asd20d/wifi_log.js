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

var DEFAULT_PORT = 18895;
var FALLBACK_HOST = '172.16.222.97';

var MAX_FILE_BYTES = 4 * 1024 * 1024;
var MAX_TOTAL_BYTES = 16 * 1024 * 1024;
var MAX_SYSTEM_FILE_BYTES = 8 * 1024 * 1024;
var MAX_SYSTEM_TOTAL_BYTES = 32 * 1024 * 1024;
var MAX_FILES = 64;
var SAFE_NAME_RE = /^[A-Za-z0-9_.-]{1,120}$/;

var ALLOW_DIRS = [
    { tag: 'audiomanager', dir: '/usr/share/audiomanager', exts: ['.bin', '.xml', '.cfg', '.json'] },
    { tag: 'mediaconfig',  dir: '/etc/mediaconfig',         exts: ['.xml', '.cfg'] },
    { tag: 'alsa',         dir: '/usr/share/alsa/alsa.conf.d', exts: ['.conf'] }
];

// Exact read-only allowlist for AVB / AudioManager runtime inspection.
// Tar entries keep the original relative /usr tree layout.
var SYSTEM_BINARIES = [
    { path: '/usr/bin/AudioManager', archivePath: 'usr/bin/AudioManager' },
    { path: '/usr/bin/AVBSourceSinkController', archivePath: 'usr/bin/AVBSourceSinkController' },
    { path: '/usr/bin/avb_streamhandler_app_someip', archivePath: 'usr/bin/avb_streamhandler_app_someip' },
    { path: '/usr/bin/jackd', archivePath: 'usr/bin/jackd' },
    { path: '/usr/lib/audiomanager/control/libPluginControlInterfaceBMW.so', archivePath: 'usr/lib/audiomanager/control/libPluginControlInterfaceBMW.so' },
    { path: '/usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu_harman.so', archivePath: 'usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu_harman.so' },
    { path: '/usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so', archivePath: 'usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so' },
    { path: '/usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so', archivePath: 'usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so' },
    { path: '/usr/share/audiomanager/DOMAIN_RAM.bin', archivePath: 'usr/share/audiomanager/DOMAIN_RAM.bin' },
    { path: '/usr/share/audiomanager/DOMAIN_AVB.bin', archivePath: 'usr/share/audiomanager/DOMAIN_AVB.bin' },
    { path: '/usr/share/audiomanager/AVBConfig.bin', archivePath: 'usr/share/audiomanager/AVBConfig.bin' }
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
    var added = {};
    var unitNames = [];

    function addFile(origPath, archivePath, fullPath, st, reasonPrefix) {
        if (added[archivePath]) return true;
        var size = st && typeof st.size === 'number' ? st.size : 0;
        if (files.length >= MAX_FILES) {
            skipped.push({ id: 'system/' + archivePath, origPath: origPath, size: size, reason: 'max_files' });
            return false;
        }
        if (size > MAX_SYSTEM_FILE_BYTES) {
            skipped.push({ id: 'system/' + archivePath, origPath: origPath, size: size, reason: 'too_large' });
            return false;
        }
        if (totalBytes + size > MAX_SYSTEM_TOTAL_BYTES) {
            skipped.push({ id: 'system/' + archivePath, origPath: origPath, size: size, reason: 'max_total_bytes' });
            return false;
        }
        files.push({
            id: 'system/' + archivePath,
            tag: 'system',
            name: path.basename(archivePath),
            origPath: origPath,
            archivePath: archivePath,
            fullPath: fullPath,
            size: size,
            mtimeSec: st && st.mtime ? Math.floor(st.mtime.getTime() / 1000) : 0
        });
        added[archivePath] = true;
        totalBytes += size;
        return true;
    }

    function addGenerated(archivePath, value) {
        var data = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', 'utf8');
        if (added[archivePath]) return;
        if (files.length >= MAX_FILES || data.length > MAX_SYSTEM_FILE_BYTES || totalBytes + data.length > MAX_SYSTEM_TOTAL_BYTES) {
            skipped.push({ id: 'system/' + archivePath, origPath: '<generated runtime report>', size: data.length, reason: 'report_limit' });
            return;
        }
        files.push({
            id: 'system/' + archivePath,
            tag: 'system',
            name: path.basename(archivePath),
            origPath: '<generated runtime report>',
            archivePath: archivePath,
            fullPath: null,
            data: data,
            size: data.length,
            mtimeSec: Math.floor(Date.now() / 1000)
        });
        added[archivePath] = true;
        totalBytes += data.length;
    }

    function readText(absPath, maxBytes) {
        try {
            var value = fsMod.readFileSync(pHelper(absPath));
            var buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''), 'utf8');
            if (typeof maxBytes === 'number' && buf.length > maxBytes) return '';
            return buf.toString('utf8');
        } catch (e) {
            return '';
        }
    }

    function safeRelative(rootPath, candidatePath) {
        var rel = path.relative(rootPath, candidatePath);
        return rel === '' || (rel !== '..' && rel.indexOf('..' + path.sep) !== 0 && !path.isAbsolute(rel)) ? rel : null;
    }

    // Fixed executable, plugin and AudioManager config allowlist.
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
        addFile(spec.path, spec.archivePath, fullPath, st);
    }

    // Bounded discovery of CommonAPI FIDL/FDEPL and related systemd unit files.
    // Do not follow symlinks during directory traversal.
    var scanRoots = [
        { root: '/usr/share/commonapi', mode: 'fidl' },
        { root: '/usr/share/avb', mode: 'fidl' },
        { root: '/usr/share/ias', mode: 'fidl' },
        { root: '/usr/share/audiomanager', mode: 'fidl' },
        { root: '/usr/lib/commonapi', mode: 'fidl' },
        { root: '/usr/lib/avb', mode: 'fidl' },
        { root: '/usr/lib/ias', mode: 'fidl' },
        { root: '/usr/lib/systemd/system', mode: 'unit' },
        { root: '/lib/systemd/system', mode: 'unit' },
        { root: '/etc/systemd/system', mode: 'unit' }
    ];
    var discovered = {};
    var scanCount = 0;
    function scanDir(root, rel, depth, mode) {
        if (depth > 7 || scanCount >= 512) return;
        var dirPath = rel ? path.join(root, rel) : root;
        var fullDir = pHelper(dirPath);
        var names;
        try { names = fsMod.readdirSync(fullDir); } catch (e) { return; }
        names.sort();
        for (var si = 0; si < names.length && scanCount < 512; si++) {
            var name = String(names[si] || '');
            if (!name || name === '.' || name === '..' || name.indexOf('..') !== -1) continue;
            var childRel = rel ? path.join(rel, name) : name;
            var childPath = path.join(root, childRel);
            var fullChild = pHelper(childPath);
            var lst;
            try {
                if (typeof fsMod.lstatSync === 'function') lst = fsMod.lstatSync(fullChild);
                else lst = fsMod.statSync(fullChild);
            } catch (e2) { continue; }
            scanCount++;
            if (lst.isSymbolicLink && lst.isSymbolicLink()) continue;
            if (lst.isDirectory && lst.isDirectory()) {
                scanDir(root, childRel, depth + 1, mode);
                continue;
            }
            if (!lst.isFile || !lst.isFile()) continue;
            var lower = name.toLowerCase();
            var match = mode === 'fidl'
                ? (/\.(fidl|fdepl)$/.test(lower))
                : (/^(jack|avb|audiomanager|audio|ias|dlt)[^/]*\.service$/.test(lower));
            if (!match || discovered[childPath]) continue;
            discovered[childPath] = true;
            if (mode === 'unit') unitNames.push(name);
            addFile(childPath, childPath.replace(/^\/+/, ''), fullChild, lst);
        }
    }
    for (var sr = 0; sr < scanRoots.length; sr++) {
        scanDir(scanRoots[sr].root, '', 0, scanRoots[sr].mode);
    }

    // Resolve versioned CommonAPI/AVB control libraries. The manifest records
    // symlink targets separately; only targets inside /usr/lib or /lib are archived.
    var libraryLinks = [];
    var libraryPattern = /^libcom\.intel\.ias\.media_transport\.avb_control\.(proxy|stub)\.someip\.so(?:\..*)?$/i;
    var libraryRoots = [
        { root: '/usr/lib', archive: 'usr/lib' },
        { root: '/lib', archive: 'lib' }
    ];
    for (var lr = 0; lr < libraryRoots.length; lr++) {
        var libRoot = libraryRoots[lr];
        var libDir = pHelper(libRoot.root);
        var libNames;
        try { libNames = fsMod.readdirSync(libDir); } catch (e3) { libNames = []; }
        libNames.sort();
        for (var li = 0; li < libNames.length; li++) {
            var libName = String(libNames[li] || '');
            if (!libraryPattern.test(libName)) continue;
            var libPath = path.join(libRoot.root, libName);
            var fullLibPath = pHelper(libPath);
            var libStat;
            try {
                libStat = typeof fsMod.lstatSync === 'function' ? fsMod.lstatSync(fullLibPath) : fsMod.statSync(fullLibPath);
            } catch (e4) {
                libraryLinks.push({ path: libPath, status: 'stat_failed' });
                continue;
            }
            if (libStat.isSymbolicLink && libStat.isSymbolicLink()) {
                var linkTarget = '';
                var resolved = '';
                try {
                    linkTarget = fsMod.readlinkSync(fullLibPath);
                    resolved = fsMod.realpathSync(fullLibPath);
                } catch (e5) {}
                var resolvedArchive = null;
                for (var rr = 0; rr < libraryRoots.length; rr++) {
                    var rootFull = pHelper(libraryRoots[rr].root);
                    var relTarget = resolved ? safeRelative(rootFull, resolved) : null;
                    if (relTarget !== null) {
                        resolvedArchive = libraryRoots[rr].archive + (relTarget ? '/' + relTarget.split(path.sep).join('/') : '');
                        break;
                    }
                }
                if (resolvedArchive && resolved) {
                    var targetStat;
                    try { targetStat = fsMod.statSync(resolved); } catch (e6) { targetStat = null; }
                    if (targetStat && targetStat.isFile && targetStat.isFile()) {
                        addFile(resolved, resolvedArchive, resolved, targetStat);
                        libraryLinks.push({ path: libPath, target: linkTarget, resolvedPath: resolved, archivePath: resolvedArchive, status: 'resolved' });
                    } else {
                        libraryLinks.push({ path: libPath, target: linkTarget, resolvedPath: resolved, status: 'target_not_regular_file' });
                    }
                } else {
                    libraryLinks.push({ path: libPath, target: linkTarget, status: resolved ? 'target_outside_library_roots' : 'unresolved' });
                }
            } else if (libStat.isFile && libStat.isFile()) {
                addFile(libPath, libPath.replace(/^\/+/, ''), fullLibPath, libStat);
                libraryLinks.push({ path: libPath, status: 'regular_file' });
            }
        }
    }

    // Snapshot only known audio/AVB processes. No environ, open file contents,
    // sockets or unrelated process metadata are collected.
    var processRows = [];
    var procNames = [];
    try { procNames = fsMod.readdirSync(pHelper('/proc')); } catch (e7) {}
    for (var pi = 0; pi < procNames.length; pi++) {
        var pid = String(procNames[pi] || '');
        if (!/^[0-9]+$/.test(pid)) continue;
        var procBase = '/proc/' + pid;
        var comm = readText(procBase + '/comm', 256).trim();
        var cmdlineRaw = readText(procBase + '/cmdline', 8192);
        var argvRaw = cmdlineRaw ? cmdlineRaw.split('\u0000').filter(function (x) { return x.length > 0; }) : [];
        var exePath = '';
        try { exePath = fsMod.readlinkSync(pHelper(procBase + '/exe')); } catch (e8) {}
        var identity = (comm + ' ' + argvRaw.join(' ') + ' ' + exePath).toLowerCase();
        if (!/(audiomanager|avbsourcesinkcontroller|avb_streamhandler_app_someip|avb_streamhandl|alsaroutingadapters|alsaroutingadap|jackd|dlt-daemon)/i.test(identity)) continue;

        var argv = [];
        var redactNext = false;
        for (var ai = 0; ai < argvRaw.length; ai++) {
            var arg = argvRaw[ai];
            if (redactNext) {
                argv.push('<redacted>');
                redactNext = false;
                continue;
            }
            if (/(password|passwd|token|secret|credential|passphrase|private[-_]?key)/i.test(arg)) {
                if (arg.indexOf('=') >= 0) argv.push(arg.split('=')[0] + '=<redacted>');
                else {
                    argv.push(arg);
                    redactNext = true;
                }
            } else {
                argv.push(arg);
            }
        }

        var statusText = readText(procBase + '/status', 32768);
        var status = {};
        var allowedStatus = /^(Name|State|Pid|PPid|Uid|Gid|Threads|Cpus_allowed_list):/;
        var statusLines = statusText.split(/\r?\n/);
        for (var stl = 0; stl < statusLines.length; stl++) {
            var statusLine = statusLines[stl];
            if (allowedStatus.test(statusLine)) {
                var statusSep = statusLine.indexOf(':');
                status[statusLine.slice(0, statusSep)] = statusLine.slice(statusSep + 1).trim();
            }
        }

        var mapText = readText(procBase + '/maps', 1024 * 1024);
        var mapLines = mapText.split(/\r?\n/);
        var relevantMaps = [];
        for (var mi = 0; mi < mapLines.length && relevantMaps.length < 100; mi++) {
            if (/\/(?:usr\/)?lib\/.*(avb|ias|jack|commonapi|audiomanager|alsa|smartx)/i.test(mapLines[mi])) {
                relevantMaps.push(mapLines[mi]);
            }
        }
        processRows.push({
            pid: pid,
            comm: comm,
            exe: exePath,
            argv: argv,
            status: status,
            relevantMapCount: relevantMaps.length,
            loadedLibraries: relevantMaps
        });
    }

    // Search a narrow set of configuration roots for the four JACK settings
    // observed in avb_streamhandler_app_someip. Only matching lines are exported.
    var jackRoots = [
        '/etc/ias', '/etc/avb', '/etc/commonapi', '/etc/audiomanager', '/etc/alsa',
        '/usr/share/ias', '/usr/share/avb', '/usr/share/commonapi', '/usr/share/audiomanager'
    ];
    var jackConfig = [];
    var configScanCount = 0;
    function scanJackConfig(root, rel, depth) {
        if (depth > 5 || configScanCount >= 256) return;
        var dir = rel ? path.join(root, rel) : root;
        var names;
        try { names = fsMod.readdirSync(pHelper(dir)); } catch (e9) { return; }
        names.sort();
        for (var ci = 0; ci < names.length && configScanCount < 256; ci++) {
            var cfgName = String(names[ci] || '');
            if (!cfgName || cfgName === '.' || cfgName === '..' || cfgName.indexOf('..') !== -1) continue;
            var cfgRel = rel ? path.join(rel, cfgName) : cfgName;
            var cfgPath = path.join(root, cfgRel);
            var cfgFull = pHelper(cfgPath);
            var cfgStat;
            try { cfgStat = typeof fsMod.lstatSync === 'function' ? fsMod.lstatSync(cfgFull) : fsMod.statSync(cfgFull); }
            catch (e10) { continue; }
            configScanCount++;
            if (cfgStat.isSymbolicLink && cfgStat.isSymbolicLink()) continue;
            if (cfgStat.isDirectory && cfgStat.isDirectory()) {
                scanJackConfig(root, cfgRel, depth + 1);
                continue;
            }
            if (!cfgStat.isFile || !cfgStat.isFile() || cfgStat.size > 256 * 1024) continue;
            if (!/\.(conf|cfg|ini|json|xml|properties|txt)$/i.test(cfgName)) continue;
            var cfgText = readText(cfgPath, 256 * 1024);
            if (!cfgText) continue;
            var cfgLines = cfgText.split(/\r?\n/);
            var matches = [];
            for (var cl = 0; cl < cfgLines.length; cl++) {
                if (/local\.jack\.(clientname|samplerate|ringbuffer|framelength)\s*[:=]/i.test(cfgLines[cl])) {
                    matches.push(cfgLines[cl].trim().slice(0, 300));
                    if (matches.length >= 16) break;
                }
            }
            if (matches.length) jackConfig.push({ path: cfgPath, entries: matches });
        }
    }
    for (var jc = 0; jc < jackRoots.length; jc++) scanJackConfig(jackRoots[jc], '', 0);

    // Read current unit state without starting/stopping services. Prioritise
    // JACK/AVB units and cap systemctl calls so archive generation stays bounded.
    var unitSeen = {};
    unitNames = unitNames.filter(function (name) {
        if (unitSeen[name]) return false;
        unitSeen[name] = true;
        return true;
    });
    unitNames.sort(function (a, b) {
        function priority(name) {
            if (/^jack/i.test(name)) return 0;
            if (/^avb/i.test(name)) return 1;
            if (/^audiomanager/i.test(name)) return 2;
            if (/^ias/i.test(name)) return 3;
            if (/^dlt/i.test(name)) return 4;
            return 5;
        }
        var pa = priority(a), pb = priority(b);
        if (pa !== pb) return pa - pb;
        return a < b ? -1 : (a > b ? 1 : 0);
    });
    var systemdUnits = [];
    var execFile = o.execFileSync;
    if (typeof execFile !== 'function') {
        try { execFile = require('child_process').execFileSync; } catch (e11) { execFile = null; }
    }
    var allowedProperties = ['Id', 'LoadState', 'ActiveState', 'SubState', 'MainPID', 'ExecMainStatus', 'FragmentPath', 'DropInPaths'];
    for (var ui = 0; ui < unitNames.length; ui++) {
        var unitName = unitNames[ui];
        var unitRow = { unit: unitName, properties: {} };
        if (ui >= 8) {
            unitRow.error = 'query_limit';
            systemdUnits.push(unitRow);
            continue;
        }
        if (typeof execFile !== 'function') {
            unitRow.error = 'execFileSync_unavailable';
            systemdUnits.push(unitRow);
            continue;
        }
        try {
            var show = execFile('systemctl', [
                'show', '--no-pager',
                '--property=Id,LoadState,ActiveState,SubState,MainPID,ExecMainStatus,FragmentPath,DropInPaths',
                unitName
            ], { encoding: 'utf8', timeout: 500, maxBuffer: 32768, stdio: ['ignore', 'pipe', 'ignore'] });
            var showLines = String(show || '').split(/\r?\n/);
            for (var sl = 0; sl < showLines.length; sl++) {
                var eq = showLines[sl].indexOf('=');
                if (eq <= 0) continue;
                var prop = showLines[sl].slice(0, eq);
                if (allowedProperties.indexOf(prop) !== -1) unitRow.properties[prop] = showLines[sl].slice(eq + 1).slice(0, 512);
            }
        } catch (e12) {
            unitRow.error = e12 && e12.code ? String(e12.code) : 'systemctl_failed';
        }
        systemdUnits.push(unitRow);
    }

    // DLT data is taken only from dedicated DLT directories, with strict file,
    // depth, per-file and total archive limits.
    var dltRoots = ['/var/log/dlt', '/run/dlt', '/var/lib/dlt', '/tmp/dlt'];
    var dltFiles = [];
    var dltScanned = 0;
    function scanDlt(root, rel, depth) {
        if (depth > 4 || dltScanned >= 256 || dltFiles.length >= 8) return;
        var dir = rel ? path.join(root, rel) : root;
        var names;
        try { names = fsMod.readdirSync(pHelper(dir)); } catch (e13) { return; }
        names.sort();
        for (var di = 0; di < names.length && dltScanned < 256 && dltFiles.length < 8; di++) {
            var dltName = String(names[di] || '');
            if (!dltName || dltName === '.' || dltName === '..' || dltName.indexOf('..') !== -1) continue;
            var dltRel = rel ? path.join(rel, dltName) : dltName;
            var dltPath = path.join(root, dltRel);
            var dltFull = pHelper(dltPath);
            var dltStat;
            try { dltStat = typeof fsMod.lstatSync === 'function' ? fsMod.lstatSync(dltFull) : fsMod.statSync(dltFull); }
            catch (e14) { continue; }
            dltScanned++;
            if (dltStat.isSymbolicLink && dltStat.isSymbolicLink()) continue;
            if (dltStat.isDirectory && dltStat.isDirectory()) {
                scanDlt(root, dltRel, depth + 1);
                continue;
            }
            if (!dltStat.isFile || !dltStat.isFile() || !/(avb|ias|jack|audio|smartx|audiomanager|mgu)/i.test(dltName) || !/\.(dlt|dltlog|log|txt)$/i.test(dltName)) continue;
            if (dltStat.size > 2 * 1024 * 1024) {
                skipped.push({ id: 'system/' + dltPath.replace(/^\/+/, ''), origPath: dltPath, size: dltStat.size, reason: 'dlt_file_too_large' });
                continue;
            }
            if (addFile(dltPath, dltPath.replace(/^\/+/, ''), dltFull, dltStat)) {
                dltFiles.push({ path: dltPath, archivePath: dltPath.replace(/^\/+/, ''), size: dltStat.size });
            }
        }
    }
    for (var dr = 0; dr < dltRoots.length; dr++) scanDlt(dltRoots[dr], '', 0);

    var diagnostics = {
        processCount: processRows.length,
        processes: processRows,
        systemdUnits: systemdUnits,
        jackConfigMatches: jackConfig,
        dltFiles: dltFiles,
        libraryLinks: libraryLinks,
        notes: [
            'Process capture is restricted to known audio/AVB daemons; environ is not collected.',
            'Loaded library paths are read from /proc/<pid>/maps; no ldd command or target binary is executed.',
            'JACK config export contains only local.jack.clientname, samplerate, ringbuffer and framelength lines.',
            'DLT collection is limited to dedicated DLT directories and eight files.'
        ]
    };

    addGenerated('runtime/processes.json', { capturedAt: new Date().toISOString(), processes: processRows });
    addGenerated('runtime/systemd-units.json', { capturedAt: new Date().toISOString(), units: systemdUnits });
    addGenerated('runtime/jack-config.json', { capturedAt: new Date().toISOString(), matches: jackConfig });
    addGenerated('runtime/library-links.json', { capturedAt: new Date().toISOString(), links: libraryLinks });
    addGenerated('runtime/dlt-index.json', { capturedAt: new Date().toISOString(), files: dltFiles });

    files.sort(function (a, b) {
        if (a.archivePath !== b.archivePath) return a.archivePath < b.archivePath ? -1 : 1;
        return 0;
    });
    return { files: files, skipped: skipped, totalBytes: totalBytes, diagnostics: diagnostics };
}
function writeOctal(buf, off, len, val) {
    var s = Math.max(0, Math.floor(Number(val) || 0)).toString(8);
    var width = len - 1;
    while (s.length < width) s = '0' + s;
    if (s.length > width) s = s.slice(s.length - width);
    buf.write(s, off, width, 'ascii');
    buf[off + width] = 0;
}

function makeTarHeader(entryName, size, mtimeSec) {
    var hdr = Buffer.alloc(512, 0);
    var nameBuf = Buffer.from(String(entryName || ''), 'ascii');
    if (nameBuf.length <= 100) {
        nameBuf.copy(hdr, 0);
    } else {
        var slash = String(entryName || '').lastIndexOf('/');
        var prefix = slash > 0 ? String(entryName).slice(0, slash) : '';
        var base = slash > 0 ? String(entryName).slice(slash + 1) : String(entryName);
        Buffer.from(base, 'ascii').copy(hdr, 0, 0, Math.min(100, base.length));
        Buffer.from(prefix, 'ascii').copy(hdr, 345, 0, Math.min(155, prefix.length));
    }
    writeOctal(hdr, 100, 8, 420);        /* 0644 */
    writeOctal(hdr, 108, 8, 0);          /* uid */
    writeOctal(hdr, 116, 8, 0);          /* gid */
    writeOctal(hdr, 124, 12, size);      /* size */
    writeOctal(hdr, 136, 12, mtimeSec);  /* mtime */
    hdr.fill(0x20, 148, 156);            /* checksum field as spaces */
    hdr[156] = 0x30;                     /* typeflag '0' regular file */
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
            data = f.data !== undefined ? (Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data)) : mod.readFileSync(f.fullPath);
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
        archivedLines.push(f.id + '\t' + f.origPath + '\t' + data.length + ' B');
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
    return zlib.gzipSync(Buffer.concat(chunks));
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
    var runtimeDiag = runtimeBins.diagnostics || {};
    runtimeHtml += '<div class="item"><span class="iname">Runtime snapshot: processes / systemd / JACK keys / DLT files / resolved library links</span>' +
        '<span class="isize">' + escapeHtml((runtimeDiag.processCount || 0) + ' / ' + ((runtimeDiag.systemdUnits || []).length) + ' / ' + ((runtimeDiag.jackConfigMatches || []).length) + ' / ' + ((runtimeDiag.dltFiles || []).length) + ' / ' + ((runtimeDiag.libraryLinks || []).length)) + '</span></div>';
    var combined = '=== ENGINE LOG ===\n' + engineLog + '\n\n=== AVB DIAG ===\n' + avbDiag + '\n\n=== RAM / AVB TEST ===\n' + ramAvbTestLog;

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
        '<button class="btn copy" type="button" onclick="copyAll()">Copy All</button>' +
        '<a class="btn" href="/engine.log">Engine Log</a>' +
        '<a class="btn" href="/avb.txt">AVB Diag</a>' +
        '<a class="btn" href="/probe.json">Probe JSON</a>' +
        '<a class="btn" href="/ram-avb-test.log">Download RAM/AVB Test Log (' + (ramAvbTestLog ? 'ready' : 'not run') + ')</a>' +
        '<a class="btn" href="/bins.json">Bins JSON</a>' +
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

function WifiLogServer(opts) {
    var o = opts || {};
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
    this.execFileSync = o.execFileSync || null;
    this.resolveAddresses = o.resolveAddresses || ownAddresses;
    this.log = o.log || { info: function () {}, warn: function () {} };
    this.server = null;
    this.listening = false;
    this.error = '';
    this.lastAddr = FALLBACK_HOST;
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
        var runtimeBins = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper, execFileSync: this.execFileSync });
        var html = buildHtml({
            addrs: addrInfo.all,
            engineLog: this.getEngineLog(),
            avbDiag: this.getAvbDiag(),
            ramAvbTestLog: this.getRamAvbTestLog(),
            bins: bins,
            runtimeBins: runtimeBins
        });
        return sendText(res, 200, html, 'text/html; charset=utf-8');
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
        var runtimeInv = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper, execFileSync: this.execFileSync });
        var runtimePubFiles = [];
        for (var ri = 0; ri < runtimeInv.files.length; ri++) {
            var runtimeItem = runtimeInv.files[ri];
            runtimePubFiles.push({ id: runtimeItem.id, origPath: runtimeItem.origPath, archivePath: runtimeItem.archivePath, size: runtimeItem.size });
        }
        return sendText(res, 200, JSON.stringify({
            expected: SYSTEM_BINARIES.length,
            count: runtimePubFiles.length,
            totalBytes: runtimeInv.totalBytes,
            files: runtimePubFiles,
            skipped: runtimeInv.skipped,
            diagnostics: runtimeInv.diagnostics
        }, null, 2), 'application/json; charset=utf-8');
    }
    if (pathname === '/system-binaries.tar.gz') {
        try {
            var runtimeCol = collectSystemBinaryFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper, execFileSync: this.execFileSync });
            var runtimeGz = buildTarGz(runtimeCol, this.fsMod, {
                title: 'ASD-20D AVB Runtime + RAM Gateway Files Archive',
                maxTotalBytes: MAX_SYSTEM_TOTAL_BYTES
            });
            return sendBytes(res, 200, runtimeGz, 'application/gzip', {
                'Content-Disposition': 'attachment; filename="asd20d-avb-runtime-binaries.tar.gz"'
            });
        } catch (runtimeError) {
            return sendText(res, 500, 'Error building AVB runtime archive: ' + String(runtimeError && runtimeError.message ? runtimeError.message : runtimeError) + '\n');
        }
    }
    if (pathname === '/bins.tar.gz') {
        try {
            var col = collectConfigFiles({ fsMod: this.fsMod, pathHelper: this.pathHelper });
            var gz = buildTarGz(col, this.fsMod);
            return sendBytes(res, 200, gz, 'application/gzip', {
                'Content-Disposition': 'attachment; filename="asd20d-am-bins.tar.gz"'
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
    buildTarGz: buildTarGz,
    ownAddresses: ownAddresses,
    privateAddress: privateAddress,
    DEFAULT_PORT: DEFAULT_PORT
};
