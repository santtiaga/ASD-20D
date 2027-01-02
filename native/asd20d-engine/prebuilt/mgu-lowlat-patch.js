#!/usr/bin/env node
'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 santtiaga (ASD-20D)
//
// Synchronized low-latency protobuf patcher & rollback tool for BMW HU_MGU ID7.
// Patches SmartXMGU.bin + AVBSourceSinkMGU.bin (+ optional DOMAIN_MGU_ENCODED.bin)
// and generates low-latency avbstreamhandler_someip + SmartX plugin config files.
//
// Strictly Node 8 / ES2017 compatible (zero external dependencies).

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

var PROFILES = {
    fast: {
        name: 'fast',
        period: 256,
        numPeriods: 2,
        latencyMs: 11,
        avbBasePeriod: 64,
        avbRingBuffer: 192,
        avbPresOffsetNs: 800000
    },
    ultra: {
        name: 'ultra',
        period: 128,
        numPeriods: 3,
        latencyMs: 8,
        avbBasePeriod: 64,
        avbRingBuffer: 128,
        avbPresOffsetNs: 600000
    }
};

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function readVarint(buf, pos) {
    var val = 0;
    var mult = 1;
    var i = pos;
    while (i < buf.length) {
        var b = buf[i++];
        val += (b & 0x7f) * mult;
        if ((b & 0x80) === 0) return { val: val, next: i };
        mult *= 128;
        if (i - pos > 10) throw new Error('varint overflow at offset ' + pos);
    }
    throw new Error('truncated varint at offset ' + pos);
}

function encodeVarint(val) {
    var out = [];
    var v = Math.floor(Number(val));
    if (!isFinite(v) || v < 0) throw new Error('invalid unsigned varint: ' + val);
    while (v >= 128) {
        out.push((v % 128) | 0x80);
        v = Math.floor(v / 128);
    }
    out.push(v);
    return Buffer.from(out);
}

function decodeFields(buf) {
    var fields = [];
    var i = 0;
    while (i < buf.length) {
        var tagRes = readVarint(buf, i);
        var tag = tagRes.val;
        i = tagRes.next;
        var fn = Math.floor(tag / 8);
        var wt = tag % 8;
        if (wt === 0) {
            var vRes = readVarint(buf, i);
            fields.push({ fn: fn, wt: 0, val: vRes.val, raw: buf.slice(i, vRes.next) });
            i = vRes.next;
        } else if (wt === 1) {
            if (i + 8 > buf.length) throw new Error('truncated fixed64 at ' + i);
            fields.push({ fn: fn, wt: 1, raw: buf.slice(i, i + 8) });
            i += 8;
        } else if (wt === 2) {
            var lRes = readVarint(buf, i);
            i = lRes.next;
            if (i + lRes.val > buf.length) throw new Error('truncated bytes at ' + i);
            fields.push({ fn: fn, wt: 2, raw: buf.slice(i, i + lRes.val) });
            i += lRes.val;
        } else if (wt === 5) {
            if (i + 4 > buf.length) throw new Error('truncated fixed32 at ' + i);
            fields.push({ fn: fn, wt: 5, raw: buf.slice(i, i + 4) });
            i += 4;
        } else {
            throw new Error('unsupported protobuf wire type ' + wt + ' at ' + i);
        }
    }
    return fields;
}

function encodeFields(fields) {
    var parts = [];
    for (var i = 0; i < fields.length; i++) {
        var f = fields[i];
        var tag = f.fn * 8 + f.wt;
        parts.push(encodeVarint(tag));
        if (f.wt === 0) {
            if (typeof f.val === 'number') parts.push(encodeVarint(f.val));
            else parts.push(f.raw);
        } else if (f.wt === 2) {
            parts.push(encodeVarint(f.raw.length));
            parts.push(f.raw);
        } else {
            parts.push(f.raw);
        }
    }
    return Buffer.concat(parts);
}

function fieldStr(fields, fn) {
    for (var i = 0; i < fields.length; i++) {
        if (fields[i].fn === fn && fields[i].wt === 2) {
            return fields[i].raw.toString('utf8');
        }
    }
    return '';
}

function fieldVarint(fields, fn) {
    for (var i = 0; i < fields.length; i++) {
        if (fields[i].fn === fn && fields[i].wt === 0) {
            return fields[i].val;
        }
    }
    return null;
}

function setFieldVarint(fields, fn, newVal) {
    var changed = 0;
    for (var i = 0; i < fields.length; i++) {
        if (fields[i].fn === fn && fields[i].wt === 0) {
            if (fields[i].val !== newVal) {
                fields[i].val = newVal;
                fields[i].raw = encodeVarint(newVal);
                changed++;
            }
        }
    }
    return changed;
}

