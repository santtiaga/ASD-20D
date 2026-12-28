'use strict';
// SPDX-License-Identifier: MIT
// Read-only MGU audio bus probe for BMW HU_MGU (iDrive 7/8):
//   - Scans /dev/shm for avb_* and smartx_* endpoint metadata (no PCM open, no ringbuffer reads)
//   - Scans /proc for running audio daemons
//   - Lists ALSA/AudioManager config directories and active /proc/asound hw_params
//   - Queries GENIVI AudioManager CommandControl read-only via route.inspectAll()
//   - Optional atomic JSON export to dataDir/asd20d-audio-probe.json (0600)
// Strict Node 8 / ES2017 compatible.
var fsDefault = require('fs');
var path = require('path');
var ramAvbTest = require('./ram_avb_test');

var SHM_CAP = 512;
var PROC_CAP = 1500;
var CFG_CAP = 40;
var MAX_JSON_BYTES = 131072;
var REPORT_FILE = 'asd20d-audio-probe.json';

var CONFIG_DIRS = [
    '/usr/share/audiomanager',
    '/etc/mediaconfig',
    '/etc/alsa/conf.d',
    '/usr/share/alsa/alsa.conf.d'
];

var SHM_RE = /^(avb|smartx)_([A-Za-z0-9_.-]{1,140})_(connection|ringbuffer)$/;
var DAEMON_RE = /^(AudioManager|AlsaRoutingAdap|avb_streamhandl|AVBSourceSinkC|mediaddpserver|mediaengine|mediaapp|carplay|waveplayer|asd20d-engine)/i;
var SRC_PRIORITY_RE = /OAP|CarLife|CarPlay|MediaSink|Overlay|Interrupt|Multi|PDC|Gong|Nav/i;
var SINK_ACCENT_RE = /Front|Main|Input|Rear|Multi/i;
var SRC_ACCENT_RE = /OAP|CarLife|MediaSink|Overlay|Interrupt/i;

function trunc(str, maxLen) {
    var s = String(str === undefined || str === null ? '' : str).replace(/[\r\n\t]+/g, ' ');
    var lim = maxLen > 3 ? maxLen : 4;
    if (s.length <= lim) return s;
    return s.slice(0, lim - 3) + '...';
}

function splitChunks(str, maxLen) {
    var s = String(str || '');
    var out = [];
    if (!s) return out;
    var parts = s.split(', ');
    var cur = '';
    for (var i = 0; i < parts.length; i++) {
        var piece = parts[i];
        if (!cur) {
            cur = piece.length <= maxLen ? piece : trunc(piece, maxLen);
        } else if (cur.length + 2 + piece.length <= maxLen) {
            cur += ', ' + piece;
        } else {
            out.push(cur);
            cur = piece.length <= maxLen ? piece : trunc(piece, maxLen);
        }
    }
    if (cur) out.push(cur);
    return out;
}

function makePathHelper(root) {
    var r = root ? String(root) : '';
    return function pjoin(absPath) {
        if (!r) return absPath;
        return path.join(r, String(absPath).replace(/^\/+/, ''));
    };
}

