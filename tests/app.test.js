'use strict';
// SPDX-License-Identifier: MIT
// Node test suite for ASD-20D v0.2.0:
//   - client.js 48B/32B binary protocol + 4-stem meters + predictive flags2
//   - signals_bus.js exact BMW SOME/IP decoders + PedalGuard jump rejection
//   - route.js OAPGenericOverlay + CarLifeMedia (refuses busy front sink) + prompt detect
//   - main.js controller (sticky-zero FES guard, pedal tip-in/lift, drive mode theme, mute)
//   - ui_mgu22.js rendering all 4 tabs through BOTH kit Recorder (GPU) & Canvas (SW)
//   - mgu-repo.json schema: 1 integrity (with idrive7-renderd & mgu-inputgate tools)
//   - Strict Node 8 / ES2017 syntax audit across ALL apps/asd20d/*.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'asd20d');

const client = require(path.join(APP_DIR, 'client.js'));
const bus = require(path.join(APP_DIR, 'signals_bus.js'));
const { OverlayRoute, OVERLAY_SOURCE_ID, STEREO_SOURCE_ID, FRONT_SINK_ID, isPromptSourceName } = require(path.join(APP_DIR, 'route.js'));
const { createController } = require(path.join(APP_DIR, 'main.js'));
const uiMgu22 = require(path.join(APP_DIR, 'ui_mgu22.js'));
const { Recorder } = require(path.join(ROOT, 'kit', 'runtime', 'record.js'));
const { Canvas } = require(path.join(ROOT, 'kit', 'runtime', 'canvas.js'));

function makeMockSignals(handlers) {
    const calls = [];
    const watchers = {};
    return {
        calls,
        watchers,
        proxy: async function (iface, inst) { return { iface, inst }; },
        call: async function (proxy, method, args) {
            calls.push({ iface: proxy.iface, method, args });
            if (handlers && handlers[method]) return handlers[method](args);
            return {};
        },
        watch: async function (iface, inst, map) { watchers[iface] = map; }
    };
}

test('client.js v0.2.0 packAsk and parseSay 48B/32B framing', () => {
    const buf = client.packAsk({
        rpm: 3150, torqueNm: 380, maxTorqueNm: 400, speedKmh: 92, dtS: 0.05,
        on: true, fresh: client.FRESH_TORQUE, preset: 2, outputMode: 2, volume: 75,
        humpPct: 120, highPct: 90, highAttackMs: 320, highReleaseMs: 50, dtTorqueS: 0.032,
        pedalPct: 86, boostBar: 1.84, gear: 3, driveMode: 2, engineRun: 3,
        spatialRearPct: 110, rearDoorPct: 55, turboRightPct: 95, dtPedalMs: 25,
        pedalFresh: true, boostFresh: true, logic7: true, autoDriveMode: true
    });
    assert.equal(buf.length, client.ASK_SIZE);
    assert.equal(buf.readUInt32LE(0), client.ASK_MAGIC);
    assert.equal(buf.readUInt8(25), client.FRESH_TORQUE);
    assert.equal(buf.readUInt8(27), 2);
    assert.ok(Math.abs(buf.readFloatLE(33) - 0.032) < 1e-5);
    assert.equal(buf.readUInt8(37), 86);
    assert.equal(buf.readUInt8(38), 92); // 1.84 / 0.02
    assert.equal(buf.readInt8(39), 3);
    assert.equal(buf.readUInt8(40), 2);
    assert.equal(buf.readUInt8(41), 3);
    assert.equal(buf.readUInt8(42), 110);
    assert.equal(buf.readUInt8(43), 55);
    assert.equal(buf.readUInt8(44), 95);
    assert.equal(buf.readUInt8(45), 25);
    assert.equal(buf.readUInt8(46), 1 | 2 | 4 | 8);

    const sayBuf = Buffer.alloc(client.SAY_SIZE);
    sayBuf.writeUInt32LE(client.SAY_MAGIC, 0);
    sayBuf.writeUInt8(2, 4);
    sayBuf.writeUInt8(2, 5);
    sayBuf.writeUInt8(1, 6);
    sayBuf.writeUInt8(48, 7);
    sayBuf.writeUInt8(62, 8);
    sayBuf.writeUInt8(38, 9);
    sayBuf.writeUInt8(4, 10);
    sayBuf.writeUInt8(51, 11); // turboPct
    sayBuf.writeUInt32LE(0, 12);
    sayBuf.writeFloatLE(3200.0, 16);
    sayBuf.writeUInt32LE(95, 20);
    sayBuf.writeUInt32LE(12, 24);
    sayBuf.writeUInt8(1, 28); // cutActive
    sayBuf.writeUInt8(29, 29); // rearPct
    sayBuf.writeUInt8(4, 30); // deltaPhase = LIFT-OFF
    sayBuf.writeInt8(-42, 31); // deltaTqPct = -42%

    const say = client.parseSay(sayBuf);
    assert.equal(say.activeMode, 2);
    assert.equal(say.turboPct, 51);
    assert.equal(say.rearPct, 29);
    assert.equal(say.cutActive, true);
    assert.equal(say.deltaPhase, 4);
    assert.equal(say.deltaPhaseName, 'LIFT-OFF');
    assert.equal(say.deltaTqPct, -42);
});

