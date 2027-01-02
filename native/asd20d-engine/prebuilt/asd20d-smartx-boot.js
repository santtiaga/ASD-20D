#!/usr/bin/env node
'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 santtiaga (ASD-20D)
//
// Boot guard & tmpfs runtime provisioner for ASD-20D SmartX 4.0.23 DSP plugin
// and synchronized low-latency SmartXMGU.bin / AVBSourceSinkMGU.bin configs.
//
// Runs BEFORE alsaroutingadapters.service & avbsourcesinkcontroller.service
// (subcommand: prepare) and is confirmed by asd20d-engine.service after boot
// (subcommand: confirm).
//
// Safety guarantees:
//   - ZERO writes to read-only / (all runtime files live in /run/asd20d-smartx/).
//   - Fail-safe default: stale .env files are removed before any checks.
//   - Respects mgu-deploy safe mode (/var/opt/mgu-deploy/safe-mode).
//   - 2-strike boot guard: 2 unconfirmed boots auto-disable the plugin cleanly.
//   - Confirm detects AlsaRoutingAdapters crash/restart and immediately disarms.
//   - Always exits 0 during prepare/confirm so systemd/recmgr never panic.
//
// Strictly Node 8 / ES2017 compatible (zero external dependencies).

var childProcess = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

var VERSION = '0.5.10';

var SHM_SIZE = 256;
var SHM_MAGIC = 0x58534441; // "ADSX" LE
var SHM_VERSION = 1;
var SHM_OFF_MAGIC = 0;
var SHM_OFF_VERSION = 4;
var SHM_OFF_STRUCT_SIZE = 8;
var SHM_OFF_ASK_SEQ = 16;
var SHM_OFF_ASK_ON = 56;
var SHM_OFF_PEDAL_PCT = 69;    // offsetof(AsdSmartxShm, ask) + offsetof(AsdAsk, pedal_pct)
var SHM_OFF_BOOST_002BAR = 70; // offsetof(AsdSmartxShm, ask) + offsetof(AsdAsk, boost_002bar)
var SHM_OFF_GEAR = 71;         // offsetof(AsdSmartxShm, ask) + offsetof(AsdAsk, gear)

var DEFAULT_PATHS = {
    stateFile: '/var/opt/asd20d-engine/smartx-state.json',
    runDir: '/run/asd20d-smartx',
    safeModeFile: '/var/opt/mgu-deploy/safe-mode',
    safeModeLifted: '/run/mgu-deploy/safe-mode-lifted',
    pluginSrc: '/var/opt/asd20d-engine/current/libasd20d_smartx_plugin.so',
    oemPlugin: '/opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so',
    smartxLib: '/usr/lib/libias-audio-smartx.so.4',
    oemSmartxBin: '/usr/share/audiomanager/SmartXMGU.bin',
    oemAvbssBin: '/usr/share/audiomanager/AVBSourceSinkMGU.bin',
    shmPath: '/dev/shm/asd20d_smartx_shm',
    bootIdFile: '/proc/sys/kernel/random/boot_id',
    passwdFile: '/etc/passwd',
    groupFile: '/etc/group',
    procDir: '/proc',
    restoreRequestFile: '/run/asd20d-ctrl/restore-request',
    systemdDir: '/etc/systemd/system',
    legacyPluginConf: '/etc/asd20d-smartx-plugin.conf',
    backupDirs: ['/var/opt/asd20d-engine/backup', '/var/opt/asd20d-engine/lowlat-backup']
};

var DEFAULT_STATE = {
    version: '',
    enabled: true,
    lowlatProfile: 'off',
    lowlatMigratedToOff: true,
    maxMixGain: 0.70,
    unconfirmedBoots: 0,
    lastBootId: '',
    confirmedBootId: '',
    disabledReason: ''
};

function defaultSystemctlRun(args) {
    return childProcess.execFileSync('systemctl', args, { encoding: 'utf8', timeout: 5000 });
}

function resolveOpts(opts) {
    var o = opts || {};
    var cfg = {
        fsMod: o.fsMod || fs,
        stateFile: o.stateFile || DEFAULT_PATHS.stateFile,
        runDir: o.runDir || DEFAULT_PATHS.runDir,
        safeModeFile: o.safeModeFile || DEFAULT_PATHS.safeModeFile,
        safeModeLifted: o.safeModeLifted || DEFAULT_PATHS.safeModeLifted,
        pluginSrc: o.pluginSrc || DEFAULT_PATHS.pluginSrc,
        oemPlugin: o.oemPlugin || DEFAULT_PATHS.oemPlugin,
        smartxLib: o.smartxLib || DEFAULT_PATHS.smartxLib,
        oemSmartxBin: o.oemSmartxBin || DEFAULT_PATHS.oemSmartxBin,
        oemAvbssBin: o.oemAvbssBin || DEFAULT_PATHS.oemAvbssBin,
        shmPath: o.shmPath || DEFAULT_PATHS.shmPath,
        bootIdFile: o.bootIdFile || DEFAULT_PATHS.bootIdFile,
        passwdFile: o.passwdFile || DEFAULT_PATHS.passwdFile,
        groupFile: o.groupFile || DEFAULT_PATHS.groupFile,
        procDir: o.procDir || DEFAULT_PATHS.procDir,
        restoreRequestFile: o.restoreRequestFile || DEFAULT_PATHS.restoreRequestFile,
        systemdDir: o.systemdDir || DEFAULT_PATHS.systemdDir,
        legacyPluginConf: o.legacyPluginConf || DEFAULT_PATHS.legacyPluginConf,
        backupDirs: Array.isArray(o.backupDirs) ? o.backupDirs : DEFAULT_PATHS.backupDirs.slice(),
        patcherMod: o.patcherMod || null,
        systemctlShow: typeof o.systemctlShow === 'function' ? o.systemctlShow : defaultSystemctlShow,
        systemctlRun: typeof o.systemctlRun === 'function' ? o.systemctlRun : defaultSystemctlRun,
        chownFn: typeof o.chownFn === 'function' ? o.chownFn : null,
        nowIso: typeof o.nowIso === 'function' ? o.nowIso : function () { return new Date().toISOString(); }
    };
    return cfg;
}

function loadPatcher(cfg) {
    if (cfg && cfg.patcherMod) return cfg.patcherMod;
    return require('./mgu-lowlat-patch.js');
}

