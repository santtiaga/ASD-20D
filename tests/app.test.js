'use strict';
// SPDX-License-Identifier: MIT
// Node test suite for apps/asd20d (client.js, route.js, main.js), mgu-repo.json,
// and strict Node 8 / ES2017 compatibility audit.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'asd20d');

const client = require(path.join(APP_DIR, 'client.js'));
const { OverlayRoute, OVERLAY_SOURCE_ID, FRONT_SINK_ID } = require(path.join(APP_DIR, 'route.js'));
const { createController, PRESET_NAMES } = require(path.join(APP_DIR, 'main.js'));

function makeMockSignals(handlers) {
    const calls = [];
    const watchers = {};
    return {
        calls,
        watchers,
        proxy: async function (iface, inst) {
            return { iface, inst };
        },
        call: async function (proxy, method, args) {
            calls.push({ iface: proxy.iface, method, args });
            if (handlers && handlers[method]) return handlers[method](args);
            return {};
        },
        watch: async function (iface, inst, map) {
            watchers[iface] = map;
        }
    };
}

test('client.js packAsk and parseSay binary framing', () => {
    const buf = client.packAsk({
        rpm: 3150,
        torqueNm: 380,
        maxTorqueNm: 400,
        speedKmh: 92,
        dtS: 0.05,
        on: true,
        fresh: client.FRESH_TORQUE,
        preset: 2,
        outputMode: 1,
        volume: 75,
        humpPct: 120,
        highPct: 90,
        highAttackMs: 320,
        highReleaseMs: 50,
        dtTorqueS: 0.032
    });
    assert.equal(buf.length, client.ASK_SIZE);
    assert.equal(buf.readUInt32LE(0), client.ASK_MAGIC);
    assert.equal(Math.round(buf.readFloatLE(4)), 3150);
    assert.equal(Math.round(buf.readFloatLE(8)), 380);
    assert.equal(buf.readUInt8(24), 1);
    assert.equal(buf.readUInt8(25), client.FRESH_TORQUE);
    assert.equal(buf.readUInt8(26), 2);
    assert.equal(buf.readUInt8(27), 1);
    assert.equal(buf.readUInt8(28), 75);
    assert.equal(buf.readUInt8(29), 120);
    assert.equal(buf.readUInt8(30), 90);
    assert.equal(buf.readUInt8(31), 32);
    assert.equal(buf.readUInt8(32), 5);
    assert.ok(Math.abs(buf.readFloatLE(33) - 0.032) < 1e-5);

    const sayBuf = Buffer.alloc(client.SAY_SIZE);
    sayBuf.writeUInt32LE(client.SAY_MAGIC, 0);
    sayBuf.writeUInt8(2, 4); // running
    sayBuf.writeUInt8(0, 5); // smartx_overlay
    sayBuf.writeUInt8(1, 6); // realtime
    sayBuf.writeUInt8(42, 7);
    sayBuf.writeUInt8(60, 8);
    sayBuf.writeUInt8(35, 9);
    sayBuf.writeUInt8(4, 10);
    sayBuf.writeUInt32LE(3, 12);
    sayBuf.writeFloatLE(2999.5, 16);
    sayBuf.writeUInt32LE(140, 20);
    sayBuf.writeUInt32LE(99, 24);

    const say = client.parseSay(sayBuf);
    assert.equal(say.state, 'running');
    assert.equal(say.realtime, true);
    assert.equal(say.levelPct, 42);
    assert.equal(say.band1Pct, 60);
    assert.equal(say.band2Pct, 35);
    assert.equal(say.presetCount, 4);
    assert.equal(say.underruns, 3);
    assert.equal(say.effRpm, 2999.5);
    assert.equal(say.maxBlockUs, 140);
    assert.equal(say.mixedBlocks, 99);

    assert.equal(client.parseSay(Buffer.alloc(16)), null);
    assert.equal(client.parseSay(Buffer.alloc(32)), null);
});