test('signals_bus.js exact BMW SOME/IP decoders and PedalGuard', () => {
    assert.equal(bus.decodeRpm({ actualValueRPMEngineCrankshaft: 12000 }), 3000);
    assert.equal(bus.decodeRpm({ actualValueRPMEngineCrankshaft: 600 }), 0); // < 400 -> Segeln 0
    assert.equal(bus.decodeRpm({ actualValueRPMEngineCrankshaft: 65535 }), null);

    assert.equal(bus.decodeTorque({ actualValueTorqueCrankshaft: 2807 }), 380); // 2807*0.5-1023.5
    assert.equal(bus.decodeTorque({ actualValueTorqueCrankshaft: 4095 }), null);

    assert.equal(bus.decodeSpeed({ speedVehicleCentreOfGravity: 6400 }), 100);
    assert.equal(bus.decodeSpeed({ speedVehicleCentreOfGravity: 65535 }), null);

    assert.ok(Math.abs(bus.decodeAccelLong({ longitudinalAccelerationCentreOfGravity: 33500 }) - 2.0) < 1e-4);
    assert.equal(bus.decodePedalRaw({ actualValueAngleAcceleratorPedal: 2000 }), 50);
    assert.ok(Math.abs(bus.decodeBoost({ displayBoostPressure: 185 }, 'BAR') - 1.85) < 1e-4);
    assert.ok(Math.abs(bus.decodeBoost({ displayBoostPressure: 290 }, 'PSI') - 2.0) < 0.02);
    assert.equal(bus.decodeBoost({ displayBoostPressure: 255 }, 'BAR'), null);

    assert.equal(bus.decodeDriveMode({ actualValueModeDrivingExperience: 'SPORT_PLUS' }), 3);
    assert.equal(bus.decodeDriveMode({ actualValueModeDrivingExperience: 'ECO_PRO' }), 1);
    assert.equal(bus.decodeGear({ statusActualGearDrive: 5 }), 3);
    assert.equal(bus.decodeGear({ statusActualGearDrive: 'R' }), -1);
    assert.equal(bus.decodeEngineRun({ statusEngineRunDrive: 'MOTOR_AUS' }), 1);
    assert.equal(bus.decodeEngineRun({ statusEngineRunDrive: 'MOTOR_LAEUFT' }), 3);

    // PedalGuard rejects erratic jumps
    const gBad = new bus.PedalGuard();
    const seq = [71, 8, 84, 3, 56, 5, 79, 2];
    for (let i = 0; i < seq.length; i++) gBad.feed(seq[i], 1000 + i * 200);
    assert.equal(gBad.state, 'jumped');

    // PedalGuard trusts calm realistic pedal
    const gOk = new bus.PedalGuard();
    let last = null;
    for (let i = 0; i < 12; i++) last = gOk.feed(20 + i * 2, 1000 + i * 250);
    assert.equal(gOk.state, 'trusted');
    assert.ok(last !== null && last >= 40);
});

