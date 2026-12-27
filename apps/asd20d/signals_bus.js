'use strict';
// SPDX-License-Identifier: MIT
// Clean-room BMW MGU (iDrive 7) SOME/IP telemetry decoders, PedalGuard jump
// filter, and per-signal update rate tracker.
// Strict Node 8 / ES2017 compatible.

var ENGINE_STOPPED_RPM = 400;
var G0 = 9.80665;

var DRIVE_MODE_COMFORT = 0;
var DRIVE_MODE_ECO = 1;
var DRIVE_MODE_SPORT = 2;
var DRIVE_MODE_SPORT_PLUS = 3;

var GEAR_MAP = {
    G1: 1, G2: 2, G3: 3, G4: 4, G5: 5, G6: 6, G7: 7, G8: 8, G9: 9, G10: 10,
    R: -1, N_OR_P: 0
};

var ENGINE_RUN_MAP = {
    MOTOR_AUS: 1,
    MOTOR_STARTET: 2,
    MOTOR_LAEUFT: 3
};

function isFiniteNum(v) {
    return typeof v === 'number' && isFinite(v);
}

function rawNum(x) {
    if (typeof x === 'number' && isFinite(x)) return x;
    if (typeof x === 'string' && /^\d+$/.test(x)) return Number(x);
    return NaN;
}

function fieldOf(v, key) {
    if (v === null || v === undefined) return undefined;
    if (typeof v === 'object') return v[key];
    return v;
}

/** CDS.statusEngineSpeed2 -> RPM (raw * 0.25, 65535 invalid, < 400 -> 0 for MHEV Segeln). */
function decodeRpm(v) {
    if (v === null || v === undefined) return null;
    var r = typeof v === 'object' ? rawNum(v.actualValueRPMEngineCrankshaft) : rawNum(v);
    if (isNaN(r) && typeof v === 'object' && v.rpm !== undefined) {
        r = rawNum(v.rpm);
        if (!isNaN(r) && r >= 0 && r <= 9000) return r < ENGINE_STOPPED_RPM ? 0 : r;
    }
    if (isNaN(r) || r === 65535 || r < 0) return null;
    var rpm = r * 0.25;
    if (rpm > 9000) return null;
    return rpm < ENGINE_STOPPED_RPM ? 0 : rpm;
}

/** FES.statusActualValueTorque2 -> Nm (raw * 0.5 - 1023.5, >= 4095 invalid). */
function decodeTorque(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'object') {
        if (v.actualValueTorqueCrankshaft !== undefined) {
            var r = rawNum(v.actualValueTorqueCrankshaft);
            if (isNaN(r) || r >= 4095 || r < 0) return null;
            var nm = r * 0.5 - 1023.5;
            return (nm >= -250 && nm <= 1500) ? nm : null;
        }
        if (v.actualValueTorque !== undefined) {
            var t1 = rawNum(v.actualValueTorque);
            return (!isNaN(t1) && t1 >= -250 && t1 <= 1500) ? t1 : null;
        }
        if (v.torque !== undefined) {
            var t2 = rawNum(v.torque);
            return (!isNaN(t2) && t2 >= -250 && t2 <= 1500) ? t2 : null;
        }
        return null;
    }
    var rv = rawNum(v);
    if (isNaN(rv) || rv >= 4095 || rv < 0) return null;
    return rv * 0.5 - 1023.5;
}

/** Vehicle2.statusCarSpeed2 -> km/h (raw * 0.015625, 65535 invalid). */
function decodeSpeed(v) {
    if (v === null || v === undefined) return null;
    var r = typeof v === 'object' ? rawNum(v.speedVehicleCentreOfGravity) : rawNum(v);
    if (isNaN(r) && typeof v === 'object') {
        var alt = rawNum(v.actualValueCarSpeed !== undefined ? v.actualValueCarSpeed : v.speed);
        return (!isNaN(alt) && alt >= 0 && alt <= 400) ? alt : null;
    }
    if (isNaN(r) || r >= 65535 || r < 0) return null;
    var kmh = r * 0.015625;
    return kmh <= 400 ? kmh : null;
}

/** CDS2.statusLongitudinalAccelerationMassCenter -> m/s^2 (raw * 0.002 - 65, 65535 invalid). */
function decodeAccelLong(v) {
    if (v === null || v === undefined) return null;
    var r = typeof v === 'object' ? rawNum(v.longitudinalAccelerationCentreOfGravity) : rawNum(v);
    if (isNaN(r) && typeof v === 'object' && v.accelerationLongitudinal !== undefined) {
        var alt = rawNum(v.accelerationLongitudinal);
        return (!isNaN(alt) && alt >= -25 && alt <= 25) ? alt : null;
    }
    if (isNaN(r) || r >= 65535 || r < 0) return null;
    var mps2 = r * 0.002 - 65.0;
    return (mps2 >= -25 && mps2 <= 25) ? mps2 : null;
}