function patchSmartXMGU(inputBuf, profile) {
    var prof = typeof profile === 'string' ? PROFILES[profile] : profile;
    if (!prof) throw new Error('unknown profile');
    var top = decodeFields(inputBuf);
    var changes = [];

    for (var i = 0; i < top.length; i++) {
        var f = top[i];
        if ((f.fn !== 2 && f.fn !== 3) || f.wt !== 2) continue;
        var isSink = (f.fn === 2);
        var entry = decodeFields(f.raw);
        var entryName = fieldStr(entry, 2);
        var entryDirty = false;

        for (var j = 0; j < entry.length; j++) {
            var sf = entry[j];
            if (sf.fn !== 4 || sf.wt !== 2) continue;
            var cf = decodeFields(sf.raw);
            var zone = fieldStr(cf, isSink ? 10 : 8);
            var masterZone = isSink ? fieldStr(cf, 11) : '';
            var dev = fieldStr(cf, 3);
            var is48k = dev.indexOf('_CF_48_') !== -1;
            if ((zone !== 'BRZ_2' && masterZone !== 'BRZ_2') || !is48k) continue;

            var oldPer = fieldVarint(cf, 5);
            var oldNp = fieldVarint(cf, 6);
            var latFn = isSink ? 9 : 7;
            var oldLat = fieldVarint(cf, latFn);
            if (oldPer === null || oldNp === null) continue;

            var ch = 0;
            ch += setFieldVarint(cf, 5, prof.period);
            ch += setFieldVarint(cf, 6, prof.numPeriods);
            if (oldLat !== null && oldLat > prof.latencyMs) {
                ch += setFieldVarint(cf, latFn, prof.latencyMs);
            }
            if (ch > 0) {
                sf.raw = encodeFields(cf);
                entryDirty = true;
                changes.push({
                    file: 'SmartXMGU.bin',
                    kind: isSink ? 'sink' : 'source',
                    name: entryName,
                    dev: dev,
                    oldPer: oldPer,
                    oldNp: oldNp,
                    oldLat: oldLat,
                    newPer: prof.period,
                    newNp: prof.numPeriods,
                    newLat: (oldLat !== null && oldLat > prof.latencyMs) ? prof.latencyMs : oldLat
                });
            }
        }
        if (entryDirty) f.raw = encodeFields(entry);
    }

    return { buffer: encodeFields(top), changes: changes };
}

function patchAVBSourceSinkMGU(inputBuf, profile, opts) {
    var prof = typeof profile === 'string' ? PROFILES[profile] : profile;
    if (!prof) throw new Error('unknown profile');
    var includeRx = Boolean(opts && opts.includeRx);
    var top = decodeFields(inputBuf);
    var changes = [];

    for (var i = 0; i < top.length; i++) {
        var f = top[i];
        if ((f.fn !== 4 && f.fn !== 5) || f.wt !== 2) continue;
        if (f.fn === 5 && !includeRx) continue;
        var entry = decodeFields(f.raw);
        var entryName = fieldStr(entry, 2);
        var entryDirty = false;

        for (var j = 0; j < entry.length; j++) {
            var sf = entry[j];
            if (sf.fn !== 4 || sf.wt !== 2) continue;
            var cf = decodeFields(sf.raw);
            var dev = fieldStr(cf, 2);
            if (dev.indexOf('_CF_48_') === -1) continue;
            var oldPer = fieldVarint(cf, 4);
            var oldNp = fieldVarint(cf, 5);
            if (oldPer === null || oldNp === null) continue;

            var ch = 0;
            ch += setFieldVarint(cf, 4, prof.period);
            ch += setFieldVarint(cf, 5, prof.numPeriods);
            if (ch > 0) {
                sf.raw = encodeFields(cf);
                entryDirty = true;
                changes.push({
                    file: 'AVBSourceSinkMGU.bin',
                    kind: f.fn === 4 ? 'avb_source' : 'avb_sink',
                    name: entryName,
                    dev: dev,
                    oldPer: oldPer,
                    oldNp: oldNp,
                    newPer: prof.period,
                    newNp: prof.numPeriods
                });
            }
        }
        if (entryDirty) f.raw = encodeFields(entry);
    }

    return { buffer: encodeFields(top), changes: changes };
}