test('route.js connect, refuse, disconnect, recoverStale, and never sets volume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_route_'));
    try {
        const signals = makeMockSignals({
            connect: (args) => {
                assert.equal(args.sourceID, OVERLAY_SOURCE_ID);
                assert.equal(args.sinkID, FRONT_SINK_ID);
                return { amError: 0, mainConnectionID: 77 };
            },
            disconnect: () => ({ amError: 0 })
        });
        const route = new OverlayRoute({ signals, dataDir: tmpDir });
        const ok = await route.connect();
        assert.equal(ok, true);
        assert.equal(route.state, 'joined');
        assert.equal(route.ownedId, 77);
        assert.equal(fs.existsSync(path.join(tmpDir, 'route-open.json')), true);

        await route.disconnect();
        assert.equal(route.ownedId, 0);
        assert.equal(route.state, 'idle');
        assert.equal(fs.existsSync(path.join(tmpDir, 'route-open.json')), false);

        // Stale recovery
        fs.writeFileSync(path.join(tmpDir, 'route-open.json'), JSON.stringify({ mainConnectionID: 88 }));
        await route.recoverStale();
        assert.equal(fs.existsSync(path.join(tmpDir, 'route-open.json')), false);
        assert.ok(signals.calls.some((c) => c.method === 'disconnect' && c.args.mainConnectionID === 88));

        // Refusal handling
        const refSignals = makeMockSignals({
            connect: () => ({ amError: 5 })
        });
        const refRoute = new OverlayRoute({ signals: refSignals, dataDir: tmpDir });
        const ok2 = await refRoute.connect();
        assert.equal(ok2, false);
        assert.equal(refRoute.state, 'refused');
        assert.equal(refRoute.ownedId, 0);

        // Safety: never call setVolume / setSinkVolume
        const allMethods = signals.calls.concat(refSignals.calls).map((c) => c.method.toLowerCase());
        for (const m of allMethods) {
            assert.equal(m.includes('volume'), false, 'must never alter system volume');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('main.js controller toggle, preset cycle, demo mode, call mute, and torque fallback', async () => {
    const store = {
        preset: 0,
        output_mode: 0,
        volume: 60,
        hump_pct: 100,
        high_pct: 100,
        high_attack: 300,
        high_release: 50,
        max_torque: 400
    };
    const texts = {};
    const clicks = {};
    const sent = [];
    let changeCb = null;

    const settings = {
        get: (k) => store[k],
        set: (k, v) => { store[k] = v; if (changeCb) changeCb(k); },
        onChange: (cb) => { changeCb = cb; }
    };
    const ui = {
        text: (id, val) => { texts[id] = val; },
        onClick: (id, fn) => { clicks[id] = fn; },
        open: () => {}
    };
    const signals = makeMockSignals();
    const fakeEngine = {
        connected: true,
        lastError: '',
        start: () => {},
        send: (a) => { sent.push(a); return true; },
        close: () => {}
    };
    const fakeRoute = {
        ownedId: 0,
        busy: false,
        state: 'idle',
        why: '',
        lastActiveOther: '',
        recoverStale: async () => {},
        connect: async () => { fakeRoute.ownedId = 55; fakeRoute.state = 'joined'; return true; },
        disconnect: async () => { fakeRoute.ownedId = 0; fakeRoute.state = 'idle'; return true; },
        inspect: async () => ({ sources: [], connections: [], activeNames: [] })
    };

    const ctrl = createController(
        { ui, settings, log: { info() {}, warn() {} }, signals, dataDir: os.tmpdir() },
        { engine: fakeEngine, route: fakeRoute }
    );
    await ctrl.start();

    // Sticky-zero FES reading must NOT disable CDS2 acceleration fallback
    signals.watchers['de.bmw.infotainment.drivingexcitement.FES'].statusActualValueTorque2({ actualValueTorque: 0 });
    assert.equal(ctrl.getState().torqueSeen, false);
    signals.watchers['de.bmw.infotainment.vehicle.CDS2'].statusLongitudinalAccelerationMassCenter({ accelerationLongitudinal: 2.0 });
    assert.equal(ctrl.getState().torqueSeen, false);
    assert.ok(sent[sent.length - 1].torqueNm >= 160, 'expected accel fallback torque');
    assert.equal(sent[sent.length - 1].fresh, client.FRESH_TORQUE);

    // Real non-zero FES torque activates FES live mode and sends independent FRESH_TORQUE + dtTorqueS
    signals.watchers['de.bmw.infotainment.drivingexcitement.FES'].statusActualValueTorque2({ actualValueTorque: 340 });
    assert.equal(ctrl.getState().torqueSeen, true);
    assert.equal(sent[sent.length - 1].torqueNm, 340);
    assert.equal(sent[sent.length - 1].fresh, client.FRESH_TORQUE);
    assert.ok(sent[sent.length - 1].dtTorqueS >= 0.005, 'expected independent dtTorqueS');

    // Toggle ON connects overlay
    clicks.BTN_TOGGLE();
    assert.equal(ctrl.getState().soundOn, true);
    assert.equal(sent[sent.length - 1].on, true);
    assert.equal(fakeRoute.ownedId, 55);

    // Preset cycle wraps cleanly
    clicks.BTN_PRESET();
    assert.equal(store.preset, 1);
    assert.equal(texts.BTN_PRESET, 'Preset: ' + PRESET_NAMES[1]);

    // Phone call mutes engine output
    signals.watchers['de.bmw.infotainment.communications.Phone'].aggregatedCallState('CALL_ACTIVE');
    assert.equal(ctrl.getState().callActive, true);
    assert.equal(sent[sent.length - 1].on, false);
    assert.match(texts.STATUS, /MUTED/);

    // Demo preview runs even while toggled off/muted
    clicks.BTN_DEMO();
    assert.equal(sent[sent.length - 1].on, true);
    assert.equal(sent[sent.length - 1].fresh, client.FRESH_BOTH);

    await ctrl.stop();
});

test('mgu-repo.json schema: 1 integrity and component paths', () => {
    const repo = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
    assert.equal(repo.schema, 1);
    assert.ok(Array.isArray(repo.components) && repo.components.length >= 2);
    const engineComp = repo.components.find((c) => c.id === 'asd20d-engine');
    const appComp = repo.components.find((c) => c.id === 'asd20d');
    assert.ok(engineComp && engineComp.kind === 'tool');
    assert.ok(appComp && appComp.kind === 'app');
    assert.equal(appComp.requires['asd20d-engine'], '0.1.0');
    assert.ok(fs.existsSync(path.join(ROOT, engineComp.path, 'component.json')));
    assert.ok(fs.existsSync(path.join(ROOT, engineComp.path, 'asd20d-engine')));
    assert.ok(fs.existsSync(path.join(ROOT, appComp.path, appComp.manifest)));
    assert.ok(fs.existsSync(path.join(ROOT, appComp.path, appComp.icon)));
});

test('strict Node 8 / ES2017 syntax audit for apps/asd20d/*.js', () => {
    const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
    assert.ok(files.length >= 3);
    for (const f of files) {
        const src = fs.readFileSync(path.join(APP_DIR, f), 'utf8');
        // Strip single-line comments and strings roughly for token checks
        const code = src.replace(/\/\/[^\n]*/g, '').replace(/'(?:\\.|[^'\\])*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
        assert.equal(/\?\./.test(code), false, `${f}: optional chaining ?. forbidden in Node 8`);
        assert.equal(/\?\?/.test(code), false, `${f}: nullish coalescing ?? forbidden in Node 8`);
        assert.equal(/\.\.\.[A-Za-z_$]/.test(code), false, `${f}: object/array spread ... forbidden in Node 8`);
        assert.equal(/require\s*\(\s*['"]node:/.test(src), false, `${f}: node: specifier forbidden in Node 8`);
        assert.equal(/\bclass\s+[A-Za-z_$][^{]*\{[^}]*[A-Za-z_$]\s*=\s*/.test(code), false, `${f}: class field forbidden in Node 8`);
    }
});
