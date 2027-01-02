'use strict';
// SPDX-License-Identifier: MIT
// Node test suite for ASD-20D v0.2.2:
//   - client.js 48B/32B binary protocol + 4-stem meters + predictive flags2
//   - signals_bus.js exact BMW SOME/IP decoders + PedalGuard jump rejection
//   - route.js OAPGenericOverlay + CarLifeMedia (refuses busy front sink) + prompt detect
//   - audio_probe.js read-only AVB/SmartX/AM scan, pagination & JSON export
//   - main.js controller (sticky-zero FES guard, pedal tip-in/lift, drive mode theme, mute, probe)
//   - ui_mgu22.js rendering all 5 tabs through BOTH kit Recorder (GPU) & Canvas (SW)
//   - mgu-repo.json schema: 1 integrity (with idrive7-renderd & mgu-inputgate tools)
//   - Strict Node 8 / ES2017 syntax audit across ALL apps/asd20d/*.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'asd20d');

const client = require(path.join(APP_DIR, 'client.js'));
const bus = require(path.join(APP_DIR, 'signals_bus.js'));
const { OverlayRoute, OVERLAY_SOURCE_ID, MEDIA_51_SOURCE_ID, STEREO_SOURCE_ID, FRONT_SINK_ID, MAIN_SINK_ID, isPromptSourceName } = require(path.join(APP_DIR, 'route.js'));
const audioProbe = require(path.join(APP_DIR, 'audio_probe.js'));
const ramAvbTest = require(path.join(APP_DIR, 'ram_avb_test.js'));
const wifiLog = require(path.join(APP_DIR, 'wifi_log.js'));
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