function ensureDir(dirPath, mode, fsMod) {
    var f = fsMod || fs;
    if (f.existsSync(dirPath)) return;
    var parent = path.dirname(dirPath);
    if (parent && parent !== dirPath && !f.existsSync(parent)) {
        ensureDir(parent, mode, f);
    }
    try {
        f.mkdirSync(dirPath, mode);
    } catch (e) {
        if (!f.existsSync(dirPath)) throw e;
    }
    try {
        f.chmodSync(dirPath, mode);
    } catch (e2) {}
}

function writeFileAtomic(filePath, content, mode, fsMod) {
    var f = fsMod || fs;
    ensureDir(path.dirname(filePath), 0o755, f);
    var tmpPath = filePath + '.tmp.' + String(process.pid);
    f.writeFileSync(tmpPath, content);
    try { f.chmodSync(tmpPath, mode); } catch (e) {}
    f.renameSync(tmpPath, filePath);
    try { f.chmodSync(filePath, mode); } catch (e2) {}
}

function mergeDefaultState(raw) {
    var src = (raw && typeof raw === 'object') ? raw : {};
    var profile = typeof src.lowlatProfile === 'string' ? src.lowlatProfile : DEFAULT_STATE.lowlatProfile;
    if (profile !== 'fast' && profile !== 'ultra' && profile !== 'off') {
        profile = DEFAULT_STATE.lowlatProfile;
    }
    var gain = Number(src.maxMixGain);
    if (!isFinite(gain) || gain <= 0 || gain > 1.0) {
        gain = DEFAULT_STATE.maxMixGain;
    }
    var strikes = Math.floor(Number(src.unconfirmedBoots));
    if (!isFinite(strikes) || strikes < 0) strikes = 0;
    var isNew = !(raw && typeof raw === 'object');
    return {
        version: typeof src.version === 'string' ? src.version : '',
        enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_STATE.enabled,
        lowlatProfile: profile,
        lowlatMigratedToOff: isNew ? true : Boolean(src.lowlatMigratedToOff),
        maxMixGain: gain,
        unconfirmedBoots: strikes,
        lastBootId: typeof src.lastBootId === 'string' ? src.lastBootId : '',
        confirmedBootId: typeof src.confirmedBootId === 'string' ? src.confirmedBootId : '',
        disabledReason: typeof src.disabledReason === 'string' ? src.disabledReason : ''
    };
}

function loadState(stateFile, fsMod) {
    var f = fsMod || fs;
    try {
        if (!f.existsSync(stateFile)) return mergeDefaultState(null);
        var txt = f.readFileSync(stateFile, 'utf8');
        return mergeDefaultState(JSON.parse(txt));
    } catch (e) {
        return mergeDefaultState(null);
    }
}

function saveState(stateFile, state, fsMod) {
    var clean = mergeDefaultState(state);
    writeFileAtomic(stateFile, JSON.stringify(clean, null, 2) + '\n', 0o644, fsMod);
    return clean;
}

function readBootId(bootIdFile, fsMod) {
    var f = fsMod || fs;
    try {
        return String(f.readFileSync(bootIdFile, 'utf8') || '').trim();
    } catch (e) {
        return '';
    }
}

function loadStatus(runDir, fsMod) {
    var f = fsMod || fs;
    var p = path.join(runDir, 'status.json');
    try {
        if (!f.existsSync(p)) return null;
        return JSON.parse(f.readFileSync(p, 'utf8'));
    } catch (e) {
        return null;
    }
}

function writeStatus(runDir, statusObj, fsMod) {
    var f = fsMod || fs;
    ensureDir(runDir, 0o755, f);
    writeFileAtomic(path.join(runDir, 'status.json'), JSON.stringify(statusObj, null, 2) + '\n', 0o644, f);
    return statusObj;
}

function unlinkIfExists(p, fsMod) {
    var f = fsMod || fs;
    try {
        if (f.existsSync(p)) f.unlinkSync(p);
    } catch (e) {}
}

function disarmRuntime(runDir, fsMod) {
    unlinkIfExists(path.join(runDir, 'alsaroutingadapters.env'), fsMod);
    unlinkIfExists(path.join(runDir, 'avbsourcesinkcontroller.env'), fsMod);
}

function isValidX64Elf(filePath, fsMod) {
    var f = fsMod || fs;
    var fd = -1;
    try {
        var st = f.statSync(filePath);
        if (!st || !st.isFile() || st.size < 64) return false;
        fd = f.openSync(filePath, 'r');
        var hdr = Buffer.alloc(20);
        var got = f.readSync(fd, hdr, 0, 20, 0);
        if (got < 20) return false;
        if (hdr[0] !== 0x7f || hdr[1] !== 0x45 || hdr[2] !== 0x4c || hdr[3] !== 0x46) return false;
        if (hdr[4] !== 2) return false; // ELFCLASS64
        if (hdr.readUInt16LE(18) !== 0x3e) return false; // EM_X86_64
        return true;
    } catch (e) {
        return false;
    } finally {
        if (fd >= 0) {
            try { f.closeSync(fd); } catch (e2) {}
        }
    }
}

function lookupUidGid(passwdPath, groupPath, userName, groupName, fsMod) {
    var f = fsMod || fs;
    var uid = 65534; // nobody fallback
    var gid = 4030;  // ent_audio fallback
    try {
        var pwLines = String(f.readFileSync(passwdPath, 'utf8') || '').split(/\r?\n/);
        for (var i = 0; i < pwLines.length; i++) {
            var parts = pwLines[i].split(':');
            if (parts.length >= 4 && parts[0] === userName) {
                var parsedUid = parseInt(parts[2], 10);
                if (isFinite(parsedUid) && parsedUid >= 0) uid = parsedUid;
                break;
            }
        }
    } catch (e) {}
    try {
        var grLines = String(f.readFileSync(groupPath, 'utf8') || '').split(/\r?\n/);
        for (var j = 0; j < grLines.length; j++) {
            var gparts = grLines[j].split(':');
            if (gparts.length >= 3 && gparts[0] === groupName) {
                var parsedGid = parseInt(gparts[2], 10);
                if (isFinite(parsedGid) && parsedGid >= 0) gid = parsedGid;
                break;
            }
        }
    } catch (e2) {}
    return { uid: uid, gid: gid };
}

function makeInitialShmBuffer() {
    var buf = Buffer.alloc(SHM_SIZE);
    buf.writeUInt32LE(SHM_MAGIC, SHM_OFF_MAGIC);
    buf.writeUInt32LE(SHM_VERSION, SHM_OFF_VERSION);
    buf.writeUInt32LE(SHM_SIZE, SHM_OFF_STRUCT_SIZE);
    buf.writeUInt8(0xff, SHM_OFF_PEDAL_PCT);
    buf.writeUInt8(0xff, SHM_OFF_BOOST_002BAR);
    buf.writeUInt8(0x7f, SHM_OFF_GEAR);
    return buf;
}