function safeReaddir(fsMod, p) {
    try {
        var list = fsMod.readdirSync(p);
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

function safeStat(fsMod, p) {
    try {
        return fsMod.statSync(p);
    } catch (e) {
        return null;
    }
}

function safeRead(fsMod, p, maxBytes) {
    var fd;
    try {
        fd = fsMod.openSync(p, 'r');
        var size = maxBytes || 2048;
        var buf = Buffer.alloc(size);
        var total = 0;
        while (total < size) {
            var n = fsMod.readSync(fd, buf, total, size - total, null);
            if (!n || n <= 0) break;
            total += n;
        }
        return buf.toString('utf8', 0, total);
    } catch (e) {
        return null;
    } finally {
        if (fd !== undefined) {
            try { fsMod.closeSync(fd); } catch (e2) {}
        }
    }
}

function endpointPriority(kind, name) {
    if (kind === 'AVB') {
        if (/MULTICHANNEL|COMBINED/i.test(name)) return 0;
        return 1;
    }
    if (/COMBINED_STEREO_MULTICHANNEL|MULTICHANNEL/i.test(name)) return 2;
    if (/Overlay|Interrupt|CarLife|CarPlay|MediaSink|OAP/i.test(name)) return 3;
    return 4;
}

function scanShm(fsMod, pjoin) {
    var dirPath = pjoin('/dev/shm');
    var entries = safeReaddir(fsMod, dirPath);
    if (entries.length > SHM_CAP) entries = entries.slice(0, SHM_CAP);

    var map = {};
    var keys = [];
    for (var i = 0; i < entries.length; i++) {
        var fname = entries[i];
        var m = SHM_RE.exec(fname);
        if (!m) continue;
        var prefix = m[1];
        var base = m[2];
        var kindTag = m[3];
        var key = prefix + '_' + base;
        var st = safeStat(fsMod, path.join(dirPath, fname));
        if (!map[key]) {
            var kind = prefix === 'avb' ? 'AVB' : 'SMARTX';
            var dirLabel = '-';
            if (/_p$/.test(base)) dirLabel = 'PLAY';
            else if (/_c$/.test(base)) dirLabel = 'CAP';
            map[key] = {
                kind: kind,
                name: base,
                dir: dirLabel,
                hasConn: false,
                hasRing: false,
                ringBytes: 0,
                gid: st && typeof st.gid === 'number' ? st.gid : null,
                mode: st && typeof st.mode === 'number' ? (st.mode & 511).toString(8) : '?',
                priority: endpointPriority(kind, base)
            };
            keys.push(key);
        }
        var rec = map[key];
        if (kindTag === 'connection') {
            rec.hasConn = true;
            if (rec.gid === null && st && typeof st.gid === 'number') rec.gid = st.gid;
            if (rec.mode === '?' && st && typeof st.mode === 'number') rec.mode = (st.mode & 511).toString(8);
        } else if (kindTag === 'ringbuffer') {
            rec.hasRing = true;
            if (st && typeof st.size === 'number') rec.ringBytes = st.size;
            if (rec.gid === null && st && typeof st.gid === 'number') rec.gid = st.gid;
            if (rec.mode === '?' && st && typeof st.mode === 'number') rec.mode = (st.mode & 511).toString(8);
        }
    }

    var list = [];
    for (var j = 0; j < keys.length; j++) list.push(map[keys[j]]);
    list.sort(function (a, b) {
        if (a.priority !== b.priority) return a.priority - b.priority;
        if (a.name < b.name) return -1;
        if (a.name > b.name) return 1;
        return 0;
    });

    var avbCount = 0;
    var smartxCount = 0;
    var hasCombined8ch = false;
    var hasAvbMulti = false;
    var hasAvbStereo = false;
    var hasOverlay = false;
    var hasCarLife = false;
    var hasCarPlay = false;
    var combinedEndpoint = null;

    for (var k = 0; k < list.length; k++) {
        var ep = list[k];
        if (ep.kind === 'AVB') {
            avbCount++;
            if (/MULTICHANNEL/i.test(ep.name)) hasAvbMulti = true;
            if (/STEREO/i.test(ep.name)) hasAvbStereo = true;
        } else {
            smartxCount++;
            if (/Overlay/i.test(ep.name)) hasOverlay = true;
            if (/CarLife/i.test(ep.name)) hasCarLife = true;
            if (/CarPlay/i.test(ep.name)) hasCarPlay = true;
        }
        if (/COMBINED_STEREO_MULTICHANNEL/i.test(ep.name)) {
            hasCombined8ch = true;
            if (!combinedEndpoint) combinedEndpoint = ep;
        }
    }

    return {
        endpoints: list,
        avbCount: avbCount,
        smartxCount: smartxCount,
        hasCombined8ch: hasCombined8ch,
        combinedEndpoint: combinedEndpoint,
        hasAvbMulti: hasAvbMulti,
        hasAvbStereo: hasAvbStereo,
        hasOverlay: hasOverlay,
        hasCarLife: hasCarLife,
        hasCarPlay: hasCarPlay
    };
}

function scanDaemons(fsMod, pjoin) {
    var procDir = pjoin('/proc');
    var entries = safeReaddir(fsMod, procDir);
    var seen = {};
    var found = [];
    var checked = 0;
    for (var i = 0; i < entries.length && checked < PROC_CAP; i++) {
        var name = entries[i];
        if (!/^[0-9]{1,8}$/.test(name)) continue;
        checked++;
        var comm = safeRead(fsMod, path.join(procDir, name, 'comm'), 64);
        if (!comm) continue;
        var clean = comm.replace(/[\r\n]+/g, '').trim();
        if (!clean || !DAEMON_RE.test(clean)) continue;
        if (!seen[clean]) {
            seen[clean] = true;
            found.push(clean);
        }
    }
    found.sort();
    return found;
}

function scanAlsaAndConfigs(fsMod, pjoin) {
    var alsaLib = !!safeStat(fsMod, pjoin('/usr/lib/libasound.so.2'));
    var smartxLib = !!safeStat(fsMod, pjoin('/usr/lib/alsa-lib/libasound_module_pcm_smartx.so'));

    var configDirs = {};
    for (var i = 0; i < CONFIG_DIRS.length; i++) {
        var d = CONFIG_DIRS[i];
        var files = safeReaddir(fsMod, pjoin(d));
        files.sort();
        if (files.length > CFG_CAP) files = files.slice(0, CFG_CAP);
        configDirs[d] = files;
    }

    var cardsRaw = safeRead(fsMod, pjoin('/proc/asound/cards'), 2048) || '';
    var pcmRaw = safeRead(fsMod, pjoin('/proc/asound/pcm'), 2048) || '';
    var cards = cardsRaw.split('\n').map(function (l) { return l.trim(); }).filter(Boolean).slice(0, 8);
    var pcm = pcmRaw.split('\n').map(function (l) { return l.trim(); }).filter(Boolean).slice(0, 8);

    var activeHw = [];
    var asoundDir = pjoin('/proc/asound');
    var cardDirs = safeReaddir(fsMod, asoundDir).filter(function (n) { return /^card[0-9]{1,3}$/.test(n); }).slice(0, 16);
    for (var c = 0; c < cardDirs.length && activeHw.length < 24; c++) {
        var cardPath = path.join(asoundDir, cardDirs[c]);
        var pcmDirs = safeReaddir(fsMod, cardPath).filter(function (n) { return /^pcm[0-9]{1,3}p$/.test(n); }).slice(0, 16);
        for (var p = 0; p < pcmDirs.length && activeHw.length < 24; p++) {
            var pcmPath = path.join(cardPath, pcmDirs[p]);
            var subs = safeReaddir(fsMod, pcmPath).filter(function (n) { return /^sub[0-9]{1,3}$/.test(n); }).slice(0, 8);
            for (var s = 0; s < subs.length && activeHw.length < 24; s++) {
                var hw = safeRead(fsMod, path.join(pcmPath, subs[s], 'hw_params'), 1024);
                if (!hw) continue;
                var fm = /^format:\s*([A-Z0-9_]{1,24})$/m.exec(hw);
                var ac = /^access:\s*([A-Z0-9_]{1,30})$/m.exec(hw);
                var ch = /^channels:\s*([0-9]{1,2})$/m.exec(hw);
                var rt = /^rate:\s*([0-9]{1,7})(?: |$)/m.exec(hw);
                if (fm && ch && rt) {
                    activeHw.push({
                        device: cardDirs[c] + '/' + pcmDirs[p] + '/' + subs[s],
                        format: fm[1],
                        access: ac ? ac[1] : '?',
                        channels: Number(ch[1]),
                        rate: Number(rt[1])
                    });
                }
            }
        }
    }

    return {
        alsaLib: alsaLib,
        smartxLib: smartxLib,
        configDirs: configDirs,
        cards: cards,
        pcm: pcm,
        activeHw: activeHw
    };
}

var ENGINE_LOG_PATH = '/run/asd20d-engine.log';
var ENGINE_LOG_FALLBACK = '/run/asd20d/engine.log';
var SMARTX_CONF_PATH = '/usr/share/alsa/alsa.conf.d/50-smartx.conf';
var AM_BIN_FILES = [
    '/usr/share/audiomanager/AVBSourceSinkMGU.bin',
    '/usr/share/audiomanager/AVBConfig.bin',
    '/usr/share/audiomanager/DOMAIN_AVB.bin',
    '/usr/share/audiomanager/DOMAIN_MGU.bin'
];
var AM_BIN_RE = /RAM_GW|AVB_RAM_GW|InputA_Main|InputB_Main|CAPIRoutingPlugin|MGU_GW|MULTICHANNEL|COMBINED|OAPGeneric|MediaSink|Overlay|Interrupt|MainSink|CarLife|CarPlay|CF_48|CF_24|avb_|smartx_/i;

function readTail(fsMod, filePath, maxBytes) {
    var fd;
    try {
        var st = fsMod.statSync(filePath);
        if (!st || !st.size) return '';
        var take = Math.min(st.size, maxBytes || 16384);
        var start = st.size - take;
        fd = fsMod.openSync(filePath, 'r');
        var buf = Buffer.alloc(take);
        var total = 0;
        while (total < take) {
            var n = fsMod.readSync(fd, buf, total, take - total, start + total);
            if (!n || n <= 0) break;
            total += n;
        }
        return buf.toString('utf8', 0, total);
    } catch (e) {
        return '';
    } finally {
        if (fd !== undefined) {
            try { fsMod.closeSync(fd); } catch (e2) {}
        }
    }
}

function readEngineLogTail(fsMod, pjoin, maxLines) {
    var fm = fsMod || fsDefault;
    var pj = pjoin || makePathHelper('');
    var lim = maxLines && maxLines > 0 ? maxLines : 14;
    var raw = readTail(fm, pj(ENGINE_LOG_PATH), 16384);
    if (!raw) raw = readTail(fm, pj(ENGINE_LOG_FALLBACK), 16384);
    if (!raw) return [];
    var lines = raw.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    if (lines.length > lim) lines = lines.slice(lines.length - lim);
    return lines;
}

var ENGINE_STATUS_RE = /PCM opened|ALSA|open_fail|params_fail|SmartX PCM closed|dropped root|ready|avb diag|ping start/i;
var AVB_DIAG_PATH = '/run/asd20d-avb-diag.txt';
var MEDIA_CONFIG_XMLS = [
    '/etc/mediaconfig/mediaapp_config_hu.xml',
    '/etc/mediaconfig/mediaengine_config_hu.xml'
];
var MEDIA_XML_RE = /OapGeneric|Overlay|MediaSink|SmartX|AVB|MGU_GW|MULTICHANNEL|COMBINED|CF_48|CF_24|CarPlay|CarLife|ASD/i;

function readEngineStatusLine(fsMod, pjoin) {
    var lines = readEngineLogTail(fsMod, pjoin, 24);
    if (!lines.length) return '';
    for (var i = lines.length - 1; i >= 0; i--) {
        if (ENGINE_STATUS_RE.test(lines[i])) return lines[i];
    }
    return lines[lines.length - 1];
}

function readFullEngineLog(fsMod, pjoin) {
    var fm = fsMod || fsDefault;
    var pj = pjoin || makePathHelper('');
    var raw = readTail(fm, pj(ENGINE_LOG_PATH), 131072);
    if (!raw) raw = readTail(fm, pj(ENGINE_LOG_FALLBACK), 131072);
    return raw || '';
}

function readAvbDiagText(fsMod, pjoin) {
    var fm = fsMod || fsDefault;
    var pj = pjoin || makePathHelper('');
    return readTail(fm, pj(AVB_DIAG_PATH), 131072) || '';
}

function readMediaConfigSnippets(fsMod, pjoin) {
    var fm = fsMod || fsDefault;
    var pj = pjoin || makePathHelper('');
    var out = [];
    for (var i = 0; i < MEDIA_CONFIG_XMLS.length && out.length < 160; i++) {
        var fp = MEDIA_CONFIG_XMLS[i];
        var raw = safeRead(fm, pj(fp), 262144);
        if (!raw) continue;
        var lines = raw.split(/\r?\n/);
        var fileHits = 0;
        for (var j = 0; j < lines.length && out.length < 160; j++) {
            var l = lines[j].trim();
            if (!l || !MEDIA_XML_RE.test(l)) continue;
            if (fileHits === 0) out.push('--- ' + fp + ' ---');
            out.push(trunc(l, 220));
            fileHits++;
        }
    }
    return out;
}

function readSmartxConf(fsMod, pjoin) {
    var raw = safeRead(fsMod, pjoin(SMARTX_CONF_PATH), 8192);
    if (!raw) return [];
    var out = [];
    var lines = raw.split(/\r?\n/);
    for (var i = 0; i < lines.length && out.length < 40; i++) {
        var l = lines[i].trim();
        if (!l || l.charAt(0) === '#') continue;
        out.push(trunc(l, 96));
    }
    return out;
}

function extractAsciiMatches(buf, maxHits) {
    var hits = [];
    var seen = {};
    var cur = '';
    for (var i = 0; i < buf.length && hits.length < maxHits; i++) {
        var b = buf[i];
        if (b >= 32 && b <= 126) {
            cur += String.fromCharCode(b);
            if (cur.length > 160) cur = cur.slice(cur.length - 160);
        } else {
            if (cur.length >= 6 && AM_BIN_RE.test(cur)) {
                var clean = trunc(cur.trim(), 96);
                if (clean && !seen[clean]) {
                    seen[clean] = true;
                    hits.push(clean);
                }
            }
            cur = '';
        }
    }
    if (cur.length >= 6 && hits.length < maxHits && AM_BIN_RE.test(cur)) {
        var last = trunc(cur.trim(), 96);
        if (last && !seen[last]) hits.push(last);
    }
    return hits;
}

function amBinPriority(name) {
    if (name === 'AVBSourceSinkMGU.bin') return 0;
    if (name === 'AVBConfig.bin') return 1;
    if (name === 'DOMAIN_AVB.bin') return 2;
    if (name === 'DOMAIN_RAM.bin') return 3;
    if (name === 'DOMAIN_MGU.bin') return 4;
    if (/^SmartXMGU/i.test(name)) return 5;
    if (name === 'domains.bin') return 6;
    if (/^ram/i.test(name)) return 7;
    if (name === 'volumeControls.bin') return 8;
    return 8;
}

function scanAmBinaries(fsMod, pjoin) {
    var results = [];
    var maxBytes = 262144;
    var amDir = '/usr/share/audiomanager';
    var entries = safeReaddir(fsMod, pjoin(amDir)).filter(function (n) { return /\.bin$/i.test(n); });
    var files = [];
    if (entries.length) {
        entries.sort(function (a, b) {
            var pa = amBinPriority(a);
            var pb = amBinPriority(b);
            if (pa !== pb) return pa - pb;
            return a < b ? -1 : (a > b ? 1 : 0);
        });
        for (var ei = 0; ei < entries.length && files.length < 12; ei++) {
            files.push(path.join(amDir, entries[ei]));
        }
    } else {
        files = AM_BIN_FILES.slice();
    }
    for (var i = 0; i < files.length; i++) {
        var fp = files[i];
        var full = pjoin(fp);
        var fd;
        var hits = [];
        try {
            fd = fsMod.openSync(full, 'r');
            var buf = Buffer.alloc(maxBytes);
            var total = 0;
            while (total < maxBytes) {
                var n = fsMod.readSync(fd, buf, total, maxBytes - total, null);
                if (!n || n <= 0) break;
                total += n;
            }
            if (total > 0) {
                hits = extractAsciiMatches(buf.slice(0, total), 35);
            }
        } catch (e) {
            hits = [];
        } finally {
            if (fd !== undefined) {
                try { fsMod.closeSync(fd); } catch (e2) {}
            }
        }
        if (hits.length) {
            results.push({ file: path.basename(fp), path: fp, hits: hits });
        }
    }
    return results;
}

function formatTimeShort(iso) {
    var m = /T(\d\d:\d\d:\d\d)/.exec(String(iso || ''));
    return m ? m[1] : '';
}

function emptyAmReport(msg) {
    return {
        available: false,
        sinks: [],
        sources: [],
        connections: [],
        errors: [msg || 'AudioManager unavailable']
    };
}

function saveReport(fsMod, dataDir, report) {
    if (!dataDir) return '';
    var outPath = path.join(dataDir, REPORT_FILE);
    var tmpPath = outPath + '.tmp';
    var fd;
    try {
        var json = JSON.stringify(report, null, 2);
        if (Buffer.byteLength(json, 'utf8') > MAX_JSON_BYTES) {
            return '';
        }
        fd = fsMod.openSync(tmpPath, 'w', 384 /* 0o600 */);
        fsMod.writeSync(fd, json, 0, 'utf8');
        if (typeof fsMod.fsyncSync === 'function') fsMod.fsyncSync(fd);
        fsMod.closeSync(fd);
        fd = undefined;
        fsMod.renameSync(tmpPath, outPath);
        return outPath;
    } catch (e) {
        if (fd !== undefined) {
            try { fsMod.closeSync(fd); } catch (e2) {}
        }
        try { fsMod.unlinkSync(tmpPath); } catch (e3) {}
        return '';
    }
}

function runAudioProbe(opts) {
    var o = opts || {};
    var fsMod = o.fsMod || fsDefault;
    var pjoin = makePathHelper(o.root);
    var route = o.route;

    var shm = scanShm(fsMod, pjoin);
    var daemons = scanDaemons(fsMod, pjoin);
    var alsa = scanAlsaAndConfigs(fsMod, pjoin);
    var engineLog = readEngineLogTail(fsMod, pjoin, 21);
    var smartxConf = readSmartxConf(fsMod, pjoin);
    var amBinaries = scanAmBinaries(fsMod, pjoin);

    var amPromise;
    if (route && typeof route.inspectAll === 'function') {
        try {
            amPromise = Promise.resolve(route.inspectAll()).then(function (res) {
                return res || emptyAmReport('Empty AudioManager reply');
            }, function (err) {
                return emptyAmReport(err && err.message ? err.message : String(err));
            });
        } catch (e) {
            amPromise = Promise.resolve(emptyAmReport(e && e.message ? e.message : String(e)));
        }
    } else {
        amPromise = Promise.resolve(emptyAmReport('AudioManager unavailable'));
    }

    return amPromise.then(function (am) {
        var nowIso = new Date().toISOString();
        var ramAvbReport = ramAvbTest.runRamAvbTest({ fsMod: fsMod, root: o.root, am: am, dataDir: o.dataDir });
        var report = {
            schema: 1,
            at: nowIso,
            atShort: formatTimeShort(nowIso),
            hasCombined8ch: shm.hasCombined8ch,
            combinedEndpoint: shm.combinedEndpoint,
            hasAvbMulti: shm.hasAvbMulti,
            hasAvbStereo: shm.hasAvbStereo,
            hasOverlay: shm.hasOverlay,
            hasCarLife: shm.hasCarLife,
            hasCarPlay: shm.hasCarPlay,
            avbCount: shm.avbCount,
            smartxCount: shm.smartxCount,
            endpoints: shm.endpoints,
            daemons: daemons,
            alsa: alsa,
            engineLog: engineLog,
            smartxConf: smartxConf,
            amBinaries: amBinaries,
            am: am,
            ramAvbTest: ramAvbReport,
            savedPath: ''
        };
        report.savedPath = saveReport(fsMod, o.dataDir, report);
        return report;
    });
}

function buildProbePages(report, rowsPerPage) {
    var rpp = rowsPerPage && rowsPerPage > 0 ? Math.floor(rowsPerPage) : 7;
    var r = report || {};
    var eps = Array.isArray(r.endpoints) ? r.endpoints : [];
    var daemons = Array.isArray(r.daemons) ? r.daemons : [];
    var alsa = r.alsa || { alsaLib: false, smartxLib: false, configDirs: {}, cards: [], pcm: [], activeHw: [] };
    var am = r.am || { available: false, sinks: [], sources: [], connections: [], errors: [] };

    // Section 0: SUMMARY (always 7 rows -> Page 1)
    var comb = r.combinedEndpoint;
    var combText = r.hasCombined8ch
        ? ('FOUND (gid=' + (comb && comb.gid !== null ? comb.gid : '?') + ' mode=' + (comb ? comb.mode : '?') + ') COMBINED_STEREO_MULTICHANNEL')
        : 'NOT FOUND in /dev/shm (COMBINED_STEREO_MULTICHANNEL)';
    var avbParts = [];
    if (r.hasAvbStereo) avbParts.push('STEREO');
    if (r.hasAvbMulti) avbParts.push('MULTICHANNEL (5.1!)');
    var avbText = (r.avbCount || 0) + ' avb' + (avbParts.length ? (': ' + avbParts.join(' + ')) : ' endpoints');

    var hasOapMedia = false;
    var hasAmCarLife = false;
    for (var s = 0; s < am.sources.length; s++) {
        var sn = String(am.sources[s].name || '');
        if (/OAPGenericMedia/i.test(sn)) hasOapMedia = true;
        if (/CarLifeMedia/i.test(sn)) hasAmCarLife = true;
    }
    var amFlags = [];
    if (hasOapMedia) amFlags.push('OAPMedia');
    if (hasAmCarLife) amFlags.push('CarLife');
    var amText = am.available
        ? ('sinks=' + am.sinks.length + ' sources=' + am.sources.length + ' active=' + am.connections.length + (amFlags.length ? (' [' + amFlags.join(', ') + ']') : ''))
        : ('unavailable: ' + trunc((am.errors && am.errors[0]) || 'no reply', 52));

    var summaryRows = [
        { section: 'SUMMARY', tag: '5.1 SMARTX', text: combText, status: r.hasCombined8ch ? 'ok' : 'warn' },
        { section: 'SUMMARY', tag: 'AVB SHM', text: avbText, status: r.hasAvbMulti ? 'ok' : ((r.avbCount || 0) > 0 ? 'accent' : 'dim') },
        { section: 'SUMMARY', tag: 'SMARTX SHM', text: (r.smartxCount || 0) + ' endpoints | OVL:' + (r.hasOverlay ? 'yes' : 'no') + ' CarLife:' + (r.hasCarLife ? 'yes' : 'no') + ' CarPlay:' + (r.hasCarPlay ? 'yes' : 'no'), status: (r.smartxCount || 0) > 0 ? 'accent' : 'dim' },
        { section: 'SUMMARY', tag: 'AM GRAPH', text: amText, status: am.available ? 'ok' : 'warn' },
        { section: 'SUMMARY', tag: 'DAEMONS', text: daemons.length ? daemons.join(', ') : 'none detected', status: daemons.length ? 'accent' : 'dim' },
        { section: 'SUMMARY', tag: 'ALSA / LIBS', text: 'libasound:' + (alsa.alsaLib ? 'yes' : 'no') + ' smartx.so:' + (alsa.smartxLib ? 'yes' : 'no') + ' | active hw pcm: ' + (alsa.activeHw ? alsa.activeHw.length : 0), status: (alsa.alsaLib && alsa.smartxLib) ? 'ok' : 'warn' },
        { section: 'SUMMARY', tag: 'JSON DUMP', text: (r.savedPath ? (REPORT_FILE + ' saved') : 'RAM only (no dataDir)') + (r.ramAvbTest && r.ramAvbTest.savedPath ? ' + ram-avb-test.log saved' : '') + ' | use NEXT PAGE / SECTION', status: r.savedPath ? 'ok' : 'dim' }
    ];

    // Section 1: AVB / SHM
    var shmRows = [];
    for (var i = 0; i < eps.length; i++) {
        var ep = eps[i];
        var isMulti = /COMBINED|MULTICHANNEL/i.test(ep.name);
        var tag;
        var status;
        if (ep.kind === 'AVB') {
            tag = 'AVB ' + ep.dir;
            status = isMulti ? 'ok' : 'accent';
        } else {
            tag = isMulti ? 'SMX 5.1!' : ('SMX ' + ep.dir);
            status = isMulti ? 'ok' : (/Overlay|CarLife|Interrupt|MediaSink/i.test(ep.name) ? 'accent' : 'dim');
        }
        var meta = 'gid=' + (ep.gid !== null ? ep.gid : '?') + ' ' + ep.mode + (ep.ringBytes ? (' ' + ep.ringBytes + 'B') : '');
        shmRows.push({
            section: 'AVB / SHM',
            tag: tag,
            text: ep.name + ' [' + meta + ']',
            status: status
        });
    }
    if (!shmRows.length) {
        shmRows.push({
            section: 'AVB / SHM',
            tag: 'SHM EMPTY',
            text: 'No smartx_* or avb_* files readable in /dev/shm',
            status: 'warn'
        });
    }

    // Section 2: AM ROUTES
    var amRows = [];
    var conns = Array.isArray(am.connections) ? am.connections : [];
    for (var c = 0; c < conns.length; c++) {
        var cn = conns[c];
        amRows.push({
            section: 'AM ROUTES',
            tag: 'CONN #' + cn.id,
            text: cn.sourceName + '(' + cn.sourceID + ') -> ' + cn.sinkName + '(' + cn.sinkID + ') [' + cn.state + ']',
            status: 'ok'
        });
    }
    var sinks = Array.isArray(am.sinks) ? am.sinks : [];
    for (var k = 0; k < sinks.length; k++) {
        var sk = sinks[k];
        amRows.push({
            section: 'AM ROUTES',
            tag: 'SINK #' + sk.sinkID,
            text: sk.name + ' vol=' + sk.volume + ' avail=' + sk.availability,
            status: SINK_ACCENT_RE.test(sk.name) ? 'accent' : 'dim'
        });
    }
    var srcs = (Array.isArray(am.sources) ? am.sources : []).slice();
    srcs.sort(function (a, b) {
        var ap = SRC_PRIORITY_RE.test(a.name) ? 0 : 1;
        var bp = SRC_PRIORITY_RE.test(b.name) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return a.sourceID - b.sourceID;
    });
    for (var m = 0; m < srcs.length; m++) {
        var sr = srcs[m];
        amRows.push({
            section: 'AM ROUTES',
            tag: 'SRC #' + sr.sourceID,
            text: sr.name + ' avail=' + sr.availability,
            status: SRC_ACCENT_RE.test(sr.name) ? 'accent' : 'dim'
        });
    }
    var errs = Array.isArray(am.errors) ? am.errors : [];
    for (var e = 0; e < errs.length; e++) {
        amRows.push({
            section: 'AM ROUTES',
            tag: 'AM ERR',
            text: trunc(errs[e], 92),
            status: 'warn'
        });
    }
    if (!amRows.length) {
        amRows.push({
            section: 'AM ROUTES',
            tag: 'AM EMPTY',
            text: 'No AudioManager sinks/sources reported',
            status: 'warn'
        });
    }

    // Section 3: ALSA / CFG
    var cfgRows = [];
    var cfgDirs = alsa.configDirs || {};
    for (var d = 0; d < CONFIG_DIRS.length; d++) {
        var dp = CONFIG_DIRS[d];
        var flist = cfgDirs[dp];
        if (!Array.isArray(flist) || !flist.length) continue;
        var chunks = splitChunks(flist.join(', '), 80);
        for (var q = 0; q < chunks.length; q++) {
            cfgRows.push({
                section: 'ALSA / CFG',
                tag: q === 0 ? path.basename(dp) : '...',
                text: dp + ': ' + chunks[q],
                status: /audiomanager|mediaconfig/i.test(dp) ? 'accent' : 'dim'
            });
        }
    }
    var cards = Array.isArray(alsa.cards) ? alsa.cards : [];
    for (var ci = 0; ci < cards.length; ci++) {
        cfgRows.push({ section: 'ALSA / CFG', tag: 'CARD ' + ci, text: cards[ci], status: 'dim' });
    }
    var pcms = Array.isArray(alsa.pcm) ? alsa.pcm : [];
    for (var pi = 0; pi < pcms.length; pi++) {
        cfgRows.push({ section: 'ALSA / CFG', tag: 'PCM ' + pi, text: pcms[pi], status: 'dim' });
    }
    var hws = Array.isArray(alsa.activeHw) ? alsa.activeHw : [];
    for (var hi = 0; hi < hws.length; hi++) {
        var h = hws[hi];
        cfgRows.push({
            section: 'ALSA / CFG',
            tag: 'HW ACTIVE',
            text: h.device + ' ' + h.format + ' ' + h.channels + 'ch ' + h.rate + 'Hz ' + h.access,
            status: 'ok'
        });
    }
    if (daemons.length) {
        var dChunks = splitChunks(daemons.join(', '), 82);
        for (var di = 0; di < dChunks.length; di++) {
            cfgRows.push({
                section: 'ALSA / CFG',
                tag: di === 0 ? 'DAEMONS' : '...',
                text: dChunks[di],
                status: 'accent'
            });
        }
    }
    if (!cfgRows.length) {
        cfgRows.push({
            section: 'ALSA / CFG',
            tag: 'CFG EMPTY',
            text: 'No readable ALSA or AudioManager config directories',
            status: 'warn'
        });
    }

    // Section: ENGINE LOG (right after SUMMARY so ALSA/GID diagnostics are Page 2!)
    var engineLogRows = [];
    var elog = Array.isArray(r.engineLog) ? r.engineLog : [];
    for (var li = 0; li < elog.length; li++) {
        var line = String(elog[li] || '');
        var isErr = /fail|err|denied|invalid|unavailable/i.test(line);
        var isOk = /opened|ready|dropped root/i.test(line);
        engineLogRows.push({
            section: 'ENGINE LOG',
            tag: isErr ? 'LOG ERR' : (isOk ? 'LOG OK' : 'LOG'),
            text: trunc(line, 94),
            status: isErr ? 'warn' : (isOk ? 'ok' : 'accent')
        });
    }
    if (!engineLogRows.length) {
        engineLogRows.push({
            section: 'ENGINE LOG',
            tag: 'EMPTY',
            text: 'No lines readable in /run/asd20d-engine.log',
            status: 'warn'
        });
    }

    // Section: SMARTX CONF (/usr/share/alsa/alsa.conf.d/50-smartx.conf)
    var smartxConfRows = [];
    var sconf = Array.isArray(r.smartxConf) ? r.smartxConf : [];
    for (var sci = 0; sci < sconf.length; sci++) {
        smartxConfRows.push({
            section: 'SMARTX CONF',
            tag: 'L' + (sci + 1),
            text: trunc(sconf[sci], 94),
            status: /pcm|type|smartx|avb|rate|chan/i.test(sconf[sci]) ? 'accent' : 'dim'
        });
    }
    if (!smartxConfRows.length) {
        smartxConfRows.push({
            section: 'SMARTX CONF',
            tag: 'EMPTY',
            text: '50-smartx.conf empty or unreadable',
            status: 'warn'
        });
    }

    // Section: AM BIN CFG (/usr/share/audiomanager/*.bin)
    var amBinRows = [];
    var amb = Array.isArray(r.amBinaries) ? r.amBinaries : [];
    for (var abi = 0; abi < amb.length; abi++) {
        var entry = amb[abi];
        var hits = Array.isArray(entry.hits) ? entry.hits : [];
        for (var hj = 0; hj < hits.length; hj++) {
            amBinRows.push({
                section: 'AM BIN CFG',
                tag: hj === 0 ? trunc(entry.file, 16) : '...',
                text: hits[hj],
                status: /RAM_GW|AVB_RAM_GW|MGU_GW|MULTICHANNEL|COMBINED|OAPGeneric/i.test(hits[hj]) ? 'ok' : 'accent'
            });
        }
    }
    if (!amBinRows.length) {
        amBinRows.push({
            section: 'AM BIN CFG',
            tag: 'EMPTY',
            text: 'No matching routing strings found in /usr/share/audiomanager/*.bin',
            status: 'warn'
        });
    }

    // Section: RAM / AVB TEST (read-only snapshot; no PCM open and no route changes).
    var ramTestRows = [];
    var ramTest = r.ramAvbTest || {};
    var ramSummary = Array.isArray(ramTest.summary) ? ramTest.summary : [];
    for (var ri = 0; ri < ramSummary.length; ri++) {
        var rr = ramSummary[ri];
        ramTestRows.push({
            section: 'RAM / AVB TEST',
            tag: rr.tag || 'CHECK',
            text: trunc(rr.text || '', 94),
            status: rr.status || 'dim'
        });
    }
    var ramEndpoints = Array.isArray(ramTest.endpoints) ? ramTest.endpoints : [];
    for (var rei = 0; rei < ramEndpoints.length && rei < 28; rei++) {
        var rep = ramEndpoints[rei];
        ramTestRows.push({
            section: 'RAM / AVB TEST',
            tag: rep.artifact || rep.kind || 'ENDPOINT',
            text: rep.directory + '/' + rep.name + ' ' + rep.direction + ' gid=' + (rep.gid !== undefined && rep.gid !== null ? rep.gid : '?') + ' mode=' + (rep.mode || '?'),
            status: /RAM_GW|AVB_RAM_GW/i.test(rep.name) ? 'ok' : 'accent'
        });
    }
    if (!ramTestRows.length) {
        ramTestRows.push({ section: 'RAM / AVB TEST', tag: 'NOT RUN', text: 'RAM / AVB read-only tester did not return a report', status: 'warn' });
    }

    var sectionBuckets = [
        { name: 'SUMMARY', rows: summaryRows },
        { name: 'ENGINE LOG', rows: engineLogRows },
        { name: 'SMARTX CONF', rows: smartxConfRows },
        { name: 'AM BIN CFG', rows: amBinRows },
        { name: 'RAM / AVB TEST', rows: ramTestRows },
        { name: 'AVB / SHM', rows: shmRows },
        { name: 'AM ROUTES', rows: amRows },
        { name: 'ALSA / CFG', rows: cfgRows }
    ];

    var pages = [];
    var sections = [];
    var totalRows = 0;
    for (var b = 0; b < sectionBuckets.length; b++) {
        var bucket = sectionBuckets[b];
        var startPage = pages.length;
        var secPages = Math.max(1, Math.ceil(bucket.rows.length / rpp));
        for (var sp = 0; sp < secPages; sp++) {
            pages.push({
                section: bucket.name,
                pageIndex: pages.length,
                totalPages: 0,
                sectionPage: sp + 1,
                sectionPages: secPages,
                rows: bucket.rows.slice(sp * rpp, (sp + 1) * rpp)
            });
        }
        sections.push({ name: bucket.name, startPage: startPage, pageCount: secPages });
        totalRows += bucket.rows.length;
    }
    for (var pi2 = 0; pi2 < pages.length; pi2++) {
        pages[pi2].totalPages = pages.length;
    }

    return {
        pages: pages,
        sections: sections,
        totalRows: totalRows
    };
}

module.exports = {
    runAudioProbe: runAudioProbe,
    buildProbePages: buildProbePages,
    readEngineLogTail: readEngineLogTail,
    readEngineStatusLine: readEngineStatusLine,
    readFullEngineLog: readFullEngineLog,
    readAvbDiagText: readAvbDiagText,
    readMediaConfigSnippets: readMediaConfigSnippets,
    trunc: trunc,
    REPORT_FILE: REPORT_FILE,
    CONFIG_DIRS: CONFIG_DIRS,
    RAM_AVB_TEST_LOG_FILE: ramAvbTest.LOG_FILE
};
