'use strict';
// SPDX-License-Identifier: MIT
// Read-only RAM / AVB runtime tester for BMW HU_MGU.
// It intentionally does NOT open ALSA PCM devices or alter AudioManager routes.
// Captures endpoint metadata, lock ownership, process command lines/fds,
// AudioManager topology, ALSA aliases, and gateway-related binary strings.
// Strict Node 8 / ES2017 compatible.

var fsDefault = require('fs');
var path = require('path');

var LOG_FILE = 'ram-avb-test.log';
var ENGINE_LOG_PATH = '/run/asd20d-engine.log';
var MAX_PROC = 1200;
var MAX_ENDPOINTS = 220;
var MAX_BINARY_BYTES = 2 * 1024 * 1024;
var MAX_TEXT_BYTES = 64 * 1024;
var MAX_ENGINE_LOG_BYTES = 256 * 1024;

var PCM_LOG_EVENTS = [
    'PCM_SOURCE_CREATED',
    'PCM_ENDPOINT_OPENED',
    'PCM_FORMAT_NEGOTIATED',
    'PCM_WRITE_STARTED',
    'PCM_WRITE_OK',
    'PCM_WRITE_FAILED',
    'PCM_UNDERRUN',
    'PCM_RECOVERED',
    'PCM_CLOSED'
];

var PROCESS_RE = /^(AudioManager|AVBSourceSinkC|AVBSourceSinkController|AlsaRoutingAdap|avb_streamhandl)/i;
var ENDPOINT_RE = /RAM_GW|AVB_RAM_GW|MGU_GW_[1-6]/i;
var CONFIG_BIN_NAMES = [
    'DOMAIN_RAM.bin',
    'DOMAIN_AVB.bin',
    'AVBConfig.bin',
    'AVBSourceSinkMGU.bin',
    'DOMAIN_MGU.bin'
];
var SYSTEM_PATHS = [
    '/usr/bin/AudioManager',
    '/usr/bin/AVBSourceSinkController',
    '/usr/bin/avb_streamhandler_app_someip',
    '/usr/lib/audiomanager/control/libPluginControlInterfaceBMW.so',
    '/usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu_harman.so',
    '/usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so',
    '/usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so',
    '/usr/share/audiomanager/DOMAIN_RAM.bin',
    '/usr/share/audiomanager/DOMAIN_AVB.bin',
    '/usr/share/audiomanager/AVBConfig.bin',
    '/usr/share/audiomanager/AVBSourceSinkMGU.bin',
    '/usr/share/audiomanager/DOMAIN_MGU.bin'
];
var ALSA_CONFIG_PATHS = [
    '/usr/share/alsa/alsa.conf.d/50-smartx.conf',
    '/etc/alsa/conf.d/50-smartx.conf',
    '/etc/asound.conf',
    '/etc/alsa/alsa.conf',
    '/usr/share/alsa/alsa.conf'
];

function makePathHelper(root) {
    var r = root ? String(root) : '';
    return function (absPath) {
        if (!r) return absPath;
        return path.join(r, String(absPath).replace(/^\/+/, ''));
    };
}