test('client.js v0.3.0 packAsk and parseSay 48B/32B framing + pingCh 1..8', () => {
    const buf = client.packAsk({
        rpm: 3150, torqueNm: 380, maxTorqueNm: 400, speedKmh: 92, dtS: 0.05,
        on: true, fresh: client.FRESH_TORQUE, preset: 2, outputMode: 3, volume: 75,
        humpPct: 120, highPct: 90, highAttackMs: 320, highReleaseMs: 50, dtTorqueS: 0.032,
        pedalPct: 86, boostBar: 1.84, gear: 3, driveMode: 2, engineRun: 3,
        spatialRearPct: 110, rearDoorPct: 55, turboRightPct: 95, dtPedalMs: 25,
        pedalFresh: true, boostFresh: true, logic7: true, autoDriveMode: true, pingCh: 4
    });
    assert.equal(buf.length, client.ASK_SIZE);
    assert.equal(buf.readUInt32LE(0), client.ASK_MAGIC);
    assert.equal(buf.readUInt8(25), client.FRESH_TORQUE);
    assert.equal(buf.readUInt8(27), 3);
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
    assert.equal(buf.readUInt8(47), 4); // CH4 pingCh
    assert.equal(client.FLAG2_STRAIGHT_PIPE, 16);
    const bufSp = client.packAsk({ on: true, outputMode: 5, straightPipe: true });
    assert.equal((bufSp.readUInt8(46) & client.FLAG2_STRAIGHT_PIPE), 16);
    const buf8 = client.packAsk({ on: true, outputMode: 2, pingCh: 8 });
    assert.equal(buf8.readUInt8(47), 8);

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

test('route.js overlay, OAPGenericMedia 5.1 busy-sink refusal, MainSink fallback, prompt detection, never sets volume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_route_'));
    try {
        const signals = makeMockSignals({
            getListMainSources: () => ({ listMainSources: [
                { sourceID: 100, name: 'CarPlayMedia' },
                { sourceID: 500, name: 'PDC_Gong' },
                { sourceID: OVERLAY_SOURCE_ID, name: 'OAPGenericOverlay' },
                { sourceID: MEDIA_51_SOURCE_ID, name: 'OAPGenericMedia' }
            ]}),
            getListMainConnections: () => ({ listMainConnections: [
                { mainConnectionID: 9, sourceID: 100, sinkID: FRONT_SINK_ID, connectionState: 2 },
                { mainConnectionID: 10, sourceID: 500, sinkID: FRONT_SINK_ID, connectionState: 2 }
            ]}),
            connect: (args) => {
                // Simulate MediaSink_Front refusing overlay, succeeding on MainSink (1)
                if (args.sinkID === FRONT_SINK_ID) return { amError: 1, mainConnectionID: 0 };
                return { amError: 0, mainConnectionID: args.sourceID === OVERLAY_SOURCE_ID ? 77 : 78 };
            },
            disconnect: () => ({ amError: 0 })
        });
        const route = new OverlayRoute({ signals, dataDir: tmpDir });

        assert.equal(STEREO_SOURCE_ID, MEDIA_51_SOURCE_ID);
        assert.equal(MEDIA_51_SOURCE_ID, 1046);
        assert.equal(MAIN_SINK_ID, 1);

        // OAPGenericMedia (1046) MUST refuse when MediaSink_Front is busy
        const okSt = await route.connect(MEDIA_51_SOURCE_ID);
        assert.equal(okSt, false);
        assert.equal(route.state, 'refused');
        assert.equal(route.activePrompt, 'PDC_Gong');
        assert.equal(isPromptSourceName('PDC_Gong'), true);
        assert.equal(isPromptSourceName('CarPlayMedia'), false);

        // Overlay (1048) retries MainSink (1) when MediaSink_Front refuses, and never touches volume
        route.state = 'idle';
        const okOv = await route.connect(OVERLAY_SOURCE_ID);
        assert.equal(okOv, true);
        assert.equal(route.ownedId, 77);
        assert.ok(route.why.includes('sink=1'));
        await route.disconnect();
        assert.equal(route.ownedId, 0);

        for (const c of signals.calls) {
            assert.equal(c.method.toLowerCase().includes('volume'), false);
        }

        // Reusing an already-active OAPGenericMedia (1046) -> MediaSink_Front (1024) route
        const tmpReuse = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_route_reuse_'));
        try {
            const reuseSignals = makeMockSignals({
                getListMainSources: () => ({ listMainSources: [
                    { sourceID: MEDIA_51_SOURCE_ID, name: 'OAPGenericMedia' },
                    { sourceID: 266, name: 'CarPlayMedia' }
                ]}),
                getListMainConnections: () => ({ listMainConnections: [
                    { mainConnectionID: 52, sourceID: MEDIA_51_SOURCE_ID, sinkID: FRONT_SINK_ID, connectionState: 'CS_CONNECTED' }
                ]}),
                connect: () => { throw new Error('must not call connect when reusing'); },
                disconnect: () => { throw new Error('must not call disconnect on reused connection'); }
            });
            const reuseRoute = new OverlayRoute({ signals: reuseSignals, dataDir: tmpReuse });
            const okReuse = await reuseRoute.connect(MEDIA_51_SOURCE_ID);
            assert.equal(okReuse, true);
            assert.equal(reuseRoute.state, 'reused');
            assert.equal(reuseRoute.ownedId, 0);
            assert.equal(reuseRoute.reusedSource, MEDIA_51_SOURCE_ID);
            assert.ok(reuseRoute.why.includes('52'));
            assert.equal(fs.existsSync(path.join(tmpReuse, 'route-open.json')), false);

            const okDisc = await reuseRoute.disconnect();
            assert.equal(okDisc, true);
            assert.equal(reuseRoute.state, 'idle');
            assert.equal(reuseRoute.reusedSource, 0);
            assert.equal(reuseSignals.calls.some((c) => c.method === 'connect' || c.method === 'disconnect'), false);
        } finally {
            fs.rmSync(tmpReuse, { recursive: true, force: true });
        }

        // Still refuses when another source (CarPlayMedia / 266) occupies MediaSink_Front
        const tmpBusy = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_route_busy_'));
        try {
            const busySignals = makeMockSignals({
                getListMainSources: () => ({ listMainSources: [
                    { sourceID: MEDIA_51_SOURCE_ID, name: 'OAPGenericMedia' },
                    { sourceID: 266, name: 'CarPlayMedia' }
                ]}),
                getListMainConnections: () => ({ listMainConnections: [
                    { mainConnectionID: 61, sourceID: 266, sinkID: FRONT_SINK_ID, connectionState: 'CS_CONNECTED' }
                ]})
            });
            const busyRoute = new OverlayRoute({ signals: busySignals, dataDir: tmpBusy });
            const okBusy = await busyRoute.connect(MEDIA_51_SOURCE_ID);
            assert.equal(okBusy, false);
            assert.equal(busyRoute.state, 'refused');
            assert.ok(busyRoute.why.includes('CarPlayMedia'));
        } finally {
            fs.rmSync(tmpBusy, { recursive: true, force: true });
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

function makeMockProbeRoot(baseDir) {
    const mk = (rel) => fs.mkdirSync(path.join(baseDir, rel), { recursive: true });
    const wr = (rel, content) => {
        const p = path.join(baseDir, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    };
    mk('dev/shm');
    wr('dev/shm/avb_MGU_GW_2_SINK_CF_48_MULTICHANNEL_p_ringbuffer', Buffer.alloc(16384));
    wr('dev/shm/avb_MGU_GW_2_SINK_CF_48_STEREO_p_ringbuffer', Buffer.alloc(8192));
    wr('dev/shm/avb_RAM_GW_1_SOURCE_CF_48_MULTICHANNEL_c_connection', 'ram-source');
    wr('dev/shm/avb_RAM_GW_2_SINK_CF_48_MULTICHANNEL_p_ringbuffer', Buffer.alloc(12288));
    wr('dev/shm/smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p_connection', 'c');
    wr('dev/shm/smartx_Media_Overlay_Converter_Source_CF_24_MONO_p_connection', 'c');
    wr('dev/shm/smartx_CarLifeMedia_CF_48_STEREO_p_connection', 'c');
    for (let i = 0; i < 12; i++) {
        wr('dev/shm/smartx_ExtraEndpoint_' + i + '_p_connection', 'c');
    }
    wr('usr/lib/libasound.so.2', 'so');
    wr('usr/lib/alsa-lib/libasound_module_pcm_smartx.so', 'so');
    wr('usr/share/audiomanager/custom.xml', '<am/>');
    wr('usr/share/audiomanager/AVBSourceSinkMGU.bin', Buffer.from('\x00MGU_GW_5_SINK_CF_48_MULTICHANNEL\x00OAPGenericMedia\x00'));
    wr('usr/share/audiomanager/DOMAIN_RAM.bin', Buffer.from('\x00DOMAIN_RAM\x00RAM_GW_Out_1\x00RAM_GW_Out_2\x00RAM_GW_Out_3\x00RAM_GW_Out_4\x00InputA_Main\x00InputB_Main\x00MainSink\x00CAPIRoutingPlugin\x00'));
    wr('usr/share/audiomanager/DOMAIN_AVB.bin', Buffer.from('\x00AVB_RAM_GW_1_SINK\x00AVB_RAM_GW_2_SINK\x00AVB_RAM_GW_3_SINK\x00AVB_RAM_GW_4_SINK\x00'));
    wr('usr/share/audiomanager/AVBConfig.bin', Buffer.from('\x00AVB_RAM_GW_1_SOURCE\x00AVB_RAM_GW_2_SOURCE\x00AVB_RAM_GW_3_SOURCE\x00AVB_RAM_GW_4_SOURCE\x00'));
    wr('usr/share/audiomanager/DOMAIN_MGU.bin', Buffer.from('\x00MGU_GW_IN_1\x00MGU_GW_OUT_1\x00'));
    wr('etc/mediaconfig/audio.cfg', 'cfg');
    wr('etc/alsa/conf.d/50-smartx.conf', 'pcm');
    wr('usr/share/alsa/alsa.conf.d/50-smartx.conf', 'pcm.smartx {\n type smartx\n}\n');
    fs.appendFileSync(path.join(baseDir, 'usr/share/alsa/alsa.conf.d/50-smartx.conf'), 'pcm.avb = pcm.smartx\n');
    wr('run/asd20d-engine.log', 'asd20d-engine: dropped root: uid=65534 gid=917\nasd20d-engine: ready: 0.2.5\n');
    wr('proc/100/comm', 'AudioManager\n');
    wr('proc/101/comm', 'avb_streamhandl\n');
    wr('proc/102/comm', 'AlsaRoutingAdap\n');
    wr('proc/103/comm', 'AVBSourceSinkController\n');
    wr('proc/103/cmdline', '/usr/bin/AVBSourceSinkController\0-p\0/usr/share/audiomanager/AVBSourceSinkMGU.bin\0-S\0MGU\0');
    wr('proc/101/cmdline', '/usr/bin/avb_streamhandler_app_someip\0--target\0Harman_MGU_B1\0');
    wr('run/smartx/avb_MGU_GW_1_SINK_CF_48_MULTICHANNEL_p.lock', 'lock');
    var lockInode = fs.statSync(path.join(baseDir, 'run/smartx/avb_MGU_GW_1_SINK_CF_48_MULTICHANNEL_p.lock')).ino;
    wr('proc/locks', '1: POSIX ADVISORY WRITE 102 00:1f:' + lockInode + ' 0 EOF\n');
    wr('proc/asound/cards', ' 0 [SmartX         ]: smartx - SmartX Audio\n');
    wr('proc/sys/kernel/osrelease', '5.10.0-mgu-test\n');
    wr('proc/modules', 'snd_aloop 32768 0 - Live 0x00000000\n');
    wr('sys/module/snd_aloop/uevent', 'DRIVER=snd_aloop\n');
    wr('lib/modules/5.10.0-mgu-test/kernel/sound/drivers/snd-aloop.ko', 'module');
    wr('dev/snd/controlC0', '');
    fs.mkdirSync(path.join(baseDir, 'proc/100/fd'), { recursive: true });
    fs.symlinkSync('/dev/snd/controlC0', path.join(baseDir, 'proc/100/fd/7'));
    wr('proc/asound/pcm', '00-00: SmartX Playback : playback 8\n');
    wr('proc/asound/card0/pcm0p/sub0/hw_params', 'access: RW_INTERLEAVED\nformat: S16_LE\nchannels: 8\nrate: 48000 (48000/1)\n');
}

test('audio_probe.js read-only scan, 5.1/AVB detection, engine.log/smartx/AM bin, pagination, and JSON export', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_probe_root_'));
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_probe_data_'));
    try {
        makeMockProbeRoot(tmpRoot);
        const signals = makeMockSignals({
            getListMainSinks: () => ({ listMainSinks: [
                { sinkID: FRONT_SINK_ID, name: 'MediaSink_Front', volume: 50, availability: 1 }
            ]}),
            getListMainSources: () => ({ listMainSources: [
                { sourceID: OVERLAY_SOURCE_ID, name: 'OAPGenericOverlay', availability: 1 },
                { sourceID: MEDIA_51_SOURCE_ID, name: 'OAPGenericMedia', availability: 1 },
                { sourceID: 287, name: 'CarLifeMedia', availability: 1 }
            ]}),
            getListMainConnections: () => ({ listMainConnections: [
                { mainConnectionID: 7, sourceID: 287, sinkID: FRONT_SINK_ID, connectionState: 2 }
            ]})
        });
        const route = new OverlayRoute({ signals, dataDir: tmpData });
        const report = await audioProbe.runAudioProbe({ root: tmpRoot, route, dataDir: tmpData });

        // Must never call connect, disconnect, setVolume, or unsupported getListMainSinkSoundProperties
        for (const c of signals.calls) {
            assert.equal(/^(connect|disconnect)$/i.test(c.method), false);
            assert.equal(c.method.toLowerCase().includes('volume'), false);
            assert.notEqual(c.method, 'getListMainSinkSoundProperties');
        }

        assert.equal(report.hasCombined8ch, true);
        assert.equal(report.hasAvbMulti, true);
        assert.equal(report.hasAvbStereo, true);
        assert.equal(report.hasOverlay, true);
        assert.equal(report.hasCarLife, true);
        assert.equal(report.avbCount, 4);
        assert.equal(report.smartxCount, 15);
        assert.ok(report.engineLog.some((l) => l.includes('dropped root')));
        assert.ok(report.smartxConf.some((l) => l.includes('pcm.smartx')));
        assert.ok(report.amBinaries.some((entry) => entry.file === 'AVBSourceSinkMGU.bin' && entry.hits.some((h) => h.includes('MGU_GW_5_SINK'))));
        assert.ok(report.amBinaries.some((entry) => entry.file === 'DOMAIN_RAM.bin' && entry.hits.some((h) => h.includes('RAM_GW_Out_4'))));
        assert.ok(report.ramAvbTest);
        assert.ok(report.ramAvbTest.summary.some((row) => row.tag === 'DOMAIN_RAM' && row.status === 'ok'));
        assert.ok(report.ramAvbTest.endpoints.some((ep) => ep.name.includes('RAM_GW_1')));
        assert.ok(report.ramAvbTest.locks.some((lock) => lock.path.includes('avb_MGU_GW_1_SINK')));
        assert.ok(report.ramAvbTest.processes.some((p) => p.comm === 'AVBSourceSinkController' && p.cmdline.includes('MGU')));
        assert.ok(report.ramAvbTest.logText.includes('NO ALSA PCM opened'));
        assert.equal(report.ramAvbTest.alsa.avbAliasesSmartx, true);
        assert.equal(report.ramAvbTest.alsaProc.activeHw.length, 1);
        assert.equal(report.ramAvbTest.hostAlsa.sndAloopLoaded, true);
        assert.ok(report.ramAvbTest.hostAlsa.moduleFiles.some((p) => p.indexOf('snd-aloop.ko') !== -1));
        assert.ok(report.ramAvbTest.hostAlsa.fdHolders.some((h) => h.target === '/dev/snd/controlC0'));
        assert.ok(report.ramAvbTest.logText.includes('HOST ALSA / snd-aloop'));
        assert.ok(report.ramAvbTest.alsaProc.activeHw[0].hwParams.includes('channels: 8'));
        assert.equal(report.ramAvbTest.savedPath, path.join(tmpData, ramAvbTest.LOG_FILE));
        assert.ok(report.daemons.includes('AudioManager'));
        assert.ok(report.daemons.includes('avb_streamhandl'));
        assert.equal(report.alsa.alsaLib, true);
        assert.equal(report.alsa.smartxLib, true);
        assert.equal(report.alsa.activeHw.length, 1);
        assert.equal(report.alsa.activeHw[0].channels, 8);
        assert.equal(report.am.available, true);
        assert.equal(report.am.sinks.length, 1);
        assert.equal(report.am.sources.length, 3);
        assert.equal(report.am.connections.length, 1);
        assert.deepEqual(report.am.mainSinkSoundProps, []);
        assert.deepEqual(report.am.errors, []);

        // JSON export written atomically
        const jsonPath = path.join(tmpData, audioProbe.REPORT_FILE);
        assert.equal(report.savedPath, jsonPath);
        assert.equal(fs.existsSync(jsonPath), true);
        const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        assert.equal(saved.hasCombined8ch, true);

        // Pagination check (8 sections, ENGINE LOG right on Page 2)
        const built = audioProbe.buildProbePages(report, uiMgu22.PROBE_ROWS_PER_PAGE);
        assert.ok(built.pages.length >= 8, `expected >= 8 pages, got ${built.pages.length}`);
        assert.equal(built.sections.length, 8);
        assert.equal(built.sections[4].name, 'RAM / AVB TEST');
        assert.equal(built.pages[0].section, 'SUMMARY');
        assert.equal(built.pages[1].section, 'ENGINE LOG');
        assert.equal(built.sections[2].name, 'SMARTX CONF');
        assert.equal(built.sections[3].name, 'AM BIN CFG');
        assert.equal(built.pages[0].rows.length, 7);
        for (const pg of built.pages) {
            assert.ok(pg.rows.length <= uiMgu22.PROBE_ROWS_PER_PAGE);
            assert.equal(pg.totalPages, built.pages.length);
        }
        // Verify fallback to legacy /run/asd20d/engine.log when /run/asd20d-engine.log is absent
        const fbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_probe_fb_'));
        try {
            fs.mkdirSync(path.join(fbRoot, 'run', 'asd20d'), { recursive: true });
            fs.writeFileSync(path.join(fbRoot, 'run', 'asd20d', 'engine.log'), 'asd20d-engine: legacy fallback\n');
            const fbLines = audioProbe.readEngineLogTail(fs, (p) => path.join(fbRoot, p.replace(/^\/+/, '')), 5);
            assert.deepEqual(fbLines, ['asd20d-engine: legacy fallback']);
            fs.writeFileSync(
                path.join(fbRoot, 'run', 'asd20d-engine.log'),
                'asd20d-engine: ready: 0.2.6\nasd20d-engine: PCM opened dev=smartx:test ch=8 rate=48000 buf_f=3072 per_f=256 soft=0\nasd20d-engine: ask: on=1 mode=2 ping=0 vol=75\n'
            );
            const statusLine = audioProbe.readEngineStatusLine(fs, (p) => path.join(fbRoot, p.replace(/^\/+/, '')));
            assert.ok(statusLine.includes('PCM opened dev=smartx:test'), `unexpected statusLine: ${statusLine}`);
        } finally {
            fs.rmSync(fbRoot, { recursive: true, force: true });
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(tmpData, { recursive: true, force: true });
    }
});

test('main.js controller sticky-zero FES guard, drive mode theme, mute, and actions', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_ctrl_root_'));
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_ctrl_data_'));
    let ctrl = null;
    try {
        makeMockProbeRoot(tmpRoot);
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
            inspect: async () => ({ sources: [], connections: [], activeNames: [] }),
            inspectAll: async () => ({ available: true, sinks: [{ sinkID: FRONT_SINK_ID, name: 'MediaSink_Front', volume: 40, availability: 1 }], sources: [{ sourceID: OVERLAY_SOURCE_ID, name: 'OAPGenericOverlay', availability: 1 }], connections: [], errors: [] })
        };
        ctrl = createController(
            { ui: { onClick() {}, image() { return Promise.resolve(); } }, settings, log: { info() {}, warn() {} }, signals, dataDir: tmpData, canvas: () => new Recorder(1600, 520) },
            { engine: fakeEngine, route: fakeRoute, probeOpts: { root: tmpRoot }, wifiOpts: { port: 0, host: '127.0.0.1' } }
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

        // Open and run Audio Bus Probe + pagination + section jump
        await ctrl.actions.openAndRunProbe();
        let vm = ctrl.buildViewModel();
        assert.equal(vm.page, 4);
        assert.equal(vm.probeHasReport, true);
        assert.equal(vm.probePageIdx, 0);
        assert.ok(vm.probePages.length >= 5);
        ctrl.actions.nextProbePage();
        assert.equal(ctrl.buildViewModel().probePageIdx, 1);
        ctrl.actions.prevProbePage();
        assert.equal(ctrl.buildViewModel().probePageIdx, 0);
        ctrl.actions.nextProbeSection();
        assert.equal(ctrl.buildViewModel().probePages[ctrl.buildViewModel().probePageIdx].section, 'ENGINE LOG');

        // 5.1 channel ping forces on=true and pingCh=1 even in reverse/RPM=0, toggling off clears it
        ctrl.actions.runChannelPing();
        assert.equal(ctrl.getState().pingCh, 1);
        const pingAsk = ctrl.buildAsk(0, 0.05, 0, 0, 0);
        assert.equal(pingAsk.on, true);
        assert.equal(pingAsk.pingCh, 1);
        ctrl.actions.runChannelPing();
        assert.equal(ctrl.getState().pingCh, 0);

        // Straight-pipe (DPF OFF) toggle sets FLAG2_STRAIGHT_PIPE in buildAsk
        assert.equal(ctrl.buildViewModel().straightPipe, false);
        assert.equal((ctrl.buildAsk(0, 0.05, 0, 0, 0).flags2 & client.FLAG2_STRAIGHT_PIPE), 0);
        ctrl.actions.toggleStraightPipe();
        assert.equal(ctrl.buildViewModel().straightPipe, true);
        assert.equal((ctrl.buildAsk(0, 0.05, 0, 0, 0).flags2 & client.FLAG2_STRAIGHT_PIPE), client.FLAG2_STRAIGHT_PIPE);
        ctrl.actions.toggleStraightPipe();
        assert.equal(ctrl.buildViewModel().straightPipe, false);

        // Wi-Fi log export starts/stops cleanly and exposes URL in ViewModel
        await ctrl.actions.toggleWifiLog();
        assert.equal(ctrl.getState().wifiActive, true);
        assert.ok(/^http:\/\/.+:\d+$/.test(ctrl.buildViewModel().wifiUrl));
        await ctrl.actions.toggleWifiLog();
        assert.equal(ctrl.getState().wifiActive, false);
    } finally {
        if (ctrl) await ctrl.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(tmpData, { recursive: true, force: true });
    }
});

test('ui_mgu22.js renders all 5 tabs on both GPU Recorder (OP.GLYPHS, zero M.IMAGE) and software Canvas', () => {
    const longEndpoint = 'MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_VERY_LONG_NAME_TEST_123456';
    const probeReport = {
        atShort: '12:34:56',
        hasCombined8ch: true,
        combinedEndpoint: { gid: 1001, mode: '660' },
        hasAvbMulti: true,
        hasAvbStereo: true,
        hasOverlay: true,
        hasCarLife: true,
        hasCarPlay: false,
        avbCount: 2,
        smartxCount: 12,
        endpoints: [
            { kind: 'AVB', name: 'MGU_GW_2_SINK_CF_48_MULTICHANNEL_p', dir: 'PLAY', gid: 1001, mode: '660', ringBytes: 16384 },
            { kind: 'SMARTX', name: longEndpoint, dir: 'PLAY', gid: 1001, mode: '660', ringBytes: 0 }
        ],
        daemons: ['AudioManager', 'avb_streamhandl', 'AlsaRoutingAdap'],
        alsa: { alsaLib: true, smartxLib: true, configDirs: {}, cards: ['0 SmartX'], pcm: ['00-00 SmartX'], activeHw: [] },
        am: { available: true, sinks: [{ sinkID: 1024, name: 'MediaSink_Front', volume: 50, availability: 1 }], sources: [{ sourceID: 1048, name: 'OAPGenericOverlay', availability: 1 }], connections: [], errors: [] },
        savedPath: '/tmp/asd20d-audio-probe.json'
    };
    const builtProbe = audioProbe.buildProbePages(probeReport, uiMgu22.PROBE_ROWS_PER_PAGE);

    const baseVm = {
        page: 0, themeKey: 'mgu22_sport', soundOn: true, demoActive: false, muteReason: '',
        outputMode: 2, presetName: 'B57 Sport', driveMode: 2, engineRun: 3,
        rpm: 3300, torqueNm: 385, estTorqueNm: 0, torqueLive: true,
        boostBar: 1.85, pedalPct: 92, pedalState: 'trusted', gear: 3,
        volume: 70, volEditing: true, humpPct: 100, highPct: 100,
        rearDoorPct: 60, turboRightPct: 85, spatialRearPct: 100,
        highAttackMs: 270, highReleaseMs: 45, logic7: true, autoDriveMode: true,
        straightPipe: true, maxTorqueNm: 528,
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
        ],
        probeBusy: false, probeError: '', probeAt: '', probePageIdx: 0,
        probePages: [], probeSections: [], probeHasReport: false
    };
    const noop = () => {};
    const actions = {
        setPage: noop, toggleSound: noop, cyclePreset: noop, runDemo: noop, runChannelPing: noop, cycleOutput: noop,
        toggleVolEdit: noop, exitVolEdit: noop, stepVolume: noop, stepHump: noop, stepHigh: noop,
        stepRearDoor: noop, stepTurbo: noop, toggleLogic7: noop, toggleAutoMode: noop, toggleStraightPipe: noop,
        cycleBloom: noop, cycleCut: noop, refreshRoute: noop, resetDefaults: noop, toggleWifiLog: noop,
        runAudioProbe: noop, openAndRunProbe: noop, prevProbePage: noop, nextProbePage: noop, nextProbeSection: noop
    };
    assert.equal(uiMgu22.OUTPUT_SHORT.length, 6);

    for (let page = 0; page < 5; page++) {
        const vm = Object.assign({}, baseVm, {
            page,
            engineLogLast: 'asd20d-engine: PCM opened ch=8 rate=48000',
            pingCh: page === 3 ? 4 : 0,
            pingMaxCh: 8,
            pingLabel: 'CH4 (3)',
            wifiActive: page === 3,
            wifiUrl: page === 3 ? 'http://172.16.222.97:18895' : ''
        });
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

    // Populated Probe pages including long 60+ char endpoint names
    for (let pi = 0; pi < builtProbe.pages.length; pi++) {
        const vm = Object.assign({}, baseVm, {
            page: 4,
            probeHasReport: true,
            probeAt: probeReport.atShort,
            probePageIdx: pi,
            probePages: builtProbe.pages,
            probeSections: builtProbe.sections
        });
        const rec = new Recorder(1600, 520);
        uiMgu22.render(rec, null, vm, actions);
        assert.ok(rec.n > 50, `probe page ${pi}: expected GPU commands`);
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

test('wifi_log.js serves read-only HTML, bundle, engine.log, avb.txt, probe.json, bins archive/files and rejects POST & traversal', async () => {
    const { execFileSync } = require('child_process');
    const zlib = require('zlib');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_wifi_bins_'));
    const wr = (rel, content) => {
        const p = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    };
    const smartxBytes = Buffer.from([0x08, 0x01, 0x12, 0x0a, 0x4d, 0x47, 0x55, 0x5f, 0x47, 0x57, 0x5f, 0x35, 0x00, 0xff]);
    wr('usr/share/audiomanager/SmartXMGU.bin', smartxBytes);
    wr('usr/share/audiomanager/AVBSourceSinkMGU.bin', Buffer.from([0x0a, 0x03, 0x41, 0x56, 0x42]));
    wr('etc/mediaconfig/mediaapp_config_hu.xml', '<cfg><sink name="MediaSink_Front"/></cfg>\n');
    wr('usr/share/alsa/alsa.conf.d/50-smartx.conf', 'pcm.smartx { type smartx }\n');
    const runtimeFixtures = [
        ['usr/bin/AudioManager', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01])],
        ['usr/bin/AVBSourceSinkController', Buffer.from('AVBSourceSinkController')],
        ['usr/bin/avb_streamhandler_app_someip', Buffer.from('avb_streamhandler_app_someip')],
        ['usr/bin/AlsaRoutingAdapters', Buffer.from('AlsaRoutingAdapters')],
        ['usr/bin/jackd', Buffer.from('jackd')],
        ['usr/lib/audiomanager/control/libPluginControlInterfaceBMW.so', Buffer.from('libPluginControlInterfaceBMW')],
        ['usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu_harman.so', Buffer.from('avb_configuration_bmw_mgu_harman')],
        ['usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges', Buffer.from('avb_configuration_withclasschanges')],
        ['usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so', Buffer.from('avb_control_proxy')],
        ['usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so', Buffer.from('avb_control_stub')],
        ['usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so.3.1.12-1.3', Buffer.from('versioned_avb_control_proxy')],
        ['usr/lib/libCommonAPI.so.3.1.12', Buffer.from('libCommonAPI')],
        ['usr/lib/libvsomeip.so.2.10.21', Buffer.from('libvsomeip')],
        ['usr/lib/libias-audio-common.so.3', Buffer.from('libias-audio-common')]
    ];
    const ramGatewayFixtures = [
        ['usr/share/audiomanager/DOMAIN_RAM.bin', Buffer.from('DOMAIN_RAM: RAM_GW_Out_1 RAM_GW_Out_2 RAM_GW_Out_3 RAM_GW_Out_4')],
        ['usr/share/audiomanager/DOMAIN_MGU.bin', Buffer.from('DOMAIN_MGU: MGU_GW_IN_1 MGU_GW_OUT_1')],
        ['usr/share/audiomanager/logInfo.bin', Buffer.from('logInfo: RAM Gateway endpoints')],
        ['usr/share/audiomanager/DOMAIN_AVB.bin', Buffer.from('DOMAIN_AVB: AVB_RAM_GW_1 AVB_RAM_GW_2 AVB_RAM_GW_3 AVB_RAM_GW_4')],
        ['usr/share/audiomanager/AVBConfig.bin', Buffer.from('AVBConfig: AVB_RAM_GW_1_SOURCE AVB_RAM_GW_2_SOURCE AVB_RAM_GW_3_SOURCE AVB_RAM_GW_4_SOURCE')]
    ];
    const extraDiscoveredFixtures = [
        ['usr/share/commonapi/avb_control.fidl', 'package test; interface AvbControl {}'],
        ['usr/share/commonapi/avb_control.fdepl', 'define deployment for test.AvbControl'],
        ['etc/systemd/system/jackd.service', '[Unit]\nDescription=JACK daemon\n'],
        ['etc/systemd/system/avb-streamhandler.service', '[Unit]\nDescription=AVB StreamHandler\n'],
        ['etc/systemd/system/avb-streamhandler.service.d/override.conf', '[Service]\nEnvironment=TEST=1\n'],
        ['etc/vsomeip/vsomeip.json', '{"unicast":"127.0.0.1"}\n'],
        ['etc/dbus-1/system.d/audiomanager.conf', '<busconfig/>\n'],
        ['opt/audio/plugin/libmgu_mixer.so', Buffer.from('mgu.mixer')],
        ['etc/sysconfig/avb', 'AVB_IFNAME=socnet0\nAVB_PCIBUS=0000:02:00.0\n'],
        ['etc/sysconfig/avbstreamhandler_someip', 'AVBSH_PARAMS="--target Harman_MGU_B1 -p MGU_ICAM"\n'],
        ['etc/dbus-1/commonapi4dbus.ini', '[segments]\n']
    ];
    // Over 600 decoy files sorting before libcom.intel.* / libCommonAPI* / libvsomeip* / pluginias-*
    for (let di = 0; di <= 610; di++) {
        wr('usr/lib/libaaa_' + String(di).padStart(3, '0') + '.so', 'decoy');
    }
    for (const fixture of ramGatewayFixtures) wr(fixture[0], fixture[1]);
    for (const fixture of runtimeFixtures) wr(fixture[0], fixture[1]);
    for (const fixture of extraDiscoveredFixtures) wr(fixture[0], fixture[1]);
    wr('etc/sysconfig/unrelated_daemon', 'IGNORE=1\n');
    fs.symlinkSync('libCommonAPI.so.3.1.12', path.join(tmpRoot, 'usr/lib/libCommonAPI.so'));
    fs.symlinkSync('libmgu_mixer.so', path.join(tmpRoot, 'opt/audio/plugin/libmgu_mixer.so.1'));
    wr('etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n');
    wr('proc/4242/comm', 'avb_streamhandl\n');
    wr('proc/4242/cmdline', '/usr/bin/avb_streamhandler_app_someip\0--target\0Harman_MGU_B1\0');
    wr('proc/4242/status', 'Name:\tavb_streamhandl\nPid:\t4242\n');
    wr('proc/4242/maps', '1000-2000 r-xp 00000000 08:01 123 /usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so.3.1.12-1.3\n');
    wr('proc/4243/comm', 'AVBSourceSinkCo\n');
    wr('proc/4243/cmdline', '/usr/bin/AVBSourceSinkController\0-S\0MGU\0');
    wr('proc/4244/comm', 'AlsaRoutingAdap\n');
    wr('proc/4244/cmdline', '/usr/bin/AlsaRoutingAdapters\0-s\0');
    const expectedProcEntries = [
        'proc/4242/comm.txt', 'proc/4242/cmdline.txt', 'proc/4242/status.txt', 'proc/4242/maps.txt',
        'proc/4243/comm.txt', 'proc/4243/cmdline.txt',
        'proc/4244/comm.txt', 'proc/4244/cmdline.txt'
    ];
    const expectedRuntimeEntries = runtimeFixtures.concat(ramGatewayFixtures)
        .map((f) => f[0])
        .concat(extraDiscoveredFixtures.map((f) => f[0]))
        .concat([
            'usr/share/audiomanager/SmartXMGU.bin',
            'usr/share/audiomanager/AVBSourceSinkMGU.bin',
            'etc/mediaconfig/mediaapp_config_hu.xml',
            'usr/share/alsa/alsa.conf.d/50-smartx.conf'
        ])
        .concat(expectedProcEntries)
        .sort();
    const srv = new wifiLog.WifiLogServer({
        port: 0,
        host: '127.0.0.1',
        getEngineLog: () => 'asd20d-engine: ready: 0.3.1\n',
        getAvbDiag: () => '=== ALSA PLUGINS ===\nlibasound_module_pcm_smartx.so\n',
        getRamAvbTestLog: () => '=== ASD-20D RAM / AVB READ-ONLY TEST ===\nTEST READY\n',
        getProbeJson: () => '{"ok":true}',
        getBundle: (fresh) => Promise.resolve('BUNDLE fresh=' + fresh + ' READY AVB PROBE'),
        pathHelper: (absPath) => path.join(tmpRoot, String(absPath).replace(/^\/+/, ''))
    });
    const req = (method, p) => new Promise((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port: srv.actualPort, method, path: p }, (res) => {
            const chunks = [];
            res.on('data', (c) => { chunks.push(c); });
            res.on('end', () => {
                const raw = Buffer.concat(chunks);
                resolve({ status: res.statusCode, headers: res.headers, raw, body: raw.toString('utf8') });
            });
        });
        r.on('error', reject);
        r.end();
    });
    const tmpArchive = path.join(tmpRoot, 'downloaded.tar.gz');
    try {
        const port = await srv.start();
        assert.ok(port > 0);
        const home = await req('GET', '/');
        assert.equal(home.status, 200);
        assert.ok(home.body.includes('ASD-20D Diagnostics'));
        assert.ok(home.body.includes('asd20d-diag.txt'));
        assert.ok(home.body.includes('/bins.tar.gz'));
        assert.ok(home.body.includes('/bin/audiomanager/SmartXMGU.bin'));
        assert.ok(home.body.includes('/system-binaries.tar.gz'));
        assert.ok(home.body.includes('/usr/bin/AudioManager'));
        assert.ok(home.body.includes('/usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so'));
        assert.ok(home.body.includes('/usr/bin/jackd'));
        assert.ok(home.body.includes('/usr/share/audiomanager/DOMAIN_MGU.bin'));
        assert.ok(home.body.includes('/usr/share/audiomanager/logInfo.bin'));
        assert.ok(home.body.includes('/ram-avb-test.log'));
        assert.ok(home.body.includes('/smartx-status.json'));

        const sxStatusRes = await req('GET', '/smartx-status.json');
        assert.equal(sxStatusRes.status, 200);
        assert.ok(String(sxStatusRes.headers['content-type'] || '').includes('application/json'));
        assert.equal(JSON.parse(sxStatusRes.body).armed, false);

        const bdl = await req('GET', '/bundle.txt?fresh=1');
        assert.equal(bdl.status, 200);
        assert.ok(String(bdl.headers['content-disposition'] || '').includes('asd20d-diag.txt'));
        assert.ok(bdl.body.includes('fresh=true'));
        const elog = await req('GET', '/engine.log');
        assert.equal(elog.status, 200);
        assert.ok(elog.body.includes('ready: 0.3.1'));
        const avb = await req('GET', '/avb.txt');
        assert.equal(avb.status, 200);
        assert.ok(avb.body.includes('ALSA PLUGINS'));
        const ramLog = await req('GET', '/ram-avb-test.log');
        assert.equal(ramLog.status, 200);
        assert.ok(String(ramLog.headers['content-disposition'] || '').includes('ram-avb-test.log'));
        assert.ok(ramLog.body.includes('TEST READY'));
        const pr = await req('GET', '/probe.json');
        assert.equal(pr.status, 200);
        assert.equal(pr.body, '{"ok":true}');

        const binsJson = await req('GET', '/bins.json');
        assert.equal(binsJson.status, 200);
        const inv = JSON.parse(binsJson.body);
        assert.equal(inv.count, 9);
        assert.deepEqual(
            inv.files.map((f) => f.id).sort(),
            [
                'alsa/50-smartx.conf',
                'audiomanager/AVBConfig.bin',
                'audiomanager/AVBSourceSinkMGU.bin',
                'audiomanager/DOMAIN_AVB.bin',
                'audiomanager/DOMAIN_MGU.bin',
                'audiomanager/DOMAIN_RAM.bin',
                'audiomanager/SmartXMGU.bin',
                'audiomanager/logInfo.bin',
                'mediaconfig/mediaapp_config_hu.xml'
            ]
        );
        assert.equal(inv.files.some((f) => f.id.includes('passwd')), false);

        const runtimeJson = await req('GET', '/system-binaries.json');
        assert.equal(runtimeJson.status, 200);
        const runtimeInv = JSON.parse(runtimeJson.body);
        assert.equal(runtimeInv.expected, 45);
        assert.equal(runtimeInv.maxTotalBytes, 256 * 1024 * 1024);
        assert.equal(runtimeInv.count, expectedRuntimeEntries.length);
        assert.deepEqual(runtimeInv.files.map((f) => f.archivePath).sort(), expectedRuntimeEntries);
        assert.equal(runtimeInv.files.some((f) => f.archivePath.includes('passwd')), false);
        assert.equal(runtimeInv.files.some((f) => f.archivePath.includes('libaaa_')), false);
        assert.equal(runtimeInv.files.some((f) => f.archivePath === 'usr/lib/libCommonAPI.so'), false);
        assert.equal(runtimeInv.files.some((f) => f.archivePath === 'opt/audio/plugin/libmgu_mixer.so.1'), false);
        assert.ok(runtimeInv.symlinks.some((s) => s.path === '/usr/lib/libCommonAPI.so' && s.target === 'libCommonAPI.so.3.1.12'));
        assert.ok(runtimeInv.symlinks.some((s) => s.path === '/opt/audio/plugin/libmgu_mixer.so.1' && s.target === 'libmgu_mixer.so'));

        const oneBin = await req('GET', '/bin/audiomanager/SmartXMGU.bin');
        assert.equal(oneBin.status, 200);
        assert.equal(oneBin.headers['content-type'], 'application/octet-stream');
        assert.deepEqual(oneBin.raw, smartxBytes);

        const trav1 = await req('GET', '/bin/audiomanager/..%2F..%2Fetc%2Fpasswd');
        assert.equal(trav1.status, 404);
        const trav2 = await req('GET', '/bin/etc/passwd');
        assert.equal(trav2.status, 404);

        const gzResp = await req('GET', '/bins.tar.gz');
        assert.equal(gzResp.status, 200);
        assert.equal(gzResp.headers['content-type'], 'application/gzip');
        assert.ok(String(gzResp.headers['content-disposition'] || '').includes('asd20d-am-bins.tar.gz'));
        const ungz = zlib.gunzipSync(gzResp.raw);
        assert.ok(ungz.length >= 2048);
        fs.writeFileSync(tmpArchive, gzResp.raw);
        const listOut = execFileSync('tar', ['-tzf', tmpArchive], { encoding: 'utf8' });
        const entries = listOut.trim().split('\n').sort();
        assert.deepEqual(entries, [
            'alsa/50-smartx.conf',
            'audiomanager/AVBConfig.bin',
            'audiomanager/AVBSourceSinkMGU.bin',
            'audiomanager/DOMAIN_AVB.bin',
            'audiomanager/DOMAIN_MGU.bin',
            'audiomanager/DOMAIN_RAM.bin',
            'audiomanager/SmartXMGU.bin',
            'audiomanager/logInfo.bin',
            'manifest.txt',
            'mediaconfig/mediaapp_config_hu.xml'
        ]);

        const runtimeGzResp = await req('GET', '/system-binaries.tar.gz');
        assert.equal(runtimeGzResp.status, 200);
        assert.equal(runtimeGzResp.headers['content-type'], 'application/gzip');
        assert.ok(String(runtimeGzResp.headers['content-disposition'] || '').includes('asd20d-avb-runtime-binaries.tar.gz'));
        fs.writeFileSync(tmpArchive, runtimeGzResp.raw);
        const runtimeListOut = execFileSync('tar', ['-tzf', tmpArchive], { encoding: 'utf8' });
        const runtimeEntries = runtimeListOut.trim().split('\n').sort();
        assert.ok(runtimeEntries.includes('usr/lib/libcom.intel.ias.media_transport.avb_control.proxy.someip.so.3.1.12-1.3'));
        assert.ok(runtimeEntries.includes('usr/lib/pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges'));
        assert.ok(runtimeEntries.includes('usr/lib/libCommonAPI.so.3.1.12'));
        assert.ok(runtimeEntries.includes('usr/lib/libvsomeip.so.2.10.21'));
        assert.ok(runtimeEntries.includes('usr/lib/libias-audio-common.so.3'));
        assert.ok(runtimeEntries.includes('usr/share/audiomanager/DOMAIN_MGU.bin'));
        assert.ok(runtimeEntries.includes('usr/share/audiomanager/logInfo.bin'));
        assert.ok(runtimeEntries.includes('etc/vsomeip/vsomeip.json'));
        assert.ok(runtimeEntries.includes('etc/systemd/system/avb-streamhandler.service.d/override.conf'));
        assert.ok(runtimeEntries.includes('etc/dbus-1/system.d/audiomanager.conf'));
        assert.ok(runtimeEntries.includes('opt/audio/plugin/libmgu_mixer.so'));
        assert.ok(runtimeEntries.includes('etc/sysconfig/avbstreamhandler_someip'));
        assert.equal(runtimeEntries.includes('etc/sysconfig/unrelated_daemon'), false);
        assert.equal(runtimeEntries.includes('opt/audio/plugin/libmgu_mixer.so.1'), false);
        assert.ok(runtimeEntries.includes('proc/4242/maps.txt'));
        assert.ok(runtimeEntries.includes('proc/4243/comm.txt'));
        assert.ok(runtimeEntries.includes('proc/4244/comm.txt'));
        assert.equal(runtimeEntries.includes('etc/passwd'), false);
        assert.equal(runtimeEntries.includes('usr/lib/libCommonAPI.so'), false);
        const runtimeManifest = execFileSync('tar', ['-xOzf', tmpArchive, 'manifest.txt'], { encoding: 'utf8' });
        assert.match(runtimeManifest, /sha256=[a-f0-9]{64}/);
        assert.ok(runtimeManifest.includes('=== SYMLINKS ==='));
        assert.ok(runtimeManifest.includes('/usr/lib/libCommonAPI.so -> libCommonAPI.so.3.1.12'));
        assert.ok(runtimeManifest.includes('/opt/audio/plugin/libmgu_mixer.so.1 -> libmgu_mixer.so'));
        assert.deepEqual(runtimeEntries, expectedRuntimeEntries.concat(['manifest.txt']).sort());
        const audioManagerBytes = execFileSync('tar', ['-xOf', tmpArchive, 'usr/bin/AudioManager']);
        assert.deepEqual(audioManagerBytes, runtimeFixtures[0][1]);
        const domainRamBytes = execFileSync('tar', ['-xOf', tmpArchive, 'usr/share/audiomanager/DOMAIN_RAM.bin']);
        assert.deepEqual(domainRamBytes, ramGatewayFixtures[0][1]);
        const domainAvbBytes = execFileSync('tar', ['-xOf', tmpArchive, 'usr/share/audiomanager/DOMAIN_AVB.bin']);
        assert.deepEqual(domainAvbBytes, ramGatewayFixtures[3][1]);
        const avbConfigBytes = execFileSync('tar', ['-xOf', tmpArchive, 'usr/share/audiomanager/AVBConfig.bin']);
        assert.deepEqual(avbConfigBytes, ramGatewayFixtures[4][1]);

        const missingStubPath = path.join(tmpRoot, 'usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so');
        fs.unlinkSync(missingStubPath);
        const partialRuntimeJson = await req('GET', '/system-binaries.json');
        const partialRuntimeInv = JSON.parse(partialRuntimeJson.body);
        assert.equal(partialRuntimeInv.expected, 45);
        assert.equal(partialRuntimeInv.count, expectedRuntimeEntries.length - 1);
        assert.ok(partialRuntimeInv.skipped.some((f) => f.origPath === '/usr/lib/libcom.intel.ias.media_transport.avb_control.stub.someip.so' && f.reason === 'not_found'));

        const bad = await req('POST', '/');
        assert.equal(bad.status, 405);
    } finally {
        await srv.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('mgu-repo.json v0.5.11 schema: 1 integrity, app v0.5.11, engine v0.5.11, on-car oap-sdk build, and renderd tools', () => {
    const repo = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
    const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    assert.equal(repo.schema, 1);
    assert.equal(appJson.version, '0.5.11');
    assert.equal(appJson.requires['asd20d-engine'], '0.5.11');
    const engineComp = repo.components.find((c) => c.id === 'asd20d-engine');
    const appComp = repo.components.find((c) => c.id === 'asd20d');
    assert.ok(engineComp && appComp);
    assert.equal(engineComp.version, '0.5.11');
    assert.equal(engineComp.requires['mgu-deploy'], '0.7.0');
    assert.equal(appComp.requires['mgu-deploy'], '0.7.0');
    assert.equal(appComp.requires['asd20d-engine'], '0.5.11');
    assert.equal(appComp.requires['idrive7-renderd'], '2.1.19');
    assert.equal(appComp.requires['mgu-inputgate'], '1.1.0');
    assert.equal(appComp.build.python, 'kit/tools/build.py');
    assert.equal(appComp.build.sdk, 'oap-sdk');
    assert.equal(appComp.build.output, 'dist/{id}@{version}.tgz');
    assert.equal(fs.existsSync(path.join(APP_DIR, 'prebuilt')), false, 'apps/asd20d/prebuilt must not exist (build.py would pack it into prebuilt.pack)');
    assert.ok(Array.isArray(repo.tools) && repo.tools.some((t) => t.id === 'idrive7-renderd'));
    assert.ok(fs.existsSync(path.join(ROOT, 'kit', 'renderd', 'prebuilt', 'mgu-renderd')));
});

test('asd20d-engine v0.5.11 systemd units, drop-ins, component.json, postInstall, fw helper, and ELF ABI compatibility for MGU', () => {
    const { execFileSync } = require('child_process');
    const prebuiltDir = path.join(ROOT, 'native', 'asd20d-engine', 'prebuilt');
    const svc = fs.readFileSync(path.join(prebuiltDir, 'asd20d-engine.service'), 'utf8');
    assert.equal(/StandardOutput=append:/.test(svc), false, 'StandardOutput=append: requires systemd >= 240');
    assert.equal(/\/bin\/sh\s+-c/.test(svc), false, 'asd20d-engine.service must not wrap ExecStart in /bin/sh -c');
    assert.ok(svc.includes('LimitRTPRIO=10'), 'asd20d-engine.service must allow SCHED_RR via LimitRTPRIO=10');
    assert.ok(svc.includes('ExecStartPre=-/bin/sh /var/opt/asd20d-engine/current/asd20d-fw.sh open'));
    assert.ok(svc.includes('ExecStartPre=-/usr/bin/node /var/opt/asd20d-engine/current/asd20d-smartx-boot.js confirm'));
    assert.ok(svc.includes('ExecStopPost=-/bin/sh /var/opt/asd20d-engine/current/asd20d-fw.sh close'));
    assert.ok(svc.includes('ExecStopPost=-/usr/bin/node /var/opt/asd20d-engine/current/asd20d-smartx-boot.js restore-if-requested'));
    assert.ok(svc.includes('ExecStart=/var/opt/asd20d-engine/current/asd20d-engine --log /run/asd20d-engine.log'));
    assert.ok(svc.includes('StartLimitIntervalSec=0'));

    const bootSvc = fs.readFileSync(path.join(prebuiltDir, 'asd20d-smartx-boot.service'), 'utf8');
    assert.ok(bootSvc.includes('RemainAfterExit=yes'));
    assert.ok(bootSvc.includes('RequiresMountsFor=/var/opt/asd20d-engine'));
    assert.ok(bootSvc.includes('Before=alsaroutingadapters.service avbsourcesinkcontroller.service'));
    assert.ok(bootSvc.includes('ExecStart=-/usr/bin/node /var/opt/asd20d-engine/current/asd20d-smartx-boot.js prepare'));

    const comp = JSON.parse(fs.readFileSync(path.join(prebuiltDir, 'component.json'), 'utf8'));
    assert.equal(comp.version, '0.5.11');
    assert.equal(comp.requires['mgu-deploy'], '0.7.0');
    assert.deepEqual(comp.activate, ['node', 'asd20d-smartx-boot.js', 'activate']);
    assert.deepEqual(comp.deactivate, ['node', 'asd20d-smartx-boot.js', 'deactivate']);
    assert.notEqual(comp.keepRunning, true, 'component.json must not set keepRunning: true');
    assert.ok(Array.isArray(comp.postInstall) && comp.postInstall.includes('asd20d-engine-postinstall.sh'));
    const actOut = execFileSync(process.execPath, [path.join(ROOT, 'native', 'asd20d-engine', 'systemd', 'asd20d-smartx-boot.js'), 'activate'], { encoding: 'utf8' });
    const actLines = actOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const actJson = JSON.parse(actLines[actLines.length - 1]);
    assert.equal(typeof actJson.reboot, 'string');
    assert.ok(actJson.reboot.length > 0);
    assert.equal(typeof actJson.status, 'string');
    assert.ok(actJson.status.length > 0);
    for (const reqFile of ['asd20d-engine', 'libasd20d_smartx_plugin.so', 'asd20d-smartx-boot.js', 'mgu-lowlat-patch.js', 'asd20d-fw.sh']) {
        assert.ok(Array.isArray(comp.files) && comp.files.some((f) => f.path === reqFile), `component.json missing file ${reqFile}`);
    }
    for (const f of comp.files) {
        assert.ok(fs.existsSync(path.join(prebuiltDir, f.path)), `prebuilt missing file ${f.path}`);
    }
    for (const u of comp.units) {
        assert.ok(fs.existsSync(path.join(prebuiltDir, u.name)), `prebuilt missing unit ${u.name}`);
    }
    assert.ok(comp.units.some((u) => u.name === 'asd20d-smartx-boot.service'));
    assert.ok(Array.isArray(comp.dropins) && comp.dropins.length === 2);
    assert.ok(comp.dropins.some((d) => d.unit === 'alsaroutingadapters.service' && d.from === 'alsaroutingadapters-asd20d.conf'));
    assert.ok(comp.dropins.some((d) => d.unit === 'avbsourcesinkcontroller.service' && d.from === 'avbsourcesinkcontroller-asd20d.conf'));
    for (const d of comp.dropins) {
        assert.ok(fs.existsSync(path.join(prebuiltDir, d.from)), `prebuilt missing dropin ${d.from}`);
    }
    assert.ok(Array.isArray(comp.recmgr) && comp.recmgr.includes('asd20d-engine') && comp.recmgr.includes('asd20d-smartx-boot'));

    const postInstallPath = path.join(prebuiltDir, 'asd20d-engine-postinstall.sh');
    const fwPath = path.join(prebuiltDir, 'asd20d-fw.sh');
    assert.ok(fs.existsSync(postInstallPath), 'prebuilt/asd20d-engine-postinstall.sh missing');
    assert.ok(fs.existsSync(fwPath), 'prebuilt/asd20d-fw.sh missing');
    execFileSync('sh', ['-n', postInstallPath], { encoding: 'utf8' });
    execFileSync('sh', ['-n', fwPath], { encoding: 'utf8' });

    const bin = path.join(prebuiltDir, 'asd20d-engine');
    const dyn = execFileSync('readelf', ['-d', bin], { encoding: 'utf8' });
    const vern = execFileSync('readelf', ['-V', bin], { encoding: 'utf8' });
    const syms = execFileSync('objdump', ['-T', bin], { encoding: 'utf8' });
    assert.equal(/libm\.so/.test(dyn), false, 'unexpected libm.so dependency');
    assert.equal(/\/tmp\/|RPATH|RUNPATH/.test(dyn), false, 'unexpected /tmp/ or RPATH/RUNPATH');
    for (const lib of ['libpthread.so.0', 'libdl.so.2', 'libc.so.6']) {
        assert.ok(dyn.includes(`Shared library: [${lib}]`), `missing DT_NEEDED ${lib}`);
        assert.ok(vern.includes(`File: ${lib}`), `missing .gnu.version_r File: ${lib}`);
    }
    const versions = Array.from(new Set(syms.match(/GLIBC_[0-9.]+/g) || []));
    assert.ok(versions.length > 0);
    for (const v of versions) {
        const parts = v.slice(6).split('.').map(Number);
        assert.ok(parts[0] < 2 || (parts[0] === 2 && parts[1] <= 17), `symbol requires ${v} > GLIBC_2.17`);
    }

    // Audit packaged SmartX 4.0.23 plugin ELF ABI
    const plugSo = path.join(prebuiltDir, 'libasd20d_smartx_plugin.so');
    const plugDyn = execFileSync('readelf', ['-d', plugSo], { encoding: 'utf8' });
    const plugSyms = execFileSync('objdump', ['-T', plugSo], { encoding: 'utf8' });
    assert.equal(/libm\.so/.test(plugDyn), false, 'plugin has unexpected libm.so dependency');
    assert.equal(/\/tmp\/|RPATH|RUNPATH/.test(plugDyn), false, 'plugin has unexpected /tmp/ or RPATH/RUNPATH');
    assert.ok(plugDyn.includes('Shared library: [libias-audio-smartx.so.4]'), 'plugin missing libias-audio-smartx.so.4 NEEDED');
    for (const v of Array.from(new Set(plugSyms.match(/GLIBC_[0-9.]+/g) || []))) {
        const p = v.slice(6).split('.').map(Number);
        assert.ok(p[0] < 2 || (p[0] === 2 && p[1] <= 17), `plugin requires ${v} > GLIBC_2.17`);
    }
    for (const v of Array.from(new Set(plugSyms.match(/GLIBCXX_[0-9.]+/g) || []))) {
        const p = v.slice(8).split('.').map(Number);
        assert.ok(p[0] < 3 || (p[0] === 3 && (p[1] < 4 || (p[1] === 4 && (p[2] || 0) <= 22))), `plugin requires ${v} > GLIBCXX_3.4.22`);
    }
    for (const v of Array.from(new Set(plugSyms.match(/CXXABI_[0-9.]+/g) || []))) {
        const p = v.slice(7).split('.').map(Number);
        assert.ok(p[0] < 1 || (p[0] === 1 && (p[1] < 3 || (p[1] === 3 && (p[2] || 0) <= 9))), `plugin requires ${v} > CXXABI_1.3.9`);
    }
});

test('wifi_log.js v0.4.0 max sound-stack collector harvests /opt/audio, /opt/harman, /usr/bin audio, /proc/<pid>/maps plugins, and inventory', () => {
    const wifiLog = require(path.join(APP_DIR, 'wifi_log.js'));
    const { execFileSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-maxcol-'));
    const put = (rel, content) => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    try {
        put('opt/audio/plugin/tuning.dat', 'LUT');
        put('opt/harman/dsp/libharman_eq.so.1', 'EQSO');
        put('usr/bin/narrowwidebandcontroller', 'NWB');
        put('vendor/custom_dsp/libsecret_mixer.so', 'MIXER');
        put('vendor/custom_dsp/libc-2.25.so', 'BASELIB');
        put('proc/999/comm', 'AlsaRoutingAdap\n');
        put('proc/999/maps', [
            '7f0000-7f1000 r-xp 00000000 08:01 123 /vendor/custom_dsp/libsecret_mixer.so',
            '7f2000-7f3000 r-xp 00000000 08:01 124 /lib/libc-2.25.so'
        ].join('\n') + '\n');
        put('proc/asound/pcm', '00-00: BT Playback 1\n');
        put('proc/asound/cards', ' 0 [aplmgu]: aplmgu\n');

        const col = wifiLog.collectSystemBinaryFiles({
            pathHelper: (p) => path.join(tmpRoot, String(p).replace(/^\/+/, ''))
        });
        const paths = col.files.map((f) => f.archivePath);
        assert.ok(paths.includes('opt/audio/plugin/tuning.dat'));
        assert.ok(paths.includes('opt/harman/dsp/libharman_eq.so.1'));
        assert.ok(paths.includes('usr/bin/narrowwidebandcontroller'));
        assert.ok(paths.includes('vendor/custom_dsp/libsecret_mixer.so'));
        assert.equal(paths.includes('vendor/custom_dsp/libc-2.25.so'), false);
        assert.ok(Array.isArray(col.inventory) && col.inventory.some((l) => l.includes('/opt/audio')));
        assert.ok(col.inventory.some((l) => l.includes('BT Playback 1')));

        const gz = wifiLog.buildTarGz(col, fs, { title: 'Test Max', maxTotalBytes: 256 * 1024 * 1024 });
        const tgz = path.join(tmpRoot, 'max.tar.gz');
        fs.writeFileSync(tgz, gz);
        const manifest = execFileSync('tar', ['-xOzf', tgz, 'manifest.txt'], { encoding: 'utf8' });
        assert.ok(manifest.includes('=== SOUND STACK INVENTORY ==='));
        assert.ok(manifest.includes('BT Playback 1'));
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('tools/mgu-lowlat-patch.js patches protobuf configs idempotently and restores byte-exact SHA-256', () => {
    const patcher = require(path.join(ROOT, 'tools', 'mgu-lowlat-patch.js'));
    const encV = (v) => {
        const out = [];
        let n = v;
        while (n >= 128) { out.push((n % 128) | 0x80); n = Math.floor(n / 128); }
        out.push(n);
        return Buffer.from(out);
    };
    const fld = (fn, wt, payload) => {
        if (wt === 0) return Buffer.concat([encV(fn * 8), encV(payload)]);
        const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
        return Buffer.concat([encV(fn * 8 + 2), encV(raw.length), raw]);
    };
    const smartxBuf = fld(2, 2, Buffer.concat([
        fld(1, 0, 393),
        fld(2, 2, 'MGU_GW_1_SINK'),
        fld(4, 2, Buffer.concat([
            fld(3, 2, 'plug:avb:MGU_GW_1_SINK_CF_48_STEREO'),
            fld(5, 0, 1024),
            fld(6, 0, 3),
            fld(9, 0, 64),
            fld(10, 2, 'BRZ_2'),
            fld(11, 2, 'BRZ_2')
        ]))
    ]));
    const avbBuf = fld(4, 2, Buffer.concat([
        fld(1, 0, 646),
        fld(2, 2, 'AVB_MGU_GW_1_SOURCE'),
        fld(4, 2, Buffer.concat([
            fld(2, 2, 'MGU_GW_1_SINK_CF_48_STEREO'),
            fld(4, 0, 1024),
            fld(5, 0, 3)
        ]))
    ]));
    const domBuf = fld(4, 2, Buffer.concat([
        fld(1, 0, 1046),
        fld(3, 2, 'OAPGenericMedia'),
        fld(10, 2, Buffer.concat([fld(1, 0, 18), fld(2, 0, 1)])),
        fld(10, 2, Buffer.concat([fld(1, 0, 60), fld(2, 0, 0)]))
    ]));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-patch-'));
    try {
        const amDir = path.join(tmp, 'am');
        const bakDir = path.join(tmp, 'bak');
        fs.mkdirSync(amDir);
        fs.writeFileSync(path.join(amDir, 'SmartXMGU.bin'), smartxBuf);
        fs.writeFileSync(path.join(amDir, 'AVBSourceSinkMGU.bin'), avbBuf);
        fs.writeFileSync(path.join(amDir, 'DOMAIN_MGU_ENCODED.bin'), domBuf);
        const origHashes = {
            s: patcher.sha256(smartxBuf),
            a: patcher.sha256(avbBuf),
            d: patcher.sha256(domBuf)
        };
        assert.equal(patcher.runCli(['node', 'patch', '--apply', '--profile', 'fast', '--enable-oap-51', '--am-dir', amDir, '--backup-dir', bakDir]), 0);
        const patchedSx = patcher.patchSmartXMGU(fs.readFileSync(path.join(amDir, 'SmartXMGU.bin')), 'fast');
        assert.equal(patchedSx.changes.length, 0);
        const patchedAv = patcher.patchAVBSourceSinkMGU(fs.readFileSync(path.join(amDir, 'AVBSourceSinkMGU.bin')), 'fast');
        assert.equal(patchedAv.changes.length, 0);
        assert.equal(patcher.runCli(['node', 'patch', '--restore', '--backup-dir', bakDir]), 0);
        assert.equal(patcher.sha256(fs.readFileSync(path.join(amDir, 'SmartXMGU.bin'))), origHashes.s);
        assert.equal(patcher.sha256(fs.readFileSync(path.join(amDir, 'AVBSourceSinkMGU.bin'))), origHashes.a);
        assert.equal(patcher.sha256(fs.readFileSync(path.join(amDir, 'DOMAIN_MGU_ENCODED.bin'))), origHashes.d);

        // Verify patchAvbStreamhandlerEnv preserves every real OEM flag while updating only the 3 low-latency keys
        const oemEnv = [
            '# AVB Streamhandler environment',
            'AVBSH_PARAMS="-s pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges --bg setup --target Harman_MGU_B1 \\',
            '              -p MGU_ICAM -k local.alsa.baseperiod=256 -k ptp.loopcount=0 -k ptp.pdelaycount=0 -k ptp.synccount=0 \\',
            '              -k sched.priority=20 -k transmit.shaper.enable=1 -k debug.loglevel._RXE=4 -k alsa.groupname=mgu_avbsh \\',
            '              -k transmit.window.width=17000000 -k transmit.window.pitch=2000000 -k local.alsa.ringbuffer=1280 \\',
            '              -k compatibility.video=D5_1722a -k compatibility.video.h.264.0x301a9ee10751075=D14_1722 \\',
            '              -k compatibility.video.h.264.0x301a9ee108e108e=D14_1722"',
            ''
        ].join('\n');
        const patchedEnv = patcher.patchAvbStreamhandlerEnv(oemEnv, 'fast');
        assert.ok(patchedEnv.includes('-s pluginias-media_transport-avb_configuration_bmw_mgu.so_withclasschanges'));
        assert.ok(patchedEnv.includes('--bg setup --target Harman_MGU_B1'));
        assert.ok(patchedEnv.includes('-p MGU_ICAM'));
        assert.ok(patchedEnv.includes('-k alsa.groupname=mgu_avbsh'));
        assert.ok(patchedEnv.includes('-k transmit.shaper.enable=1'));
        assert.ok(patchedEnv.includes('-k transmit.window.width=17000000'));
        assert.ok(patchedEnv.includes('-k compatibility.video.h.264.0x301a9ee10751075=D14_1722'));
        assert.ok(patchedEnv.includes('-k compatibility.video.h.264.0x301a9ee108e108e=D14_1722'));
        assert.ok(patchedEnv.includes('-k local.alsa.baseperiod=64'));
        assert.ok(patchedEnv.includes('-k local.alsa.ringbuffer=192'));
        assert.ok(patchedEnv.includes('-k tspec.presentation.time.offset.low=800000'));
        assert.equal(patchedEnv.includes('local.alsa.baseperiod=256'), false);
        assert.equal(patchedEnv.includes('local.alsa.ringbuffer=1280'), false);
        const idempEnv = patcher.patchAvbStreamhandlerEnv(patchedEnv, 'fast');
        assert.equal(idempEnv, patchedEnv);

        const defaultPlugConf = patcher.buildSmartxPluginConfig();
        assert.ok(defaultPlugConf.includes('orig_plugin=/opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so'));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('mode 5 (SmartX Plugin) auto-wakes OAPGenericMedia when idle, skips when running, and yields cleanly on preemption', async () => {
    const client = require(path.join(APP_DIR, 'client.js'));
    const ui = require(path.join(APP_DIR, 'ui_mgu22.js'));
    const routeMod = require(path.join(APP_DIR, 'route.js'));
    const mainMod = require(path.join(APP_DIR, 'main.js'));
    const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    const outSetting = appJson.settings.find((s) => s.key === 'output_mode');
    assert.ok(outSetting.options.some((o) => o[0] === 5 && /SmartX Plugin/i.test(o[1])));
    assert.equal(ui.OUTPUT_SHORT[5], 'SMARTX PLG');
    const pkt = client.packAsk({ outputMode: 5, on: 1, volume: 60, rpm: 2500, torqueNm: 200, maxTorqueNm: 400 });
    assert.equal(pkt.length, 48);
    assert.equal(pkt[27], 5);

    const makeSettings = () => {
        const vals = { output_mode: 5, volume: 55 };
        return { get: (k) => vals[k], set: (k, v) => { vals[k] = v; } };
    };

    // A. When SmartX plugin is no_input/not running, Mode 5 auto-wakes OAPGenericMedia (1046)
    const routeIdle = {
        ownedId: 0, ownedSource: 0, state: 'idle', busy: false, reusedSource: 0, why: '', connectCalls: [],
        connect(src) { this.connectCalls.push(src); this.ownedId = 77; this.ownedSource = src; this.state = 'joined'; return Promise.resolve(true); },
        disconnect() { this.ownedId = 0; this.ownedSource = 0; this.state = 'idle'; return Promise.resolve(true); }
    };
    const engIdle = {
        connected: true, lastError: '', start() {}, close() {}, send() {}
    };
    const ctrlIdle = mainMod.createController(
        { settings: makeSettings(), ui: { image() {} }, signals: {} },
        { engine: engIdle, route: routeIdle, wifiServer: { listening: false, stop() { return Promise.resolve(); } } }
    );
    ctrlIdle.actions.toggleSound();
    assert.deepEqual(routeIdle.connectCalls, [routeMod.MEDIA_51_SOURCE_ID]);

    // B. When SmartX plugin is ALREADY running on another 48 kHz source, Mode 5 does NOT call connect()
    const origClient = client.EngineClient;
    const mainPath = require.resolve(path.join(APP_DIR, 'main.js'));
    let capturedOnStatus = null;
    const fakeClient = {
        connected: true, lastError: '', start() {}, close() {}, send() {}
    };
    client.EngineClient = function (opts) {
        capturedOnStatus = opts && opts.onStatus;
        return fakeClient;
    };
    try {
        delete require.cache[mainPath];
        const freshMainMod = require(mainPath);
        const routeBusy = {
            ownedId: 0, ownedSource: 0, state: 'idle', busy: false, reusedSource: 0, why: '', connectCalls: [],
            connect(src) { this.connectCalls.push(src); return Promise.resolve(true); },
            disconnect() { return Promise.resolve(true); }
        };
        const ctrlRun = freshMainMod.createController(
            { settings: makeSettings(), ui: { image() {} }, signals: {} },
            { route: routeBusy, wifiServer: { listening: false, stop() { return Promise.resolve(); } } }
        );
        assert.ok(typeof capturedOnStatus === 'function');
        capturedOnStatus({ activeMode: 5, state: 'running', mixedBlocks: 120 });
        ctrlRun.actions.toggleSound();
        assert.equal(routeBusy.connectCalls.length, 0, 'must not call route.connect when Mode 5 plugin is already running');
    } finally {
        client.EngineClient = origClient;
        delete require.cache[mainPath];
    }

    // C. OverlayRoute.inspect() detects preemption and clears refused state once front is free
    let conns = [
        { mainConnectionID: 99, sourceID: 1046, sinkID: 1024, connectionState: 'CS_CONNECTED' }
    ];
    const mockSignals = {
        proxy() { return Promise.resolve({}); },
        call(_p, method) {
            if (method === 'getListMainSources') {
                return Promise.resolve([
                    { sourceID: 1046, name: 'OAPGenericMedia' },
                    { sourceID: 200, name: 'BluetoothAudio' }
                ]);
            }
            if (method === 'getListMainConnections') return Promise.resolve(conns);
            return Promise.resolve({});
        }
    };
    const r = new routeMod.OverlayRoute({ signals: mockSignals, log: { info() {}, warn() {} } });
    r.ownedId = 99;
    r.ownedSource = 1046;
    r.state = 'joined';

    // Preempted by BluetoothAudio
    conns = [{ mainConnectionID: 101, sourceID: 200, sinkID: 1024, connectionState: 'CS_CONNECTED' }];
    await r.inspect();
    assert.equal(r.ownedId, 0);
    assert.equal(r.ownedSource, 0);
    assert.equal(r.state, 'refused');
    assert.ok(/yielded to BluetoothAudio/i.test(r.why));

    // BluetoothAudio stops -> front is idle -> refused clears so Mode 5 can re-wake
    conns = [];
    await r.inspect();
    assert.equal(r.state, 'idle');
    assert.equal(r.why, '');

    // Also clears MediaSink_Front busy once idle
    r.state = 'refused';
    r.why = 'MediaSink_Front busy (BluetoothAudio)';
    await r.inspect();
    assert.equal(r.state, 'idle');
});

test('wifi_log.js streams multi-MB /system-binaries.tar.gz and filtered /smartx-plugins.tar.gz with valid USTAR framing and exact SHA-256', async () => {
    const wifiLog = require(path.join(APP_DIR, 'wifi_log.js'));
    const crypto = require('crypto');
    const { execFileSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-stream-'));
    const put = (rel, content) => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    const bigDaemon = crypto.randomBytes(3 * 1024 * 1024 + 333);
    const bigPlugin = crypto.randomBytes(3 * 1024 * 1024 + 17);
    const tinyCfg = Buffer.from('AVBSH_PARAMS="--target Harman_MGU_B1"\n', 'utf8');
    put('usr/bin/AudioManager', bigDaemon);
    put('opt/audio/plugin/libmgu_mixer.so', bigPlugin);
    put('etc/sysconfig/avbstreamhandler_someip', tinyCfg);
    put('proc/555/comm', 'AlsaRoutingAdap\n');
    put('proc/555/maps', '1000-2000 r-xp 00000000 08:01 1 /opt/audio/plugin/libmgu_mixer.so\n');

    const srv = new wifiLog.WifiLogServer({
        port: 0,
        host: '127.0.0.1',
        pathHelper: (p) => path.join(tmpRoot, String(p).replace(/^\/+/, ''))
    });
    const fetchRaw = (p) => new Promise((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port: srv.actualPort, method: 'GET', path: p }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
        });
        r.on('error', reject);
        r.end();
    });
    try {
        await srv.start();
        const fullRes = await fetchRaw('/system-binaries.tar.gz');
        assert.equal(fullRes.status, 200);
        assert.equal(fullRes.headers['content-type'], 'application/gzip');
        assert.equal(fullRes.headers['content-length'], undefined, 'streaming response must use chunked encoding');
        const fullTgz = path.join(tmpRoot, 'full.tar.gz');
        fs.writeFileSync(fullTgz, fullRes.raw);
        const fullList = execFileSync('tar', ['-tzf', fullTgz], { encoding: 'utf8' }).trim().split('\n');
        assert.ok(fullList.includes('usr/bin/AudioManager'));
        assert.ok(fullList.includes('opt/audio/plugin/libmgu_mixer.so'));
        assert.ok(fullList.includes('etc/sysconfig/avbstreamhandler_someip'));
        assert.ok(fullList.includes('proc/555/maps.txt'));
        assert.ok(fullList.includes('manifest.txt'));
        const extractedDaemon = execFileSync('tar', ['-xOzf', fullTgz, 'usr/bin/AudioManager'], { maxBuffer: 16 * 1024 * 1024 });
        const extractedPlugin = execFileSync('tar', ['-xOzf', fullTgz, 'opt/audio/plugin/libmgu_mixer.so'], { maxBuffer: 16 * 1024 * 1024 });
        assert.deepEqual(extractedDaemon, bigDaemon);
        assert.deepEqual(extractedPlugin, bigPlugin);
        const manifest = execFileSync('tar', ['-xOzf', fullTgz, 'manifest.txt'], { encoding: 'utf8' });
        assert.ok(manifest.includes('sha256=' + crypto.createHash('sha256').update(bigDaemon).digest('hex')));
        assert.ok(manifest.includes('sha256=' + crypto.createHash('sha256').update(bigPlugin).digest('hex')));

        const fastRes = await fetchRaw('/smartx-plugins.tar.gz');
        assert.equal(fastRes.status, 200);
        const fastTgz = path.join(tmpRoot, 'fast.tar.gz');
        fs.writeFileSync(fastTgz, fastRes.raw);
        const fastList = execFileSync('tar', ['-tzf', fastTgz], { encoding: 'utf8' }).trim().split('\n');
        assert.equal(fastList.includes('usr/bin/AudioManager'), false, '/smartx-plugins.tar.gz must exclude large /usr/bin daemons');
        assert.ok(fastList.includes('opt/audio/plugin/libmgu_mixer.so'));
        assert.ok(fastList.includes('etc/sysconfig/avbstreamhandler_someip'));
        assert.ok(fastList.includes('proc/555/maps.txt'));
        assert.deepEqual(execFileSync('tar', ['-xOzf', fastTgz, 'opt/audio/plugin/libmgu_mixer.so'], { maxBuffer: 16 * 1024 * 1024 }), bigPlugin);
    } finally {
        await srv.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('wifi_log.js v0.4.2 streams all 5 /dump-* sysroot endpoints with real symlinks, modes, PAX headers, cycle safety, exclusions, and 429 guard', async () => {
    const { execFileSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-dump-'));
    const extractDir = path.join(tmpRoot, '_extract');
    const put = (rel, content, mode) => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
        if (typeof mode === 'number') fs.chmodSync(full, mode);
    };
    const mklink = (rel, target) => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.symlinkSync(target, full);
    };

    const longSeg = 'libvery_long_segment_name_'.repeat(5) + 'end.so.1';
    const longRel = 'usr/lib/deep/' + longSeg;

    put('proc/mounts', '/dev/root / ext4 ro 0 0\n');
    put('proc/999/secret', 'should-not-walk');
    put('sys/kernel/notes', 'should-not-walk');
    put('dev/shm/avb_MGU_GW_1_SINK_p_ringbuffer', Buffer.alloc(64));
    put('run/smartx/avb_MGU_GW_1.lock', 'lock');

    put('etc/sysconfig/avbstreamhandler_someip', 'AVBSH_PARAMS="--target Harman_MGU_B1"\n', 0o644);
    put('etc/shadow', 'root:!:0:0\n', 0o640);
    put('etc/ssl/private.key', 'SECRETKEY\n', 0o644);
    put('lib/systemd/system/avb.service', '[Unit]\nDescription=AVB\n', 0o644);

    put('opt/audio/plugin/libmgu_mixer.so', 'MIXER_SO', 0o755);
    put('opt/audio/plugin/tuning.dat', 'TUNING_DAT', 0o644);
    put('opt/audio/plugin/preset.bin', 'PRESET_BIN', 0o644);
    put('opt/bmw/maps/huge.mp4', 'FAKE_MP4', 0o644);
    put('opt/bmw/audio.cfg', 'BMW_CFG', 0o644);
    put('usr/share/audiomanager/SmartXMGU.bin', 'SMARTX_BIN', 0o644);

    put('lib/libc-2.25.so', 'LIBC_BIN', 0o755);
    mklink('lib/libc.so.6', 'libc-2.25.so');
    mklink('lib64', 'lib');
    put('lib/modules/4.14/test.ko', 'KO_BIN', 0o644);
    put('usr/lib/bad.mp4', 'VIDEO', 0o644);
    put(longRel, 'LONG_SO', 0o755);
    mklink('usr/lib/loop', '/usr/lib');
    put('usr/lib/smartx/keep.mp4', 'PROTECTED_FILE', 0o644);

    put('usr/bin/AlsaRoutingAdapters', '#!/bin/sh\necho ok\n', 0o755);
    mklink('usr/bin/AlsaRoutingLink', 'AlsaRoutingAdapters');
    mklink('bin', 'usr/bin');

    const srv = new wifiLog.WifiLogServer({
        port: 0,
        host: '127.0.0.1',
        pathHelper: (p) => path.join(tmpRoot, String(p).replace(/^\/+/, ''))
    });
    const fetchRaw = (p) => new Promise((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port: srv.actualPort, method: 'GET', path: p }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
        });
        r.on('error', reject);
        r.end();
    });
    const extractTgz = (name, buf) => {
        const tgz = path.join(tmpRoot, name + '.tar.gz');
        const dst = path.join(extractDir, name);
        fs.writeFileSync(tgz, buf);
        fs.mkdirSync(dst, { recursive: true });
        execFileSync('tar', ['-xzf', tgz, '-C', dst], { encoding: 'utf8' });
        return { tgz, dst };
    };

    try {
        await srv.start();

        // Landing page contains all 5 dump buttons
        const home = await fetchRaw('/');
        assert.equal(home.status, 200);
        const homeHtml = home.raw.toString('utf8');
        for (const route of ['/dump-fs-index.txt', '/dump-etc-systemd.tar.gz', '/dump-opt-audio.tar.gz', '/dump-sysroot-libs.tar.gz', '/dump-usr-bin.tar.gz']) {
            assert.ok(homeHtml.includes('href="' + route + '"'), `missing button for ${route}`);
        }

        // Concurrency guard returns 429 while a dump is active
        srv._activeDump = '/dump-sysroot-libs.tar.gz';
        const busyRes = await fetchRaw('/dump-etc-systemd.tar.gz');
        assert.equal(busyRes.status, 429);
        assert.ok(busyRes.raw.toString('utf8').includes('/dump-sysroot-libs.tar.gz'));
        srv._activeDump = '';

        // 1. /dump-fs-index.txt
        const idxRes = await fetchRaw('/dump-fs-index.txt');
        assert.equal(idxRes.status, 200);
        assert.equal(idxRes.headers['content-type'], 'text/plain; charset=utf-8');
        const idxTxt = idxRes.raw.toString('utf8');
        assert.ok(idxTxt.includes('/dev/root / ext4 ro'));
        assert.ok(idxTxt.includes('avb_MGU_GW_1_SINK_p_ringbuffer'));
        assert.ok(idxTxt.includes('avb_MGU_GW_1.lock'));
        assert.ok(idxTxt.includes('/lib/libc.so.6 -> libc-2.25.so'));
        assert.ok(idxTxt.includes('/proc [excluded]'));
        assert.ok(idxTxt.includes('/sys [excluded]'));
        assert.equal(idxTxt.includes('should-not-walk'), false);
        assert.equal(idxTxt.includes('/proc/999'), false);
        assert.equal(srv._activeDump, '');

        // 2. /dump-sysroot-libs.tar.gz
        const libsRes = await fetchRaw('/dump-sysroot-libs.tar.gz');
        assert.equal(libsRes.status, 200);
        const libs = extractTgz('libs', libsRes.raw);
        assert.equal(fs.lstatSync(path.join(libs.dst, 'lib/libc.so.6')).isSymbolicLink(), true);
        assert.equal(fs.readlinkSync(path.join(libs.dst, 'lib/libc.so.6')), 'libc-2.25.so');
        assert.equal(fs.lstatSync(path.join(libs.dst, 'lib64')).isSymbolicLink(), true);
        assert.equal(fs.readlinkSync(path.join(libs.dst, 'lib64')), 'lib');
        assert.equal(fs.statSync(path.join(libs.dst, 'lib/libc-2.25.so')).mode & 0o777, 0o755);
        assert.equal(fs.readFileSync(path.join(libs.dst, longRel), 'utf8'), 'LONG_SO');
        assert.equal(fs.lstatSync(path.join(libs.dst, 'usr/lib/loop')).isSymbolicLink(), true);
        assert.equal(fs.readlinkSync(path.join(libs.dst, 'usr/lib/loop')), '/usr/lib');
        assert.equal(fs.existsSync(path.join(libs.dst, 'lib/modules/4.14/test.ko')), false);
        assert.equal(fs.existsSync(path.join(libs.dst, 'usr/lib/bad.mp4')), false);
        assert.equal(fs.existsSync(path.join(libs.dst, 'usr/lib/smartx/keep.mp4')), true);
        assert.equal(srv._activeDump, '');

        // 3. /dump-opt-audio.tar.gz
        const optRes = await fetchRaw('/dump-opt-audio.tar.gz');
        assert.equal(optRes.status, 200);
        const opt = extractTgz('opt', optRes.raw);
        assert.equal(fs.existsSync(path.join(opt.dst, 'opt/audio/plugin/libmgu_mixer.so')), true);
        assert.equal(fs.existsSync(path.join(opt.dst, 'opt/audio/plugin/tuning.dat')), true);
        assert.equal(fs.existsSync(path.join(opt.dst, 'opt/audio/plugin/preset.bin')), true);
        assert.equal(fs.existsSync(path.join(opt.dst, 'opt/bmw/audio.cfg')), true);
        assert.equal(fs.existsSync(path.join(opt.dst, 'usr/share/audiomanager/SmartXMGU.bin')), true);
        assert.equal(fs.existsSync(path.join(opt.dst, 'opt/bmw/maps/huge.mp4')), false);
        assert.equal(srv._activeDump, '');

        // 4. /dump-etc-systemd.tar.gz
        const etcRes = await fetchRaw('/dump-etc-systemd.tar.gz');
        assert.equal(etcRes.status, 200);
        const etc = extractTgz('etc', etcRes.raw);
        assert.equal(fs.existsSync(path.join(etc.dst, 'etc/sysconfig/avbstreamhandler_someip')), true);
        assert.equal(fs.existsSync(path.join(etc.dst, 'lib/systemd/system/avb.service')), true);
        assert.equal(fs.existsSync(path.join(etc.dst, 'etc/shadow')), false);
        assert.equal(fs.existsSync(path.join(etc.dst, 'etc/ssl/private.key')), false);
        assert.equal(srv._activeDump, '');

        // 5. /dump-usr-bin.tar.gz
        const binRes = await fetchRaw('/dump-usr-bin.tar.gz');
        assert.equal(binRes.status, 200);
        const bin = extractTgz('bin', binRes.raw);
        assert.equal(fs.statSync(path.join(bin.dst, 'usr/bin/AlsaRoutingAdapters')).mode & 0o777, 0o755);
        assert.equal(fs.lstatSync(path.join(bin.dst, 'usr/bin/AlsaRoutingLink')).isSymbolicLink(), true);
        assert.equal(fs.readlinkSync(path.join(bin.dst, 'usr/bin/AlsaRoutingLink')), 'AlsaRoutingAdapters');
        assert.equal(fs.lstatSync(path.join(bin.dst, 'bin')).isSymbolicLink(), true);
        assert.equal(fs.readlinkSync(path.join(bin.dst, 'bin')), 'usr/bin');
        assert.equal(srv._activeDump, '');
    } finally {
        await srv.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('asd20d-smartx-boot.js prepare/confirm, SHM pre-init, isolated plugins dir, safe-mode, 2-strike boot guard, crash disarm, and CLI helpers', () => {
    const boot = require(path.join(ROOT, 'native', 'asd20d-engine', 'prebuilt', 'asd20d-smartx-boot.js'));
    const patcher = require(path.join(ROOT, 'native', 'asd20d-engine', 'prebuilt', 'mgu-lowlat-patch.js'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-boot-'));

    const encV = (v) => {
        const out = [];
        let n = v;
        while (n >= 128) { out.push((n % 128) | 0x80); n = Math.floor(n / 128); }
        out.push(n);
        return Buffer.from(out);
    };
    const fld = (fn, wt, payload) => {
        if (wt === 0) return Buffer.concat([encV(fn * 8), encV(payload)]);
        const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
        return Buffer.concat([encV(fn * 8 + 2), encV(raw.length), raw]);
    };

    try {
        const pluginSrc = path.join(tmp, 'libasd20d_smartx_plugin.so');
        const oemPlugin = path.join(tmp, 'libAlsaRoutingAdaptersMixerPlugin.so');
        const smartxLib = path.join(tmp, 'libias-audio-smartx.so.4');
        const oemSmartxBin = path.join(tmp, 'SmartXMGU.bin');
        const oemAvbssBin = path.join(tmp, 'AVBSourceSinkMGU.bin');
        const stateFile = path.join(tmp, 'var', 'smartx-state.json');
        const runDir = path.join(tmp, 'run', 'asd20d-smartx');
        const safeModeFile = path.join(tmp, 'safe-mode');
        const safeModeLifted = path.join(tmp, 'safe-mode-lifted');
        const shmPath = path.join(tmp, 'dev', 'shm', 'asd20d_smartx_shm');
        const bootIdFile = path.join(tmp, 'boot_id');
        const passwdFile = path.join(tmp, 'passwd');
        const groupFile = path.join(tmp, 'group');
        const procDir = path.join(tmp, 'proc');

        // Build synthetic ELF64 x86_64 header (>= 64 bytes)
        const fakeElf = Buffer.alloc(128);
        fakeElf[0] = 0x7f; fakeElf[1] = 0x45; fakeElf[2] = 0x4c; fakeElf[3] = 0x46;
        fakeElf[4] = 2; // ELFCLASS64
        fakeElf.writeUInt16LE(0x3e, 18); // EM_X86_64
        fs.writeFileSync(pluginSrc, fakeElf);
        fs.writeFileSync(oemPlugin, fakeElf);
        fs.writeFileSync(smartxLib, fakeElf);

        const smartxBuf = fld(2, 2, Buffer.concat([
            fld(1, 0, 393),
            fld(2, 2, 'MGU_GW_1_SINK'),
            fld(4, 2, Buffer.concat([
                fld(3, 2, 'plug:avb:MGU_GW_1_SINK_CF_48_STEREO'),
                fld(5, 0, 1024),
                fld(6, 0, 3),
                fld(9, 0, 64),
                fld(10, 2, 'BRZ_2'),
                fld(11, 2, 'BRZ_2')
            ]))
        ]));
        const avbBuf = fld(4, 2, Buffer.concat([
            fld(1, 0, 646),
            fld(2, 2, 'AVB_MGU_GW_1_SOURCE'),
            fld(4, 2, Buffer.concat([
                fld(2, 2, 'MGU_GW_1_SINK_CF_48_STEREO'),
                fld(4, 0, 1024),
                fld(5, 0, 3)
            ]))
        ]));
        fs.writeFileSync(oemSmartxBin, smartxBuf);
        fs.writeFileSync(oemAvbssBin, avbBuf);
        fs.writeFileSync(bootIdFile, 'boot-aaa-111\n');
        fs.writeFileSync(passwdFile, 'nobody:x:65534:65534::/:/bin/sh\n');
        fs.writeFileSync(groupFile, 'ent_audio:x:4030:\n');
        fs.mkdirSync(path.join(procDir, '1234'), { recursive: true });
        fs.mkdirSync(path.join(procDir, '2345'), { recursive: true });
        fs.writeFileSync(path.join(procDir, '1234', 'cmdline'), '/usr/bin/AlsaRoutingAdapters\0-p\0' + oemSmartxBin + '\0-s\0');
        fs.writeFileSync(path.join(procDir, '1234', 'environ'), 'PATH=/usr/bin\0AUDIO_PLUGIN_DIR=' + path.join(runDir, 'plugins') + '\0ASD20D_PLUGIN_CONF=' + path.join(runDir, 'plugin.conf') + '\0ASD20D_SMARTX_BIN=' + oemSmartxBin + '\0SECRET_TOKEN=must_not_leak\0');
        fs.writeFileSync(path.join(procDir, '1234', 'maps'), '7f0000-7f1000 r-xp 0 0 0 /run/asd20d-smartx/plugins/libasd20d_smartx_plugin.so\n7f2000-7f3000 r-xp 0 0 0 /opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so\n7f4000-7f5000 r-xp 0 0 0 /lib/libc-2.25.so\n');
        fs.writeFileSync(path.join(procDir, '2345', 'cmdline'), '/usr/bin/AVBSourceSinkController\0-p\0' + oemAvbssBin + '\0-S\0MGU\0');

        let chowned = null;
        const makeOpts = (extra) => Object.assign({
            stateFile, runDir, safeModeFile, safeModeLifted,
            pluginSrc, oemPlugin, smartxLib, oemSmartxBin, oemAvbssBin,
            shmPath, bootIdFile, passwdFile, groupFile, procDir,
            patcherMod: patcher,
            chownFn: (p, u, g) => { chowned = { p, u, g }; },
            systemctlShow: (unit) => ({
                ActiveState: 'active', SubState: 'running', NRestarts: 0,
                MainPID: unit === 'alsaroutingadapters.service' ? 1234 : 2345
            })
        }, extra || {});

        // 1. Happy path prepare() defaults to stock 1024x3 (lowlatProfile: 'off')
        const st1 = boot.prepare(makeOpts());
        assert.equal(st1.version, '0.5.11');
        assert.equal(st1.armed, true);
        assert.equal(st1.reason, 'armed');
        assert.equal(st1.lowlatProfile, 'off');
        assert.equal(st1.lowlatApplied, false);
        assert.equal(st1.smartxChanges, 0);
        assert.equal(st1.avbssChanges, 0);
        assert.equal(st1.paths.smartxBin, oemSmartxBin);
        assert.equal(st1.paths.avbssBin, oemAvbssBin);
        assert.equal(st1.shmInitialized, true);
        assert.equal(st1.unconfirmedBoots, 1);

        // Verify isolated AUDIO_PLUGIN_DIR contains ONLY regular file libasd20d_smartx_plugin.so (mode 0755, NOT symlink)
        const plugEntries = fs.readdirSync(path.join(runDir, 'plugins'));
        assert.deepEqual(plugEntries, ['libasd20d_smartx_plugin.so']);
        const plugCopyPath = path.join(runDir, 'plugins', 'libasd20d_smartx_plugin.so');
        const plugStat = fs.lstatSync(plugCopyPath);
        assert.equal(plugStat.isFile(), true, 'plugin must be a regular DT_REG file (SmartX skips symlinks)');
        assert.equal(plugStat.isSymbolicLink(), false, 'plugin must NOT be a symlink');
        assert.equal(plugStat.mode & 0o777, 0o755);
        assert.deepEqual(fs.readFileSync(plugCopyPath), fakeElf);
        assert.equal(st1.paths.pluginFile, plugCopyPath);

        // Verify plugin.conf & SHM 256-byte header (mode 0664 for read-only OAP diagnostics)
        const plugConf = fs.readFileSync(path.join(runDir, 'plugin.conf'), 'utf8');
        assert.ok(plugConf.includes('orig_plugin=' + oemPlugin));
        assert.ok(plugConf.includes('shm_path=' + shmPath));
        assert.ok(plugConf.includes('target_instances=65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix'));
        assert.ok(st1.pluginConfText && st1.pluginConfText.includes('target_instances=65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix'));
        const shmStat = fs.statSync(shmPath);
        assert.equal(shmStat.mode & 0o777, 0o664);
        const shmBuf = fs.readFileSync(shmPath);
        assert.equal(shmBuf.length, 256);
        assert.equal(shmBuf.readUInt32LE(0), 0x58534441);
        assert.equal(shmBuf.readUInt32LE(4), 1);
        assert.equal(shmBuf.readUInt32LE(8), 256);
        assert.equal(shmBuf.readUInt8(69), 0xff);
        assert.equal(shmBuf.readUInt8(70), 0xff);
        assert.equal(shmBuf.readUInt8(71), 0x7f);
        assert.deepEqual(chowned, { p: shmPath, u: 65534, g: 4030 });

        // Verify alsaroutingadapters.env points to stock oemSmartxBin and no avbsourcesinkcontroller.env exists
        const alsaEnv = fs.readFileSync(path.join(runDir, 'alsaroutingadapters.env'), 'utf8');
        assert.ok(alsaEnv.includes('AUDIO_PLUGIN_DIR=' + path.join(runDir, 'plugins')));
        assert.ok(alsaEnv.includes('ASD20D_SMARTX_BIN=' + oemSmartxBin));
        assert.equal(fs.existsSync(path.join(runDir, 'avbsourcesinkcontroller.env')), false);
        assert.equal(fs.existsSync(path.join(runDir, 'SmartXMGU.bin')), false);
        assert.equal(fs.existsSync(path.join(runDir, 'AVBSourceSinkMGU.bin')), false);

        // 2. Confirm healthy resets unconfirmedBoots to 0 and records enriched diagnostics (no secrets)
        const cf1 = boot.confirm(makeOpts());
        assert.equal(cf1.confirmed, true);
        assert.equal(cf1.pluginLoaded, true);
        assert.equal(cf1.unconfirmedBoots, 0);
        assert.equal(cf1.alsaCmdline, '/usr/bin/AlsaRoutingAdapters -p ' + oemSmartxBin + ' -s');
        assert.equal(cf1.avbssCmdline, '/usr/bin/AVBSourceSinkController -p ' + oemAvbssBin + ' -S MGU');
        assert.equal(cf1.alsaEnv.AUDIO_PLUGIN_DIR, path.join(runDir, 'plugins'));
        assert.equal(cf1.alsaEnv.SECRET_TOKEN, undefined);
        assert.ok(cf1.loadedPlugins.includes('/run/asd20d-smartx/plugins/libasd20d_smartx_plugin.so'));
        assert.ok(cf1.loadedPlugins.includes('/opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so'));
        assert.equal(cf1.loadedPlugins.some((p) => p.includes('libc')), false);
        assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).unconfirmedBoots, 0);

        // 3. Upgrade from v0.5.5 state (lowlatProfile: 'fast', 2 strikes, auto-disabled) resets strikes & migrates lowlatProfile to 'off'
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify({
            version: '0.5.5',
            enabled: false,
            lowlatProfile: 'fast',
            maxMixGain: 0.70,
            unconfirmedBoots: 2,
            lastBootId: 'old-v055-boot',
            confirmedBootId: '',
            disabledReason: 'boot_guard_2_strikes'
        }));
        fs.writeFileSync(bootIdFile, 'boot-v056-upgrade\n');
        const stUpgrade = boot.prepare(makeOpts());
        assert.equal(stUpgrade.armed, true);
        assert.equal(stUpgrade.enabled, true);
        assert.equal(stUpgrade.lowlatProfile, 'off');
        assert.equal(stUpgrade.lowlatApplied, false);
        assert.equal(stUpgrade.unconfirmedBoots, 1);
        assert.equal(stUpgrade.disabledReason, '');

        // 3b. manual_disable is preserved across version upgrades
        fs.writeFileSync(stateFile, JSON.stringify({
            version: '0.5.0',
            enabled: false,
            lowlatProfile: 'fast',
            maxMixGain: 0.70,
            unconfirmedBoots: 0,
            disabledReason: 'manual_disable'
        }));
        const stManual = boot.prepare(makeOpts());
        assert.equal(stManual.armed, false);
        assert.equal(stManual.enabled, false);
        assert.equal(stManual.reason, 'manual_disable');

        // 3c. Explicit enable('fast') on v0.5.9 still applies lowlat tmpfs patching; switching back to 'off' cleans up stale files
        boot.setEnabled('fast', makeOpts());
        fs.writeFileSync(bootIdFile, 'boot-explicit-fast\n');
        const stFast = boot.prepare(makeOpts());
        assert.equal(stFast.armed, true);
        assert.equal(stFast.lowlatProfile, 'fast');
        assert.equal(stFast.lowlatApplied, true);
        assert.ok(stFast.smartxChanges > 0);
        assert.ok(stFast.avbssChanges > 0);
        assert.equal(fs.existsSync(path.join(runDir, 'SmartXMGU.bin')), true);
        assert.equal(fs.existsSync(path.join(runDir, 'AVBSourceSinkMGU.bin')), true);
        assert.equal(fs.existsSync(path.join(runDir, 'avbsourcesinkcontroller.env')), true);
        assert.ok(fs.readFileSync(path.join(runDir, 'avbsourcesinkcontroller.env'), 'utf8')
            .includes('ASD20D_AVBSS_BIN=' + path.join(runDir, 'AVBSourceSinkMGU.bin')));

        boot.setEnabled('off', makeOpts());
        fs.writeFileSync(bootIdFile, 'boot-back-to-off\n');
        const stBackOff = boot.prepare(makeOpts());
        assert.equal(stBackOff.armed, true);
        assert.equal(stBackOff.lowlatProfile, 'off');
        assert.equal(stBackOff.lowlatApplied, false);
        assert.equal(fs.existsSync(path.join(runDir, 'SmartXMGU.bin')), false);
        assert.equal(fs.existsSync(path.join(runDir, 'AVBSourceSinkMGU.bin')), false);
        assert.equal(fs.existsSync(path.join(runDir, 'avbsourcesinkcontroller.env')), false);

        // 4. Safe-mode bypass removes stale env files and stays disarmed
        boot.setEnabled('fast', makeOpts());
        fs.writeFileSync(safeModeFile, '1');
        const stSafe = boot.prepare(makeOpts());
        assert.equal(stSafe.armed, false);
        assert.equal(stSafe.reason, 'mgu_deploy_safe_mode');
        assert.equal(fs.existsSync(path.join(runDir, 'alsaroutingadapters.env')), false);
        assert.equal(fs.existsSync(path.join(runDir, 'avbsourcesinkcontroller.env')), false);
        fs.unlinkSync(safeModeFile);

        // 5. Invalid ELF preflight refuses to arm
        fs.writeFileSync(pluginSrc, Buffer.from('not-an-elf'));
        const stBadElf = boot.prepare(makeOpts());
        assert.equal(stBadElf.armed, false);
        assert.equal(stBadElf.reason, 'preflight_failed:invalid_plugin_elf');
        fs.writeFileSync(pluginSrc, fakeElf);

        // 6. 2-strike boot guard auto-disables on 3rd unconfirmed boot
        boot.setEnabled('fast', makeOpts());
        fs.writeFileSync(bootIdFile, 'boot-strike-1\n');
        assert.equal(boot.prepare(makeOpts()).unconfirmedBoots, 1);
        fs.writeFileSync(bootIdFile, 'boot-strike-2\n');
        assert.equal(boot.prepare(makeOpts()).unconfirmedBoots, 2);
        fs.writeFileSync(bootIdFile, 'boot-strike-3\n');
        const stTripped = boot.prepare(makeOpts());
        assert.equal(stTripped.armed, false);
        assert.equal(stTripped.enabled, false);
        assert.equal(stTripped.reason, 'boot_guard_2_strikes');
        assert.equal(fs.existsSync(path.join(runDir, 'alsaroutingadapters.env')), false);

        // 7. enable() / confirm() crash auto-disarms immediately
        boot.setEnabled('ultra', makeOpts());
        fs.writeFileSync(bootIdFile, 'boot-crash-1\n');
        assert.equal(boot.prepare(makeOpts()).armed, true);
        const cfCrash = boot.confirm(makeOpts({
            systemctlShow: () => ({ ActiveState: 'active', SubState: 'running', NRestarts: 1, MainPID: 1234 })
        }));
        assert.equal(cfCrash.armed, false);
        assert.equal(cfCrash.confirmed, false);
        assert.equal(cfCrash.disabledReason, 'alsaroutingadapters_crash');
        assert.equal(fs.existsSync(path.join(runDir, 'alsaroutingadapters.env')), false);

        // 8. disable() and disarm() helpers
        boot.setEnabled('off', makeOpts());
        assert.equal(boot.prepare(makeOpts()).lowlatApplied, false);
        assert.equal(boot.disarm(makeOpts()).disarmed, true);
        assert.equal(fs.existsSync(path.join(runDir, 'alsaroutingadapters.env')), false);
        assert.equal(boot.setDisabled('user_off', makeOpts()).enabled, false);

        // 9. mgu-deploy >= 0.7.0 activate() and deactivate() hooks
        const actRes = boot.activate(makeOpts());
        assert.equal(typeof actRes.reboot, 'string');
        assert.ok(actRes.reboot.length > 0);
        assert.equal(typeof actRes.status, 'string');
        assert.ok(actRes.status.length > 0);

        boot.setEnabled('off', makeOpts());
        boot.prepare(makeOpts());
        const shmActive = fs.readFileSync(shmPath);
        shmActive.writeUInt8(1, 56); // ask.on = 1
        fs.writeFileSync(shmPath, shmActive);
        const deactMapped = boot.deactivate(makeOpts());
        assert.equal(typeof deactMapped.reboot, 'string');
        assert.ok(deactMapped.reboot.length > 0);
        assert.equal(fs.readFileSync(shmPath).readUInt8(56), 0, 'deactivate must zero ask.on');
        assert.equal(fs.existsSync(path.join(runDir, 'alsaroutingadapters.env')), false, 'deactivate must disarm env files');

        const deactStock = boot.deactivate(makeOpts({
            runDir: path.join(tmp, 'empty-run'),
            shmPath: path.join(tmp, 'missing-shm'),
            systemctlShow: () => ({ ActiveState: 'active', SubState: 'running', NRestarts: 0, MainPID: 99999 })
        }));
        assert.equal(deactStock.reboot, undefined);
        assert.equal(typeof deactStock.status, 'string');
        assert.ok(deactStock.status.length > 0);

        // 10. Regression (asd20d-diag_15.txt): pre-reboot confirm() must NOT stamp 0.5.9 onto old 0.5.6 state,
        // and BOTH prepare() and activate() migrate lowlatProfile:'fast' -> 'off' when lowlatMigratedToOff is missing.
        fs.writeFileSync(stateFile, JSON.stringify({
            version: '0.5.6',
            enabled: true,
            lowlatProfile: 'fast',
            maxMixGain: 0.70,
            unconfirmedBoots: 0,
            disabledReason: ''
        }));
        fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({
            version: '0.5.6',
            armed: true,
            lowlatProfile: 'fast',
            lowlatApplied: true
        }));
        fs.writeFileSync(bootIdFile, 'boot-pre-reboot-056\n');
        const cfOld = boot.confirm(makeOpts());
        assert.equal(cfOld.confirmed, true);
        const stateAfterPreConfirm = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.equal(stateAfterPreConfirm.version, '0.5.6', 'pre-reboot confirm() must NOT stamp 0.5.9 over old status.json');
        assert.equal(stateAfterPreConfirm.lowlatMigratedToOff, false);

        fs.writeFileSync(bootIdFile, 'boot-post-reboot-057\n');
        const stPostPrep = boot.prepare(makeOpts());
        assert.equal(stPostPrep.armed, true);
        assert.equal(stPostPrep.lowlatProfile, 'off');
        assert.equal(stPostPrep.lowlatApplied, false);
        assert.equal(stPostPrep.paths.smartxBin, oemSmartxBin);
        assert.equal(stPostPrep.paths.avbssBin, oemAvbssBin);
        assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lowlatMigratedToOff, true);

        // Also verify activate() migrates pre-0.5.9 state immediately before reboot
        fs.writeFileSync(stateFile, JSON.stringify({
            version: '0.5.6',
            enabled: true,
            lowlatProfile: 'fast',
            maxMixGain: 0.70,
            unconfirmedBoots: 0,
            disabledReason: ''
        }));
        const actMig = boot.activate(makeOpts());
        assert.equal(typeof actMig.reboot, 'string');
        assert.ok(actMig.reboot.includes('1024x3'));
        const stateAfterAct = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.equal(stateAfterAct.lowlatProfile, 'off');
        assert.equal(stateAfterAct.lowlatMigratedToOff, true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('readSmartxShmSnapshot() and main.js merge live 256-byte SHM diagnostics into /smartx-status.json and bundle', async () => {
    const boot = require(path.join(ROOT, 'native', 'asd20d-engine', 'systemd', 'asd20d-smartx-boot.js'));
    const mainMod = require(path.join(APP_DIR, 'main.js'));
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-shm-snap-'));
    try {
        const shmFile = path.join(tmpRoot, 'dev', 'shm', 'asd20d_smartx_shm');
        const statusFile = path.join(tmpRoot, 'run', 'asd20d-smartx', 'status.json');
        fs.mkdirSync(path.dirname(shmFile), { recursive: true });
        fs.mkdirSync(path.dirname(statusFile), { recursive: true });

        const buf = Buffer.alloc(256);
        buf.writeUInt32LE(0x58534441, 0); // magic
        buf.writeUInt32LE(1, 4);          // version
        buf.writeUInt32LE(256, 8);        // struct_size
        buf.writeUInt32LE(12, 16);        // ask_seq
        buf.writeUInt32LE(31, 20);        // ask_flags
        buf.writeUInt32LE(1234, 24);      // ask_mono_ns lo
        buf.writeUInt32LE(2, 28);         // ask_mono_ns hi
        buf.writeUInt8(1, 56);            // ask.on
        buf.writeUInt8(5, 59);            // ask.output_mode
        buf.writeUInt8(70, 60);           // ask.volume
        buf.writeUInt8(3, 79);            // ask.ping_ch
        buf.writeUInt32LE(8, 96);         // stat_seq
        buf.writeUInt32LE(5678, 104);     // plugin_mono_ns lo
        buf.writeUInt32LE(3, 108);        // plugin_mono_ns hi
        buf.writeUInt32LE(2536, 112);     // plugin_pid
        buf.writeUInt32LE(48000, 116);    // sample_rate
        buf.writeUInt32LE(256, 120);      // frame_length
        buf.writeUInt32LE(6, 124);        // channels
        buf.writeUInt32LE(42, 128);       // mixed_blocks
        buf.writeUInt32LE(185, 132);      // max_block_us
        buf.writeUInt32LE(4, 136);        // active_zones
        buf.writeUInt8(1, 140);           // wrapped_ok
        buf.writeUInt8(62, 141);          // level_pct
        buf.writeUInt8(58, 142);          // band1_pct
        buf.writeUInt8(4, 143);           // band2_pct
        buf.writeUInt8(11, 144);          // rear_pct
        buf.writeUInt8(2, 145);           // turbo_pct
        buf.writeUInt8(0, 146);           // cut_active
        buf.writeUInt8(2, 147);           // delta_phase
        buf.writeInt8(-15, 148);          // delta_tq_pct
        buf.writeUInt8(0xc3, 149);        // diag_flags: PROC_CALLED|ORIG_DISABLED|ASK_ON|MIXED_ANY
        buf.writeUInt8(2, 150);           // last_orig_rc
        buf.writeUInt8(1, 151);           // num_streams
        buf.writeFloatLE(2450.5, 152);    // eff_rpm
        buf.write('mgu.mixer', 156, 'utf8');
        buf.write('MGU_GW_1_SINK_CF_48_MULTICHANNEL_mix', 188, 'utf8');
        fs.writeFileSync(shmFile, buf);
        fs.writeFileSync(statusFile, JSON.stringify({ version: '0.5.11', armed: true, pluginLoaded: true, confirmed: true }));

        const snap = boot.readSmartxShmSnapshot(shmFile, fs);
        assert.equal(snap.valid, true);
        assert.equal(snap.ask.on, 1);
        assert.equal(snap.ask.outputMode, 5);
        assert.equal(snap.ask.volume, 70);
        assert.equal(snap.ask.pingCh, 3);
        assert.equal(snap.askMonoNs, 1234 + 2 * 4294967296);
        assert.equal(snap.stat.pluginMonoNs, 5678 + 3 * 4294967296);
        assert.equal(snap.stat.mixedBlocks, 42);
        assert.equal(snap.stat.sampleRate, 48000);
        assert.equal(snap.stat.channels, 6);
        assert.equal(snap.stat.deltaTqPct, -15);
        assert.equal(snap.stat.diagFlags, 0xc3);
        assert.deepEqual(snap.stat.diagNames, ['PROC_CALLED', 'ORIG_DISABLED', 'ASK_ON', 'MIXED_ANY']);
        assert.equal(snap.stat.lastOrigRc, 2);
        assert.equal(snap.stat.numStreams, 1);
        assert.equal(snap.stat.effRpm, 2450.5);
        assert.equal(snap.stat.wrappedType, 'mgu.mixer');
        assert.equal(snap.stat.instanceName, 'MGU_GW_1_SINK_CF_48_MULTICHANNEL_mix');

        let capturedGetSmartx = null;
        const fakeWifi = {
            listening: false,
            stop() { return Promise.resolve(); }
        };
        const origWifiMod = require(path.join(APP_DIR, 'wifi_log.js'));
        const origSrv = origWifiMod.WifiLogServer;
        origWifiMod.WifiLogServer = function (opts) {
            capturedGetSmartx = opts.getSmartxStatus;
            return fakeWifi;
        };
        const mainPath = require.resolve(path.join(APP_DIR, 'main.js'));
        try {
            delete require.cache[mainPath];
            const freshMain = require(mainPath);
            const vals = { output_mode: 5 };
            freshMain.createController(
                { settings: { get: (k) => vals[k], set: (k, v) => { vals[k] = v; } }, ui: { image() {} }, signals: {} },
                {
                    engine: { connected: true, lastError: '', start() {}, close() {}, send() {} },
                    route: { ownedId: 0, state: 'idle', busy: false, connect() {}, disconnect() {} },
                    probeOpts: { root: tmpRoot }
                }
            );
            assert.ok(typeof capturedGetSmartx === 'function');
            const merged = JSON.parse(capturedGetSmartx());
            assert.equal(merged.version, '0.5.11');
            assert.equal(merged.shm.valid, true);
            assert.equal(merged.shm.stat.mixedBlocks, 42);
            assert.equal(merged.shm.stat.diagFlags, 0xc3);
            assert.deepEqual(merged.shm.stat.diagNames, ['PROC_CALLED', 'ORIG_DISABLED', 'ASK_ON', 'MIXED_ANY']);
            assert.equal(merged.shm.ask.outputMode, 5);
        } finally {
            origWifiMod.WifiLogServer = origSrv;
            delete require.cache[mainPath];
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('v0.5.9 B47 Warm preset, FLAG2_WAKE_OK gating, resetDefaults, and Debug tab 6 tiles (RESET + ROLLBACK)', () => {
    const mainMod = require(path.join(APP_DIR, 'main.js'));
    const MGU22 = require(path.join(APP_DIR, 'mgu22_theme.js'));

    // 1. client.packAsk preset=4 & wakeOk=true & restoreSys=true
    assert.equal(client.FLAG2_WAKE_OK, 32);
    assert.equal(client.FLAG2_RESTORE_SYS, 64);
    const pkt = client.packAsk({ on: true, preset: 4, outputMode: 5, wakeOk: true });
    assert.equal(pkt.length, 48);
    assert.equal(pkt.readUInt8(26), 4);
    assert.equal(pkt.readUInt8(27), 5);
    assert.ok((pkt.readUInt8(46) & client.FLAG2_WAKE_OK) === client.FLAG2_WAKE_OK);
    const pktRestore = client.packAsk({ on: false, outputMode: 0, restoreSys: true });
    assert.ok((pktRestore.readUInt8(46) & client.FLAG2_RESTORE_SYS) === client.FLAG2_RESTORE_SYS);
    const pktDef = client.packAsk({ on: true });
    assert.equal(pktDef.readUInt8(26), 4, 'default preset must be 4 (B47 Warm)');

    // 2. main.js PRESET_NAMES, resetDefaults, and Mode 5 FLAG2_WAKE_OK gating
    assert.equal(mainMod.PRESET_NAMES[4], 'B47 Warm');
    const vals = { output_mode: 5, preset: 1, straight_pipe: true, volume: 90 };
    const fakeRoute = { ownedId: 0, state: 'idle', busy: false, connect() {}, disconnect() {} };
    const ctrl = mainMod.createController(
        { settings: { get: (k) => vals[k], set: (k, v) => { vals[k] = v; } }, ui: { image() {} }, signals: {} },
        { engine: { connected: true, lastError: '', start() {}, close() {}, send() {} }, route: fakeRoute }
    );
    ctrl.actions.toggleSound();
    const askNoRoute = ctrl.buildAsk(0, 0.05, 0, 0, 0);
    assert.equal((askNoRoute.flags2 & client.FLAG2_WAKE_OK), 0, 'FLAG2_WAKE_OK must be clear when route is not owned');
    fakeRoute.ownedId = 77;
    fakeRoute.state = 'joined';
    const askWithRoute = ctrl.buildAsk(0, 0.05, 0, 0, 0);
    assert.equal((askWithRoute.flags2 & client.FLAG2_WAKE_OK), client.FLAG2_WAKE_OK, 'FLAG2_WAKE_OK must be set when Mode 5 route is owned');

    ctrl.actions.resetDefaults();
    assert.equal(vals.preset, 4);
    assert.equal(vals.straight_pipe, false);
    assert.equal(vals.volume, 55);
    assert.equal(vals.max_torque, 528);

    // 3. Debug tab renders 6 chrome tiles including btn_reset and btn_restore_sys within panel bounds (GPU + SW)
    const noop = () => {};
    let resetClicked = 0;
    let restoreClicked = 0;
    const vm = Object.assign(ctrl.buildViewModel(), { page: 3, engine: { realtime: true, maxBlockUs: 60, underruns: 0, mixedBlocks: 10 } });
    const acts = {
        setPage: noop, toggleSound: noop, cyclePreset: noop, runDemo: noop,
        cycleOutput: noop, toggleVolEdit: noop, exitVolEdit: noop,
        stepVolume: noop, stepHump: noop, stepHigh: noop, stepRearDoor: noop, stepTurbo: noop,
        toggleLogic7: noop, toggleAutoMode: noop, toggleStraightPipe: noop,
        cycleBloom: noop, cycleCut: noop, refreshRoute: noop,
        openAndRunProbe: noop, runChannelPing: noop, toggleWifiLog: noop,
        resetDefaults: () => { resetClicked += 1; },
        requestSystemRestore: () => { restoreClicked += 1; }
    };
    const origTile = MGU22.drawClimateChromeTile;
    const seenTiles = [];
    MGU22.drawClimateChromeTile = function (cv, t, x, y, icon, title, sub, active, color, opts) {
        seenTiles.push({ x, w: Math.round(162 * opts.scale), key: opts.key, title, onClick: opts.onClick });
        return origTile.apply(this, arguments);
    };
    try {
        const rec = new Recorder(1600, 520);
        uiMgu22.render(rec, null, vm, acts);
        assert.equal(seenTiles.length, 6);
        const resetTile = seenTiles.find((ti) => ti.key === 'btn_reset');
        assert.ok(resetTile, 'Debug tab must render btn_reset tile');
        assert.equal(resetTile.title, 'RESET');
        resetTile.onClick();
        assert.equal(resetClicked, 1);

        const restoreTile = seenTiles.find((ti) => ti.key === 'btn_restore_sys');
        assert.ok(restoreTile, 'Debug tab must render btn_restore_sys tile');
        assert.equal(restoreTile.title, 'ROLLBACK');
        restoreTile.onClick();
        assert.equal(restoreClicked, 1);

        const pan = MGU22.LAYOUT.panel;
        const innerLeft = pan.x + pan.padX;
        const innerRight = pan.x + pan.w - pan.padX;
        for (let i = 0; i < seenTiles.length; i++) {
            assert.ok(seenTiles[i].x >= innerLeft && seenTiles[i].x + seenTiles[i].w <= innerRight, `tile ${seenTiles[i].key} out of panel bounds (${seenTiles[i].x}..${seenTiles[i].x + seenTiles[i].w} vs ${innerLeft}..${innerRight})`);
            if (i > 0) assert.ok(seenTiles[i].x > seenTiles[i - 1].x + seenTiles[i - 1].w, `tile ${seenTiles[i].key} overlaps previous`);
        }
        const swCv = new Canvas(1600, 520);
        uiMgu22.render(swCv, null, vm, acts);
        assert.equal(swCv.w, 1600);
    } finally {
        MGU22.drawClimateChromeTile = origTile;
    }
});

test('v0.5.9 restoreIfRequested(), signature guards, SHA-256 backup restore, and 2-tap requestSystemRestore()', async () => {
    const crypto = require('crypto');
    const boot = require(path.join(ROOT, 'native', 'asd20d-engine', 'systemd', 'asd20d-smartx-boot.js'));
    const mainMod = require(path.join(APP_DIR, 'main.js'));
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d_restore_'));
    try {
        const stateFile = path.join(tmpRoot, 'var', 'smartx-state.json');
        const runDir = path.join(tmpRoot, 'run', 'asd20d-smartx');
        const ctrlDir = path.join(tmpRoot, 'run', 'asd20d-ctrl');
        const reqFile = path.join(ctrlDir, 'restore-request');
        const systemdDir = path.join(tmpRoot, 'etc', 'systemd', 'system');
        const legacyConf = path.join(tmpRoot, 'etc', 'asd20d-smartx-plugin.conf');
        const bakDir = path.join(tmpRoot, 'bak');
        const targetBin = path.join(tmpRoot, 'usr', 'share', 'SmartXMGU.bin');
        const badTargetBin = path.join(tmpRoot, 'usr', 'share', 'Bad.bin');
        const shmPath = path.join(tmpRoot, 'shm', 'asd20d_smartx_shm');
        const bootIdFile = path.join(tmpRoot, 'boot_id');

        fs.mkdirSync(path.join(runDir, 'plugins'), { recursive: true });
        fs.mkdirSync(ctrlDir, { recursive: true });
        fs.mkdirSync(path.join(systemdDir, 'alsaroutingadapters.service.d'), { recursive: true });
        fs.mkdirSync(path.join(systemdDir, 'avbsourcesinkcontroller.service.d'), { recursive: true });
        fs.mkdirSync(bakDir, { recursive: true });
        fs.mkdirSync(path.dirname(targetBin), { recursive: true });
        fs.mkdirSync(path.dirname(shmPath), { recursive: true });
        fs.writeFileSync(bootIdFile, 'boot-restore-test\n');

        // Seed runtime overrides, SHM, ASD-signed drop-in, non-ASD drop-in, legacy conf, and backups
        for (const fn of ['alsaroutingadapters.env', 'avbsourcesinkcontroller.env', 'SmartXMGU.bin', 'AVBSourceSinkMGU.bin', 'plugin.conf']) {
            fs.writeFileSync(path.join(runDir, fn), 'x');
        }
        fs.writeFileSync(path.join(runDir, 'plugins', 'libasd20d_smartx_plugin.so'), 'elf');
        const shmBuf = Buffer.alloc(256);
        shmBuf.writeUInt32LE(0x58534441, 0);
        shmBuf.writeUInt32LE(1, 4);
        shmBuf.writeUInt32LE(256, 8);
        shmBuf.writeUInt32LE(10, 16);
        shmBuf.writeUInt8(1, 56);
        fs.writeFileSync(shmPath, shmBuf);

        const asdDropin1 = path.join(systemdDir, 'alsaroutingadapters.service.d', '60-asd20d.conf');
        const otherDropin1 = path.join(systemdDir, 'alsaroutingadapters.service.d', '99-oem.conf');
        const asdDropin2 = path.join(systemdDir, 'avbsourcesinkcontroller.service.d', '60-asd20d.conf');
        fs.writeFileSync(asdDropin1, '# ASD-20D SmartX drop-in\n[Service]\n');
        fs.writeFileSync(otherDropin1, '# OEM drop-in\n[Service]\n');
        fs.writeFileSync(asdDropin2, '# ASD-20D AVB drop-in\n[Service]\n');
        fs.writeFileSync(legacyConf, 'wrap_type=mgu.mixer\nshm_path=/dev/shm/asd20d_smartx_shm\n');

        const origBytes = Buffer.from('OEM_SMARTX_PROTOBUF_ORIG');
        const origSha = crypto.createHash('sha256').update(origBytes).digest('hex');
        fs.writeFileSync(path.join(bakDir, 'SmartXMGU.bin'), origBytes);
        fs.writeFileSync(targetBin, Buffer.from('PATCHED_BYTES'));
        fs.writeFileSync(path.join(bakDir, 'Bad.bin'), Buffer.from('CORRUPTED'));
        fs.writeFileSync(badTargetBin, Buffer.from('KEEP_ME'));
        fs.writeFileSync(path.join(bakDir, 'backup-manifest.json'), JSON.stringify({
            files: [
                { name: 'SmartXMGU.bin', targetPath: targetBin, origSha256: origSha },
                { name: 'Bad.bin', targetPath: badTargetBin, origSha256: 'deadbeef' }
            ]
        }));

        const sysCalls = [];
        const rOpts = {
            stateFile, runDir, shmPath, bootIdFile,
            restoreRequestFile: reqFile, systemdDir, legacyPluginConf: legacyConf,
            backupDirs: [bakDir],
            systemctlRun: (args) => { sysCalls.push(args); return ''; }
        };

        // 1. No-op when request file absent
        assert.deepEqual(boot.restoreIfRequested(rOpts), { requested: false });
        assert.equal(fs.existsSync(asdDropin1), true);
        assert.equal(sysCalls.length, 0);

        // 2. Full restore when trigger present
        fs.writeFileSync(reqFile, 'restore\n');
        const out = boot.restoreIfRequested(rOpts);
        assert.equal(out.requested, true);
        const res = out.result;
        assert.equal(res.restored, true);
        assert.equal(res.enabled, false);
        assert.equal(res.disabledReason, 'user_system_restore');
        assert.equal(res.rebootRecommended, true);
        assert.equal(res.daemonReloaded, true);
        assert.equal(fs.existsSync(reqFile), false);
        assert.equal(fs.existsSync(shmPath), false);
        assert.equal(fs.existsSync(path.join(runDir, 'alsaroutingadapters.env')), false);
        assert.equal(fs.existsSync(path.join(runDir, 'plugins')), false);
        assert.equal(fs.existsSync(asdDropin1), false, 'ASD drop-in must be removed');
        assert.equal(fs.existsSync(otherDropin1), true, 'Non-ASD OEM drop-in must be preserved');
        assert.equal(fs.existsSync(asdDropin2), false, 'ASD AVB drop-in must be removed');
        assert.equal(fs.existsSync(path.dirname(asdDropin2)), false, 'Empty drop-in dir should be removed');
        assert.equal(fs.existsSync(legacyConf), false, 'Legacy ASD plugin conf must be removed');
        assert.deepEqual(fs.readFileSync(targetBin), origBytes, 'Valid SHA-256 backup must be restored byte-exact');
        assert.deepEqual(fs.readFileSync(badTargetBin), Buffer.from('KEEP_ME'), 'Tampered backup must NOT overwrite target');
        assert.equal(res.restoredBackups.length, 1);
        assert.equal(res.restoreErrors.length, 1);
        assert.deepEqual(sysCalls, [['daemon-reload']], 'MUST only run daemon-reload, never restart OEM daemons');

        // 3. Subsequent prepare() preserves user_system_restore even if state version differs
        const stObj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        stObj.version = '0.5.0';
        fs.writeFileSync(stateFile, JSON.stringify(stObj));
        const prepAfter = boot.prepare(Object.assign({}, rOpts, {
            safeModeFile: path.join(tmpRoot, 'no-safe'),
            safeModeLifted: path.join(tmpRoot, 'no-lift')
        }));
        assert.equal(prepAfter.enabled, false);
        assert.equal(prepAfter.reason, 'user_system_restore');
        assert.equal(prepAfter.restored, true);
        assert.equal(prepAfter.rebootRecommended, false);

        // 4. main.js 2-tap requestSystemRestore() confirmation + fallback file + status poll
        const sent = [];
        let disconnected = 0;
        const vals = { output_mode: 5, preset: 1, straight_pipe: true, volume: 85 };
        const fakeCtrlDir = path.join(tmpRoot, 'run', 'asd20d-ctrl');
        fs.mkdirSync(fakeCtrlDir, { recursive: true });
        const ctrl = mainMod.createController(
            { settings: { get: (k) => vals[k], set: (k, v) => { vals[k] = v; } }, ui: { image() {} }, signals: {} },
            {
                engine: { connected: true, lastError: '', start() {}, close() {}, send(a) { sent.push(a); } },
                route: {
                    ownedId: 42, state: 'joined', busy: false,
                    recoverStale() { return Promise.resolve(); },
                    inspect() { return Promise.resolve(); },
                    connect() {},
                    disconnect() { disconnected += 1; return Promise.resolve(); }
                },
                probeOpts: { root: tmpRoot }
            }
        );
        ctrl.actions.toggleSound();
        sent.length = 0;

        // 1st tap: arms confirm, does NOT send restore flag
        ctrl.actions.requestSystemRestore();
        assert.equal(ctrl.buildViewModel().restoreState, 'confirm');
        assert.equal(sent.length, 0);
        assert.equal(disconnected, 0);

        // 2nd tap: stops sound, disconnects route, resets defaults/output_mode, sends FLAG2_RESTORE_SYS
        ctrl.actions.requestSystemRestore();
        assert.equal(ctrl.buildViewModel().restoreState, 'pending');
        assert.equal(ctrl.getState().soundOn, false);
        assert.equal(disconnected, 1);
        assert.equal(vals.output_mode, 0);
        assert.equal(vals.preset, 4);
        assert.equal(vals.straight_pipe, false);
        assert.ok(sent.some((a) => (a.flags2 & client.FLAG2_RESTORE_SYS) === client.FLAG2_RESTORE_SYS));
        assert.equal(fs.existsSync(path.join(fakeCtrlDir, 'restore-request')), true);

        // Start briefly so tickTimer reads status.json (restored: true) -> 'done'
        await ctrl.start();
        await new Promise((resolve) => setTimeout(resolve, 180));
        await ctrl.stop();
        assert.equal(ctrl.buildViewModel().restoreState, 'done');
        assert.ok(/restored/i.test(ctrl.buildViewModel().restoreMsg));
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('v0.5.10 app.json declares read-only RoutingControlObserver peek methods only', () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    const rt = appJson.signals && appJson.signals['org.genivi.am.routinginterface.RoutingControlObserver'];
    assert.ok(rt, 'RoutingControlObserver must be declared in app.json');
    assert.equal(rt._instances, '1');
    assert.ok(rt._optional, 'RoutingControlObserver must be optional');
    assert.deepEqual(rt._methods, [
        'peekDomain',
        'peekSource',
        'peekSink',
        'peekSourceClassID',
        'peekSinkClassID'
    ]);
    for (const m of rt._methods) {
        assert.equal(/^hook|ack|register|deregister|update|confirm/i.test(m), false, `mutating method ${m} forbidden in read-only probe`);
    }
});

test('v0.5.10 OverlayRoute.inspectRouting() and inspectAll() probe RAM IDs read-only and degrade cleanly', async () => {
    const domainIds = { DOMAIN_RAM: 1, DOMAIN_AVB: 3, DOMAIN_MGU: 2, DOMAIN_MGU_ENCODED: 5 };
    const sourceIds = { RAM_GW_1_SOURCE: 142, RAM_GW_2_SOURCE: 143, AVB_RAM_GW_1_SOURCE: 640, CarLifeMedia: 287 };
    const sinkIds = { MainSink: 1, InputA_Main: 129, InputB_Main: 130, RAM_GW_1_SINK: 139 };

    const mockSignals = {
        proxy(iface) {
            if (iface === 'org.genivi.am.commandinterface.CommandControl') {
                return Promise.resolve({ iface });
            }
            if (iface === 'org.genivi.am.routinginterface.RoutingControlObserver') {
                return Promise.resolve({ iface });
            }
            return Promise.reject(new Error('unexpected iface ' + iface));
        },
        call(p, method, args) {
            if (p.iface === 'org.genivi.am.commandinterface.CommandControl') {
                if (method === 'getListMainSinks') {
                    return Promise.resolve({ amError: 0, listMainSinks: [{ sinkID: 1, name: 'MainSink', volume: 30, availability: 'A_AVAILABLE' }] });
                }
                if (method === 'getListMainSources') {
                    return Promise.resolve({ amError: 0, listMainSources: [{ sourceID: 1046, name: 'OAPGenericMedia', availability: 'A_AVAILABLE' }] });
                }
                if (method === 'getListMainConnections') {
                    return Promise.resolve({ amError: 0, listConnections: [] });
                }
            }
            if (p.iface === 'org.genivi.am.routinginterface.RoutingControlObserver') {
                const nm = args && args.name;
                if (method === 'peekDomain') {
                    return domainIds[nm] ? Promise.resolve({ amError: 0, domainID: domainIds[nm] }) : Promise.resolve({ amError: 8, domainID: 0 });
                }
                if (method === 'peekSource') {
                    return sourceIds[nm] ? Promise.resolve({ amError: 0, sourceID: sourceIds[nm] }) : Promise.resolve({ amError: 8, sourceID: 0 });
                }
                if (method === 'peekSink') {
                    return sinkIds[nm] ? Promise.resolve({ amError: 0, sinkID: sinkIds[nm] }) : Promise.resolve({ amError: 8, sinkID: 0 });
                }
            }
            return Promise.reject(new Error('unexpected call ' + method));
        }
    };

    const route = new OverlayRoute({ signals: mockSignals, log: { info() {}, warn() {} } });
    const all = await route.inspectAll();
    assert.equal(all.available, true);
    assert.ok(all.routing && all.routing.available === true);
    assert.equal(all.routing.domains.find((d) => d.name === 'DOMAIN_RAM').id, 1);
    assert.equal(all.routing.ramSourcesFound.find((s) => s.name === 'RAM_GW_1_SOURCE').id, 142);
    assert.equal(all.routing.ramSinksFound.find((s) => s.name === 'InputA_Main').id, 129);
    assert.equal(all.routing.ramSinksFound.find((s) => s.name === 'RAM_GW_1_SINK').id, 139);

    // Graceful degradation when RoutingControlObserver is unavailable
    const cmdOnlySignals = {
        proxy(iface) {
            if (iface === 'org.genivi.am.commandinterface.CommandControl') return Promise.resolve({ iface });
            return Promise.reject(new Error('no SOME/IP config for ' + iface));
        },
        call(p, method) {
            if (method === 'getListMainSinks') return Promise.resolve({ amError: 0, listMainSinks: [{ sinkID: 1, name: 'MainSink', volume: 25, availability: 'A_AVAILABLE' }] });
            if (method === 'getListMainSources') return Promise.resolve({ amError: 0, listMainSources: [] });
            return Promise.resolve({ amError: 0, listConnections: [] });
        }
    };
    const routeDegraded = new OverlayRoute({ signals: cmdOnlySignals, log: { info() {}, warn() {} } });
    const degraded = await routeDegraded.inspectAll();
    assert.equal(degraded.available, true);
    assert.equal(degraded.routing.available, false);
    assert.equal(degraded.routing.ramSourcesFound.length, 0);
    assert.ok(degraded.routing.errors.length === 1);
});

test('v0.5.10 ram_avb_test parses all 9 PCM lifecycle events, per-endpoint volume counters, and AM routing availability', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asd20d-pcm-telemetry-'));
    try {
        const logDir = path.join(tmpRoot, 'run');
        fs.mkdirSync(logDir, { recursive: true });
        const lines = [
            'asd20d-engine: PCM_SOURCE_CREATED mode=3',
            'asd20d-engine: PCM_ENDPOINT_OPENED mode=3 endpoint=RAM_GW_Out_1 dev=avb:RAM_GW_Out_1',
            'asd20d-engine: PCM_FORMAT_NEGOTIATED mode=3 endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE buf_frames=3072 per_frames=1024 soft=0',
            'asd20d-engine: PCM_WRITE_STARTED endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE frames_written=256 bytes_written=3072 write_errors=0 underruns=0',
            'asd20d-engine: PCM_UNDERRUN endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE frames_written=256 bytes_written=3072 write_errors=0 underruns=1 source=writei err=-32',
            'asd20d-engine: PCM_RECOVERED endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE frames_written=256 bytes_written=3072 write_errors=0 underruns=1 source=writei',
            'asd20d-engine: PCM_WRITE_OK endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE frames_written=48000 bytes_written=576000 write_errors=0 underruns=1',
            'asd20d-engine: PCM_WRITE_FAILED endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE frames_written=48000 bytes_written=576000 write_errors=1 underruns=1 source=writei err=-5 reason=EIO',
            'asd20d-engine: PCM_CLOSED endpoint=RAM_GW_Out_1 rate=48000 channels=6 format=S16_LE frames_written=48000 bytes_written=576000 write_errors=1 underruns=1 failed=1'
        ];
        fs.writeFileSync(path.join(logDir, 'asd20d-engine.log'), lines.join('\n') + '\n');

        const ramAvb = require(path.join(APP_DIR, 'ram_avb_test.js'));
        const rep = ramAvb.runRamAvbTest({
            root: tmpRoot,
            am: {
                available: true,
                sinks: [{ sinkID: 1, name: 'MainSink', volume: 30, availability: 'A_AVAILABLE' }],
                sources: [
                    { sourceID: 1046, name: 'OAPGenericMedia', availability: 'A_AVAILABLE' },
                    { sourceID: 287, name: 'CarLifeMedia', availability: 'A_UNAVAILABLE' }
                ],
                connections: [],
                routing: {
                    available: true,
                    iface: 'org.genivi.am.routinginterface.RoutingControlObserver',
                    domains: [{ name: 'DOMAIN_RAM', id: 1, found: true, amError: 0 }],
                    sources: [
                        { name: 'RAM_GW_1_SOURCE', id: 142, found: true, amError: 0 },
                        { name: 'AVB_RAM_GW_1_SOURCE', id: 640, found: true, amError: 0 }
                    ],
                    sinks: [
                        { name: 'InputA_Main', id: 129, found: true, amError: 0 },
                        { name: 'MGU_GW_1_SINK', id: 393, found: true, amError: 0 }
                    ],
                    errors: []
                },
                errors: []
            }
        });

        for (const ev of ramAvb.PCM_LOG_EVENTS) {
            assert.equal(rep.pcmTelemetry.eventCounts[ev], 1, `expected count=1 for ${ev}`);
        }
        assert.equal(rep.pcmTelemetry.outputs.length, 1);
        const out = rep.pcmTelemetry.outputs[0];
        assert.equal(out.endpoint, 'RAM_GW_Out_1');
        assert.equal(out.rate, 48000);
        assert.equal(out.channels, 6);
        assert.equal(out.format, 'S16_LE');
        assert.equal(out.frames_written, 48000);
        assert.equal(out.bytes_written, 576000);
        assert.equal(out.write_errors, 1);
        assert.equal(out.underruns, 1);

        assert.equal(rep.amRoutingAvailability.commandControl.publicAvailableCount, 1);
        assert.equal(rep.amRoutingAvailability.commandControl.publicUnavailableCount, 1);
        assert.equal(rep.amRoutingAvailability.routingControlObserver.ramSources[0].id, 142);
        assert.equal(rep.amRoutingAvailability.routingControlObserver.ramSinks[0].id, 129);
        assert.ok(rep.logText.includes('=== PCM OUTPUT LIFECYCLE & VOLUME METRICS ==='));
        assert.ok(rep.logText.includes('=== AUDIO MANAGER ROUTING AVAILABILITY (SEPARATE FROM AVB, READ-ONLY) ==='));
        assert.ok(rep.logText.includes('[OK] PCM OUTPUT:'));
        assert.ok(rep.logText.includes('[OK] AM ROUTING:'));
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('v0.5.11 ANC anti-phase button: FLAG2_ANC_TEST, toggleAnc mutual exclusion, and btn_anc next to btn_demo', () => {
    assert.equal(client.FLAG2_ANC_TEST, 128);
    const ancBuf = client.packAsk({ on: true, outputMode: 5, ancMode: true });
    assert.equal((ancBuf.readUInt8(46) & client.FLAG2_ANC_TEST), 128);

    const vals = { output_mode: 5, preset: 4, volume: 60 };
    const sent = [];
    const mainMod = require(path.join(APP_DIR, 'main.js'));
    const ctrl = mainMod.createController(
        {
            settings: { get: (k) => vals[k], set: (k, v) => { vals[k] = v; } },
            ui: { image() {} },
            signals: {}
        },
        {
            engine: { connected: true, lastError: '', start() {}, close() {}, send(a) { sent.push(a); } },
            route: { ownedId: 0, state: 'idle', busy: false, connect() {}, disconnect() {} }
        }
    );

    ctrl.actions.runDemo();
    assert.equal(ctrl.buildViewModel().demoActive, true);
    ctrl.actions.toggleAnc();
    assert.equal(ctrl.buildViewModel().ancActive, true);
    assert.equal(ctrl.buildViewModel().demoActive, false);
    assert.equal(ctrl.getState().pingCh, 0);
    const askOn = ctrl.buildAsk(0, 0.05, 0, 0, 0);
    assert.equal(askOn.on, true);
    assert.equal((askOn.flags2 & client.FLAG2_ANC_TEST), client.FLAG2_ANC_TEST);

    // Ping cancels ANC
    ctrl.actions.runChannelPing();
    assert.equal(ctrl.getState().ancActive, false);
    assert.equal(ctrl.getState().pingCh, 1);

    // Toggling ANC cancels ping
    ctrl.actions.toggleAnc();
    assert.equal(ctrl.getState().ancActive, true);
    assert.equal(ctrl.getState().pingCh, 0);

    // Turning sound off clears ANC
    ctrl.actions.toggleSound(); // false -> true
    ctrl.actions.toggleSound(); // true -> false
    assert.equal(ctrl.getState().ancActive, false);

    // Tab 0 layout places btn_anc directly after btn_demo inside panel bounds
    const uiMod = require(path.join(APP_DIR, 'ui_mgu22.js'));
    const MGU22 = require(path.join(APP_DIR, 'mgu22_theme.js'));
    const origTile = MGU22.drawClimateChromeTile;
    const seenTiles = [];
    MGU22.drawClimateChromeTile = function (cv, t, x, y, icon, title, sub, active, color, opts) {
        seenTiles.push({ x, w: Math.round(162 * opts.scale), key: opts.key, title, sub });
        return origTile.apply(this, arguments);
    };
    try {
        const rec = new Recorder(1600, 520);
        uiMod.render(rec, null, Object.assign({}, ctrl.buildViewModel(), { page: 0, ancActive: true }), ctrl.actions);
        assert.equal(seenTiles.length, 5);
        assert.deepEqual(seenTiles.map((ti) => ti.key), ['btn_toggle', 'btn_preset', 'btn_demo', 'btn_anc', 'btn_output']);
        assert.equal(seenTiles[3].title, 'ANC');
        assert.equal(seenTiles[3].sub, 'B47 -180°');
        for (const ti of seenTiles) {
            assert.ok(ti.x >= 256 && ti.x + ti.w <= 1576, `tile ${ti.key} out of panel bounds: ${ti.x}..${ti.x + ti.w}`);
        }
    } finally {
        MGU22.drawClimateChromeTile = origTile;
    }
});

test('strict Node 8 / ES2017 syntax audit for ALL apps/asd20d/*.js, tools/mgu-lowlat-patch.js, and asd20d-smartx-boot.js', () => {
    const targets = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js')).map((f) => path.join(APP_DIR, f));
    targets.push(path.join(ROOT, 'tools', 'mgu-lowlat-patch.js'));
    targets.push(path.join(ROOT, 'native', 'asd20d-engine', 'systemd', 'asd20d-smartx-boot.js'));
    targets.push(path.join(ROOT, 'native', 'asd20d-engine', 'prebuilt', 'asd20d-smartx-boot.js'));
    assert.ok(targets.length >= 11);
    for (const full of targets) {
        const f = path.basename(full);
        const src = fs.readFileSync(full, 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/'(?:\\.|[^'\\])*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
        assert.equal(/\?\./.test(code), false, `${f}: optional chaining ?. forbidden in Node 8`);
        assert.equal(/\?\?/.test(code), false, `${f}: nullish coalescing ?? forbidden in Node 8`);
        assert.equal(/\.\.\.[A-Za-z_$]/.test(code), false, `${f}: object/array spread ... forbidden in Node 8`);
        assert.equal(/require\s*\(\s*['"]node:/.test(src), false, `${f}: node: specifier forbidden in Node 8`);
        assert.equal(/\bclass\s+[A-Za-z_$][^{]*\{[^}]*[A-Za-z_$]\s*=\s*/.test(code), false, `${f}: class field forbidden in Node 8`);
    }
});