function patchDomainMguEncodedOap51(inputBuf) {
    var top = decodeFields(inputBuf);
    var changes = [];

    for (var i = 0; i < top.length; i++) {
        var f = top[i];
        if (f.fn !== 4 || f.wt !== 2) continue;
        var entry = decodeFields(f.raw);
        var srcId = fieldVarint(entry, 1);
        var srcName = fieldStr(entry, 3);
        if (srcId !== 1046 && srcName !== 'OAPGenericMedia') continue;
        var entryDirty = false;

        for (var j = 0; j < entry.length; j++) {
            var sf = entry[j];
            if (sf.fn !== 10 || sf.wt !== 2) continue;
            var prop = decodeFields(sf.raw);
            var pid = fieldVarint(prop, 1);
            var pval = fieldVarint(prop, 2);
            if (pid === 60 && pval !== 2) {
                setFieldVarint(prop, 2, 2);
                sf.raw = encodeFields(prop);
                entryDirty = true;
                changes.push({ file: 'DOMAIN_MGU_ENCODED.bin', srcId: srcId, prop: 'SP_AUDIO_DECODING_STATUS(60)', oldVal: pval, newVal: 2 });
            } else if (pid === 18 && pval !== 2) {
                setFieldVarint(prop, 2, 2);
                sf.raw = encodeFields(prop);
                entryDirty = true;
                changes.push({ file: 'DOMAIN_MGU_ENCODED.bin', srcId: srcId, prop: 'SP_SIGNAL_PATH(18)', oldVal: pval, newVal: 2 });
            }
        }
        if (entryDirty) f.raw = encodeFields(entry);
    }

    return { buffer: encodeFields(top), changes: changes };
}

var DEFAULT_OEM_AVBSH_ENV = [
    '# AVB Streamhandler environment',
    'AVBSH_PARAMS="-s pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges --bg setup --target Harman_MGU_B1 \\',
    '              -p MGU_ICAM -k local.alsa.baseperiod=256 -k ptp.loopcount=0 -k ptp.pdelaycount=0 -k ptp.synccount=0 \\',
    '              -k sched.priority=20 -k transmit.shaper.enable=1 -k debug.loglevel._RXE=4 -k alsa.groupname=mgu_avbsh \\',
    '              -k transmit.window.width=17000000 -k transmit.window.pitch=2000000 -k local.alsa.ringbuffer=1280 \\',
    '              -k compatibility.video=D5_1722a -k compatibility.video.h.264.0x301a9ee10751075=D14_1722 \\',
    '              -k compatibility.video.h.264.0x301a9ee108a108a=D14_1722 -k compatibility.video.h.264.0x301a9ee108b108b=D14_1722 \\',
    '              -k compatibility.video.h.264.0x301a9ee108c108c=D14_1722 -k compatibility.video.h.264.0x301a9ee108d108d=D14_1722 \\',
    '              -k compatibility.video.h.264.0x301a9ee10751076=D14_1722 -k compatibility.video.h.264.0x301A9EE10561056=D14_1722 \\',
    '              -k compatibility.video.h.264.0x301a9ee108e108e=D14_1722"',
    ''
].join('\n');

function setAvbParamKey(paramsStr, key, value) {
    var escapedKey = key.replace(/\./g, '\\.');
    var re = new RegExp('(-k\\s+' + escapedKey + '=)[^\\s"\\\\]+');
    if (re.test(paramsStr)) {
        return paramsStr.replace(re, '$1' + String(value));
    }
    return paramsStr + ' -k ' + key + '=' + String(value);
}

function patchAvbStreamhandlerEnv(origText, profile) {
    var prof = typeof profile === 'string' ? PROFILES[profile] : profile;
    if (!prof) throw new Error('unknown profile');
    var base = (typeof origText === 'string' && origText.indexOf('AVBSH_PARAMS=') !== -1)
        ? origText
        : DEFAULT_OEM_AVBSH_ENV;
    var match = /AVBSH_PARAMS="([\s\S]*?)"/.exec(base);
    if (!match) {
        throw new Error('AVBSH_PARAMS="..." not found in avbstreamhandler_someip env');
    }
    var params = match[1];
    params = setAvbParamKey(params, 'local.alsa.baseperiod', prof.avbBasePeriod);
    params = setAvbParamKey(params, 'local.alsa.ringbuffer', prof.avbRingBuffer);
    params = setAvbParamKey(params, 'tspec.presentation.time.offset.low', prof.avbPresOffsetNs);
    var updated = base.slice(0, match.index) + 'AVBSH_PARAMS="' + params + '"' + base.slice(match.index + match[0].length);
    if (updated.indexOf('Generated by ASD-20D tools/mgu-lowlat-patch.js') === -1) {
        updated = '# Generated by ASD-20D tools/mgu-lowlat-patch.js (profile=' + prof.name + ')\n' + updated;
    }
    return updated;
}