function safeReaddir(fsMod, fullPath) {
    try {
        var list = fsMod.readdirSync(fullPath);
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

function safeStat(fsMod, fullPath) {
    try { return fsMod.statSync(fullPath); }
    catch (e) { return null; }
}

function safeReadBuffer(fsMod, fullPath, maxBytes) {
    var fd;
    try {
        var lim = maxBytes > 0 ? Math.floor(maxBytes) : MAX_TEXT_BYTES;
        var buf = Buffer.alloc(lim);
        fd = fsMod.openSync(fullPath, 'r');
        var total = 0;
        while (total < lim) {
            var n = fsMod.readSync(fd, buf, total, lim - total, null);
            if (!n || n <= 0) break;
            total += n;
        }
        return total === lim ? buf : buf.slice(0, total);
    } catch (e) {
        return null;
    } finally {
        if (fd !== undefined) {
            try { fsMod.closeSync(fd); } catch (closeError) {}
        }
    }
}

function safeReadText(fsMod, fullPath, maxBytes) {
    var buf = safeReadBuffer(fsMod, fullPath, maxBytes);
    return buf ? buf.toString('utf8') : '';
}

function fileRecord(fsMod, pjoin, logicalPath) {
    var fullPath = pjoin(logicalPath);
    var st = safeStat(fsMod, fullPath);
    if (!st) return { path: logicalPath, exists: false };
    return {
        path: logicalPath,
        exists: true,
        regularFile: !!(st.isFile && st.isFile()),
        size: typeof st.size === 'number' ? st.size : null,
        inode: typeof st.ino === 'number' ? st.ino : null,
        device: typeof st.dev === 'number' ? st.dev : null,
        uid: typeof st.uid === 'number' ? st.uid : null,
        gid: typeof st.gid === 'number' ? st.gid : null,
        mode: typeof st.mode === 'number' ? (st.mode & 511).toString(8) : '?',
        mtime: st.mtime && st.mtime.toISOString ? st.mtime.toISOString() : ''
    };
}

function classifyEndpoint(name, sourceDir) {
    var direction = /_p(?:\.|$|_)/i.test(name) ? 'PLAYBACK' : 'UNKNOWN';
    if (/_c(?:\.|$|_)/i.test(name)) direction = 'CAPTURE';
    var isLock = /\.lock$/i.test(name);
    var isRing = /ringbuffer/i.test(name);
    var isConnection = /connection/i.test(name);
    return {
        directory: sourceDir,
        name: name,
        kind: /^avb_/i.test(name) ? 'AVB' : 'SMARTX',
        gateway: (ENDPOINT_RE.exec(name) || [])[0] || '',
        direction: direction,
        artifact: isLock ? 'LOCK' : (isRing ? 'RINGBUFFER' : (isConnection ? 'CONNECTION' : 'ENDPOINT'))
    };
}

function scanEndpointDir(fsMod, pjoin, logicalDir, results, inodeMap) {
    var fullDir = pjoin(logicalDir);
    var names = safeReaddir(fsMod, fullDir);
    for (var i = 0; i < names.length && results.length < MAX_ENDPOINTS; i++) {
        var name = String(names[i] || '');
        if (!/^(avb|smartx)_/i.test(name) || !ENDPOINT_RE.test(name)) continue;
        var logicalPath = logicalDir + '/' + name;
        var rec = classifyEndpoint(name, logicalDir);
        var st = safeStat(fsMod, path.join(fullDir, name));
        rec.exists = !!st;
        if (st) {
            rec.size = typeof st.size === 'number' ? st.size : null;
            rec.inode = typeof st.ino === 'number' ? st.ino : null;
            rec.device = typeof st.dev === 'number' ? st.dev : null;
            rec.uid = typeof st.uid === 'number' ? st.uid : null;
            rec.gid = typeof st.gid === 'number' ? st.gid : null;
            rec.mode = typeof st.mode === 'number' ? (st.mode & 511).toString(8) : '?';
            if (rec.artifact === 'LOCK' && rec.inode !== null) inodeMap[String(rec.inode)] = logicalPath;
        }
        results.push(rec);
    }
}

function scanProcesses(fsMod, pjoin) {
    var procDir = pjoin('/proc');
    var entries = safeReaddir(fsMod, procDir);
    var results = [];
    var checked = 0;
    for (var i = 0; i < entries.length && checked < MAX_PROC; i++) {
        var pid = String(entries[i] || '');
        if (!/^[0-9]{1,8}$/.test(pid)) continue;
        checked++;
        var base = '/proc/' + pid;
        var comm = safeReadText(fsMod, pjoin(base + '/comm'), 256).replace(/[\r\n]+/g, '').trim();
        if (!comm || !PROCESS_RE.test(comm)) continue;
        var cmdRaw = safeReadText(fsMod, pjoin(base + '/cmdline'), 4096);
        var cmd = cmdRaw.replace(/\0/g, ' ').replace(/[\r\n\t]+/g, ' ').trim();
        var status = safeReadText(fsMod, pjoin(base + '/status'), 8192);
        var uid = /^Uid:\s+([0-9]+)/m.exec(status);
        var gid = /^Gid:\s+([0-9]+)/m.exec(status);
        var fds = [];
        var fdDir = pjoin(base + '/fd');
        var fdNames = safeReaddir(fsMod, fdDir);
        for (var f = 0; f < fdNames.length && fds.length < 24; f++) {
            try {
                if (!fsMod.readlinkSync) break;
                var target = fsMod.readlinkSync(path.join(fdDir, fdNames[f]));
                if (/avb|smartx|asound|\/dev\/shm|\/run\/smartx/i.test(String(target))) {
                    fds.push({ fd: String(fdNames[f]), target: String(target) });
                }
            } catch (e) {}
        }
        results.push({
            pid: Number(pid),
            comm: comm,
            cmdline: cmd,
            uid: uid ? Number(uid[1]) : null,
            gid: gid ? Number(gid[1]) : null,
            relevantFds: fds
        });
    }
    results.sort(function (a, b) { return a.pid - b.pid; });
    return results;
}

function scanLocks(fsMod, pjoin, inodeMap) {
    var raw = safeReadText(fsMod, pjoin('/proc/locks'), 512 * 1024);
    var lines = raw.split(/\r?\n/).filter(Boolean);
    var out = [];
    for (var i = 0; i < lines.length && out.length < 160; i++) {
        var parts = lines[i].trim().split(/\s+/);
        var devInode = parts.length >= 6 ? String(parts[5]) : '';
        var inodeParts = devInode.split(':');
        var inode = inodeParts.length ? inodeParts[inodeParts.length - 1] : '';
        if (inodeMap[inode]) out.push({ path: inodeMap[inode], inode: inode, line: lines[i] });
    }
    return out;
}

function scanConfigBinaries(fsMod, pjoin) {
    var out = [];
    var pattern = /RAM_GW|AVB_RAM_GW|InputA_Main|InputB_Main|CAPIRoutingPlugin|MainSink|MGU_GW_[1-6]/i;
    for (var i = 0; i < CONFIG_BIN_NAMES.length; i++) {
        var name = CONFIG_BIN_NAMES[i];
        var logicalPath = '/usr/share/audiomanager/' + name;
        var fullPath = pjoin(logicalPath);
        var st = safeStat(fsMod, fullPath);
        if (!st || !(st.isFile && st.isFile())) {
            out.push({ file: name, path: logicalPath, exists: false, hits: [] });
            continue;
        }
        var bytes;
        try {
            bytes = safeReadBuffer(fsMod, fullPath, MAX_BINARY_BYTES);
            if (!bytes) throw new Error('binary read failed');
        } catch (e) {
            out.push({ file: name, path: logicalPath, exists: true, readError: String(e && e.message ? e.message : e), hits: [] });
            continue;
        }
        if (bytes.length > MAX_BINARY_BYTES) bytes = bytes.slice(0, MAX_BINARY_BYTES);
        var hits = [];
        var seen = {};
        var cur = '';
        function flush() {
            if (cur.length >= 6 && pattern.test(cur)) {
                var clean = cur.slice(0, 180);
                if (!seen[clean] && hits.length < 80) {
                    seen[clean] = true;
                    hits.push(clean);
                }
            }
            pattern.lastIndex = 0;
            cur = '';
        }
        for (var j = 0; j < bytes.length; j++) {
            var b = bytes[j];
            if (b >= 32 && b <= 126) {
                cur += String.fromCharCode(b);
                if (cur.length > 220) cur = cur.slice(cur.length - 220);
            } else {
                flush();
            }
        }
        flush();
        out.push({
            file: name,
            path: logicalPath,
            exists: true,
            size: typeof st.size === 'number' ? st.size : bytes.length,
            scannedBytes: bytes.length,
            truncated: typeof st.size === 'number' && st.size > bytes.length,
            hits: hits
        });
    }
    return out;
}

function scanAlsaAliases(fsMod, pjoin) {
    var out = [];
    var matched = false;
    for (var i = 0; i < ALSA_CONFIG_PATHS.length; i++) {
        var logicalPath = ALSA_CONFIG_PATHS[i];
        var raw = safeReadText(fsMod, pjoin(logicalPath), 32 * 1024);
        if (!raw) continue;
        var lines = raw.split(/\r?\n/);
        var hits = [];
        for (var j = 0; j < lines.length && hits.length < 50; j++) {
            var line = lines[j].trim();
            if (!line || line.charAt(0) === '#') continue;
            if (/pcm\.|type\s+smartx|include|avb|smartx/i.test(line)) {
                hits.push(line.slice(0, 220));
                if (/pcm\.avb\s*=\s*pcm\.smartx/i.test(line)) matched = true;
            }
        }
        if (hits.length) out.push({ path: logicalPath, lines: hits });
    }
    return { files: out, avbAliasesSmartx: matched };
}

function scanAlsaProc(fsMod, pjoin) {
    var cards = safeReadText(fsMod, pjoin('/proc/asound/cards'), 8192);
    var pcm = safeReadText(fsMod, pjoin('/proc/asound/pcm'), 8192);
    var activeHw = [];
    var root = pjoin('/proc/asound');
    var cardDirs = safeReaddir(fsMod, root).filter(function (n) { return /^card[0-9]{1,3}$/.test(n); }).slice(0, 16);
    for (var c = 0; c < cardDirs.length && activeHw.length < 32; c++) {
        var cardPath = path.join(root, cardDirs[c]);
        var pcmDirs = safeReaddir(fsMod, cardPath).filter(function (n) { return /^pcm[0-9]{1,3}p$/.test(n); }).slice(0, 16);
        for (var p = 0; p < pcmDirs.length && activeHw.length < 32; p++) {
            var pcmPath = path.join(cardPath, pcmDirs[p]);
            var subs = safeReaddir(fsMod, pcmPath).filter(function (n) { return /^sub[0-9]{1,3}$/.test(n); }).slice(0, 8);
            for (var q = 0; q < subs.length && activeHw.length < 32; q++) {
                var hw = safeReadText(fsMod, path.join(pcmPath, subs[q], 'hw_params'), 2048);
                if (!hw || /closed/i.test(hw)) continue;
                activeHw.push({
                    device: cardDirs[c] + '/' + pcmDirs[p] + '/' + subs[q],
                    hwParams: hw.trim()
                });
            }
        }
    }
    return { cards: cards || '(unavailable)', pcm: pcm || '(unavailable)', activeHw: activeHw };
}

function runReadOnlyCommand(fsMod, pjoin, candidates, args, timeoutMs) {
    var child;
    try { child = require('child_process'); } catch (e) {
        return { available: false, status: 'child_process_unavailable', output: '' };
    }
    for (var i = 0; i < candidates.length; i++) {
        var bin = candidates[i];
        if (!safeStat(fsMod, pjoin(bin))) continue;
        try {
            var result = child.spawnSync(bin, args, { encoding: 'utf8', timeout: timeoutMs || 2500, maxBuffer: 32768, stdio: ['ignore', 'pipe', 'pipe'] });
            return {
                available: true,
                command: bin + ' ' + args.join(' '),
                status: result.error ? String(result.error.message || result.error) : (result.status === null ? 'no_exit_status' : 'exit_' + result.status),
                output: (String(result.stdout || '') + String(result.stderr || '')).slice(0, 16000)
            };
        } catch (err) {
            return { available: true, command: bin + ' ' + args.join(' '), status: String(err.message || err), output: '' };
        }
    }
    return { available: false, status: 'executable_not_found', output: '' };
}

function scanHostAlsa(fsMod, pjoin) {
    var release = safeReadText(fsMod, pjoin('/proc/sys/kernel/osrelease'), 256).trim();
    var loadedRaw = safeReadText(fsMod, pjoin('/proc/modules'), 256 * 1024);
    var loaded = loadedRaw.split(/\r?\n/).filter(function (line) { return /^snd[_-]aloop\s/.test(line); });
    var sysModule = !!safeStat(fsMod, pjoin('/sys/module/snd_aloop'));
    var moduleRoots = ['/lib/modules/' + release, '/usr/lib/modules/' + release];
    var candidates = [];
    var depFiles = [];
    for (var r = 0; r < moduleRoots.length; r++) {
        var root = moduleRoots[r];
        var relPaths = [
            'kernel/sound/drivers/snd-aloop.ko', 'kernel/sound/drivers/aloop.ko',
            'kernel/sound/drivers/snd-aloop.ko.xz', 'kernel/sound/drivers/aloop.ko.xz',
            'kernel/sound/drivers/snd-aloop.ko.zst', 'kernel/sound/drivers/aloop.ko.zst',
            'kernel/sound/drivers/snd-aloop.ko.gz', 'kernel/sound/drivers/aloop.ko.gz'
        ];
        for (var m = 0; m < relPaths.length; m++) {
            var logical = root + '/' + relPaths[m];
            if (safeStat(fsMod, pjoin(logical))) candidates.push(logical);
        }
        var depPath = root + '/modules.dep';
        var depText = safeReadText(fsMod, pjoin(depPath), 2 * 1024 * 1024);
        if (depText) {
            depFiles.push(depPath);
            var depLines = depText.split(/\r?\n/);
            for (var dl = 0; dl < depLines.length; dl++) {
                if (/snd[-_]aloop\.ko(?:\.(?:xz|zst|gz))?:/.test(depLines[dl])) candidates.push(root + '/' + depLines[dl].split(':')[0]);
            }
        }
    }
    var moduleFiles = [];
    var seen = {};
    for (var u = 0; u < candidates.length; u++) if (!seen[candidates[u]]) { seen[candidates[u]] = true; moduleFiles.push(candidates[u]); }

    var devRoot = pjoin('/dev/snd');
    var devNames = safeReaddir(fsMod, devRoot).sort();
    var devNodes = [];
    for (var d = 0; d < devNames.length && devNodes.length < 64; d++) {
        var devPath = path.join(devRoot, devNames[d]);
        var st = safeStat(fsMod, devPath);
        devNodes.push({ name: devNames[d], path: '/dev/snd/' + devNames[d], exists: !!st,
            mode: st && typeof st.mode === 'number' ? (st.mode & 4095).toString(8) : '?',
            uid: st && typeof st.uid === 'number' ? st.uid : null, gid: st && typeof st.gid === 'number' ? st.gid : null });
    }

    var holders = [];
    var unreadableFdDirs = 0;
    var procRoot = pjoin('/proc');
    var pids = safeReaddir(fsMod, procRoot);
    var checked = 0;
    for (var pi = 0; pi < pids.length && checked < 1800 && holders.length < 160; pi++) {
        var pid = String(pids[pi] || '');
        if (!/^[0-9]{1,8}$/.test(pid)) continue;
        checked++;
        var fdDir = path.join(procRoot, pid, 'fd');
        var fds;
        try { fds = fsMod.readdirSync(fdDir); } catch (fdErr) { unreadableFdDirs++; continue; }
        var comm = safeReadText(fsMod, path.join(procRoot, pid, 'comm'), 128).replace(/[\r\n]+/g, '').trim();
        for (var fi = 0; fi < fds.length && holders.length < 160; fi++) {
            if (!fsMod.readlinkSync) break;
            try {
                var target = String(fsMod.readlinkSync(path.join(fdDir, fds[fi])));
                if (/^\/dev\/snd\//.test(target)) holders.push({ pid: Number(pid), comm: comm, fd: String(fds[fi]), target: target });
            } catch (linkErr) {}
        }
    }
    var modprobe = runReadOnlyCommand(fsMod, pjoin, ['/sbin/modprobe', '/usr/sbin/modprobe', '/bin/modprobe', '/usr/bin/modprobe'], ['-n', '-v', 'snd-aloop'], 3000);
    var fuserArgs = devNodes.map(function (node) { return node.path; });
    var fuser = fuserArgs.length
        ? runReadOnlyCommand(fsMod, pjoin, ['/usr/bin/fuser', '/bin/fuser', '/usr/sbin/fuser', '/sbin/fuser'], ['-v'].concat(fuserArgs), 3000)
        : { available: false, status: 'no_dev_snd_nodes', output: '' };
    return {
        kernelRelease: release || '(unavailable)', sndAloopLoaded: loaded.length > 0 || sysModule,
        loadedModuleLines: loaded, sysModulePresent: sysModule, moduleFiles: moduleFiles, modulesDepFiles: depFiles,
        modprobeDryRun: modprobe, devSndNodes: devNodes, fdHolders: holders, fdDirsUnreadable: unreadableFdDirs,
        fuser: fuser, note: 'Read-only inspection only. No module was loaded and no ALSA PCM was opened.'
    };
}

function topologySnapshot(am) {
    var a = am || {};
    var sinks = Array.isArray(a.sinks) ? a.sinks : [];
    var sources = Array.isArray(a.sources) ? a.sources : [];
    var connections = Array.isArray(a.connections) ? a.connections : [];
    var wantedSinks = [];
    for (var i = 0; i < sinks.length; i++) {
        var sn = String(sinks[i].name || '');
        if (/MainSink|InputA_Main|InputB_Main|RAM_GW/i.test(sn) || sinks[i].sinkID === 1 || sinks[i].sinkID === 129 || sinks[i].sinkID === 130) {
            wantedSinks.push(sinks[i]);
        }
    }
    var wantedSources = [];
    for (var j = 0; j < sources.length; j++) {
        var srn = String(sources[j].name || '');
        if (/RAM_GW|AVB_RAM_GW/i.test(srn)) wantedSources.push(sources[j]);
    }
    return {
        available: !!a.available,
        errors: Array.isArray(a.errors) ? a.errors : [],
        relevantSinks: wantedSinks,
        relevantSources: wantedSources,
        connections: connections.slice(0, 80),
        inputAMainVisible: wantedSinks.some(function (s) { return s.sinkID === 129 || /InputA_Main/i.test(String(s.name || '')); }),
        inputBMainVisible: wantedSinks.some(function (s) { return s.sinkID === 130 || /InputB_Main/i.test(String(s.name || '')); })
    };
}

function readTailText(fsMod, fullPath, maxBytes) {
    var fd;
    try {
        var st = safeStat(fsMod, fullPath);
        if (!st || typeof st.size !== 'number' || st.size <= 0) return '';
        var lim = maxBytes > 0 ? Math.floor(maxBytes) : MAX_ENGINE_LOG_BYTES;
        var toRead = st.size > lim ? lim : st.size;
        var startPos = st.size > lim ? (st.size - lim) : 0;
        var buf = Buffer.alloc(toRead);
        fd = fsMod.openSync(fullPath, 'r');
        var total = 0;
        while (total < toRead) {
            var n = fsMod.readSync(fd, buf, total, toRead - total, startPos + total);
            if (!n || n <= 0) break;
            total += n;
        }
        return (total === toRead ? buf : buf.slice(0, total)).toString('utf8');
    } catch (e) {
        return '';
    } finally {
        if (fd !== undefined) {
            try { fsMod.closeSync(fd); } catch (closeError) {}
        }
    }
}

function parseKvPairs(text) {
    var out = {};
    var re = /([A-Za-z_][A-Za-z0-9_]*)=([^\s]+)/g;
    var m;
    while ((m = re.exec(text)) !== null) {
        out[m[1]] = m[2];
    }
    return out;
}

function parsePcmTelemetry(fsMod, pjoin) {
    var raw = readTailText(fsMod, pjoin(ENGINE_LOG_PATH), MAX_ENGINE_LOG_BYTES);
    var counts = {};
    for (var i = 0; i < PCM_LOG_EVENTS.length; i++) {
        counts[PCM_LOG_EVENTS[i]] = 0;
    }
    var outputsByEp = {};
    var outputOrder = [];
    var recentEvents = [];
    var lines = raw ? raw.split(/\r?\n/) : [];
    for (var j = 0; j < lines.length; j++) {
        var line = lines[j];
        if (!line || line.indexOf('PCM_') < 0) continue;
        var matched = '';
        for (var e = 0; e < PCM_LOG_EVENTS.length; e++) {
            var ev = PCM_LOG_EVENTS[e];
            if (line.indexOf(ev) >= 0) {
                matched = ev;
                counts[ev]++;
                break;
            }
        }
        if (!matched) continue;
        recentEvents.push(line.slice(0, 320));
        if (recentEvents.length > 40) recentEvents.shift();
        var kv = parseKvPairs(line);
        if (kv.endpoint) {
            var ep = kv.endpoint;
            var rec = outputsByEp[ep];
            if (!rec) {
                rec = {
                    endpoint: ep,
                    rate: 0,
                    channels: 0,
                    format: '',
                    frames_written: 0,
                    bytes_written: 0,
                    write_errors: 0,
                    underruns: 0,
                    lastEvent: ''
                };
                outputsByEp[ep] = rec;
                outputOrder.push(ep);
            }
            rec.lastEvent = matched;
            if (kv.rate !== undefined && isFinite(Number(kv.rate))) rec.rate = Number(kv.rate);
            if (kv.channels !== undefined && isFinite(Number(kv.channels))) rec.channels = Number(kv.channels);
            if (kv.format !== undefined) rec.format = String(kv.format);
            if (kv.frames_written !== undefined && isFinite(Number(kv.frames_written))) rec.frames_written = Number(kv.frames_written);
            if (kv.bytes_written !== undefined && isFinite(Number(kv.bytes_written))) rec.bytes_written = Number(kv.bytes_written);
            if (kv.write_errors !== undefined && isFinite(Number(kv.write_errors))) rec.write_errors = Number(kv.write_errors);
            if (kv.underruns !== undefined && isFinite(Number(kv.underruns))) rec.underruns = Number(kv.underruns);
        }
    }
    var outputs = [];
    for (var k = 0; k < outputOrder.length; k++) {
        outputs.push(outputsByEp[outputOrder[k]]);
    }
    return {
        logPath: ENGINE_LOG_PATH,
        logFound: !!raw,
        eventCounts: counts,
        outputs: outputs,
        recentEvents: recentEvents
    };
}

function buildAmRoutingAvailability(am) {
    var a = am || {};
    var sources = Array.isArray(a.sources) ? a.sources : [];
    var sinks = Array.isArray(a.sinks) ? a.sinks : [];
    var availCount = 0;
    var unavailCount = 0;
    var ramSourcesPublic = [];
    var oapSources = [];
    for (var i = 0; i < sources.length; i++) {
        var s = sources[i];
        var sn = String(s.name || '');
        var av = String(s.availability || '');
        if (av === 'A_AVAILABLE' || av === '1') availCount++;
        else unavailCount++;
        if (/RAM_GW|AVB_RAM_GW/i.test(sn)) ramSourcesPublic.push(s);
        if (/^(OAPGenericMedia|OAPGenericOverlay|OAPGenericInterrupt|CarLifeMedia)$/i.test(sn)) {
            oapSources.push(s);
        }
    }
    var ramSinksPublic = [];
    for (var j = 0; j < sinks.length; j++) {
        var sk = sinks[j];
        var skn = String(sk.name || '');
        if (/^(InputA_Main|InputB_Main|RAM_GW_)/i.test(skn)) ramSinksPublic.push(sk);
    }

    var rt = a.routing && typeof a.routing === 'object' ? a.routing : null;
    var rtDomains = rt && Array.isArray(rt.domains) ? rt.domains : [];
    var rtSources = rt && Array.isArray(rt.sources) ? rt.sources : [];
    var rtSinks = rt && Array.isArray(rt.sinks) ? rt.sinks : [];
    var rtRamSources = [];
    var rtAvbSources = [];
    for (var rs = 0; rs < rtSources.length; rs++) {
        var rsr = rtSources[rs];
        if (/^RAM_GW_/i.test(String(rsr.name || ''))) rtRamSources.push(rsr);
        else if (/^AVB_/i.test(String(rsr.name || ''))) rtAvbSources.push(rsr);
    }
    var rtRamSinks = [];
    var rtMguSinks = [];
    for (var rk = 0; rk < rtSinks.length; rk++) {
        var rkr = rtSinks[rk];
        if (/^(InputA_Main|InputB_Main|RAM_GW_)/i.test(String(rkr.name || ''))) rtRamSinks.push(rkr);
        else if (/^MGU_GW_/i.test(String(rkr.name || ''))) rtMguSinks.push(rkr);
    }

    return {
        commandControl: {
            available: !!a.available,
            publicSourceCount: sources.length,
            publicAvailableCount: availCount,
            publicUnavailableCount: unavailCount,
            ramSourcesInPublicList: ramSourcesPublic,
            ramSinksInPublicList: ramSinksPublic,
            oapSources: oapSources
        },
        routingControlObserver: {
            available: !!(rt && rt.available),
            iface: (rt && rt.iface) ? rt.iface : 'org.genivi.am.routinginterface.RoutingControlObserver',
            domains: rtDomains,
            ramSources: rtRamSources,
            ramSinks: rtRamSinks,
            avbSources: rtAvbSources,
            mguSinks: rtMguSinks,
            errors: rt && Array.isArray(rt.errors) ? rt.errors : []
        },
        staticConfigNote: 'DOMAIN_RAM.bin (domainID=1) defines RAM_GW_1..4_SOURCE (142..145), RAM_GW_1..6_SINK (139..144), InputA_Main (129), InputB_Main (130) with visible=0.'
    };
}

function buildSummary(report) {
    var files = report.configBinaries || [];
    var domainRam = null;
    var domainAvb = null;
    var avbConfig = null;
    for (var i = 0; i < files.length; i++) {
        if (files[i].file === 'DOMAIN_RAM.bin') domainRam = files[i];
        else if (files[i].file === 'DOMAIN_AVB.bin') domainAvb = files[i];
        else if (files[i].file === 'AVBConfig.bin') avbConfig = files[i];
    }
    function hasGateway(fileRec, prefix) {
        if (!fileRec) return false;
        for (var j = 0; j < fileRec.hits.length; j++) if (prefix.test(fileRec.hits[j])) return true;
        return false;
    }
    var ramConfig = hasGateway(domainRam, /RAM_GW_Out_[1-4]/i);
    var avbConfigPresent = hasGateway(domainAvb, /AVB_RAM_GW_[1-4]_SINK/i) &&
                           hasGateway(avbConfig, /AVB_RAM_GW_[1-4]_SOURCE/i);
    var ramEndpoints = (report.endpoints || []).filter(function (e) { return /RAM_GW|AVB_RAM_GW/i.test(e.name); });
    var mguPlayback = (report.endpoints || []).filter(function (e) {
        return /MGU_GW_[1-6].*SINK.*MULTICHANNEL_p/i.test(e.name) && e.directory === '/dev/shm';
    });
    var lockCount = (report.locks || []).length;
    var proc = report.processes || [];
    function hasProcess(re) { return proc.some(function (p) { return re.test(p.comm); }); }
    var hasAdapter = hasProcess(/AlsaRoutingAdap/i);
    var hasAvbController = hasProcess(/AVBSourceSinkC/i);
    var hasStreamHandler = hasProcess(/avb_streamhandl/i);
    var pcm = report.pcmTelemetry || { eventCounts: {}, outputs: [] };
    var pcmFrames = 0;
    for (var po = 0; po < pcm.outputs.length; po++) pcmFrames += pcm.outputs[po].frames_written || 0;
    var amRt = report.amRoutingAvailability && report.amRoutingAvailability.routingControlObserver
        ? report.amRoutingAvailability.routingControlObserver
        : { available: false, ramSources: [], ramSinks: [] };
    var rtRamSrcFound = 0;
    for (var rs = 0; rs < amRt.ramSources.length; rs++) if (amRt.ramSources[rs].found) rtRamSrcFound++;
    var rtRamSnkFound = 0;
    for (var rk = 0; rk < amRt.ramSinks.length; rk++) if (amRt.ramSinks[rk].found) rtRamSnkFound++;
    var rows = [
        { tag: 'DOMAIN_RAM', text: ramConfig ? 'RAM_GW_Out_1-4 found in configuration' : 'RAM_GW_Out_1-4 not confirmed in DOMAIN_RAM.bin', status: ramConfig ? 'ok' : 'warn' },
        { tag: 'AVB CONFIG', text: avbConfigPresent ? 'AVB_RAM_GW_1-4 source/sink definitions found' : 'AVB RAM gateway definitions incomplete / not found', status: avbConfigPresent ? 'ok' : 'warn' },
        { tag: 'RAM RUNTIME', text: ramEndpoints.length ? (ramEndpoints.length + ' RAM gateway runtime object(s) visible') : 'No RAM_GW / AVB_RAM_GW runtime object found', status: ramEndpoints.length ? 'ok' : 'warn' },
        { tag: 'MGU PLAYBACK', text: mguPlayback.length + ' MGU GW multichannel playback object(s) in /dev/shm', status: mguPlayback.length ? 'accent' : 'dim' },
        { tag: 'LOCK MAP', text: lockCount + ' lock file(s) correlated with /proc/locks', status: lockCount ? 'accent' : 'dim' },
        { tag: 'PROCESSES', text: 'AM=' + (hasProcess(/^AudioManager$/i) ? 'yes' : 'no') + ' AVB controller=' + (hasAvbController ? 'yes' : 'no') + ' stream handler=' + (hasStreamHandler ? 'yes' : 'no') + ' routing adapter=' + (hasAdapter ? 'yes' : 'no'), status: hasAvbController && hasStreamHandler ? 'ok' : 'warn' },
        { tag: 'AM INPUTS', text: 'InputA_Main=' + (report.audioManager.inputAMainVisible ? 'visible' : 'not in public sink list') + ' InputB_Main=' + (report.audioManager.inputBMainVisible ? 'visible' : 'not in public sink list'), status: 'accent' },
        { tag: 'AM ROUTING', text: amRt.available ? ('RoutingControlObserver reachable; RAM sources=' + rtRamSrcFound + ' sinks=' + rtRamSnkFound) : 'RoutingControlObserver unavailable or not returned', status: (rtRamSrcFound > 0 || rtRamSnkFound > 0) ? 'ok' : 'warn' },
        { tag: 'PCM OUTPUT', text: 'outputs=' + pcm.outputs.length + ' frames_written=' + pcmFrames + ' write_ok=' + ((pcm.eventCounts && pcm.eventCounts.PCM_WRITE_OK) || 0) + ' underruns=' + ((pcm.eventCounts && pcm.eventCounts.PCM_UNDERRUN) || 0), status: pcmFrames > 0 ? 'ok' : 'dim' },
        { tag: 'ALSA ALIAS', text: report.alsa.avbAliasesSmartx ? 'pcm.avb aliases pcm.smartx (not an independent backend)' : 'pcm.avb -> pcm.smartx alias not observed', status: report.alsa.avbAliasesSmartx ? 'warn' : 'dim' },
        { tag: 'HOST ALSA', text: 'snd-aloop=' + (report.hostAlsa.sndAloopLoaded ? 'loaded' : (report.hostAlsa.moduleFiles.length ? 'module file present' : 'not detected')) + '; /dev/snd=' + report.hostAlsa.devSndNodes.length + '; open handles=' + report.hostAlsa.fdHolders.length + '; modprobe dry-run=' + report.hostAlsa.modprobeDryRun.status, status: report.hostAlsa.sndAloopLoaded || report.hostAlsa.moduleFiles.length ? 'accent' : 'warn' }
    ];
    return rows;
}

function saveLog(fsMod, dataDir, text) {
    if (!dataDir) return '';
    var outPath = path.join(dataDir, LOG_FILE);
    var tmpPath = outPath + '.tmp';
    var fd;
    try {
        var parent = fsMod.statSync(dataDir);
        if (!parent || !(parent.isDirectory && parent.isDirectory())) return '';
        fd = fsMod.openSync(tmpPath, 'w', 384 /* 0600 */);
        fsMod.writeSync(fd, text, 0, 'utf8');
        if (typeof fsMod.fsyncSync === 'function') fsMod.fsyncSync(fd);
        fsMod.closeSync(fd);
        fd = undefined;
        fsMod.renameSync(tmpPath, outPath);
        try { fsMod.chmodSync(outPath, 384); } catch (chmodError) {}
        return outPath;
    } catch (e) {
        if (fd !== undefined) {
            try { fsMod.closeSync(fd); } catch (closeError) {}
        }
        try { fsMod.unlinkSync(tmpPath); } catch (unlinkError) {}
        return '';
    }
}

function formatLog(report) {
    var lines = [];
    lines.push('=== ASD-20D RAM / AVB READ-ONLY TEST ===');
    lines.push('at: ' + report.at);
    lines.push('schema: ' + report.schema);
    lines.push('tester: filesystem + /proc + AudioManager snapshot');
    lines.push('safety: NO ALSA PCM opened; NO AudioManager connect/disconnect; no routing or volume changes');
    lines.push('');
    lines.push('=== SUMMARY ===');
    for (var i = 0; i < report.summary.length; i++) {
        var row = report.summary[i];
        lines.push('[' + row.status.toUpperCase() + '] ' + row.tag + ': ' + row.text);
    }
    lines.push('');
    lines.push('=== PCM OUTPUT LIFECYCLE & VOLUME METRICS ===');
    lines.push(JSON.stringify(report.pcmTelemetry, null, 2));
    lines.push('');
    lines.push('=== AUDIO MANAGER ROUTING AVAILABILITY (SEPARATE FROM AVB, READ-ONLY) ===');
    lines.push(JSON.stringify(report.amRoutingAvailability, null, 2));
    lines.push('');
    lines.push('=== ENDPOINT OBJECTS ===');
    lines.push(JSON.stringify(report.endpoints, null, 2));
    lines.push('');
    lines.push('=== /PROC/LOCKS CORRELATION ===');
    lines.push(JSON.stringify(report.locks, null, 2));
    lines.push('');
    lines.push('=== AUDIO PROCESSES AND RELEVANT FILE DESCRIPTORS ===');
    lines.push(JSON.stringify(report.processes, null, 2));
    lines.push('');
    lines.push('=== AVB / AUDIO DAEMON RUNTIME DETAILS (/proc) ===');
    lines.push(JSON.stringify(report.runtimeProcessDetails, null, 2));
    lines.push('');
    lines.push('=== MATCHING UNIX DOMAIN SOCKETS (/proc/net/unix) ===');
    lines.push(JSON.stringify(report.runtimeSockets, null, 2));
    lines.push('');
    lines.push('=== AVB / AUDIO SERVICE UNIT DEFINITIONS (READ-ONLY) ===');
    lines.push(JSON.stringify(report.serviceUnits, null, 2));
    lines.push('');
    lines.push('=== AUDIO MANAGER PUBLIC TOPOLOGY ===');
    lines.push(JSON.stringify(report.audioManager, null, 2));
    lines.push('');
    lines.push('=== ALSA CONFIG ALIASES ===');
    lines.push(JSON.stringify(report.alsa, null, 2));
    lines.push('');
    lines.push('=== /PROC/ASOUND CARDS, PCMS AND ACTIVE HW_PARAMS ===');
    lines.push(JSON.stringify(report.alsaProc, null, 2));
    lines.push('');
    lines.push('=== HOST ALSA / snd-aloop / DEVICE HOLDERS (READ-ONLY) ===');
    lines.push(JSON.stringify(report.hostAlsa, null, 2));
    lines.push('');
    lines.push('=== GATEWAY-RELATED CONFIGURATION STRINGS ===');
    lines.push(JSON.stringify(report.configBinaries, null, 2));
    lines.push('');
    lines.push('=== RUNTIME FILE METADATA ===');
    lines.push(JSON.stringify(report.runtimeFiles, null, 2));
    lines.push('');
    lines.push('=== END TEST ===');
    return lines.join('\n') + '\n';
}


function scanRuntimeProcessDetails(fsMod, pjoin) {
    var procRoot = pjoin('/proc');
    var pids = safeReaddir(fsMod, procRoot);
    var out = [];
    var checked = 0;
    var procRe = /^(AudioManager|AVBSourceSinkC|AVBSourceSinkController|AlsaRoutingAdap|avb_streamhandl)/i;
    for (var i = 0; i < pids.length && checked < 1600 && out.length < 32; i++) {
        var pid = String(pids[i] || '');
        if (!/^[0-9]{1,8}$/.test(pid)) continue;
        checked++;
        var base = '/proc/' + pid;
        var comm = safeReadText(fsMod, pjoin(base + '/comm'), 256).replace(/[\r\n]+/g, '').trim();
        if (!procRe.test(comm)) continue;
        var status = safeReadText(fsMod, pjoin(base + '/status'), 8192);
        var state = /^State:\s+(.+)$/m.exec(status);
        var threads = /^Threads:\s+([0-9]+)/m.exec(status);
        var exe = '';
        try { exe = String(fsMod.readlinkSync(pjoin(base + '/exe'))); } catch (e) {}
        var mapsRaw = safeReadText(fsMod, pjoin(base + '/maps'), 256 * 1024);
        var maps = [];
        var mapLines = mapsRaw.split(/\r?\n/);
        for (var m = 0; m < mapLines.length && maps.length < 80; m++) {
            if (/avb|ias|someip|audiomanager|smartx|libasound|alsa/i.test(mapLines[m])) {
                maps.push(mapLines[m].slice(0, 300));
            }
        }
        var fdDir = pjoin(base + '/fd');
        var fdNames = safeReaddir(fsMod, fdDir);
        var fdCount = fdNames.length;
        var fdUnreadable = !safeStat(fsMod, fdDir);
        out.push({
            pid: Number(pid),
            comm: comm,
            exe: exe,
            state: state ? state[1].trim() : '',
            threads: threads ? Number(threads[1]) : null,
            fdCount: fdCount,
            fdDirReadable: !fdUnreadable,
            relevantMappings: maps
        });
    }
    return out;
}

function scanRuntimeSockets(fsMod, pjoin) {
    var raw = safeReadText(fsMod, pjoin('/proc/net/unix'), 256 * 1024);
    var lines = raw.split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length && out.length < 160; i++) {
        if (/avb|ias|someip|audiomanager|smartx|routing/i.test(lines[i])) {
            out.push(lines[i].slice(0, 400));
        }
    }
    return { available: !!raw, matchingUnixSockets: out };
}

function scanServiceUnits(fsMod, pjoin) {
    var dirs = ['/etc/systemd/system', '/lib/systemd/system', '/usr/lib/systemd/system', '/etc/init.d'];
    var out = [];
    var nameRe = /avb|audio.?manager|smartx|ias|streamhandl/i;
    for (var d = 0; d < dirs.length; d++) {
        var dir = dirs[d];
        var names = safeReaddir(fsMod, pjoin(dir));
        for (var i = 0; i < names.length && out.length < 80; i++) {
            var name = String(names[i] || '');
            if (!nameRe.test(name)) continue;
            var logical = dir + '/' + name;
            var st = safeStat(fsMod, pjoin(logical));
            if (!st || !(st.isFile && st.isFile())) continue;
            var content = safeReadText(fsMod, pjoin(logical), 16 * 1024);
            out.push({ path: logical, size: st.size || null, content: content || '(unreadable or empty)' });
        }
    }
    return out;
}

function runRamAvbTest(opts) {
    var o = opts || {};
    var fsMod = o.fsMod || fsDefault;
    var pjoin = makePathHelper(o.root);
    var endpoints = [];
    var inodeMap = {};
    scanEndpointDir(fsMod, pjoin, '/dev/shm', endpoints, inodeMap);
    scanEndpointDir(fsMod, pjoin, '/run/smartx', endpoints, inodeMap);
    scanEndpointDir(fsMod, pjoin, '/run/avb', endpoints, inodeMap);
    var report = {
        schema: 1,
        at: new Date().toISOString(),
        runtime: { node: process.version || '', platform: process.platform || '', arch: process.arch || '' },
        pcmTelemetry: parsePcmTelemetry(fsMod, pjoin),
        amRoutingAvailability: buildAmRoutingAvailability(o.am),
        endpoints: endpoints,
        locks: scanLocks(fsMod, pjoin, inodeMap),
        processes: scanProcesses(fsMod, pjoin),
        runtimeProcessDetails: scanRuntimeProcessDetails(fsMod, pjoin),
        runtimeSockets: scanRuntimeSockets(fsMod, pjoin),
        serviceUnits: scanServiceUnits(fsMod, pjoin),
        audioManager: topologySnapshot(o.am),
        alsa: scanAlsaAliases(fsMod, pjoin),
        alsaProc: scanAlsaProc(fsMod, pjoin),
        hostAlsa: scanHostAlsa(fsMod, pjoin),
        configBinaries: scanConfigBinaries(fsMod, pjoin),
        runtimeFiles: SYSTEM_PATHS.map(function (p) { return fileRecord(fsMod, pjoin, p); }),
        summary: []
    };
    report.summary = buildSummary(report);
    report.logText = formatLog(report);
    report.savedPath = saveLog(fsMod, o.dataDir, report.logText);
    return report;
}

function readSavedLog(fsMod, dataDir) {
    if (!dataDir) return '';
    try {
        return safeReadText(fsMod || fsDefault, path.join(dataDir, LOG_FILE), 256 * 1024);
    } catch (e) {
        return '';
    }
}

module.exports = {
    runRamAvbTest: runRamAvbTest,
    readSavedLog: readSavedLog,
    parsePcmTelemetry: parsePcmTelemetry,
    buildAmRoutingAvailability: buildAmRoutingAvailability,
    PCM_LOG_EVENTS: PCM_LOG_EVENTS,
    LOG_FILE: LOG_FILE,
    SYSTEM_PATHS: SYSTEM_PATHS
};
