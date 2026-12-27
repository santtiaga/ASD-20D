'use strict';
// SPDX-License-Identifier: MIT
// ASD 20d — iDrive 7 OAP companion app for BMW G31/G30 LCI 520d (B47D20).
// Feeds real-time SOME/IP telemetry to native C asd20d-engine and manages
// safe SmartX overlay routing (with CarPlay Mix fallback).
// Strict Node 8 / ES2017 compatible.
const { EngineClient, FRESH_RPM, FRESH_TORQUE, FRESH_BOTH } = require('./client');
const { OverlayRoute } = require('./route');

const PRESET_NAMES = ['B57 Deep', 'B57 Sport', 'B58 Silk', 'V8 Low'];
const CALL_ACTIVE_RE = /ACTIVE|RING|DIALING|HOLD|ALERT/i;

function computeDemoTelemetry(tSec) {
    var t = tSec % 12.0;
    if (t < 1.0) return { rpm: 820, torque: 18, speed: 0 };
    if (t < 3.0) {
        var u1 = (t - 1.0) / 2.0;
        return { rpm: 1200 + u1 * 3100, torque: 365, speed: u1 * 44 };
    }
    if (t < 3.16) return { rpm: 3200, torque: 20, speed: 45 };
    if (t < 5.3) {
        var u2 = (t - 3.16) / 2.14;
        return { rpm: 2650 + u2 * 1850, torque: 395, speed: 46 + u2 * 42 };
    }
    if (t < 5.46) return { rpm: 3400, torque: 15, speed: 89 };
    if (t < 7.2) {
        var u3 = (t - 5.46) / 1.74;
        return { rpm: 2950 + u3 * 1250, torque: 375, speed: 90 + u3 * 36 };
    }
    if (t < 9.2) {
        var u4 = (t - 7.2) / 2.0;
        return { rpm: 4200 - u4 * 2200, torque: -25, speed: 126 - u4 * 22 };
    }
    if (t < 10.8) return { rpm: 0, torque: 0, speed: 96 };
    return { rpm: 850, torque: 22, speed: 90 };
}