/** AcceleratorPedal.AngleAcceleratorPedal -> % (raw * 0.025, 0..102 valid). */
function decodePedalRaw(v) {
    if (v === null || v === undefined) return null;
    var r = typeof v === 'object' ? rawNum(v.actualValueAngleAcceleratorPedal) : rawNum(v);
    if (isNaN(r) || r < 0 || r >= 4095) return null;
    var pct = r * 0.025;
    if (pct < -2 || pct > 102) return null;
    return Math.max(0, Math.min(100, pct));
}

/** FES.statusSwitchDriveDynamicSport2 -> boost in bar (raw * 0.01 or PSI converted, 255 invalid). */
function decodeBoost(v, pressUnit) {
    if (v === null || v === undefined) return null;
    var r = typeof v === 'object' ? rawNum(v.displayBoostPressure) : rawNum(v);
    if (isNaN(r) || r === 255 || r < 0) return null;
    var bar = (pressUnit === 'PSI' || pressUnit === 3) ? (r * 0.1 / 14.5038) : (r * 0.01);
    return (bar >= -1 && bar <= 5) ? bar : null;
}

/** Vehicle.statusNewCurrentUnitsStatusExt -> 'BAR' | 'KPA' | 'PSI' | null. */
function decodePressUnit(v) {
    if (!v || typeof v !== 'object') return null;
    var u = v.unitOfMeasurementAirPressure;
    if (u === 3 || u === 'PSI') return 'PSI';
    if (u === 2 || u === 'KPA') return 'KPA';
    if (u === 1 || u === 'BAR') return 'BAR';
    return null;
}

/** FES.statusFESVehicleDynamicSwitchHMI -> 0=COMFORT, 1=ECO, 2=SPORT, 3=SPORT+. */
function decodeDriveMode(v) {
    var raw = fieldOf(v, 'actualValueModeDrivingExperience');
    if (raw === undefined || raw === null || raw === '' || raw === 'SIGNAL_UNBEFUELLT') return null;
    var s = String(raw).toUpperCase();
    if (s.indexOf('ECO') >= 0) return DRIVE_MODE_ECO;
    if (s.indexOf('SPORT_PLUS') >= 0 || s.indexOf('SPORT+') >= 0 || s.indexOf('DYNAMIC') >= 0) return DRIVE_MODE_SPORT_PLUS;
    if (s.indexOf('SPORT') >= 0) return DRIVE_MODE_SPORT;
    if (s.indexOf('COMFORT') >= 0 || s.indexOf('ADAPTIVE') >= 0 || s.indexOf('NORMAL') >= 0) return DRIVE_MODE_COMFORT;
    return DRIVE_MODE_COMFORT;
}

/** VehicleInformation.statusGearboxDrive -> -1 (R), 0 (N/P), 1..10 (G1..G10), or null. */
function decodeGear(v) {
    if (v === null || v === undefined) return null;
    var g = typeof v === 'object' ? v.statusActualGearDrive : v;
    if (typeof g === 'number') {
        if (g >= 3 && g <= 12) return g - 2;
        if (g === 1) return -1;
        if (g === 2) return 0;
        return null;
    }
    if (g !== undefined && g !== null && GEAR_MAP[String(g)] !== undefined) {
        return GEAR_MAP[String(g)];
    }
    return null;
}

/** VehicleInformation.DataPowerTrain2 -> selector stage 'P'|'R'|'N'|'D' or null. */
function decodeSelection(v) {
    if (!v || typeof v !== 'object') return null;
    var sel = v.statusGearSelectionDrive;
    if (sel === undefined || sel === null) return null;
    var s = String(sel).toUpperCase();
    if (s === 'R' || s === 'REVERSE' || sel === 2) return -1;
    if (s === 'P' || s === 'N' || s === 'PARK' || s === 'NEUTRAL' || s === 'N_OR_P' || sel === 1 || sel === 3) return 0;
    return null;
}

/** CDS.statusEngineStatus -> 1=off, 2=starting, 3=running, or null. */
function decodeEngineRun(v) {
    if (v === null || v === undefined) return null;
    var x = typeof v === 'object' ? v.statusEngineRunDrive : v;
    if (x === undefined || x === null || x === 3) return null;
    if (typeof x === 'number') {
        if (x === 0) return 1;
        if (x === 1) return 2;
        if (x === 2) return 3;
        return null;
    }
    var mapped = ENGINE_RUN_MAP[String(x).toUpperCase()];
    return mapped !== undefined ? mapped : null;
}

/** CDS2.statusInjectionVolume -> raw counter number or null. */
function decodeInjectionRaw(v) {
    if (v === null || v === undefined) return null;
    var r = typeof v === 'object' ? rawNum(v.injectionVolumeFuelEngine) : rawNum(v);
    return (!isNaN(r) && r >= 0) ? r : null;
}