function initSmartxShmFile(shmPath, uid, gid, fsMod, chownFn) {
    var f = fsMod || fs;
    var needInit = true;
    try {
        if (f.existsSync(shmPath)) {
            var existing = f.readFileSync(shmPath);
            if (existing.length === SHM_SIZE &&
                existing.readUInt32LE(SHM_OFF_MAGIC) === SHM_MAGIC &&
                existing.readUInt32LE(SHM_OFF_VERSION) === SHM_VERSION &&
                existing.readUInt32LE(SHM_OFF_STRUCT_SIZE) === SHM_SIZE) {
                needInit = false;
            }
        }
    } catch (e) {
        needInit = true;
    }

    ensureDir(path.dirname(shmPath), 0o755, f);
    if (needInit) {
        var buf = makeInitialShmBuffer();
        f.writeFileSync(shmPath, buf);
    }
    try { f.chmodSync(shmPath, 0o664); } catch (e2) {}
    try {
        if (typeof chownFn === 'function') {
            chownFn(shmPath, uid, gid);
        } else if (process.getuid && process.getuid() === 0) {
            f.chownSync(shmPath, uid, gid);
        }
    } catch (e3) {}
    return { initialized: true, recreated: needInit, size: SHM_SIZE };
}

function readU64LE(buf, off) {
    return buf.readUInt32LE(off) + buf.readUInt32LE(off + 4) * 4294967296;
}

function readCStr(buf, off, maxLen) {
    var end = off;
    var limit = Math.min(buf.length, off + maxLen);
    while (end < limit && buf[end] !== 0) end++;
    if (end <= off) return '';
    return buf.slice(off, end).toString('utf8');
}

function decodeDiagFlags(mask) {
    var m = mask >>> 0;
    var names = [];
    if (m & 0x01) names.push('PROC_CALLED');
    if (m & 0x02) names.push('ORIG_DISABLED');
    if (m & 0x04) names.push('ORIG_ERR');
    if (m & 0x08) names.push('STALE_ASK');
    if (m & 0x10) names.push('NO_STREAMS');
    if (m & 0x20) names.push('RATE_MISMATCH');
    if (m & 0x40) names.push('ASK_ON');
    if (m & 0x80) names.push('MIXED_ANY');
    return names;
}

function readSmartxShmSnapshot(shmPath, fsMod) {
    var f = fsMod || fs;
    try {
        if (!f.existsSync(shmPath)) return { exists: false, valid: false };
        var buf = f.readFileSync(shmPath);
        if (!buf || buf.length < SHM_SIZE) {
            return { exists: true, valid: false, size: buf ? buf.length : 0 };
        }
        var magic = buf.readUInt32LE(SHM_OFF_MAGIC);
        var version = buf.readUInt32LE(SHM_OFF_VERSION);
        var structSize = buf.readUInt32LE(SHM_OFF_STRUCT_SIZE);
        var valid = (magic === SHM_MAGIC && version === SHM_VERSION && structSize === SHM_SIZE);
        var diagFlags = buf.readUInt8(149);
        return {
            exists: true,
            valid: valid,
            magic: '0x' + magic.toString(16),
            version: version,
            structSize: structSize,
            askSeq: buf.readUInt32LE(16),
            askFlags: buf.readUInt32LE(20),
            askMonoNs: readU64LE(buf, 24),
            ask: {
                on: buf.readUInt8(56),
                outputMode: buf.readUInt8(59),
                volume: buf.readUInt8(60),
                pingCh: buf.readUInt8(79)
            },
            statSeq: buf.readUInt32LE(96),
            stat: {
                pluginMonoNs: readU64LE(buf, 104),
                pluginPid: buf.readUInt32LE(112),
                sampleRate: buf.readUInt32LE(116),
                frameLength: buf.readUInt32LE(120),
                channels: buf.readUInt32LE(124),
                mixedBlocks: buf.readUInt32LE(128),
                maxBlockUs: buf.readUInt32LE(132),
                activeZones: buf.readUInt32LE(136),
                wrappedOk: buf.readUInt8(140),
                levelPct: buf.readUInt8(141),
                band1Pct: buf.readUInt8(142),
                band2Pct: buf.readUInt8(143),
                rearPct: buf.readUInt8(144),
                turboPct: buf.readUInt8(145),
                cutActive: buf.readUInt8(146),
                deltaPhase: buf.readUInt8(147),
                deltaTqPct: buf.readInt8(148),
                diagFlags: diagFlags,
                diagNames: decodeDiagFlags(diagFlags),
                lastOrigRc: buf.readUInt8(150),
                numStreams: buf.readUInt8(151),
                effRpm: Math.round(buf.readFloatLE(152) * 10) / 10,
                wrappedType: readCStr(buf, 156, 32),
                instanceName: readCStr(buf, 188, 64)
            }
        };
    } catch (e) {
        return { exists: false, valid: false, error: String(e && e.message ? e.message : e) };
    }
}

function setupIsolatedPluginDir(runDir, pluginSrc, fsMod) {
    var f = fsMod || fs;
    var pluginsDir = path.join(runDir, 'plugins');
    ensureDir(pluginsDir, 0o755, f);
    var entries = [];
    try {
        entries = f.readdirSync(pluginsDir);
    } catch (e) {}
    for (var i = 0; i < entries.length; i++) {
        var entryPath = path.join(pluginsDir, entries[i]);
        try { f.unlinkSync(entryPath); } catch (e2) {}
    }
    var dstPath = path.join(pluginsDir, 'libasd20d_smartx_plugin.so');
    // Stage temp file in runDir (outside plugins/) so plugins/ NEVER holds stray files.
    // Must be a regular file (DT_REG), NOT a symlink: Intel SmartX 4.0.23
    // IasModuleLoader::loadModules() has a bug (`if (realpath(...) != NULL) continue;`)
    // that silently skips every valid DT_LNK symlink.
    var tmpPath = path.join(runDir, '.libasd20d_smartx_plugin.so.tmp.' + String(process.pid));
    var data = f.readFileSync(pluginSrc);
    f.writeFileSync(tmpPath, data);
    try { f.chmodSync(tmpPath, 0o755); } catch (e3) {}
    f.renameSync(tmpPath, dstPath);
    try { f.chmodSync(dstPath, 0o755); } catch (e4) {}
    return { pluginsDir: pluginsDir, pluginPath: dstPath, linkPath: dstPath };
}

