'use strict';
// SPDX-License-Identifier: MIT
// Binary Unix-socket client for native asd20d-engine v0.4.0 (Node 8 / ES2017 compatible).
const net = require('net');

const DEFAULT_SOCKET = '/run/asd20d/engine.sock';
const ASK_MAGIC = 0x31445341; // "ASD1" LE
const SAY_MAGIC = 0x32445341; // "ASD2" LE
const ASK_SIZE = 48;
const SAY_SIZE = 32;

const STATE_NAMES = [
    'closed',
    'opening',
    'running',
    'no_input',
    'stalled',
    'carplay_wait'
];

const DELTA_PHASE_NAMES = [
    'IDLE',
    'SPOOL',
    'ON-TARGET',
    'SHIFT CUT',
    'LIFT-OFF'
];

const FRESH_RPM = 1;
const FRESH_TORQUE = 2;
const FRESH_BOTH = 3;

const FLAG2_PEDAL_FRESH = 1;
const FLAG2_BOOST_FRESH = 2;
const FLAG2_LOGIC7 = 4;
const FLAG2_AUTO_MODE = 8;
const FLAG2_STRAIGHT_PIPE = 16;
const FLAG2_WAKE_OK = 32;
const FLAG2_RESTORE_SYS = 64;
const FLAG2_ANC_TEST = 128;

const PEDAL_UNAVAIL = 255;
const BOOST_UNAVAIL = 255;
const GEAR_UNKNOWN = 127;

function clampNum(v, lo, hi, fallback) {
    var n = Number(v);
    if (!isFinite(n)) return fallback;
    if (n < lo) return lo;
    if (n > hi) return hi;
    return n;
}

function packAsk(a) {
    var buf = Buffer.alloc(ASK_SIZE);
    var fresh = typeof a.fresh === 'number' ? (a.fresh & 3) : (a.fresh ? FRESH_BOTH : 0);
    var outMode = Math.round(clampNum(a.outputMode, 0, 5, 0));
    var pingCh = Math.round(clampNum(a.pingCh, 0, 8, 0));

    var pedalByte = PEDAL_UNAVAIL;
    if (typeof a.pedalPct === 'number' && isFinite(a.pedalPct) && a.pedalPct >= 0) {
        pedalByte = Math.round(clampNum(a.pedalPct, 0, 100, 0));
    }
    var boostByte = BOOST_UNAVAIL;
    if (typeof a.boostBar === 'number' && isFinite(a.boostBar) && a.boostBar >= 0) {
        boostByte = Math.round(clampNum(a.boostBar / 0.02, 0, 250, 0));
    }
    var gearByte = GEAR_UNKNOWN;
    if (typeof a.gear === 'number' && isFinite(a.gear) && a.gear >= -1 && a.gear <= 10) {
        gearByte = Math.round(a.gear);
    }
    var flags2 = 0;
    if (typeof a.flags2 === 'number') {
        flags2 = a.flags2 & 0xFF;
    } else {
        if (a.pedalFresh) flags2 |= FLAG2_PEDAL_FRESH;
        if (a.boostFresh) flags2 |= FLAG2_BOOST_FRESH;
        if (a.logic7 !== false) flags2 |= FLAG2_LOGIC7;
        if (a.autoDriveMode !== false) flags2 |= FLAG2_AUTO_MODE;
        if (a.straightPipe) flags2 |= FLAG2_STRAIGHT_PIPE;
        if (a.wakeOk) flags2 |= FLAG2_WAKE_OK;
        if (a.restoreSys) flags2 |= FLAG2_RESTORE_SYS;
        if (a.ancMode) flags2 |= FLAG2_ANC_TEST;
    }

    buf.writeUInt32LE(ASK_MAGIC, 0);
    buf.writeFloatLE(clampNum(a.rpm, 0, 9000, 0), 4);
    buf.writeFloatLE(clampNum(a.torqueNm, -200, 1200, 0), 8);
    buf.writeFloatLE(clampNum(a.maxTorqueNm, 100, 1200, 400), 12);
    buf.writeFloatLE(clampNum(a.speedKmh, 0, 350, 0), 16);
    buf.writeFloatLE(clampNum(a.dtS, 0.001, 2.0, 0.0625), 20);
    buf.writeUInt8(a.on ? 1 : 0, 24);
    buf.writeUInt8(fresh, 25);
    buf.writeUInt8(Math.round(clampNum(a.preset, 0, 4, 4)), 26);
    buf.writeUInt8(outMode, 27);
    buf.writeUInt8(Math.round(clampNum(a.volume, 0, 100, 55)), 28);
    buf.writeUInt8(Math.round(clampNum(a.humpPct, 0, 150, 100)), 29);
    buf.writeUInt8(Math.round(clampNum(a.highPct, 0, 150, 100)), 30);
    buf.writeUInt8(Math.round(clampNum(a.highAttackMs, 100, 600, 300) / 10), 31);
    buf.writeUInt8(Math.round(clampNum(a.highReleaseMs, 20, 250, 50) / 10), 32);
    buf.writeFloatLE(clampNum(a.dtTorqueS, 0, 2.0, 0), 33);
    buf.writeUInt8(pedalByte, 37);
    buf.writeUInt8(boostByte, 38);
    buf.writeInt8(gearByte, 39);
    buf.writeUInt8(Math.round(clampNum(a.driveMode, 0, 3, 0)), 40);
    buf.writeUInt8(Math.round(clampNum(a.engineRun, 0, 3, 0)), 41);
    buf.writeUInt8(Math.round(clampNum(a.spatialRearPct, 0, 150, 100)), 42);
    buf.writeUInt8(Math.round(clampNum(a.rearDoorPct, 0, 100, 60)), 43);
    buf.writeUInt8(Math.round(clampNum(a.turboRightPct, 0, 150, 85)), 44);
    buf.writeUInt8(Math.round(clampNum(a.dtPedalMs, 0, 250, 0)), 45);
    buf.writeUInt8(flags2, 46);
    buf.writeUInt8(pingCh, 47);
    return buf;
}