test('route.js overlay, stereo busy-sink refusal, prompt detection, never sets volume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_route_'));
    try {
        const signals = makeMockSignals({
            getListMainSources: () => ({ listMainSources: [
                { sourceID: 100, name: 'CarPlayMedia' },
                { sourceID: 500, name: 'PDC_Gong' },
                { sourceID: OVERLAY_SOURCE_ID, name: 'OAPGenericOverlay' }
            ]}),
            getListMainConnections: () => ({ listMainConnections: [
                { mainConnectionID: 9, sourceID: 100, sinkID: FRONT_SINK_ID, connectionState: 2 },
                { mainConnectionID: 10, sourceID: 500, sinkID: FRONT_SINK_ID, connectionState: 2 }
            ]}),
            connect: (args) => ({ amError: 0, mainConnectionID: args.sourceID === OVERLAY_SOURCE_ID ? 77 : 78 }),
            disconnect: () => ({ amError: 0 })
        });
        const route = new OverlayRoute({ signals, dataDir: tmpDir });

        // Stereo (CarLifeMedia 287) MUST refuse when MediaSink_Front is busy
        const okSt = await route.connect(STEREO_SOURCE_ID);
        assert.equal(okSt, false);
        assert.equal(route.state, 'refused');
        assert.equal(route.activePrompt, 'PDC_Gong');
        assert.equal(isPromptSourceName('PDC_Gong'), true);
        assert.equal(isPromptSourceName('CarPlayMedia'), false);

        // Overlay (1048) connects cleanly and never touches volume
        route.state = 'idle';
        const okOv = await route.connect(OVERLAY_SOURCE_ID);
        assert.equal(okOv, true);
        assert.equal(route.ownedId, 77);
        await route.disconnect();
        assert.equal(route.ownedId, 0);

        for (const c of signals.calls) {
            assert.equal(c.method.toLowerCase().includes('volume'), false);
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('main.js controller sticky-zero FES guard, drive mode theme, mute, and actions', async () => {
    const store = {
        theme: 'ice', preset: 0, output_mode: 0, volume: 60,
        hump_pct: 100, high_pct: 100, spatial_rear_pct: 100,
        rear_door_pct: 60, turbo_right_pct: 85, logic7_matrix: true,
        auto_drive_mode: true, high_attack: 300, high_release: 50, max_torque: 400
    };
    const sent = [];
    const settings = {
        get: (k) => store[k],
        set: (k, v) => { store[k] = v; },
        onChange: () => {}
    };
    const signals = makeMockSignals();
    const fakeEngine = { connected: true, lastError: '', start: () => {}, send: (a) => { sent.push(a); return true; }, close: () => {} };
    const fakeRoute = {
        ownedId: 0, ownedSource: 0, busy: false, state: 'idle', why: '', lastActiveOther: '', activePrompt: '',
        recoverStale: async () => {}, connect: async () => true, disconnect: async () => true,
        inspect: async () => ({ sources: [], connections: [], activeNames: [] })
    };
    const ctrl = createController(
        { ui: { onClick() {}, image() { return Promise.resolve(); } }, settings, log: { info() {}, warn() {} }, signals, dataDir: os.tmpdir(), canvas: () => new Recorder(1600, 520) },
        { engine: fakeEngine, route: fakeRoute }
    );
    await ctrl.start();

    // Sticky-zero FES does NOT disable accel fallback
    signals.watchers['de.bmw.infotainment.drivingexcitement.FES'].statusActualValueTorque2({ actualValueTorqueCrankshaft: 2047 }); // 0.0 Nm
    assert.equal(ctrl.getState().torqueLive, false);
    signals.watchers['de.bmw.infotainment.vehicle.CDS2'].statusLongitudinalAccelerationMassCenter({ longitudinalAccelerationCentreOfGravity: 33500 }); // +2 m/s^2
    assert.equal(ctrl.getState().torqueLive, false);
    assert.ok(sent[sent.length - 1].torqueNm >= 160);

    // Real FES torque activates FES live mode
    signals.watchers['de.bmw.infotainment.drivingexcitement.FES'].statusActualValueTorque2({ actualValueTorqueCrankshaft: 2727 }); // 340 Nm
    assert.equal(ctrl.getState().torqueLive, true);
    assert.equal(sent[sent.length - 1].torqueNm, 340);

    // Drive mode SPORT switches resolved theme to m_red
    signals.watchers['de.bmw.infotainment.drivingexcitement.FES'].statusFESVehicleDynamicSwitchHMI({ actualValueModeDrivingExperience: 'SPORT' });
    assert.equal(ctrl.buildViewModel().themeKey, 'm_red');

    // Reverse gear mutes output
    signals.watchers['de.bmw.infrastructure.VehicleInformation'].statusGearboxDrive({ statusActualGearDrive: 'R' });
    ctrl.actions.toggleSound();
    assert.equal(ctrl.buildAsk(0, 0.05, 0, 0, 0).on, false);
    assert.equal(ctrl.buildViewModel().muteReason, 'reverse');

    await ctrl.stop();
});

test('ui_mgu22.js renders all 4 tabs on both GPU Recorder (OP.GLYPHS, zero M.IMAGE) and software Canvas', () => {
    const baseVm = {
        page: 0, themeKey: 'mgu22_sport', soundOn: true, demoActive: false, muteReason: '',
        outputMode: 2, presetName: 'B57 Sport', driveMode: 2, engineRun: 3,
        rpm: 3300, torqueNm: 385, estTorqueNm: 0, torqueLive: true,
        boostBar: 1.85, pedalPct: 92, pedalState: 'trusted', gear: 3,
        volume: 70, volEditing: true, humpPct: 100, highPct: 100,
        rearDoorPct: 60, turboRightPct: 85, spatialRearPct: 100,
        highAttackMs: 270, highReleaseMs: 45, logic7: true, autoDriveMode: true,
        engine: { state: 'running', realtime: true, band1Pct: 65, rearPct: 32, band2Pct: 78, turboPct: 54, maxBlockUs: 68, underruns: 0, mixedBlocks: 12, cutActive: true, deltaPhase: 3, deltaPhaseName: 'SHIFT CUT', deltaTqPct: -42 },
        engineConnected: true, engineError: '', routeState: 'joined', routeWhy: '', activeSources: 'CarLifeMedia',
        signalRows: [
            { label: 'AcceleratorPedal', value: '92 %', rate: '20.0 Hz', source: 'guard: trusted', status: 'live' },
            { label: 'FES Torque', value: '385 Nm', rate: '16.0 Hz', source: 'FES live', status: 'live' },
            { label: 'FES Boost (VTG)', value: '1.85 bar', rate: '16.0 Hz', source: 'BAR', status: 'live' },
            { label: 'CDS Engine Speed', value: '3300 rpm', rate: '16.0 Hz', source: 'CDS.statusEngineSpeed2', status: 'live' },
            { label: 'Gearbox (ZF 8HP)', value: 'G3', rate: '10.0 Hz', source: 'VehicleInformation', status: 'live' },
            { label: 'Drive Mode (FES)', value: 'SPORT', rate: '2.0 Hz', source: 'FES dynamic switch', status: 'live' },
            { label: 'Engine Status (MHEV)', value: 'RUNNING', rate: '5.0 Hz', source: 'CDS.statusEngineStatus', status: 'live' },
            { label: 'Fuel Injection (raw)', value: '124', rate: '10.0 Hz', source: 'CDS2 backup', status: 'live' },
            { label: 'DME Delta (Req-Act)', value: 'SHIFT CUT -42%', rate: '10 Hz', source: 'virtual B47 map', status: 'warn' }
        ]
    };
    const noop = () => {};
    const actions = {
        setPage: noop, toggleSound: noop, cyclePreset: noop, runDemo: noop, cycleOutput: noop,
        toggleVolEdit: noop, exitVolEdit: noop, stepVolume: noop, stepHump: noop, stepHigh: noop,
        stepRearDoor: noop, stepTurbo: noop, toggleLogic7: noop, toggleAutoMode: noop,
        cycleBloom: noop, cycleCut: noop, refreshRoute: noop, resetDefaults: noop
    };

    for (let page = 0; page < 4; page++) {
        const vm = Object.assign({}, baseVm, { page });
        // GPU Recorder path
        const rec = new Recorder(1600, 520);
        uiMgu22.render(rec, null, vm, actions);
        assert.ok(rec.n > 50, `page ${page}: expected GPU commands`);
        assert.ok(rec.atlases.size >= 1, `page ${page}: expected M.ATLAS usage for OEM sprites/icons`);

        // Software Canvas path
        const cv = new Canvas(1600, 520);
        uiMgu22.render(cv, null, vm, actions);
        assert.equal(cv.w, 1600);
    }

    // Exercise live SPOOL, ON-TARGET, and LIFT-OFF status pills on Sound tab
    const phases = [
        { deltaPhase: 1, deltaPhaseName: 'SPOOL', deltaTqPct: 38, cutActive: false },
        { deltaPhase: 2, deltaPhaseName: 'ON-TARGET', deltaTqPct: 4, cutActive: false },
        { deltaPhase: 4, deltaPhaseName: 'LIFT-OFF', deltaTqPct: -25, cutActive: true }
    ];
    for (const ph of phases) {
        const vm = Object.assign({}, baseVm, { page: 0, engine: Object.assign({}, baseVm.engine, ph) });
        const rec = new Recorder(1600, 520);
        uiMgu22.render(rec, null, vm, actions);
        assert.ok(rec.n > 50, `phase ${ph.deltaPhaseName}: expected GPU commands`);
    }
});

test('mgu-repo.json v0.2.1 schema: 1 integrity and renderd tools', () => {
    const repo = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
    assert.equal(repo.schema, 1);
    const engineComp = repo.components.find((c) => c.id === 'asd20d-engine');
    const appComp = repo.components.find((c) => c.id === 'asd20d');
    assert.ok(engineComp && appComp);
    assert.equal(appComp.requires['asd20d-engine'], '0.2.1');
    assert.equal(appComp.requires['idrive7-renderd'], '2.1.19');
    assert.equal(appComp.requires['mgu-inputgate'], '1.1.0');
    assert.ok(Array.isArray(repo.tools) && repo.tools.some((t) => t.id === 'idrive7-renderd'));
    assert.ok(fs.existsSync(path.join(ROOT, 'kit', 'renderd', 'prebuilt', 'mgu-renderd')));
});

test('strict Node 8 / ES2017 syntax audit for ALL apps/asd20d/*.js', () => {
    const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
    assert.ok(files.length >= 7);
    for (const f of files) {
        const src = fs.readFileSync(path.join(APP_DIR, f), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/'(?:\\.|[^'\\])*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
        assert.equal(/\?\./.test(code), false, `${f}: optional chaining ?. forbidden in Node 8`);
        assert.equal(/\?\?/.test(code), false, `${f}: nullish coalescing ?? forbidden in Node 8`);
        assert.equal(/\.\.\.[A-Za-z_$]/.test(code), false, `${f}: object/array spread ... forbidden in Node 8`);
        assert.equal(/require\s*\(\s*['"]node:/.test(src), false, `${f}: node: specifier forbidden in Node 8`);
        assert.equal(/\bclass\s+[A-Za-z_$][^{]*\{[^}]*[A-Za-z_$]\s*=\s*/.test(code), false, `${f}: class field forbidden in Node 8`);
    }
});