function buildAvbStreamhandlerOverride(profile, origText) {
    return patchAvbStreamhandlerEnv(origText || DEFAULT_OEM_AVBSH_ENV, profile);
}

function buildSmartxPluginConfig(opts) {
    var o = opts || {};
    var wrapType = o.wrapType || 'mgu.mixer';
    var origPlugin = o.origPlugin || '/opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so';
    var maxGain = typeof o.maxMixGain === 'number' ? o.maxMixGain.toFixed(2) : '0.70';
    var targetInstances = typeof o.targetInstances === 'string'
        ? o.targetInstances
        : '65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix';
    return [
        '# Generated by ASD-20D tools/mgu-lowlat-patch.js',
        '# Configure wrap_type & orig_plugin for the OEM SmartX plugin in /opt/audio/plugin/.',
        'wrap_type=' + wrapType,
        'orig_plugin=' + origPlugin,
        'shm_path=/dev/shm/asd20d_smartx_shm',
        'mix_sample_rate=48000',
        'max_mix_gain=' + maxGain,
        'target_instances=' + targetInstances,
        ''
    ].join('\n');
}

function parseArgs(argv) {
    var args = {
        mode: 'dry-run',
        profile: 'fast',
        amDir: '/usr/share/audiomanager',
        outDir: '',
        backupDir: '',
        enableOap51: false,
        includeRx: false,
        wrapType: 'mgu.mixer',
        origPlugin: '/opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so'
    };
    for (var i = 2; i < argv.length; i++) {
        var a = argv[i];
        if (a === '--dry-run') args.mode = 'dry-run';
        else if (a === '--apply') args.mode = 'apply';
        else if (a === '--restore') args.mode = 'restore';
        else if (a === '--profile' && argv[i + 1]) args.profile = argv[++i];
        else if (a === '--am-dir' && argv[i + 1]) args.amDir = argv[++i];
        else if (a === '--out-dir' && argv[i + 1]) args.outDir = argv[++i];
        else if (a === '--backup-dir' && argv[i + 1]) args.backupDir = argv[++i];
        else if (a === '--enable-oap-51') args.enableOap51 = true;
        else if (a === '--include-rx') args.includeRx = true;
        else if (a === '--wrap-type' && argv[i + 1]) args.wrapType = argv[++i];
        else if (a === '--orig-plugin' && argv[i + 1]) args.origPlugin = argv[++i];
        else if (a === '-h' || a === '--help') args.mode = 'help';
        else throw new Error('unknown argument: ' + a);
    }
    return args;
}