/** Clean-room jump guard for AcceleratorPedal.AngleAcceleratorPedal.
 * Rejects cars where this field jumps erratically (e.g. 71 -> 8 -> 84 -> 3).
 * States: 'new' | 'trusted' | 'jumped'.
 */
function PedalGuard(opts) {
    var o = opts || {};
    this.swingPct = o.swingPct || 30;
    this.maxSwings = o.maxSwings || 6;
    this.windowMs = o.windowMs || 6000;
    this.needSamples = o.needSamples || 8;
    this.needCalmMs = o.needCalmMs || 1500;
    this.recoverMs = o.recoverMs || 30000;
    this.state = 'new';
    this.swings = [];
    this.extreme = null;
    this.dir = 0;
    this.calmMs = 0;
    this.calmCount = 0;
    this.lastAt = 0;
}

PedalGuard.prototype.feed = function (pct, nowMs) {
    if (!isFiniteNum(pct)) return null;
    var t = isFiniteNum(nowMs) ? nowMs : Date.now();
    var dt = this.lastAt > 0 ? Math.max(0, Math.min(500, t - this.lastAt)) : 0;
    this.lastAt = t;

    if (this.extreme === null) {
        this.extreme = pct;
    } else if ((this.dir >= 0 && pct > this.extreme) || (this.dir <= 0 && pct < this.extreme)) {
        if (this.dir === 0) {
            if (Math.abs(pct - this.extreme) >= this.swingPct) {
                this.dir = pct > this.extreme ? 1 : -1;
            }
        }
        this.extreme = pct;
    } else if (Math.abs(pct - this.extreme) >= this.swingPct) {
        this.dir = -this.dir;
        this.extreme = pct;
        this.swings.push(t);
    }

    while (this.swings.length && (t - this.swings[0]) > this.windowMs) {
        this.swings.shift();
    }

    if (this.swings.length >= this.maxSwings) {
        this.calmMs = 0;
        this.calmCount = 0;
        this.state = 'jumped';
        return null;
    }
    if (this.swings.length >= this.maxSwings / 2) {
        this.calmMs = 0;
        this.calmCount = 0;
    } else if (pct >= 2) {
        this.calmMs += dt;
        this.calmCount++;
    }

    var reqMs = this.state === 'jumped' ? this.recoverMs : this.needCalmMs;
    if (this.state !== 'trusted' && this.calmCount >= this.needSamples && this.calmMs >= reqMs) {
        this.state = 'trusted';
    }
    return this.state === 'trusted' ? pct : null;
};

/** Lightweight per-signal sample count & Hz tracker for the Signals UI tab. */
function RateTracker() {
    this.stats = Object.create(null);
}

RateTracker.prototype.hit = function (name, nowMs) {
    var t = isFiniteNum(nowMs) ? nowMs : Date.now();
    var s = this.stats[name];
    if (!s) {
        s = this.stats[name] = { count: 0, lastAt: 0, hz: 0 };
    }
    if (s.lastAt > 0) {
        var dt = (t - s.lastAt) / 1000;
        if (dt > 0.002 && dt < 5.0) {
            var inst = 1.0 / dt;
            s.hz = s.hz > 0 ? (s.hz * 0.7 + inst * 0.3) : inst;
        }
    }
    s.lastAt = t;
    s.count++;
};

RateTracker.prototype.info = function (name, nowMs) {
    var s = this.stats[name];
    if (!s) return { count: 0, ageMs: Infinity, hz: 0 };
    var t = isFiniteNum(nowMs) ? nowMs : Date.now();
    return { count: s.count, ageMs: Math.max(0, t - s.lastAt), hz: s.hz };
};

function driveModeName(code) {
    if (code === DRIVE_MODE_ECO) return 'ECO';
    if (code === DRIVE_MODE_SPORT) return 'SPORT';
    if (code === DRIVE_MODE_SPORT_PLUS) return 'SPORT+';
    return 'COMFORT';
}

module.exports = {
    DRIVE_MODE_COMFORT: DRIVE_MODE_COMFORT,
    DRIVE_MODE_ECO: DRIVE_MODE_ECO,
    DRIVE_MODE_SPORT: DRIVE_MODE_SPORT,
    DRIVE_MODE_SPORT_PLUS: DRIVE_MODE_SPORT_PLUS,
    G0: G0,
    decodeRpm: decodeRpm,
    decodeTorque: decodeTorque,
    decodeSpeed: decodeSpeed,
    decodeAccelLong: decodeAccelLong,
    decodePedalRaw: decodePedalRaw,
    decodeBoost: decodeBoost,
    decodePressUnit: decodePressUnit,
    decodeDriveMode: decodeDriveMode,
    decodeGear: decodeGear,
    decodeSelection: decodeSelection,
    decodeEngineRun: decodeEngineRun,
    decodeInjectionRaw: decodeInjectionRaw,
    driveModeName: driveModeName,
    PedalGuard: PedalGuard,
    RateTracker: RateTracker
};