function buildPluginConf(cfg, state) {
    var gainNum = (typeof state.maxMixGain === 'number' && isFinite(state.maxMixGain)) ? state.maxMixGain : 0.70;
    var confText = '';
    try {
        var patcher = loadPatcher(cfg);
        if (patcher && typeof patcher.buildSmartxPluginConfig === 'function') {
            confText = patcher.buildSmartxPluginConfig({
                wrapType: 'mgu.mixer',
                origPlugin: cfg.oemPlugin,
                maxMixGain: gainNum,
                targetInstances: '65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix'
            });
            confText = confText.replace(/^shm_path=.*$/m, 'shm_path=' + cfg.shmPath);
        }
    } catch (e) {
        confText = '';
    }
    if (!confText) {
        confText = [
            '# Generated by ASD-20D asd20d-smartx-boot.js',
            'wrap_type=mgu.mixer',
            'orig_plugin=' + cfg.oemPlugin,
            'shm_path=' + cfg.shmPath,
            'mix_sample_rate=48000',
            'max_mix_gain=' + gainNum.toFixed(2),
            'target_instances=65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix',
            ''
        ].join('\n');
    }
    return confText;
}

function readPluginConfText(confPath, fsMod) {
    var f = fsMod || fs;
    if (!confPath) return '';
    try {
        var raw = f.readFileSync(confPath, 'utf8');
        return raw.length > 512 ? raw.slice(0, 512) : raw;
    } catch (e) {
        return '';
    }
}

function defaultSystemctlShow(unit) {
    try {
        var out = childProcess.execFileSync(
            'systemctl',
            ['show', '-p', 'ActiveState', '-p', 'SubState', '-p', 'NRestarts', '-p', 'MainPID', unit],
            { encoding: 'utf8', timeout: 5000 }
        );
        return parseSystemctlShow(out);
    } catch (e) {
        return { ActiveState: 'unknown', SubState: 'unknown', NRestarts: 0, MainPID: 0, error: String(e && e.message ? e.message : e) };
    }
}

function parseSystemctlShow(text) {
    var info = { ActiveState: 'unknown', SubState: 'unknown', NRestarts: 0, MainPID: 0 };
    var lines = String(text || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var eq = line.indexOf('=');
        if (eq <= 0) continue;
        var k = line.slice(0, eq).trim();
        var v = line.slice(eq + 1).trim();
        if (k === 'ActiveState') info.ActiveState = v;
        else if (k === 'SubState') info.SubState = v;
        else if (k === 'NRestarts') info.NRestarts = parseInt(v, 10) || 0;
        else if (k === 'MainPID') info.MainPID = parseInt(v, 10) || 0;
    }
    return info;
}

function isPluginMapped(pid, procDir, fsMod) {
    var f = fsMod || fs;
    if (!pid || pid <= 0) return false;
    try {
        var maps = f.readFileSync(path.join(procDir, String(pid), 'maps'), 'utf8');
        return maps.indexOf('libasd20d_smartx_plugin.so') !== -1;
    } catch (e) {
        return false;
    }
}

function readProcCmdline(pid, procDir, fsMod) {
    var f = fsMod || fs;
    if (!pid || pid <= 0) return '';
    try {
        var raw = f.readFileSync(path.join(procDir, String(pid), 'cmdline'), 'utf8');
        return String(raw || '').replace(/\0+/g, ' ').trim();
    } catch (e) {
        return '';
    }
}

function readProcSmartxEnv(pid, procDir, fsMod) {
    var f = fsMod || fs;
    var out = {};
    if (!pid || pid <= 0) return out;
    var allowed = {
        AUDIO_PLUGIN_DIR: true,
        ASD20D_PLUGIN_CONF: true,
        ASD20D_SMARTX_BIN: true
    };
    try {
        var raw = f.readFileSync(path.join(procDir, String(pid), 'environ'), 'utf8');
        var parts = String(raw || '').split('\0');
        for (var i = 0; i < parts.length; i++) {
            var entry = parts[i];
            var eq = entry.indexOf('=');
            if (eq <= 0) continue;
            var k = entry.slice(0, eq);
            if (allowed[k]) out[k] = entry.slice(eq + 1);
        }
    } catch (e) {}
    return out;
}

function readProcLoadedPlugins(pid, procDir, fsMod) {
    var f = fsMod || fs;
    var seen = {};
    var out = [];
    if (!pid || pid <= 0) return out;
    try {
        var maps = f.readFileSync(path.join(procDir, String(pid), 'maps'), 'utf8');
        var lines = String(maps || '').split(/\r?\n/);
        for (var i = 0; i < lines.length; i++) {
            var m = /(\/\S+\.so(?:\.\S+)?)\s*$/.exec(lines[i]);
            if (!m) continue;
            var p = m[1];
            if (!/plugin|mixer|asd20d|smartx/i.test(p)) continue;
            if (seen[p]) continue;
            seen[p] = true;
            out.push(p);
            if (out.length >= 20) break;
        }
    } catch (e) {}
    return out;
}