function parseSay(buf) {
    if (!buf || buf.length < SAY_SIZE) return null;
    if (buf.readUInt32LE(0) !== SAY_MAGIC) return null;
    var st = buf.readUInt8(4);
    return {
        stateCode: st,
        state: STATE_NAMES[st] || 'unknown',
        activeMode: buf.readUInt8(5),
        realtime: buf.readUInt8(6) === 1,
        levelPct: buf.readUInt8(7),
        band1Pct: buf.readUInt8(8),
        band2Pct: buf.readUInt8(9),
        presetCount: buf.readUInt8(10),
        turboPct: buf.readUInt8(11),
        underruns: buf.readUInt32LE(12),
        effRpm: buf.readFloatLE(16),
        maxBlockUs: buf.readUInt32LE(20),
        mixedBlocks: buf.readUInt32LE(24),
        cutActive: buf.readUInt8(28) === 1,
        rearPct: buf.readUInt8(29),
        deltaPhase: buf.readUInt8(30),
        deltaPhaseName: DELTA_PHASE_NAMES[buf.readUInt8(30)] || 'IDLE',
        deltaTqPct: buf.readInt8(31)
    };
}

function EngineClient(opts) {
    var o = opts || {};
    this.sockPath = o.sockPath || DEFAULT_SOCKET;
    this.onStatus = o.onStatus || function () {};
    this.onError = o.onError || function () {};
    this.connectFn = o.connect || function (p) { return net.connect(p); };
    this.retryMs = o.retryMs || 2000;
    this.sock = null;
    this.connected = false;
    this.closed = false;
    this.rx = Buffer.alloc(0);
    this.retryTimer = null;
    this.lastStatus = null;
    this.lastError = '';
}

EngineClient.prototype.start = function () {
    this.closed = false;
    this._connect();
};

EngineClient.prototype._scheduleRetry = function () {
    var self = this;
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(function () {
        self.retryTimer = null;
        if (!self.closed) self._connect();
    }, this.retryMs);
};

EngineClient.prototype._connect = function () {
    var self = this;
    if (this.sock || this.closed) return;
    var sock = this.connectFn(this.sockPath);
    this.sock = sock;
    this.rx = Buffer.alloc(0);

    sock.on('connect', function () {
        self.connected = true;
        self.lastError = '';
    });
    sock.on('data', function (chunk) {
        self.rx = self.rx.length ? Buffer.concat([self.rx, chunk]) : chunk;
        while (self.rx.length >= SAY_SIZE) {
            var frame = self.rx.slice(0, SAY_SIZE);
            self.rx = self.rx.slice(SAY_SIZE);
            var say = parseSay(frame);
            if (say) {
                self.lastStatus = say;
                self.onStatus(say);
            }
        }
    });
    sock.on('error', function (err) {
        self.lastError = err && err.message ? err.message : String(err);
        self.onError(self.lastError);
    });
    sock.on('close', function () {
        self.connected = false;
        self.sock = null;
        self.lastStatus = null;
        self._scheduleRetry();
    });
};

EngineClient.prototype.send = function (ask) {
    if (!this.sock || !this.connected) return false;
    try {
        this.sock.write(packAsk(ask));
        return true;
    } catch (e) {
        this.lastError = e && e.message ? e.message : String(e);
        return false;
    }
};

EngineClient.prototype.close = function () {
    this.closed = true;
    if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
    }
    if (this.sock) {
        try { this.sock.destroy(); } catch (e) {}
        this.sock = null;
    }
    this.connected = false;
};

module.exports = {
    EngineClient: EngineClient,
    packAsk: packAsk,
    parseSay: parseSay,
    ASK_MAGIC: ASK_MAGIC,
    SAY_MAGIC: SAY_MAGIC,
    ASK_SIZE: ASK_SIZE,
    SAY_SIZE: SAY_SIZE,
    STATE_NAMES: STATE_NAMES,
    DELTA_PHASE_NAMES: DELTA_PHASE_NAMES,
    FRESH_RPM: FRESH_RPM,
    FRESH_TORQUE: FRESH_TORQUE,
    FRESH_BOTH: FRESH_BOTH,
    FLAG2_PEDAL_FRESH: FLAG2_PEDAL_FRESH,
    FLAG2_BOOST_FRESH: FLAG2_BOOST_FRESH,
    FLAG2_LOGIC7: FLAG2_LOGIC7,
    FLAG2_AUTO_MODE: FLAG2_AUTO_MODE,
    FLAG2_STRAIGHT_PIPE: FLAG2_STRAIGHT_PIPE,
    FLAG2_WAKE_OK: FLAG2_WAKE_OK,
    FLAG2_RESTORE_SYS: FLAG2_RESTORE_SYS,
    FLAG2_ANC_TEST: FLAG2_ANC_TEST,
    PEDAL_UNAVAIL: PEDAL_UNAVAIL,
    BOOST_UNAVAIL: BOOST_UNAVAIL,
    GEAR_UNKNOWN: GEAR_UNKNOWN
};
