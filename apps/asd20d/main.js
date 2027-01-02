'use strict';
// SPDX-License-Identifier: MIT
// ASD 20d v0.5.11 — iDrive 7 OAP app with MGU22 (ID8) 60 fps UI for BMW
// G31/G30 LCI 520d (B47D20TÜ1 MHEV + ZF 8HP + SA688 Harman Kardon).
// Strict Node 8 / ES2017 compatible.
var clientMod = require('./client');
var routeMod = require('./route');
var bus = require('./signals_bus');
var uiMgu22 = require('./ui_mgu22');
var audioProbeMod = require('./audio_probe');
var ramAvbTestMod = require('./ram_avb_test');
var wifiLogMod = require('./wifi_log');

var EngineClient = clientMod.EngineClient;
var OverlayRoute = routeMod.OverlayRoute;

var PRESET_NAMES = ['B57 Deep', 'B57 Sport', 'B58 Silk', 'V8 Low', 'B47 Warm'];
var PING_LABELS = ['', 'CH1 (0)', 'CH2 (1)', 'CH3 (2)', 'CH4 (3)', 'CH5 (4)', 'CH6 (5)', 'CH7 (6)', 'CH8 (7)'];
var PING_STEP_MS = 3000;
var BLOOM_STEPS = [150, 200, 250, 300, 350, 450, 600];
var CUT_STEPS = [20, 30, 40, 50, 70, 100, 150, 250];
var CALL_ACTIVE_RE = /ACTIVE|RING|DIALING|HOLD|ALERT/i;

function computeDemoTelemetry(tSec) {
    var t = tSec % 12.0;
    if (t < 1.0) return { rpm: 820, torque: 18, speed: 0, pedal: 0, boost: 0.05, gear: 0 };
    if (t < 3.0) {
        var u1 = (t - 1.0) / 2.0;
        return { rpm: 1200 + u1 * 3100, torque: 460 + 65 * (1 - Math.abs(u1 - 0.38)), speed: u1 * 44, pedal: 88, boost: 0.45 + u1 * 1.70, gear: 1 };
    }
    if (t < 3.16) return { rpm: 3200, torque: 20, speed: 45, pedal: 85, boost: 1.10, gear: 2 };
    if (t < 5.3) {
        var u2 = (t - 3.16) / 2.14;
        return { rpm: 2650 + u2 * 1850, torque: 525 - u2 * 115, speed: 46 + u2 * 42, pedal: 95, boost: 1.50 + u2 * 0.72, gear: 2 };
    }
    if (t < 5.46) return { rpm: 3400, torque: 15, speed: 89, pedal: 90, boost: 1.15, gear: 3 };
    if (t < 7.2) {
        var u3 = (t - 5.46) / 1.74;
        return { rpm: 2950 + u3 * 1250, torque: 505 - u3 * 85, speed: 90 + u3 * 36, pedal: 92, boost: 1.62 + u3 * 0.60, gear: 3 };
    }
    if (t < 9.2) {
        var u4 = (t - 7.2) / 2.0;
        return { rpm: 4200 - u4 * 2200, torque: -25, speed: 126 - u4 * 22, pedal: 0, boost: 0.40 * (1 - u4), gear: 4 };
    }
    if (t < 10.8) return { rpm: 0, torque: 0, speed: 96, pedal: 0, boost: 0, gear: 4 };
    return { rpm: 850, torque: 22, speed: 90, pedal: 2, boost: 0.05, gear: 4 };
}

function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

function numSetting(settings, key, fallback) {
    var v = Number(settings.get(key));
    return isFinite(v) ? v : fallback;
}

function boolSetting(settings, key, fallback) {
    var v = settings.get(key);
    if (v === undefined || v === null) return fallback;
    return v === true || v === 1 || v === '1' || v === 'true';
}