function prepare(opts) {
    var cfg = resolveOpts(opts);
    var f = cfg.fsMod;
    var at = cfg.nowIso();
    var bootId = readBootId(cfg.bootIdFile, f);

    // Fail-safe first: clear any stale runtime env files so early exit = 100% stock BMW.
    ensureDir(cfg.runDir, 0o755, f);
    disarmRuntime(cfg.runDir, f);

    var state = loadState(cfg.stateFile, f);
    var status = {
        version: VERSION,
        at: at,
        bootId: bootId,
        armed: false,
        pluginLoaded: false,
        confirmed: false,
        lowlatProfile: state.lowlatProfile,
        lowlatApplied: false,
        lowlatError: '',
        smartxChanges: 0,
        avbssChanges: 0,
        shmInitialized: false,
        shmError: '',
        unconfirmedBoots: state.unconfirmedBoots,
        enabled: state.enabled,
        disabledReason: state.disabledReason,
        reason: '',
        paths: {
            pluginSrc: cfg.pluginSrc,
            pluginFile: '',
            pluginLink: '',
            pluginConf: '',
            shmPath: cfg.shmPath,
            smartxBin: cfg.oemSmartxBin,
            avbssBin: cfg.oemAvbssBin
        }
    };

    // 1. Respect mgu-deploy safe mode.
    if (f.existsSync(cfg.safeModeFile) && !f.existsSync(cfg.safeModeLifted)) {
        status.reason = 'mgu_deploy_safe_mode';
        return writeStatus(cfg.runDir, status, f);
    }

    // 1a. One-time race-proof migration: force lowlatProfile='off' on any pre-0.5.7 state
    // (even if pre-reboot confirm() already stamped state.version). Never alters enabled/disabledReason.
    if (!state.lowlatMigratedToOff) {
        state.lowlatProfile = 'off';
        state.lowlatMigratedToOff = true;
        status.lowlatProfile = 'off';
        saveState(cfg.stateFile, state, f);
    }

    // 1b. Reset boot-guard strikes on version upgrade (unless manually disabled or restored to stock).
    if (state.version !== VERSION &&
        state.disabledReason !== 'manual_disable' &&
        state.disabledReason !== 'user_system_restore') {
        state.version = VERSION;
        state.enabled = true;
        state.lowlatMigratedToOff = true;
        state.unconfirmedBoots = 0;
        state.disabledReason = '';
        saveState(cfg.stateFile, state, f);
        status.enabled = true;
        status.unconfirmedBoots = 0;
        status.disabledReason = '';
    }

    // 2. Respect explicit disable, user system restore, or prior auto-disable.
    if (!state.enabled) {
        status.reason = state.disabledReason || 'disabled';
        if (state.disabledReason === 'user_system_restore') {
            status.restored = true;
            status.rebootRecommended = false;
        }
        return writeStatus(cfg.runDir, status, f);
    }

    // 3. 2-strike boot guard.
    var isNewBoot = !bootId || state.lastBootId !== bootId;
    if (state.unconfirmedBoots >= 2 && isNewBoot) {
        state.enabled = false;
        state.disabledReason = 'boot_guard_2_strikes';
        saveState(cfg.stateFile, state, f);
        status.enabled = false;
        status.disabledReason = state.disabledReason;
        status.unconfirmedBoots = state.unconfirmedBoots;
        status.reason = 'boot_guard_2_strikes';
        return writeStatus(cfg.runDir, status, f);
    }
    if (isNewBoot || state.unconfirmedBoots === 0) {
        state.unconfirmedBoots += 1;
        state.lastBootId = bootId;
        saveState(cfg.stateFile, state, f);
        status.unconfirmedBoots = state.unconfirmedBoots;
    }

    // 4. Preflight validation before arming anything.
    if (!isValidX64Elf(cfg.pluginSrc, f)) {
        status.reason = 'preflight_failed:invalid_plugin_elf';
        return writeStatus(cfg.runDir, status, f);
    }
    if (!f.existsSync(cfg.oemPlugin)) {
        status.reason = 'preflight_failed:missing_oem_plugin';
        return writeStatus(cfg.runDir, status, f);
    }
    if (!f.existsSync(cfg.smartxLib)) {
        status.reason = 'preflight_failed:missing_smartx_lib';
        return writeStatus(cfg.runDir, status, f);
    }
    if (!f.existsSync(cfg.oemSmartxBin)) {
        status.reason = 'preflight_failed:missing_smartx_bin';
        return writeStatus(cfg.runDir, status, f);
    }
    if (!f.existsSync(cfg.oemAvbssBin)) {
        status.reason = 'preflight_failed:missing_avbss_bin';
        return writeStatus(cfg.runDir, status, f);
    }

    // 5. Create isolated AUDIO_PLUGIN_DIR containing ONLY libasd20d_smartx_plugin.so (regular file).
    var pluginDirInfo = setupIsolatedPluginDir(cfg.runDir, cfg.pluginSrc, f);
    status.paths.pluginFile = pluginDirInfo.pluginPath;
    status.paths.pluginLink = pluginDirInfo.pluginPath;

    // 6. Write runtime plugin.conf.
    var pluginConfPath = path.join(cfg.runDir, 'plugin.conf');
    writeFileAtomic(pluginConfPath, buildPluginConf(cfg, state), 0o644, f);
    status.paths.pluginConf = pluginConfPath;
    status.pluginConfText = readPluginConfText(pluginConfPath, f);

    // 7. Pre-create & initialize 256-byte SHM bridge (nobody:ent_audio 0664).
    try {
        var ids = lookupUidGid(cfg.passwdFile, cfg.groupFile, 'nobody', 'ent_audio', f);
        initSmartxShmFile(cfg.shmPath, ids.uid, ids.gid, f, cfg.chownFn);
        status.shmInitialized = true;
    } catch (shmErr) {
        status.shmInitialized = false;
        status.shmError = String(shmErr && shmErr.message ? shmErr.message : shmErr);
    }

    // 8. Patch tmpfs copies of SmartXMGU.bin & AVBSourceSinkMGU.bin when lowlat enabled.
    var smartxBinPath = cfg.oemSmartxBin;
    var avbssBinPath = cfg.oemAvbssBin;
    if (state.lowlatProfile === 'fast' || state.lowlatProfile === 'ultra') {
        try {
            var patcher = loadPatcher(cfg);
            var sxOrig = f.readFileSync(cfg.oemSmartxBin);
            var avOrig = f.readFileSync(cfg.oemAvbssBin);
            var sxPatched = patcher.patchSmartXMGU(sxOrig, state.lowlatProfile);
            var avPatched = patcher.patchAVBSourceSinkMGU(avOrig, state.lowlatProfile);
            var tmpSx = path.join(cfg.runDir, 'SmartXMGU.bin');
            var tmpAv = path.join(cfg.runDir, 'AVBSourceSinkMGU.bin');
            writeFileAtomic(tmpSx, sxPatched.buffer, 0o644, f);
            writeFileAtomic(tmpAv, avPatched.buffer, 0o644, f);
            smartxBinPath = tmpSx;
            avbssBinPath = tmpAv;
            status.lowlatApplied = true;
            status.smartxChanges = sxPatched.changes.length;
            status.avbssChanges = avPatched.changes.length;
        } catch (llErr) {
            status.lowlatApplied = false;
            status.lowlatError = String(llErr && llErr.message ? llErr.message : llErr);
            smartxBinPath = cfg.oemSmartxBin;
            avbssBinPath = cfg.oemAvbssBin;
        }
    } else {
        unlinkIfExists(path.join(cfg.runDir, 'SmartXMGU.bin'), f);
        unlinkIfExists(path.join(cfg.runDir, 'AVBSourceSinkMGU.bin'), f);
    }
    status.paths.smartxBin = smartxBinPath;
    status.paths.avbssBin = avbssBinPath;

    // 9. Write systemd EnvironmentFile drop-ins in tmpfs.
    var alsaEnv = [
        'AUDIO_PLUGIN_DIR=' + pluginDirInfo.pluginsDir,
        'ASD20D_PLUGIN_CONF=' + pluginConfPath,
        'ASD20D_SMARTX_BIN=' + smartxBinPath,
        ''
    ].join('\n');
    writeFileAtomic(path.join(cfg.runDir, 'alsaroutingadapters.env'), alsaEnv, 0o644, f);

    if (status.lowlatApplied) {
        var avbssEnv = [
            'ASD20D_AVBSS_BIN=' + avbssBinPath,
            ''
        ].join('\n');
        writeFileAtomic(path.join(cfg.runDir, 'avbsourcesinkcontroller.env'), avbssEnv, 0o644, f);
    }

    status.armed = true;
    status.reason = 'armed';
    return writeStatus(cfg.runDir, status, f);
}