function runCli(argv) {
    var args = parseArgs(argv);
    if (args.mode === 'help') {
        console.log('Usage: mgu-lowlat-patch.js [--dry-run|--apply|--restore] [--profile fast|ultra]');
        console.log('       [--am-dir <dir>] [--backup-dir <dir>] [--out-dir <dir>] [--enable-oap-51] [--include-rx]');
        return 0;
    }
    var prof = PROFILES[args.profile];
    if (!prof) throw new Error('unknown profile: ' + args.profile + ' (expected fast|ultra)');

    if (args.mode === 'restore') {
        if (!args.backupDir) throw new Error('--restore requires --backup-dir <dir>');
        var mfPath = path.join(args.backupDir, 'backup-manifest.json');
        var mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
        for (var ri = 0; ri < mf.files.length; ri++) {
            var rf = mf.files[ri];
            var bakData = fs.readFileSync(path.join(args.backupDir, rf.name));
            var bakSha = sha256(bakData);
            if (bakSha !== rf.origSha256) {
                throw new Error('backup checksum mismatch for ' + rf.name);
            }
            fs.writeFileSync(rf.targetPath, bakData);
            console.log('RESTORED ' + rf.targetPath + ' (sha256=' + bakSha.slice(0, 16) + '...)');
        }
        return 0;
    }

    var targets = [
        { name: 'SmartXMGU.bin', patcher: function (b) { return patchSmartXMGU(b, prof); } },
        { name: 'AVBSourceSinkMGU.bin', patcher: function (b) { return patchAVBSourceSinkMGU(b, prof, { includeRx: args.includeRx }); } }
    ];
    if (args.enableOap51) {
        targets.push({ name: 'DOMAIN_MGU_ENCODED.bin', patcher: patchDomainMguEncodedOap51 });
    }

    var results = [];
    var allChanges = [];
    for (var ti = 0; ti < targets.length; ti++) {
        var t = targets[ti];
        var srcPath = path.join(args.amDir, t.name);
        var origBuf = fs.readFileSync(srcPath);
        var res = t.patcher(origBuf);
        var dstPath = args.outDir ? path.join(args.outDir, t.name) : srcPath;
        results.push({
            name: t.name,
            srcPath: srcPath,
            dstPath: dstPath,
            origBuf: origBuf,
            origSha256: sha256(origBuf),
            newBuf: res.buffer,
            newSha256: sha256(res.buffer),
            changes: res.changes
        });
        for (var ci = 0; ci < res.changes.length; ci++) allChanges.push(res.changes[ci]);
    }

    console.log('ASD-20D low-latency patcher profile=' + prof.name + ' mode=' + args.mode + ' changes=' + allChanges.length);
    for (var di = 0; di < allChanges.length; di++) {
        var c = allChanges[di];
        if (c.prop) {
            console.log('  [' + c.file + '] id=' + c.srcId + ' ' + c.prop + ': ' + c.oldVal + ' -> ' + c.newVal);
        } else {
            console.log('  [' + c.file + '] ' + c.kind + ' ' + c.name + ' (' + c.dev + '): ' +
                c.oldPer + 'x' + c.oldNp + ' -> ' + c.newPer + 'x' + c.newNp +
                (typeof c.oldLat === 'number' ? ' lat ' + c.oldLat + '->' + c.newLat + ' ms' : ''));
        }
    }

    var avbConfText = buildAvbStreamhandlerOverride(prof);
    var plugConfText = buildSmartxPluginConfig({ wrapType: args.wrapType, origPlugin: args.origPlugin });

    if (args.mode === 'dry-run') {
        console.log('--- /etc/sysconfig/avbstreamhandler_someip (preview) ---\n' + avbConfText);
        console.log('--- /etc/asd20d-smartx-plugin.conf (preview) ---\n' + plugConfText);
        return 0;
    }

    if (!args.backupDir) throw new Error('--apply requires --backup-dir <dir>');
    if (!fs.existsSync(args.backupDir)) fs.mkdirSync(args.backupDir);
    if (args.outDir && !fs.existsSync(args.outDir)) fs.mkdirSync(args.outDir);

    var manifestFiles = [];
    for (var wi = 0; wi < results.length; wi++) {
        var rr = results[wi];
        fs.writeFileSync(path.join(args.backupDir, rr.name), rr.origBuf);
        manifestFiles.push({
            name: rr.name,
            targetPath: rr.dstPath,
            origSha256: rr.origSha256,
            newSha256: rr.newSha256,
            changes: rr.changes.length
        });
    }
    fs.writeFileSync(path.join(args.backupDir, 'backup-manifest.json'), JSON.stringify({
        profile: prof.name,
        createdAt: new Date().toISOString(),
        files: manifestFiles
    }, null, 2) + '\n', 'utf8');

    for (var ai = 0; ai < results.length; ai++) {
        fs.writeFileSync(results[ai].dstPath, results[ai].newBuf);
        console.log('PATCHED ' + results[ai].dstPath + ' (' + results[ai].origSha256.slice(0, 12) + ' -> ' + results[ai].newSha256.slice(0, 12) + ')');
    }

    var cfgBase = args.outDir || args.backupDir;
    fs.writeFileSync(path.join(cfgBase, 'avbstreamhandler_someip.lowlat'), avbConfText, 'utf8');
    fs.writeFileSync(path.join(cfgBase, 'asd20d-smartx-plugin.conf'), plugConfText, 'utf8');
    console.log('WROTE ' + path.join(cfgBase, 'avbstreamhandler_someip.lowlat'));
    console.log('WROTE ' + path.join(cfgBase, 'asd20d-smartx-plugin.conf'));
    return 0;
}

if (require.main === module) {
    try {
        process.exit(runCli(process.argv));
    } catch (err) {
        console.error('ERROR: ' + (err && err.message ? err.message : String(err)));
        process.exit(1);
    }
}

module.exports = {
    PROFILES: PROFILES,
    decodeFields: decodeFields,
    encodeFields: encodeFields,
    patchSmartXMGU: patchSmartXMGU,
    patchAVBSourceSinkMGU: patchAVBSourceSinkMGU,
    patchDomainMguEncodedOap51: patchDomainMguEncodedOap51,
    patchAvbStreamhandlerEnv: patchAvbStreamhandlerEnv,
    buildAvbStreamhandlerOverride: buildAvbStreamhandlerOverride,
    buildSmartxPluginConfig: buildSmartxPluginConfig,
    sha256: sha256,
    runCli: runCli
};