function createController(ctx, deps) {
    var d = deps || {};
    var ui = ctx.ui;
    var settings = ctx.settings;
    var log = ctx.log || { info: function () {}, warn: function () {} };
    var signals = ctx.signals;

    var engine = d.engine || new EngineClient({
        onStatus: function (st) { lastEngine = st; },
        onError: function (msg) { log.warn('engine socket: ' + msg); }
    });
    var route = d.route || new OverlayRoute({
        signals: signals,
        log: log,
        dataDir: ctx.dataDir
    });
    var pedalGuard = new bus.PedalGuard();
    var rates = new bus.RateTracker();

    var page = 0;
    var soundOn = false;
    var ancActive = false;
    var demoUntil = 0;
    var demoStartedAt = 0;
    var pingCh = 0;
    var pingTimer = null;
    var engineLogLast = '';
    var lastLogReadAt = 0;
    var callActive = false;
    var volEditing = false;
    var volTouching = false;
    var pressUnit = null;

    var lastRpm = 0;
    var lastTorque = 0;
    var lastSpeed = 0;
    var lastAccel = 0;
    var firstTorqueVal = null;
    var torqueLive = false;
    var lastPedalPct = -1;
    var lastBoostBar = -1;
    var lastGear = clientMod.GEAR_UNKNOWN;
    var driveMode = bus.DRIVE_MODE_COMFORT;
    var engineRun = 0;
    var lastInjRaw = null;
    var parkingMute = false;

    var lastRpmAt = 0;
    var lastTorqueAt = 0;
    var lastPedalAt = 0;
    var lastEngine = null;
    var lastPromptCheckAt = 0;
    var tickTimer = null;

    var probeBusy = false;
    var probeReport = null;
    var probePages = [];
    var probeSections = [];
    var probePageIdx = 0;
    var probeError = '';
    var collectBusy = false;
    var collectMsg = '';
    var collectAt = '';
    var restoreConfirmUntil = 0;
    var restoreState = 'idle';
    var restoreMsg = '';
    var lastRestorePollAt = 0;

    function nowMs() { return Date.now(); }

    function refreshEngineLog(now) {
        if (now - lastLogReadAt < 2000) return;
        lastLogReadAt = now;
        try {
            engineLogLast = audioProbeMod.readEngineStatusLine(null, null) || '';
        } catch (e) {
            engineLogLast = '';
        }
    }

    function refreshRestoreStatus(now) {
        if (restoreState !== 'pending' && page !== 3) return;
        if (now - lastRestorePollAt < 1200) return;
        lastRestorePollAt = now;
        try {
            var fsMod = require('fs');
            var p = probePathHelper('/run/asd20d-smartx/status.json');
            if (!fsMod.existsSync(p)) return;
            var obj = JSON.parse(String(fsMod.readFileSync(p, 'utf8') || '{}'));
            if (obj && obj.restored === true) {
                var n = Array.isArray(obj.removedFiles) ? obj.removedFiles.length : 0;
                restoreState = 'done';
                restoreMsg = 'System restored (' + n + ' files cleaned) — reboot MGU for 100% stock';
            }
        } catch (e) {}
    }

    function stopPing() {
        if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
        }
        pingCh = 0;
    }

    function isMutedByCar() {
        if (callActive) return 'call';
        if (lastGear === -1) return 'reverse';
        if (parkingMute) return 'parking';
        if (route.activePrompt) return route.activePrompt;
        return '';
    }

    function activeOutputMode() {
        var m = Math.round(numSetting(settings, 'output_mode', 0));
        return (m >= 0 && m <= 5) ? m : 0;
    }

    function maxPingCh() {
        return activeOutputMode() === 2 ? 8 : 6;
    }

    function probeRootOpt() {
        return (d.probeOpts && d.probeOpts.root) ? d.probeOpts.root : '';
    }

    function probePathHelper(absPath) {
        var r = probeRootOpt();
        if (!r) return absPath;
        return require('path').join(r, String(absPath).replace(/^\/+/, ''));
    }

    function getFullEngineLog() {
        try { return audioProbeMod.readFullEngineLog(null, probePathHelper); }
        catch (e) { return ''; }
    }

    function getAvbDiagText() {
        try { return audioProbeMod.readAvbDiagText(null, probePathHelper); }
        catch (e) { return ''; }
    }

    function getRamAvbTestLogText() {
        var saved = ramAvbTestMod.readSavedLog(null, ctx.dataDir);
        if (saved) return saved;
        return probeReport && probeReport.ramAvbTest ? String(probeReport.ramAvbTest.logText || '') : '';
    }

    function getProbeJsonText() {
        try { return probeReport ? JSON.stringify(probeReport, null, 2) : '{}'; }
        catch (e) { return '{}'; }
    }

    function readLiveShmSnapshot() {
        var shmSize = 256;
        try {
            var fsMod = require('fs');
            var p = probePathHelper('/dev/shm/asd20d_smartx_shm');
            if (!fsMod.existsSync(p)) return { exists: false, valid: false };
            var buf = fsMod.readFileSync(p);
            if (!buf || buf.length < shmSize) {
                return { exists: true, valid: false, size: buf ? buf.length : 0 };
            }
            var readU64 = function (off) {
                return buf.readUInt32LE(off) + buf.readUInt32LE(off + 4) * 4294967296;
            };
            var readStr = function (off, maxLen) {
                var end = off;
                var limit = Math.min(buf.length, off + maxLen);
                while (end < limit && buf[end] !== 0) end++;
                if (end <= off) return '';
                return buf.slice(off, end).toString('utf8');
            };
            var magic = buf.readUInt32LE(0);
            var version = buf.readUInt32LE(4);
            var structSize = buf.readUInt32LE(8);
            var valid = (magic === 0x58534441 && version === 1 && structSize === shmSize);
            var diagFlags = buf.readUInt8(149);
            var diagNames = [];
            if (diagFlags & 0x01) diagNames.push('PROC_CALLED');
            if (diagFlags & 0x02) diagNames.push('ORIG_DISABLED');
            if (diagFlags & 0x04) diagNames.push('ORIG_ERR');
            if (diagFlags & 0x08) diagNames.push('STALE_ASK');
            if (diagFlags & 0x10) diagNames.push('NO_STREAMS');
            if (diagFlags & 0x20) diagNames.push('RATE_MISMATCH');
            if (diagFlags & 0x40) diagNames.push('ASK_ON');
            if (diagFlags & 0x80) diagNames.push('MIXED_ANY');
            return {
                exists: true,
                valid: valid,
                magic: '0x' + magic.toString(16),
                version: version,
                structSize: structSize,
                askSeq: buf.readUInt32LE(16),
                askFlags: buf.readUInt32LE(20),
                askMonoNs: readU64(24),
                ask: {
                    on: buf.readUInt8(56),
                    outputMode: buf.readUInt8(59),
                    volume: buf.readUInt8(60),
                    pingCh: buf.readUInt8(79)
                },
                statSeq: buf.readUInt32LE(96),
                stat: {
                    pluginMonoNs: readU64(104),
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
                    diagNames: diagNames,
                    lastOrigRc: buf.readUInt8(150),
                    numStreams: buf.readUInt8(151),
                    effRpm: Math.round(buf.readFloatLE(152) * 10) / 10,
                    wrappedType: readStr(156, 32),
                    instanceName: readStr(188, 64)
                }
            };
        } catch (e) {
            return { exists: false, valid: false, error: String(e && e.message ? e.message : e) };
        }
    }

    function getSmartxStatusJson() {
        var raw = '';
        try {
            var fsMod = require('fs');
            var p = probePathHelper('/run/asd20d-smartx/status.json');
            if (fsMod.existsSync(p)) raw = String(fsMod.readFileSync(p, 'utf8') || '').trim();
        } catch (e) {}
        var shm = readLiveShmSnapshot();
        if (!raw) {
            if (!shm || !shm.exists) return '';
            return JSON.stringify({ armed: false, reason: 'not_initialized', shm: shm }, null, 2);
        }
        try {
            var obj = JSON.parse(raw);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                obj.shm = shm;
                return JSON.stringify(obj, null, 2);
            }
        } catch (e2) {}
        return raw;
    }

    function buildBundleText(fresh) {
        var runP;
        if (fresh || !probeReport) {
            var opts = Object.assign({
                route: route,
                signals: signals,
                dataDir: ctx.dataDir
            }, d.probeOpts || {});
            runP = audioProbeMod.runAudioProbe(opts).then(function (rep) {
                probeReport = rep;
                var built = audioProbeMod.buildProbePages(rep, uiMgu22.PROBE_ROWS_PER_PAGE);
                probePages = built.pages;
                probeSections = built.sections;
                return rep;
            }, function () {
                return probeReport;
            });
        } else {
            runP = Promise.resolve(probeReport);
        }
        return runP.then(function (rep) {
            var xmlLines = [];
            try { xmlLines = audioProbeMod.readMediaConfigSnippets(null, probePathHelper); } catch (e) {}
            var sxStatus = getSmartxStatusJson();
            var parts = [];
            parts.push('=== ASD-20D v0.5.11 DIAGNOSTIC BUNDLE ===');
            parts.push('at: ' + new Date().toISOString());
            parts.push('outputMode: ' + activeOutputMode() + ' (' + (uiMgu22.OUTPUT_SHORT[activeOutputMode()] || '?') + ')');
            parts.push('engineConnected: ' + engine.connected + ' err=' + (engine.lastError || ''));
            parts.push('routeState: ' + route.state + ' why=' + (route.why || ''));
            parts.push('activeSources: ' + (route.lastActiveOther || ''));
            parts.push('soundOn: ' + soundOn + ' anc: ' + ancActive + ' straightPipe: ' + boolSetting(settings, 'straight_pipe', false) + ' pingCh: ' + pingCh + '/' + maxPingCh() + ' vol: ' + numSetting(settings, 'volume', 55));
            parts.push('engineStats: ' + (lastEngine ? JSON.stringify(lastEngine) : 'null'));
            parts.push('');
            parts.push('=== SMARTX PLUGIN & BOOT STATUS (/run/asd20d-smartx/status.json) ===');
            parts.push(sxStatus || '{"armed":false,"reason":"not_initialized"}');
            parts.push('');
            parts.push('=== ENGINE LOG (/run/asd20d-engine.log) ===');
            parts.push(getFullEngineLog() || '(empty)');
            parts.push('');
            parts.push('=== AVB DEEP DIAGNOSTICS (/run/asd20d-avb-diag.txt) ===');
            parts.push(getAvbDiagText() || '(empty)');
            parts.push('');
            parts.push('=== MEDIACONFIG XML SNIPPETS ===');
            parts.push(xmlLines.length ? xmlLines.join('\n') : '(none)');
            parts.push('');
            parts.push('=== RAM / AVB READ-ONLY TEST LOG ===');
            parts.push(rep && rep.ramAvbTest ? (rep.ramAvbTest.logText || '(empty)') : getRamAvbTestLogText());
            parts.push('');
            parts.push('=== AUDIO BUS PROBE JSON ===');
            parts.push(rep ? JSON.stringify(rep, null, 2) : '{}');
            return parts.join('\n') + '\n';
        });
    }

    var wifiServer = d.wifiServer || new wifiLogMod.WifiLogServer({
        port: (d.wifiOpts && typeof d.wifiOpts.port === 'number') ? d.wifiOpts.port : wifiLogMod.DEFAULT_PORT,
        host: (d.wifiOpts && d.wifiOpts.host) ? d.wifiOpts.host : '0.0.0.0',
        getBundle: buildBundleText,
        getEngineLog: getFullEngineLog,
        getAvbDiag: getAvbDiagText,
        getRamAvbTestLog: getRamAvbTestLogText,
        getProbeJson: getProbeJsonText,
        getSmartxStatus: getSmartxStatusJson,
        pathHelper: probePathHelper,
        log: log
    });

    function currentPreset() {
        var idx = numSetting(settings, 'preset', 4);
        if (idx < 0 || idx >= PRESET_NAMES.length) idx = 4;
        return idx;
    }

    function resolvedThemeKey() {
        if (boolSetting(settings, 'auto_drive_mode', true)) {
            if (driveMode === bus.DRIVE_MODE_SPORT || driveMode === bus.DRIVE_MODE_SPORT_PLUS) return 'm_red';
            if (driveMode === bus.DRIVE_MODE_ECO) return 'm_tricolour';
        }
        return settings.get('theme') || 'ice';
    }

    function buildAsk(freshMask, dtRpmS, dtTorqueS, flags2Extra, dtPedalMs) {
        var demo = nowMs() < demoUntil;
        var rpm = lastRpm;
        var tq = torqueLive ? lastTorque : Math.max(0, lastAccel * 85);
        var spd = lastSpeed;
        var ped = lastPedalPct;
        var boost = lastBoostBar;
        var gear = lastGear;
        var engRun = engineRun;
        var fm = typeof freshMask === 'number' ? (freshMask & clientMod.FRESH_BOTH) : (freshMask ? clientMod.FRESH_BOTH : 0);
        var f2 = flags2Extra || 0;
        var dpm = dtPedalMs || 0;

        if (demo) {
            var ds = computeDemoTelemetry((nowMs() - demoStartedAt) / 1000);
            rpm = ds.rpm; tq = ds.torque; spd = ds.speed;
            ped = ds.pedal; boost = ds.boost; gear = ds.gear;
            engRun = rpm > 0 ? 3 : 1;
            fm = clientMod.FRESH_BOTH;
            f2 |= clientMod.FLAG2_PEDAL_FRESH | clientMod.FLAG2_BOOST_FRESH;
            dpm = 50;
        }
        if (boolSetting(settings, 'logic7_matrix', true)) f2 |= clientMod.FLAG2_LOGIC7;
        if (boolSetting(settings, 'auto_drive_mode', true)) f2 |= clientMod.FLAG2_AUTO_MODE;
        if (boolSetting(settings, 'straight_pipe', false)) f2 |= clientMod.FLAG2_STRAIGHT_PIPE;
        if (ancActive) f2 |= clientMod.FLAG2_ANC_TEST;

        var muteReason = (demo || pingCh > 0 || ancActive) ? '' : isMutedByCar();
        var wantOn = (soundOn || demo || ancActive || pingCh > 0) && !muteReason;
        if (activeOutputMode() === 5 && wantOn && (route.ownedId > 0 || route.state === 'reused')) {
            f2 |= clientMod.FLAG2_WAKE_OK;
        }

        return {
            rpm: rpm,
            torqueNm: tq,
            maxTorqueNm: numSetting(settings, 'max_torque', 528),
            speedKmh: spd,
            dtS: dtRpmS || 0.05,
            dtTorqueS: dtTorqueS || 0,
            on: wantOn,
            fresh: fm,
            preset: currentPreset(),
            outputMode: activeOutputMode(),
            volume: numSetting(settings, 'volume', 55),
            humpPct: numSetting(settings, 'hump_pct', 110),
            highPct: numSetting(settings, 'high_pct', 85),
            highAttackMs: numSetting(settings, 'high_attack', 300),
            highReleaseMs: numSetting(settings, 'high_release', 50),
            pedalPct: ped,
            boostBar: boost,
            gear: gear,
            driveMode: driveMode,
            engineRun: engRun,
            spatialRearPct: numSetting(settings, 'spatial_rear_pct', 100),
            rearDoorPct: numSetting(settings, 'rear_door_pct', 75),
            turboRightPct: numSetting(settings, 'turbo_right_pct', 35),
            dtPedalMs: dpm,
            flags2: f2,
            pingCh: pingCh
        };
    }

    function syncRoute(wantOn) {
        var mode = activeOutputMode();
        if (mode === 1 || mode === 3) {
            if (route.ownedId) {
                route.disconnect();
            } else if (route.state === 'reused') {
                route.state = 'idle';
                route.reusedSource = 0;
                route.why = '';
            }
            return;
        }
        if (mode === 5) {
            if (!wantOn) {
                if (route.ownedId) {
                    route.disconnect();
                } else if (route.state === 'reused') {
                    route.state = 'idle';
                    route.reusedSource = 0;
                    route.why = '';
                }
                return;
            }
            var pluginRunning = !!(lastEngine && lastEngine.activeMode === 5 && lastEngine.state === 'running');
            if (pluginRunning && !route.ownedId) {
                return;
            }
            if (!route.busy && route.state !== 'refused' && route.state !== 'unavailable') {
                var wakeSrc = routeMod.MEDIA_51_SOURCE_ID;
                var wakeOwned = route.ownedId && route.ownedSource === wakeSrc;
                var wakeReused = route.state === 'reused' && route.reusedSource === wakeSrc;
                if (!wakeOwned && !wakeReused) {
                    route.connect(wakeSrc);
                }
            }
            return;
        }
        var targetSrc = mode === 2
            ? routeMod.MEDIA_51_SOURCE_ID
            : (mode === 4 ? routeMod.NAVI_SOURCE_ID : routeMod.OVERLAY_SOURCE_ID);
        if (wantOn && !route.busy && route.state !== 'refused' && route.state !== 'unavailable') {
            var alreadyOwned = route.ownedId && route.ownedSource === targetSrc;
            var alreadyReused = route.state === 'reused' && route.reusedSource === targetSrc;
            if (!alreadyOwned && !alreadyReused) {
                route.connect(targetSrc);
            }
        } else if (!wantOn) {
            if (route.ownedId) {
                route.disconnect();
            } else if (route.state === 'reused') {
                route.state = 'idle';
                route.reusedSource = 0;
                route.why = '';
            }
        }
    }

    function pushTelemetry(freshMask, flags2Extra) {
        var t = nowMs();
        var fm = typeof freshMask === 'number' ? (freshMask & clientMod.FRESH_BOTH) : (freshMask ? clientMod.FRESH_BOTH : 0);
        var f2 = flags2Extra || 0;
        var dtRpmS = 0.05;
        var dtTorqueS = 0;
        var dtPedalMs = 0;
        if (fm & clientMod.FRESH_RPM) {
            dtRpmS = lastRpmAt > 0 ? Math.max(0.005, Math.min(0.5, (t - lastRpmAt) / 1000)) : 0.05;
            lastRpmAt = t;
        }
        if (fm & clientMod.FRESH_TORQUE) {
            dtTorqueS = lastTorqueAt > 0 ? Math.max(0.005, Math.min(0.5, (t - lastTorqueAt) / 1000)) : 0.05;
            lastTorqueAt = t;
        }
        if (f2 & clientMod.FLAG2_PEDAL_FRESH) {
            dtPedalMs = lastPedalAt > 0 ? Math.max(5, Math.min(250, t - lastPedalAt)) : 50;
            lastPedalAt = t;
        }
        var ask = buildAsk(fm, dtRpmS, dtTorqueS, f2, dtPedalMs);
        syncRoute(ask.on);
        engine.send(ask);
    }

    function fmtRate(name, now) {
        var info = rates.info(name, now);
        if (!info.count) return 'no data';
        return info.hz > 0 ? (info.hz.toFixed(1) + ' Hz') : (Math.round(info.ageMs) + ' ms');
    }

    function buildViewModel() {
        var now = nowMs();
        var demo = now < demoUntil;
        var ds = demo ? computeDemoTelemetry((now - demoStartedAt) / 1000) : null;
        var eng = lastEngine;
        var pedVal = demo ? ds.pedal : lastPedalPct;
        var boostVal = demo ? ds.boost : lastBoostBar;
        var gearVal = demo ? ds.gear : lastGear;
        var tqVal = demo ? ds.torque : lastTorque;
        var rpmVal = demo ? ds.rpm : lastRpm;

        var signalRows = [
            { label: 'AcceleratorPedal', value: pedVal >= 0 ? (Math.round(pedVal) + ' %') : '--', rate: fmtRate('pedal', now), source: 'guard: ' + pedalGuard.state, status: pedVal >= 0 ? 'live' : (pedalGuard.state === 'jumped' ? 'warn' : 'off') },
            { label: 'FES Torque (actual)', value: Math.round(tqVal) + ' Nm', rate: fmtRate('torque', now), source: torqueLive ? 'FES live' : 'accel fallback', status: torqueLive ? 'live' : 'off' },
            { label: 'FES Boost (VTG)', value: boostVal >= 0 ? (boostVal.toFixed(2) + ' bar') : '--', rate: fmtRate('boost', now), source: pressUnit || 'BAR', status: boostVal >= 0 ? 'live' : 'off' },
            { label: 'CDS Engine Speed', value: Math.round(rpmVal) + ' rpm', rate: fmtRate('rpm', now), source: 'CDS.statusEngineSpeed2', status: rates.info('rpm', now).count ? 'live' : 'off' },
            { label: 'Gearbox (ZF 8HP)', value: gearVal === -1 ? 'R' : gearVal === 0 ? 'N/P' : (gearVal >= 1 && gearVal <= 10 ? 'G' + gearVal : '--'), rate: fmtRate('gear', now), source: 'VehicleInformation', status: gearVal !== clientMod.GEAR_UNKNOWN ? 'live' : 'off' },
            { label: 'Drive Mode (FES)', value: bus.driveModeName(driveMode), rate: fmtRate('mode', now), source: 'FES dynamic switch', status: rates.info('mode', now).count ? 'live' : 'off' },
            { label: 'Engine Status (MHEV)', value: engineRun === 1 ? 'OFF (Segeln)' : engineRun === 2 ? 'STARTING' : engineRun === 3 ? 'RUNNING' : '--', rate: fmtRate('run', now), source: 'CDS.statusEngineStatus', status: engineRun ? 'live' : 'off' },
            { label: 'Fuel Injection (raw)', value: lastInjRaw !== null ? String(lastInjRaw) : '--', rate: fmtRate('inj', now), source: 'CDS2 backup', status: lastInjRaw !== null ? 'live' : 'off' },
            {
                label: 'DME Delta (Req-Act)',
                value: eng ? ((eng.deltaPhaseName || 'IDLE') + ' ' + (eng.deltaTqPct >= 0 ? '+' : '') + (eng.deltaTqPct || 0) + '%') : '--',
                rate: '10 Hz',
                source: 'virtual B47 map',
                status: !eng ? 'off' : (eng.deltaPhase === 3 || eng.deltaPhase === 1 ? 'warn' : (eng.deltaPhase === 2 || eng.deltaPhase === 4 ? 'live' : 'off'))
            }
        ];

        return {
            page: page,
            themeKey: resolvedThemeKey(),
            soundOn: soundOn,
            demoActive: demo,
            ancActive: ancActive,
            muteReason: demo ? '' : isMutedByCar(),
            outputMode: activeOutputMode(),
            presetName: PRESET_NAMES[currentPreset()],
            driveMode: driveMode,
            engineRun: demo ? (ds.rpm > 0 ? 3 : 1) : engineRun,
            rpm: rpmVal,
            torqueNm: tqVal,
            estTorqueNm: Math.max(0, lastAccel * 85),
            torqueLive: torqueLive || demo,
            boostBar: boostVal,
            pedalPct: pedVal,
            pedalState: pedalGuard.state,
            gear: gearVal,
            volume: numSetting(settings, 'volume', 55),
            volEditing: volEditing,
            humpPct: numSetting(settings, 'hump_pct', 110),
            highPct: numSetting(settings, 'high_pct', 85),
            rearDoorPct: numSetting(settings, 'rear_door_pct', 75),
            turboRightPct: numSetting(settings, 'turbo_right_pct', 35),
            spatialRearPct: numSetting(settings, 'spatial_rear_pct', 100),
            highAttackMs: numSetting(settings, 'high_attack', 300),
            highReleaseMs: numSetting(settings, 'high_release', 50),
            logic7: boolSetting(settings, 'logic7_matrix', true),
            autoDriveMode: boolSetting(settings, 'auto_drive_mode', true),
            straightPipe: boolSetting(settings, 'straight_pipe', false),
            maxTorqueNm: numSetting(settings, 'max_torque', 528),
            engine: eng,
            engineConnected: engine.connected,
            engineError: engine.lastError,
            engineLogLast: engineLogLast,
            pingCh: pingCh,
            pingMaxCh: maxPingCh(),
            pingLabel: PING_LABELS[pingCh] || '',
            wifiActive: !!wifiServer.listening,
            wifiUrl: wifiServer.listening ? wifiServer.url() : '',
            wifiError: wifiServer.error || '',
            collectBusy: collectBusy,
            collectMsg: collectMsg,
            collectAt: collectAt,
            routeState: route.state,
            routeWhy: route.why,
            activeSources: route.lastActiveOther,
            signalRows: signalRows,
            probeBusy: probeBusy,
            probeError: probeError,
            probeAt: probeReport ? probeReport.atShort : '',
            probePageIdx: probePageIdx,
            probePages: probePages,
            probeSections: probeSections,
            probeHasReport: !!probeReport,
            restoreState: restoreState,
            restoreMsg: restoreMsg
        };
    }

    function stepSetting(key, delta, lo, hi, stepSize) {
        var cur = numSetting(settings, key, lo);
        var next = clamp(Math.round(cur + delta * stepSize), lo, hi);
        settings.set(key, next);
        pushTelemetry(0, 0);
        return render();
    }

    function cycleArray(key, arr) {
        var cur = numSetting(settings, key, arr[0]);
        var idx = arr.indexOf(cur);
        settings.set(key, arr[(idx + 1) % arr.length]);
        pushTelemetry(0, 0);
        return render();
    }

    var actions = {
        setPage: function (idx) {
            page = ((idx % uiMgu22.TABS.length) + uiMgu22.TABS.length) % uiMgu22.TABS.length;
            volEditing = false;
            return render();
        },
        toggleSound: function () {
            soundOn = !soundOn;
            if (!soundOn) {
                ancActive = false;
                demoUntil = 0;
                stopPing();
            }
            if (soundOn && route.state === 'refused') route.state = 'idle';
            pushTelemetry(0, 0);
            return render();
        },
        cyclePreset: function () {
            settings.set('preset', (currentPreset() + 1) % PRESET_NAMES.length);
            pushTelemetry(0, 0);
            return render();
        },
        runDemo: function () {
            ancActive = false;
            stopPing();
            demoStartedAt = nowMs();
            demoUntil = demoStartedAt + 8000;
            if (route.state === 'refused') route.state = 'idle';
            pushTelemetry(clientMod.FRESH_BOTH, clientMod.FLAG2_PEDAL_FRESH | clientMod.FLAG2_BOOST_FRESH);
            return render();
        },
        toggleAnc: function () {
            ancActive = !ancActive;
            if (ancActive) {
                demoUntil = 0;
                stopPing();
                if (route.state === 'refused') route.state = 'idle';
            }
            pushTelemetry(0, 0);
            return render();
        },
        runChannelPing: function () {
            if (pingTimer) {
                stopPing();
                pushTelemetry(0, 0);
                return render();
            }
            ancActive = false;
            demoUntil = 0;
            if (route.state === 'refused') route.state = 'idle';
            pingCh = 1;
            pushTelemetry(0, 0);
            var limitCh = maxPingCh();
            pingTimer = setInterval(function () {
                if (pingCh >= limitCh) {
                    stopPing();
                } else {
                    pingCh += 1;
                }
                pushTelemetry(0, 0);
                render();
            }, PING_STEP_MS);
            return render();
        },
        toggleWifiLog: function () {
            var p = wifiServer.listening ? wifiServer.stop() : wifiServer.start();
            return Promise.resolve(p).then(function () { return render(); });
        },
        collectDiagnosticLogs: function () {
            if (collectBusy) return Promise.resolve();
            collectBusy = true;
            collectMsg = 'Collecting read-only diagnostics...';
            render();
            return buildBundleText(true).then(function (bundle) {
                var fsMod = require('fs');
                var pathMod = require('path');
                if (!ctx.dataDir) throw new Error('App data directory unavailable');
                if (!fsMod.existsSync(ctx.dataDir)) fsMod.mkdirSync(ctx.dataDir);
                var stamp = new Date().toISOString().replace(/[:.]/g, '-');
                var name = 'asd20d-diagnostics-' + stamp + '.txt';
                var outPath = pathMod.join(ctx.dataDir, name);
                var tmpPath = outPath + '.tmp';
                fsMod.writeFileSync(tmpPath, bundle, { encoding: 'utf8', mode: 384 });
                fsMod.renameSync(tmpPath, outPath);
                collectAt = new Date().toISOString();
                collectMsg = 'Saved ' + name + ' (' + Buffer.byteLength(bundle, 'utf8') + ' bytes)';
                if (!wifiServer.listening) return wifiServer.start().then(function () {
                    if (wifiServer.error) collectMsg += '; Wi-Fi export error: ' + wifiServer.error;
                    else collectMsg += '; open ' + wifiServer.url();
                });
            }).catch(function (err) {
                collectMsg = 'Collection failed: ' + String(err && err.message ? err.message : err);
            }).then(function () {
                collectBusy = false;
                return render();
            });
        },
        cycleOutput: function () {
            settings.set('output_mode', (activeOutputMode() + 1) % 6);
            route.state = 'idle';
            route.reusedSource = 0;
            route.why = '';
            pushTelemetry(0, 0);
            return render();
        },
        toggleVolEdit: function () { volEditing = !volEditing; return render(); },
        exitVolEdit: function () { volEditing = false; return render(); },
        stepVolume: function (delta) { return stepSetting('volume', delta, 10, 100, 5); },
        stepHump: function (delta) { return stepSetting('hump_pct', delta, 0, 150, 10); },
        stepHigh: function (delta) { return stepSetting('high_pct', delta, 0, 150, 10); },
        stepRearDoor: function (delta) { return stepSetting('rear_door_pct', delta, 0, 100, 10); },
        stepTurbo: function (delta) { return stepSetting('turbo_right_pct', delta, 0, 150, 10); },
        toggleLogic7: function () {
            settings.set('logic7_matrix', !boolSetting(settings, 'logic7_matrix', true));
            pushTelemetry(0, 0);
            return render();
        },
        toggleAutoMode: function () {
            settings.set('auto_drive_mode', !boolSetting(settings, 'auto_drive_mode', true));
            pushTelemetry(0, 0);
            return render();
        },
        toggleStraightPipe: function () {
            settings.set('straight_pipe', !boolSetting(settings, 'straight_pipe', false));
            pushTelemetry(0, 0);
            return render();
        },
        cycleBloom: function () { return cycleArray('high_attack', BLOOM_STEPS); },
        cycleCut: function () { return cycleArray('high_release', CUT_STEPS); },
        refreshRoute: function () {
            return route.inspect().catch(function () {}).then(render);
        },
        runAudioProbe: function () {
            if (probeBusy) return Promise.resolve();
            probeBusy = true;
            probeError = '';
            render();
            var opts = Object.assign({
                route: route,
                signals: signals,
                dataDir: ctx.dataDir
            }, d.probeOpts || {});
            return audioProbeMod.runAudioProbe(opts).then(function (rep) {
                probeReport = rep;
                var built = audioProbeMod.buildProbePages(rep, uiMgu22.PROBE_ROWS_PER_PAGE);
                probePages = built.pages;
                probeSections = built.sections;
                probePageIdx = 0;
                probeBusy = false;
                return render();
            }, function (err) {
                probeError = err && err.message ? err.message : String(err);
                probeBusy = false;
                return render();
            });
        },
        openAndRunProbe: function () {
            page = 4;
            volEditing = false;
            return actions.runAudioProbe();
        },
        prevProbePage: function () {
            if (probePages.length > 0) {
                probePageIdx = (probePageIdx - 1 + probePages.length) % probePages.length;
            }
            return render();
        },
        nextProbePage: function () {
            if (probePages.length > 0) {
                probePageIdx = (probePageIdx + 1) % probePages.length;
            }
            return render();
        },
        nextProbeSection: function () {
            if (probeSections.length > 0 && probePages.length > 0) {
                var curSec = probePages[probePageIdx] ? probePages[probePageIdx].section : '';
                var idx = 0;
                for (var i = 0; i < probeSections.length; i++) {
                    if (probeSections[i].name === curSec) { idx = i; break; }
                }
                probePageIdx = probeSections[(idx + 1) % probeSections.length].startPage;
            }
            return render();
        },
        resetDefaults: function () {
            settings.set('preset', 4);
            settings.set('volume', 55);
            settings.set('hump_pct', 110);
            settings.set('high_pct', 85);
            settings.set('spatial_rear_pct', 100);
            settings.set('rear_door_pct', 75);
            settings.set('turbo_right_pct', 35);
            settings.set('logic7_matrix', true);
            settings.set('auto_drive_mode', true);
            settings.set('straight_pipe', false);
            settings.set('max_torque', 528);
            settings.set('high_attack', 300);
            settings.set('high_release', 50);
            pushTelemetry(0, 0);
            return render();
        },
        requestSystemRestore: function () {
            if (restoreState === 'pending') return render();
            var now = nowMs();
            if (now >= restoreConfirmUntil) {
                restoreConfirmUntil = now + 5000;
                restoreState = 'confirm';
                restoreMsg = 'Tap ROLLBACK again within 5s to remove all SmartX/AVB overrides & restore stock';
                return render();
            }
            restoreConfirmUntil = 0;
            soundOn = false;
            ancActive = false;
            demoUntil = 0;
            stopPing();
            if (route && typeof route.disconnect === 'function') {
                Promise.resolve(route.disconnect()).catch(function () {});
            }
            settings.set('output_mode', 0);
            settings.set('preset', 4);
            settings.set('volume', 55);
            settings.set('hump_pct', 110);
            settings.set('high_pct', 85);
            settings.set('spatial_rear_pct', 100);
            settings.set('rear_door_pct', 75);
            settings.set('turbo_right_pct', 35);
            settings.set('logic7_matrix', true);
            settings.set('auto_drive_mode', true);
            settings.set('straight_pipe', false);
            settings.set('max_torque', 528);
            settings.set('high_attack', 300);
            settings.set('high_release', 50);
            engine.send(buildAsk(0, 0.05, 0, clientMod.FLAG2_RESTORE_SYS, 0));
            try {
                var fsMod = require('fs');
                var reqPath = probePathHelper('/run/asd20d-ctrl/restore-request');
                fsMod.writeFileSync(reqPath, 'restore\n', 'utf8');
            } catch (e) {}
            restoreState = 'pending';
            restoreMsg = 'Rolling back system files & disarming SmartX...';
            return render();
        }
    };

    function render() {
        if (!ctx.canvas || !ui || !ui.image) return Promise.resolve();
        var cv = ctx.canvas(1600, 520);
        var kitTheme = ctx.theme ? ctx.theme() : null;
        uiMgu22.render(cv, kitTheme, buildViewModel(), actions);
        return ui.image('MAIN_GFX', cv);
    }

    function updateVolumeFromX(x) {
        var r = uiMgu22.VOL_RECT;
        var frac = clamp((x - r.left) / (r.right - r.left), 0, 1);
        var vol = Math.round((10 + frac * 90) / 5) * 5;
        settings.set('volume', clamp(vol, 10, 100));
        pushTelemetry(0, 0);
    }

    function wireSignals() {
        if (!signals || !signals.watch) return Promise.resolve();
        var tasks = [];
        function safeWatch(iface, instance, handlers) {
            try {
                tasks.push(Promise.resolve(signals.watch(iface, instance, handlers, log)).catch(function (e) {
                    if (log && log.warn) log.warn('signal watch ' + iface + ': ' + e);
                }));
            } catch (e) {
                if (log && log.warn) log.warn('signal watch ' + iface + ': ' + e);
            }
        }
        safeWatch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusEngineSpeed2: function (v) {
                var r = bus.decodeRpm(v);
                if (r !== null) {
                    lastRpm = r;
                    rates.hit('rpm', nowMs());
                    pushTelemetry(clientMod.FRESH_RPM, 0);
                }
            },
            statusEngineStatus: function (v) {
                var st = bus.decodeEngineRun(v);
                if (st !== null) {
                    engineRun = st;
                    rates.hit('run', nowMs());
                    pushTelemetry(0, 0);
                }
            }
        });
        safeWatch('de.bmw.infotainment.drivingexcitement.FES', '1', {
            statusActualValueTorque2: function (v) {
                var t = bus.decodeTorque(v);
                if (t !== null) {
                    if (firstTorqueVal === null) firstTorqueVal = t;
                    if (Math.abs(t) > 5 || Math.abs(t - firstTorqueVal) > 2) {
                        torqueLive = true;
                    }
                    lastTorque = t;
                    rates.hit('torque', nowMs());
                    if (torqueLive) pushTelemetry(clientMod.FRESH_TORQUE, 0);
                }
            },
            statusSwitchDriveDynamicSport2: function (v) {
                var b = bus.decodeBoost(v, pressUnit);
                if (b !== null) {
                    lastBoostBar = b;
                    rates.hit('boost', nowMs());
                    pushTelemetry(0, clientMod.FLAG2_BOOST_FRESH);
                }
            },
            statusFESVehicleDynamicSwitchHMI: function (v) {
                var m = bus.decodeDriveMode(v);
                if (m !== null) {
                    driveMode = m;
                    rates.hit('mode', nowMs());
                    pushTelemetry(0, 0);
                }
            }
        });
        safeWatch('de.bmw.powertrain.AcceleratorPedal', '1', {
            AngleAcceleratorPedal: function (v) {
                var raw = bus.decodePedalRaw(v);
                if (raw !== null) {
                    var ok = pedalGuard.feed(raw, nowMs());
                    if (ok !== null) {
                        lastPedalPct = ok;
                        rates.hit('pedal', nowMs());
                        pushTelemetry(0, clientMod.FLAG2_PEDAL_FRESH);
                    }
                }
            }
        });
        safeWatch('de.bmw.infotainment.vehicle.Vehicle', '1', {
            statusNewCurrentUnitsStatusExt: function (v) {
                var u = bus.decodePressUnit(v);
                if (u) pressUnit = u;
            }
        });
        safeWatch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: function (v) {
                var s = bus.decodeSpeed(v);
                if (s !== null) {
                    lastSpeed = s;
                    if (s > 15) parkingMute = false;
                }
            }
        });
        safeWatch('de.bmw.infotainment.vehicle.CDS2', '1', {
            statusLongitudinalAccelerationMassCenter: function (v) {
                var a = bus.decodeAccelLong(v);
                if (a !== null) {
                    lastAccel = a;
                    if (!torqueLive) pushTelemetry(clientMod.FRESH_TORQUE, 0);
                }
            },
            statusInjectionVolume: function (v) {
                var inj = bus.decodeInjectionRaw(v);
                if (inj !== null) {
                    lastInjRaw = inj;
                    rates.hit('inj', nowMs());
                }
            }
        });
        safeWatch('de.bmw.infrastructure.VehicleInformation', '1', {
            statusGearboxDrive: function (v) {
                var g = bus.decodeGear(v);
                if (g !== null) {
                    lastGear = g;
                    if (g === -1) parkingMute = true;
                    rates.hit('gear', nowMs());
                    pushTelemetry(0, 0);
                }
            },
            DataPowerTrain2: function (v) {
                var sel = bus.decodeSelection(v);
                if (sel !== null && lastGear === clientMod.GEAR_UNKNOWN) {
                    lastGear = sel;
                    if (sel === -1) parkingMute = true;
                    pushTelemetry(0, 0);
                }
            }
        });
        safeWatch('de.bmw.infotainment.communications.Phone', '1', {
            aggregatedCallState: function (v) {
                var txt = v && typeof v === 'object' ? JSON.stringify(v) : String(v || '');
                callActive = CALL_ACTIVE_RE.test(txt);
                pushTelemetry(0, 0);
            }
        });
        return Promise.all(tasks).catch(function (e) {
            if (log && log.warn) log.warn('signal watch: ' + e);
        });
    }

    function start() {
        route.recoverStale().catch(function () {});
        engine.start();

        if (typeof ctx.hideButton === 'function') {
            ctx.hideButton('BTN_PAGE_PREV');
            ctx.hideButton('BTN_SETTINGS');
        }
        if (ui && ui.onClick) {
            ui.onClick('BTN_PAGE', function () { actions.setPage(page + 1); });
            ui.onClick('BTN_PAGE_PREV', function () { actions.setPage(page - 1); });
        }
        if (typeof ctx.onTab === 'function') {
            ctx.onTab(function (index) { if (index !== page) actions.setPage(index); });
        }
        if (typeof ctx.onTouch === 'function') {
            ctx.onTouch(function (phase, x, y) {
                if (page !== 0) {
                    if (volTouching && phase === 3) volTouching = false;
                    return false;
                }
                var r = uiMgu22.VOL_RECT;
                if (phase === 1) {
                    if (x < r.boxX || x > r.boxX + r.boxW || y < r.boxY || y > r.boxY + r.boxH) return false;
                    volEditing = false;
                    volTouching = true;
                    updateVolumeFromX(x);
                    return true;
                }
                if (!volTouching) return false;
                if (phase === 2) { updateVolumeFromX(x); return true; }
                if (phase === 3) { updateVolumeFromX(x); volTouching = false; return true; }
                return true;
            });
        }
        if (settings && settings.onChange) {
            settings.onChange(function (key) {
                if (key === 'output_mode') { route.state = 'idle'; route.reusedSource = 0; route.why = ''; }
                pushTelemetry(0, 0);
            });
        }

        tickTimer = setInterval(function () {
            var t = nowMs();
            refreshEngineLog(t);
            if (restoreState === 'confirm' && t >= restoreConfirmUntil) {
                restoreConfirmUntil = 0;
                restoreState = 'idle';
                restoreMsg = '';
            }
            refreshRestoreStatus(t);
            if ((soundOn || ancActive || t < demoUntil || pingCh > 0) && t - lastPromptCheckAt >= 1200) {
                lastPromptCheckAt = t;
                route.inspect().catch(function () {});
            }
            pushTelemetry(t < demoUntil ? clientMod.FRESH_BOTH : 0, t < demoUntil ? (clientMod.FLAG2_PEDAL_FRESH | clientMod.FLAG2_BOOST_FRESH) : 0);
        }, 120);

        refreshEngineLog(nowMs());
        if (typeof ctx.loop === 'function') {
            ctx.loop('MAIN', 15, render);
        }
        try { render(); } catch (e) { if (log && log.warn) log.warn('initial render: ' + e); }
        return wireSignals();
    }

    function stop() {
        stopPing();
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        soundOn = false;
        ancActive = false;
        demoUntil = 0;
        engine.send(buildAsk(0, 0.05, 0, 0, 0));
        engine.close();
        var stopWifi = wifiServer && wifiServer.stop ? wifiServer.stop() : Promise.resolve();
        return Promise.resolve(stopWifi).then(function () { return route.disconnect(); });
    }

    return {
        start: start,
        stop: stop,
        render: render,
        buildAsk: buildAsk,
        buildViewModel: buildViewModel,
        actions: actions,
        computeDemoTelemetry: computeDemoTelemetry,
        getState: function () {
            return {
                page: page,
                soundOn: soundOn,
                ancActive: ancActive,
                pingCh: pingCh,
                wifiActive: !!wifiServer.listening,
                callActive: callActive,
                parkingMute: parkingMute,
                lastRpm: lastRpm,
                lastTorque: lastTorque,
                torqueLive: torqueLive,
                pedalPct: lastPedalPct,
                pedalState: pedalGuard.state,
                boostBar: lastBoostBar,
                gear: lastGear,
                driveMode: driveMode,
                engineRun: engineRun
            };
        }
    };
}

if (require.main === module || (!process.env.ASD20D_TEST && require('fs').existsSync(require('path').join(__dirname, 'kit', 'mgu.js')))) {
    const mgu = require('./kit/mgu');
    mgu.run({
        start: function (ctx) {
            var ctrl = createController(ctx);
            if (ctx.onShutdown) ctx.onShutdown(function () { return ctrl.stop(); });
            process.on('SIGTERM', function () { ctrl.stop(); });
            return ctrl.start();
        }
    });
}

module.exports = {
    createController: createController,
    computeDemoTelemetry: computeDemoTelemetry,
    PRESET_NAMES: PRESET_NAMES
};