function confirm(opts) {
    var cfg = resolveOpts(opts);
    var f = cfg.fsMod;
    var bootId = readBootId(cfg.bootIdFile, f);
    var state = loadState(cfg.stateFile, f);
    var status = loadStatus(cfg.runDir, f) || {
        version: VERSION,
        at: cfg.nowIso(),
        bootId: bootId,
        armed: false,
        pluginLoaded: false,
        confirmed: false,
        lowlatProfile: state.lowlatProfile,
        lowlatApplied: false,
        unconfirmedBoots: state.unconfirmedBoots,
        enabled: state.enabled,
        disabledReason: state.disabledReason,
        reason: 'no_prepare_status'
    };

    var alsaEnvPath = path.join(cfg.runDir, 'alsaroutingadapters.env');
    var wasArmed = Boolean(status.armed || f.existsSync(alsaEnvPath));
    var alsaState = cfg.systemctlShow('alsaroutingadapters.service');
    var avbssState = cfg.systemctlShow('avbsourcesinkcontroller.service');
    var pluginLoaded = isPluginMapped(alsaState.MainPID, cfg.procDir, f);

    status.alsaState = alsaState;
    status.avbssState = avbssState;
    status.pluginLoaded = pluginLoaded;
    status.alsaCmdline = readProcCmdline(alsaState.MainPID, cfg.procDir, f);
    status.avbssCmdline = readProcCmdline(avbssState.MainPID, cfg.procDir, f);
    status.alsaEnv = readProcSmartxEnv(alsaState.MainPID, cfg.procDir, f);
    status.loadedPlugins = readProcLoadedPlugins(alsaState.MainPID, cfg.procDir, f);
    status.pluginConfText = readPluginConfText(path.join(cfg.runDir, 'plugin.conf'), f);
    status.shm = readSmartxShmSnapshot(cfg.shmPath, f);

    if (!wasArmed) {
        status.confirmed = false;
        return writeStatus(cfg.runDir, status, f);
    }

    if (alsaState.ActiveState === 'failed' || alsaState.NRestarts > 0) {
        disarmRuntime(cfg.runDir, f);
        state.enabled = false;
        state.disabledReason = 'alsaroutingadapters_crash';
        saveState(cfg.stateFile, state, f);
        status.armed = false;
        status.confirmed = false;
        status.enabled = false;
        status.disabledReason = state.disabledReason;
        status.reason = 'alsaroutingadapters_crash';
        return writeStatus(cfg.runDir, status, f);
    }

    if (alsaState.ActiveState === 'active' &&
        alsaState.SubState === 'running' &&
        alsaState.NRestarts === 0 &&
        pluginLoaded) {
        if (status && status.version === VERSION) {
            state.version = VERSION;
        }
        state.unconfirmedBoots = 0;
        state.confirmedBootId = bootId;
        state.disabledReason = '';
        saveState(cfg.stateFile, state, f);
        status.confirmed = true;
        status.confirmedAt = cfg.nowIso();
        status.unconfirmedBoots = 0;
        status.disabledReason = '';
        status.reason = 'confirmed';
        return writeStatus(cfg.runDir, status, f);
    }

    status.confirmed = false;
    status.reason = pluginLoaded ? 'waiting_for_active_state' : 'plugin_not_mapped';
    return writeStatus(cfg.runDir, status, f);
}

function setEnabled(profileArg, opts) {
    var cfg = resolveOpts(opts);
    var state = loadState(cfg.stateFile, cfg.fsMod);
    var prof = profileArg ? String(profileArg).trim().toLowerCase() : state.lowlatProfile;
    if (prof !== 'fast' && prof !== 'ultra' && prof !== 'off') {
        throw new Error('invalid lowlat profile: ' + prof + ' (expected fast|ultra|off)');
    }
    state.version = VERSION;
    state.enabled = true;
    state.lowlatProfile = prof;
    state.lowlatMigratedToOff = true;
    state.unconfirmedBoots = 0;
    state.disabledReason = '';
    return saveState(cfg.stateFile, state, cfg.fsMod);
}

function setDisabled(reason, opts) {
    var cfg = resolveOpts(opts);
    var state = loadState(cfg.stateFile, cfg.fsMod);
    state.enabled = false;
    state.disabledReason = reason || 'manual_disable';
    saveState(cfg.stateFile, state, cfg.fsMod);
    disarmRuntime(cfg.runDir, cfg.fsMod);
    var status = loadStatus(cfg.runDir, cfg.fsMod) || { version: VERSION };
    status.armed = false;
    status.confirmed = false;
    status.enabled = false;
    status.disabledReason = state.disabledReason;
    status.reason = state.disabledReason;
    writeStatus(cfg.runDir, status, cfg.fsMod);
    return state;
}

function disarm(opts) {
    var cfg = resolveOpts(opts);
    disarmRuntime(cfg.runDir, cfg.fsMod);
    var status = loadStatus(cfg.runDir, cfg.fsMod);
    if (status) {
        status.armed = false;
        status.confirmed = false;
        status.reason = 'manual_disarm';
        writeStatus(cfg.runDir, status, cfg.fsMod);
    }
    return { disarmed: true };
}

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function removeFileIfExists(p, removedFiles, fsMod) {
    var f = fsMod || fs;
    try {
        if (f.existsSync(p)) {
            f.unlinkSync(p);
            removedFiles.push(p);
            return true;
        }
    } catch (e) {}
    return false;
}

function removeDirIfEmpty(dirPath, fsMod) {
    var f = fsMod || fs;
    try {
        if (!f.existsSync(dirPath)) return false;
        var entries = f.readdirSync(dirPath);
        if (entries.length === 0) {
            f.rmdirSync(dirPath);
            return true;
        }
    } catch (e) {}
    return false;
}