function createController(ctx, deps) {
    var d = deps || {};
    var ui = ctx.ui;
    var settings = ctx.settings;
    var log = ctx.log;
    var signals = ctx.signals;

    var engine = d.engine || new EngineClient({
        onStatus: function (st) {
            lastEngine = st;
            renderStatus();
        },
        onError: function (msg) {
            log.warn('engine socket: ' + msg);
        }
    });
    var route = d.route || new OverlayRoute({
        signals: signals,
        log: log,
        dataDir: ctx.dataDir
    });

    var soundOn = false;
    var demoUntil = 0;
    var demoStartedAt = 0;
    var callActive = false;
    var lastRpm = 0;
    var lastTorque = 0;
    var lastSpeed = 0;
    var lastAccel = 0;
    var firstTorqueVal = null;
    var torqueLive = false;
    var lastRpmAt = 0;
    var lastTorqueAt = 0;
    var lastEngine = null;
    var tickTimer = null;

    function nowMs() { return Date.now(); }

    function isMutedByCar() {
        if (callActive) return 'phone call';
        return '';
    }

    function activeOutputMode() {
        return Number(settings.get('output_mode')) === 1 ? 1 : 0;
    }

    function currentPreset() {
        var idx = Number(settings.get('preset')) || 0;
        if (idx < 0 || idx >= PRESET_NAMES.length) idx = 0;
        return idx;
    }

    function buildAsk(freshMask, dtRpmS, dtTorqueS) {
        var demo = nowMs() < demoUntil;
        var rpm = lastRpm;
        var tq = torqueLive ? lastTorque : Math.max(0, lastAccel * 85);
        var spd = lastSpeed;
        var fm = typeof freshMask === 'number' ? (freshMask & FRESH_BOTH) : (freshMask ? FRESH_BOTH : 0);
        if (demo) {
            var ds = computeDemoTelemetry((nowMs() - demoStartedAt) / 1000);
            rpm = ds.rpm;
            tq = ds.torque;
            spd = ds.speed;
            fm = FRESH_BOTH;
        }
        var muteReason = demo ? '' : isMutedByCar();
        var wantOn = (soundOn || demo) && !muteReason;

        return {
            rpm: rpm,
            torqueNm: tq,
            maxTorqueNm: Number(settings.get('max_torque')) || 400,
            speedKmh: spd,
            dtS: dtRpmS || 0.05,
            dtTorqueS: dtTorqueS || 0,
            on: wantOn,
            fresh: fm,
            preset: currentPreset(),
            outputMode: activeOutputMode(),
            volume: Number(settings.get('volume')) || 55,
            humpPct: Number(settings.get('hump_pct')),
            highPct: Number(settings.get('high_pct')),
            highAttackMs: Number(settings.get('high_attack')) || 300,
            highReleaseMs: Number(settings.get('high_release')) || 50
        };
    }

    function syncRoute(wantOn) {
        if (activeOutputMode() === 1) {
            if (route.ownedId) route.disconnect();
            return;
        }
        if (wantOn && !route.ownedId && !route.busy && route.state !== 'refused' && route.state !== 'unavailable') {
            route.connect();
        } else if (!wantOn && route.ownedId) {
            route.disconnect();
        }
    }

    function pushTelemetry(freshMask) {
        var t = nowMs();
        var fm = typeof freshMask === 'number' ? (freshMask & FRESH_BOTH) : (freshMask ? FRESH_BOTH : 0);
        var dtRpmS = 0.05;
        var dtTorqueS = 0;
        if (fm & FRESH_RPM) {
            dtRpmS = lastRpmAt > 0 ? Math.max(0.005, Math.min(0.5, (t - lastRpmAt) / 1000)) : 0.05;
            lastRpmAt = t;
        }
        if (fm & FRESH_TORQUE) {
            dtTorqueS = lastTorqueAt > 0 ? Math.max(0.005, Math.min(0.5, (t - lastTorqueAt) / 1000)) : 0.05;
            lastTorqueAt = t;
        }
        var ask = buildAsk(fm, dtRpmS, dtTorqueS);
        syncRoute(ask.on);
        engine.send(ask);
    }

    function renderStatus() {
        var modeTxt = activeOutputMode() === 1 ? 'CarPlay Mix' : 'SmartX Overlay';
        var stTxt = lastEngine ? lastEngine.state : (engine.connected ? 'connected' : 'engine offline');
        var b1 = lastEngine ? lastEngine.band1Pct : 0;
        var b2 = lastEngine ? lastEngine.band2Pct : 0;
        var rpm = lastEngine ? Math.round(lastEngine.effRpm) : Math.round(lastRpm);
        var mute = isMutedByCar();
        var line = (soundOn ? 'ON' : 'OFF') + ' | ' + stTxt + ' | ' + modeTxt;
        if (mute) line += ' | MUTED (' + mute + ')';
        else if (nowMs() < demoUntil) line += ' | DEMO';
        line += ' | ' + rpm + ' rpm | B1:' + b1 + '% B2:' + b2 + '%';

        ui.text('STATUS', line);
        ui.text('BTN_TOGGLE', soundOn ? 'Sound: ON' : 'Sound: OFF');
        ui.text('BTN_PRESET', 'Preset: ' + PRESET_NAMES[currentPreset()]);
    }

    function renderDiag() {
        var lines = [
            'ASD 20d v0.1.0 (B47D20 / G31 LCI)',
            'Engine socket: ' + (engine.connected ? 'connected' : 'offline ' + engine.lastError),
            'Engine state: ' + (lastEngine ? lastEngine.state : 'n/a'),
            'Realtime SCHED_RR: ' + (lastEngine && lastEngine.realtime ? 'yes' : 'no'),
            'Max DSP block: ' + (lastEngine ? lastEngine.maxBlockUs : 0) + ' us (budget 5333 us)',
            'Underruns: ' + (lastEngine ? lastEngine.underruns : 0),
            'CarPlay mix blocks: ' + (lastEngine ? lastEngine.mixedBlocks : 0),
            'Output mode: ' + (activeOutputMode() === 1 ? 'CarPlay Mix (48k stereo)' : 'SmartX Overlay (24k mono)'),
            'Overlay route: ' + route.state + (route.why ? ' (' + route.why + ')' : ''),
            'Active AM sources: ' + (route.lastActiveOther || 'unknown'),
            'Telemetry: rpm=' + Math.round(lastRpm) + ' tq=' + Math.round(lastTorque) + 'Nm (' + (torqueLive ? 'FES live' : 'accel fallback') + ') spd=' + Math.round(lastSpeed),
            'Band meters: B1=' + (lastEngine ? lastEngine.band1Pct : 0) + '% B2=' + (lastEngine ? lastEngine.band2Pct : 0) + '%',
            'Call mute: ' + (callActive ? 'yes' : 'no')
        ];
        ui.text('DIAG_TEXT', lines.join('\n'));
    }

    function wireSignals() {
        if (!signals || !signals.watch) return Promise.resolve();
        var tasks = [];
        tasks.push(signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusEngineSpeed2: function (v) {
                var r = v && (v.actualValueRPMEngineCrankshaft !== undefined ? v.actualValueRPMEngineCrankshaft : v.rpm);
                if (typeof r === 'number' && isFinite(r)) {
                    lastRpm = r;
                    pushTelemetry(FRESH_RPM);
                }
            }
        }, log));
        tasks.push(signals.watch('de.bmw.infotainment.drivingexcitement.FES', '1', {
            statusActualValueTorque2: function (v) {
                var t = typeof v === 'number'
                    ? v
                    : (v && (v.actualValueTorque !== undefined ? v.actualValueTorque : v.torque));
                if (typeof t === 'number' && isFinite(t)) {
                    if (firstTorqueVal === null) firstTorqueVal = t;
                    if (Math.abs(t) > 5 || Math.abs(t - firstTorqueVal) > 2) {
                        torqueLive = true;
                    }
                    lastTorque = t;
                    if (torqueLive) pushTelemetry(FRESH_TORQUE);
                }
            }
        }, log));
        tasks.push(signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: function (v) {
                var s = v && (v.actualValueCarSpeed !== undefined ? v.actualValueCarSpeed : v.speed);
                if (typeof s === 'number' && isFinite(s)) lastSpeed = s;
            }
        }, log));
        tasks.push(signals.watch('de.bmw.infotainment.vehicle.CDS2', '1', {
            statusLongitudinalAccelerationMassCenter: function (v) {
                var a = v && v.accelerationLongitudinal;
                if (typeof a === 'number' && isFinite(a)) {
                    lastAccel = a;
                    if (!torqueLive) pushTelemetry(FRESH_TORQUE);
                }
            }
        }, log));
        tasks.push(signals.watch('de.bmw.infotainment.communications.Phone', '1', {
            aggregatedCallState: function (v) {
                var txt = v && typeof v === 'object' ? JSON.stringify(v) : String(v || '');
                callActive = CALL_ACTIVE_RE.test(txt);
                pushTelemetry(0);
                renderStatus();
            }
        }, log));
        return Promise.all(tasks).catch(function (e) { log.warn('signal watch: ' + e); });
    }

    function start() {
        route.recoverStale().catch(function () {});
        engine.start();

        ui.onClick('BTN_TOGGLE', function () {
            soundOn = !soundOn;
            if (!soundOn) demoUntil = 0;
            if (soundOn && route.state === 'refused') route.state = 'idle';
            pushTelemetry(0);
            renderStatus();
        });
        ui.onClick('BTN_PRESET', function () {
            settings.set('preset', (currentPreset() + 1) % PRESET_NAMES.length);
            pushTelemetry(0);
            renderStatus();
        });
        ui.onClick('BTN_DEMO', function () {
            demoStartedAt = nowMs();
            demoUntil = demoStartedAt + 8000;
            if (route.state === 'refused') route.state = 'idle';
            pushTelemetry(FRESH_BOTH);
            renderStatus();
        });
        ui.onClick('BTN_DIAG', function () {
            route.inspect().catch(function () {}).then(function () {
                renderDiag();
                ui.open('DIAG');
            });
        });
        ui.onClick('BTN_REFRESH_DIAG', function () {
            route.inspect().catch(function () {}).then(renderDiag);
        });

        settings.onChange(function (key) {
            if (key === 'output_mode') {
                route.state = 'idle';
                route.why = '';
                if (activeOutputMode() === 1 && route.ownedId) route.disconnect();
            }
            pushTelemetry(0);
            renderStatus();
        });

        tickTimer = setInterval(function () {
            pushTelemetry(nowMs() < demoUntil ? FRESH_BOTH : 0);
            renderStatus();
        }, 120);

        renderStatus();
        return wireSignals();
    }

    function stop() {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        soundOn = false;
        demoUntil = 0;
        engine.send(buildAsk(0, 0.05, 0));
        engine.close();
        return route.disconnect();
    }

    return {
        start: start,
        stop: stop,
        buildAsk: buildAsk,
        computeDemoTelemetry: computeDemoTelemetry,
        renderStatus: renderStatus,
        renderDiag: renderDiag,
        getState: function () {
            return {
                soundOn: soundOn,
                callActive: callActive,
                lastRpm: lastRpm,
                lastTorque: lastTorque,
                torqueSeen: torqueLive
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