function zeroShmAskOn(shmPath, fsMod) {
    var f = fsMod || fs;
    var fd = -1;
    try {
        if (!f.existsSync(shmPath)) return;
        fd = f.openSync(shmPath, 'r+');
        var hdr = Buffer.alloc(SHM_SIZE);
        var got = f.readSync(fd, hdr, 0, SHM_SIZE, 0);
        if (got >= 60 &&
            hdr.readUInt32LE(SHM_OFF_MAGIC) === SHM_MAGIC &&
            hdr.readUInt32LE(SHM_OFF_VERSION) === SHM_VERSION) {
            var seqBuf = Buffer.alloc(4);
            var curSeq = hdr.readUInt32LE(SHM_OFF_ASK_SEQ) >>> 0;
            var nextSeq = ((curSeq & ~1) + 2) >>> 0;
            seqBuf.writeUInt32LE(nextSeq, 0);
            var zeroByte = Buffer.alloc(1);
            zeroByte[0] = 0;
            f.writeSync(fd, zeroByte, 0, 1, SHM_OFF_ASK_ON);
            f.writeSync(fd, seqBuf, 0, 4, SHM_OFF_ASK_SEQ);
        }
    } catch (e) {
    } finally {
        if (fd >= 0) {
            try { f.closeSync(fd); } catch (e2) {}
        }
    }
}

function restoreSystem(opts) {
    var cfg = resolveOpts(opts);
    var f = cfg.fsMod;
    var at = cfg.nowIso();
    var bootId = readBootId(cfg.bootIdFile, f);
    var removedFiles = [];
    var restoredBackups = [];
    var restoreErrors = [];

    // 1. Remove trigger request file if present.
    unlinkIfExists(cfg.restoreRequestFile, f);

    // 2. Persist disabled state so subsequent boots stay 100% stock BMW.
    var state = loadState(cfg.stateFile, f);
    state.version = VERSION;
    state.enabled = false;
    state.unconfirmedBoots = 0;
    state.disabledReason = 'user_system_restore';
    saveState(cfg.stateFile, state, f);

    // 3. Silence any active in-memory plugin (ask.on=0) and unlink SHM bridge.
    if (f.existsSync(cfg.shmPath)) {
        zeroShmAskOn(cfg.shmPath, f);
        removeFileIfExists(cfg.shmPath, removedFiles, f);
    }

    // 4. Remove runtime tmpfs override files and isolated plugin copy.
    var runtimeFiles = [
        'alsaroutingadapters.env',
        'avbsourcesinkcontroller.env',
        'SmartXMGU.bin',
        'AVBSourceSinkMGU.bin',
        'plugin.conf'
    ];
    for (var ri = 0; ri < runtimeFiles.length; ri++) {
        removeFileIfExists(path.join(cfg.runDir, runtimeFiles[ri]), removedFiles, f);
    }
    var pluginsDir = path.join(cfg.runDir, 'plugins');
    removeFileIfExists(path.join(pluginsDir, 'libasd20d_smartx_plugin.so'), removedFiles, f);
    removeDirIfEmpty(pluginsDir, f);

    // 5. Remove systemd drop-ins ONLY if they carry the '# ASD-20D' signature.
    var dropinUnits = ['alsaroutingadapters.service.d', 'avbsourcesinkcontroller.service.d'];
    for (var di = 0; di < dropinUnits.length; di++) {
        var unitDropinDir = path.join(cfg.systemdDir, dropinUnits[di]);
        var dropinPath = path.join(unitDropinDir, '60-asd20d.conf');
        try {
            if (f.existsSync(dropinPath)) {
                var txt = String(f.readFileSync(dropinPath, 'utf8') || '');
                if (txt.indexOf('# ASD-20D') >= 0) {
                    f.unlinkSync(dropinPath);
                    removedFiles.push(dropinPath);
                    removeDirIfEmpty(unitDropinDir, f);
                }
            }
        } catch (dropErr) {
            restoreErrors.push(dropinPath + ': ' + String(dropErr && dropErr.message ? dropErr.message : dropErr));
        }
    }

    // 6. Remove legacy /etc/asd20d-smartx-plugin.conf ONLY if it references asd20d.
    try {
        if (cfg.legacyPluginConf && f.existsSync(cfg.legacyPluginConf)) {
            var legTxt = String(f.readFileSync(cfg.legacyPluginConf, 'utf8') || '');
            if (/asd20d/i.test(legTxt)) {
                f.unlinkSync(cfg.legacyPluginConf);
                removedFiles.push(cfg.legacyPluginConf);
            }
        }
    } catch (legErr) {
        restoreErrors.push(cfg.legacyPluginConf + ': ' + String(legErr && legErr.message ? legErr.message : legErr));
    }

    // 7. Restore any SHA-256-verified low-latency protobuf backups from disk.
    for (var bi = 0; bi < cfg.backupDirs.length; bi++) {
        var bDir = cfg.backupDirs[bi];
        var manifestPath = path.join(bDir, 'backup-manifest.json');
        if (!f.existsSync(manifestPath)) continue;
        var manifest;
        try {
            manifest = JSON.parse(f.readFileSync(manifestPath, 'utf8'));
        } catch (mErr) {
            restoreErrors.push(manifestPath + ': ' + String(mErr && mErr.message ? mErr.message : mErr));
            continue;
        }
        var files = manifest && Array.isArray(manifest.files) ? manifest.files : [];
        for (var fi = 0; fi < files.length; fi++) {
            var entry = files[fi];
            if (!entry || !entry.name || !entry.targetPath) continue;
            var bakPath = path.join(bDir, entry.name);
            try {
                if (!f.existsSync(bakPath)) {
                    restoreErrors.push(bakPath + ': missing backup file');
                    continue;
                }
                var bakBuf = f.readFileSync(bakPath);
                if (entry.origSha256) {
                    var actualSha = sha256Hex(bakBuf);
                    if (actualSha !== entry.origSha256) {
                        restoreErrors.push(bakPath + ': sha256 mismatch (' + actualSha.slice(0, 12) + ' != ' + String(entry.origSha256).slice(0, 12) + ')');
                        continue;
                    }
                }
                ensureDir(path.dirname(entry.targetPath), 0o755, f);
                f.writeFileSync(entry.targetPath, bakBuf);
                restoredBackups.push({
                    name: entry.name,
                    targetPath: entry.targetPath,
                    origSha256: entry.origSha256 || sha256Hex(bakBuf)
                });
            } catch (fErr) {
                restoreErrors.push(entry.targetPath + ': ' + String(fErr && fErr.message ? fErr.message : fErr));
            }
        }
    }

    // 8. Reload systemd manager ONLY (NEVER restart alsaroutingadapters / avbsourcesinkcontroller).
    var daemonReloaded = false;
    try {
        cfg.systemctlRun(['daemon-reload']);
        daemonReloaded = true;
    } catch (srErr) {
        restoreErrors.push('systemctl daemon-reload: ' + String(srErr && srErr.message ? srErr.message : srErr));
    }

    // 9. Persist restore report to status.json for UI confirmation.
    var status = {
        version: VERSION,
        at: at,
        bootId: bootId,
        armed: false,
        pluginLoaded: false,
        confirmed: false,
        lowlatProfile: state.lowlatProfile,
        lowlatApplied: false,
        shmInitialized: false,
        unconfirmedBoots: 0,
        enabled: false,
        restored: true,
        restoredAt: at,
        disabledReason: 'user_system_restore',
        reason: 'user_system_restore',
        rebootRecommended: true,
        removedFiles: removedFiles,
        restoredBackups: restoredBackups,
        restoreErrors: restoreErrors,
        daemonReloaded: daemonReloaded
    };
    return writeStatus(cfg.runDir, status, f);
}

function restoreIfRequested(opts) {
    var cfg = resolveOpts(opts);
    if (!cfg.fsMod.existsSync(cfg.restoreRequestFile)) {
        return { requested: false };
    }
    var result = restoreSystem(opts);
    return { requested: true, result: result };
}

function activate(opts) {
    var cfg = resolveOpts(opts);
    try {
        if (cfg.fsMod.existsSync(cfg.stateFile)) {
            var state = loadState(cfg.stateFile, cfg.fsMod);
            if (!state.lowlatMigratedToOff) {
                state.lowlatProfile = 'off';
                state.lowlatMigratedToOff = true;
                saveState(cfg.stateFile, state, cfg.fsMod);
            }
        }
    } catch (e) {}
    return {
        reboot: 'Restart MGU to apply ASD-20D SmartX audio plugin on stock 1024x3 routing',
        status: 'asd20d-engine ' + VERSION + ' ready; MGU restart required'
    };
}

function deactivate(opts) {
    var cfg = resolveOpts(opts);
    var f = cfg.fsMod;
    try {
        if (f.existsSync(cfg.shmPath)) {
            zeroShmAskOn(cfg.shmPath, f);
        }
    } catch (e) {}
    try {
        disarmRuntime(cfg.runDir, f);
    } catch (e2) {}

    var loaded = false;
    try {
        var alsaState = cfg.systemctlShow('alsaroutingadapters.service');
        if (alsaState && alsaState.MainPID > 0 && isPluginMapped(alsaState.MainPID, cfg.procDir, f)) {
            loaded = true;
        }
    } catch (e3) {}
    if (!loaded) {
        try {
            var st = loadStatus(cfg.runDir, f);
            if (st && st.pluginLoaded === true) {
                loaded = true;
            }
        } catch (e4) {}
    }

    if (loaded) {
        return {
            reboot: 'Restart MGU to unload ASD-20D SmartX audio plugin',
            status: 'asd20d-engine disarmed; MGU restart required'
        };
    }
    return {
        status: 'asd20d-engine already inactive'
    };
}

function getStatus(opts) {
    var cfg = resolveOpts(opts);
    return {
        state: loadState(cfg.stateFile, cfg.fsMod),
        status: loadStatus(cfg.runDir, cfg.fsMod)
    };
}

function runCli(argv) {
    var cmd = argv[2] || 'status';
    if (cmd === 'activate') {
        console.log(JSON.stringify(activate()));
        return 0;
    }
    if (cmd === 'deactivate') {
        console.log(JSON.stringify(deactivate()));
        return 0;
    }
    if (cmd === 'prepare') {
        try {
            var prepRes = prepare();
            console.log(JSON.stringify(prepRes));
        } catch (err) {
            try { disarmRuntime(DEFAULT_PATHS.runDir, fs); } catch (e2) {}
            console.error('asd20d-smartx-boot prepare warning: ' + String(err && err.message ? err.message : err));
        }
        return 0;
    }
    if (cmd === 'confirm') {
        try {
            var confRes = confirm();
            console.log(JSON.stringify(confRes));
        } catch (err2) {
            console.error('asd20d-smartx-boot confirm warning: ' + String(err2 && err2.message ? err2.message : err2));
        }
        return 0;
    }
    if (cmd === 'restore') {
        console.log(JSON.stringify(restoreSystem(), null, 2));
        return 0;
    }
    if (cmd === 'restore-if-requested') {
        try {
            var rr = restoreIfRequested();
            console.log(JSON.stringify(rr));
        } catch (err3) {
            console.error('asd20d-smartx-boot restore-if-requested warning: ' + String(err3 && err3.message ? err3.message : err3));
        }
        return 0;
    }
    if (cmd === 'status') {
        console.log(JSON.stringify(getStatus(), null, 2));
        return 0;
    }
    if (cmd === 'enable') {
        console.log(JSON.stringify(setEnabled(argv[3]), null, 2));
        return 0;
    }
    if (cmd === 'disable') {
        console.log(JSON.stringify(setDisabled('manual_disable'), null, 2));
        return 0;
    }
    if (cmd === 'disarm') {
        console.log(JSON.stringify(disarm(), null, 2));
        return 0;
    }
    console.error('Usage: asd20d-smartx-boot.js <activate|deactivate|prepare|confirm|status|enable [fast|ultra|off]|disable|disarm|restore|restore-if-requested>');
    return 1;
}

if (require.main === module) {
    process.exit(runCli(process.argv));
}

module.exports = {
    VERSION: VERSION,
    SHM_SIZE: SHM_SIZE,
    SHM_MAGIC: SHM_MAGIC,
    SHM_VERSION: SHM_VERSION,
    DEFAULT_PATHS: DEFAULT_PATHS,
    DEFAULT_STATE: DEFAULT_STATE,
    isValidX64Elf: isValidX64Elf,
    lookupUidGid: lookupUidGid,
    initSmartxShmFile: initSmartxShmFile,
    decodeDiagFlags: decodeDiagFlags,
    readSmartxShmSnapshot: readSmartxShmSnapshot,
    disarmRuntime: disarmRuntime,
    parseSystemctlShow: parseSystemctlShow,
    activate: activate,
    deactivate: deactivate,
    prepare: prepare,
    confirm: confirm,
    setEnabled: setEnabled,
    setDisabled: setDisabled,
    disarm: disarm,
    restoreSystem: restoreSystem,
    restoreIfRequested: restoreIfRequested,
    getStatus: getStatus,
    runCli: runCli
};
