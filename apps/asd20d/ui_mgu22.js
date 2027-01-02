'use strict';
// SPDX-License-Identifier: MIT
// MGU22 (iDrive 8) 60 fps GPU + software fallback UI for ASD-20D v0.5.11.
// Built directly on the OEM visual system from santtiaga/25-IHKA
// (mgu22_theme.js, mgu22_assets.js, scale_geometry.js).
// Strict Node 8 / ES2017 compatible.
var MGU22 = require('./mgu22_theme');
var { temperatureTickPolygons } = require('./scale_geometry');

var TABS = [
    { id: 'sound',   icon: 'fan_filled',     shortLabel: 'Sound',   label: 'Sound Control' },
    { id: 'stage',   icon: 'air_dist',       shortLabel: 'Stage',   label: 'G31 SA688 Stage' },
    { id: 'signals', icon: 'vehicle_status', shortLabel: 'Signals', label: 'Predictive Signals' },
    { id: 'debug',   icon: 'wrench',         shortLabel: 'Debug',   label: 'Diagnostics' },
    { id: 'probe',   icon: 'list_devices',   shortLabel: 'Probe',   label: 'Audio Bus Probe' }
];

var PROBE_ROWS_PER_PAGE = 7;

var OUTPUT_SHORT = ['OVERLAY 24K', 'CARPLAY MIX', 'SMARTX 5.1', 'AVB GW5 5.1', 'NAVI 24K', 'SMARTX PLG'];
var MODE_LABELS = ['COMFORT', 'ECO PRO', 'SPORT', 'SPORT+'];

var VOLUME_STEPS = 25;
var VOL_RECT = {
    boxX: 284,
    boxY: 238,
    boxW: 1264,
    boxH: 76,
    left: 312,
    right: 1520,
    y: 268
};

function rgba(hex, a) {
    var s = String(hex || '#ffffff').replace('#', '');
    var r = parseInt(s.slice(0, 2), 16) || 0;
    var g = parseInt(s.slice(2, 4), 16) || 0;
    var b = parseInt(s.slice(4, 6), 16) || 0;
    var al = Math.max(0, Math.min(255, Math.round(a * 255)));
    return [r, g, b, al];
}

function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

function gearText(g) {
    if (g === -1) return 'R';
    if (g === 0) return 'N/P';
    if (typeof g === 'number' && g >= 1 && g <= 10) return 'G' + g;
    return '--';
}

function drawLevelBar(cv, t, x, y, w, h, label, pct, color) {
    var p = clamp(Number(pct) || 0, 0, 100);
    var fillW = Math.round((w - 2) * (p / 100));
    cv.text(String(label).toUpperCase(), x, y - 6, 11, t.dim, { font: 'bold', spacing: 0.6 });
    cv.text(Math.round(p) + '%', x + w, y - 6, 11, p > 2 ? t.text : t.off, { align: 'right', font: 'bold' });
    cv.roundRect(x, y, w, h, 3, rgba(MGU22.SEMANTIC.sliderGrid, 0.85));
    cv.strokeRoundRect(x, y, w, h, 3, 1, rgba(MGU22.SEMANTIC.drawerE1, 0.45));
    if (fillW > 2) {
        cv.roundRect(x + 1, y + 1, fillW, h - 2, 2, color);
    }
}

function renderSoundTab(cv, t, vm, actions) {
    var p = MGU22.LAYOUT.panel;
    var innerX = p.x + p.padX;
    var eng = vm.engine;
    var active = vm.soundOn || vm.demoActive || vm.ancActive;

    // Row 1: Status pills (Engine state + Drive Mode + Shift-Cut indicator)
    var stLabel = vm.muteReason ? ('MUTED: ' + vm.muteReason)
        : vm.demoActive ? 'DEMO 8s'
        : vm.ancActive ? 'ANC B47 -180°'
        : (eng ? (eng.state.toUpperCase() + ' · ' + OUTPUT_SHORT[vm.outputMode]) : (vm.engineConnected ? 'LINKED' : 'ENGINE OFFLINE'));
    var stKind = vm.muteReason ? 'warning'
        : ((vm.demoActive || vm.ancActive) ? 'accent'
        : (eng && eng.state === 'running' ? 'live' : (vm.engineConnected ? 'accent' : 'error')));

    MGU22.drawStatusPill(cv, t, innerX, 114, 388, stLabel, stKind, vm.muteReason ? 'warning' : 'fan_filled');
    MGU22.drawStatusPill(cv, t, innerX + 404, 114, 210, MODE_LABELS[vm.driveMode] || 'COMFORT',
        vm.driveMode >= 2 ? 'error' : (vm.driveMode === 1 ? 'live' : 'accent'), 'auto');
    var deltaPct = eng && typeof eng.deltaTqPct === 'number' ? eng.deltaTqPct : 0;
    var deltaSign = (deltaPct >= 0 ? '+' : '') + deltaPct + '%';
    var dp = eng ? eng.deltaPhase : 0;
    if (eng && (dp === 3 || eng.cutActive && dp !== 4)) {
        MGU22.drawStatusPill(cv, t, innerX + 630, 114, 190, 'SHIFT CUT', 'warning', 'warning');
    } else if (eng && dp === 1) {
        MGU22.drawStatusPill(cv, t, innerX + 630, 114, 190, 'SPOOL ' + deltaSign, 'warning', 'auto');
    } else if (eng && dp === 4) {
        MGU22.drawStatusPill(cv, t, innerX + 630, 114, 190, 'LIFT ' + deltaSign, 'accent', 'arrow_down');
    } else if (eng && dp === 2) {
        MGU22.drawStatusPill(cv, t, innerX + 630, 114, 190, 'ON-TARGET', 'live', 'sync');
    } else {
        MGU22.drawStatusPill(cv, t, innerX + 630, 114, 190, vm.logic7 ? 'LOGIC 7' : 'STEREO', 'accent', 'sync');
    }
    MGU22.drawStatusPill(cv, t, innerX + 836, 114, 428,
        vm.ancActive ? 'ANC: B47 IDLE ANTI-PHASE' : ('PRESET: ' + vm.presetName.toUpperCase() + (vm.straightPipe ? ' · DPF OFF' : '')),
        vm.ancActive ? 'accent' : (active ? (vm.straightPipe ? 'warning' : 'live') : 'info'), vm.ancActive ? 'sync' : 'air_dist');

    // Row 2: 4 MGU22 glass metric cards
    var cardW = 304;
    var cardGap = 16;
    var cardY = 156;
    var cardH = 74;
    var rpmVal = Math.round(eng && eng.effRpm > 0 ? eng.effRpm : vm.rpm);
    var tqVal = vm.torqueLive ? Math.round(vm.torqueNm) : Math.round(vm.estTorqueNm);
    var boostVal = vm.boostBar >= 0 ? vm.boostBar.toFixed(2) : '--';
    var pedVal = vm.pedalPct >= 0 ? (Math.round(vm.pedalPct) + '% · ' + gearText(vm.gear)) : ('-- · ' + gearText(vm.gear));

    MGU22.drawDrawerCard(cv, t, innerX + 0 * (cardW + cardGap), cardY, cardW, cardH, { alpha: 0.65 });
    MGU22.drawSectionLabel(cv, t, innerX + 14, cardY + 20, 'RPM');
    cv.text(String(rpmVal), innerX + 14, cardY + 56, 30, t.text, { font: 'bold' });
    cv.text(vm.engineRun === 1 ? 'SEGELN' : (vm.maxTorqueNm >= 480 ? 'B47 ST1' : 'B47TÜ1'), innerX + cardW - 14, cardY + 56, 12,
        vm.engineRun === 1 ? t.warn : t.dim, { align: 'right', font: 'bold' });

    var c2x = innerX + 1 * (cardW + cardGap);
    MGU22.drawDrawerCard(cv, t, c2x, cardY, cardW, cardH, { alpha: 0.65 });
    MGU22.drawSectionLabel(cv, t, c2x + 14, cardY + 20, vm.torqueLive ? 'TORQUE (FES)' : 'TORQUE (ACCEL)');
    cv.text(String(tqVal), c2x + 14, cardY + 56, 30, t.text, { font: 'bold' });
    cv.text('Nm', c2x + cardW - 14, cardY + 56, 12, t.dim, { align: 'right', font: 'bold' });

    var c3x = innerX + 2 * (cardW + cardGap);
    MGU22.drawDrawerCard(cv, t, c3x, cardY, cardW, cardH, { alpha: 0.65 });
    MGU22.drawSectionLabel(cv, t, c3x + 14, cardY + 20, 'BOOST (R2S)');
    cv.text(String(boostVal), c3x + 14, cardY + 56, 30, t.text, { font: 'bold' });
    cv.text('bar', c3x + cardW - 14, cardY + 56, 12, t.dim, { align: 'right', font: 'bold' });

    var c4x = innerX + 3 * (cardW + cardGap);
    MGU22.drawDrawerCard(cv, t, c4x, cardY, cardW, cardH, { alpha: 0.65 });
    MGU22.drawSectionLabel(cv, t, c4x + 14, cardY + 20, 'PEDAL · GEAR');
    cv.text(pedVal, c4x + 14, cardY + 56, 26, vm.pedalState === 'jumped' ? t.warn : t.text, { font: 'bold' });

    // Row 3: 25-segment MGU22 parallelogram master intensity scale (from 25-IHKA scale_geometry.js)
    var rt = VOL_RECT;
    var volFrac = clamp((vm.volume - 10) / 90, 0, 1);
    var selIdx = Math.round(volFrac * (VOLUME_STEPS - 1));
    var markerX = rt.left + (rt.right - rt.left) * volFrac;
    var segH = 14;

    cv.roundRect(rt.boxX, rt.boxY, rt.boxW, rt.boxH, 8, rgba(MGU22.SEMANTIC.sliderGrid, active ? 0.60 : 0.36));
    cv.rampRect(rt.boxX + 16, rt.boxY, rt.boxW - 32, 1.5, 0.75, [
        rgba(MGU22.SEMANTIC.drawerE2, 0),
        rgba(MGU22.SEMANTIC.drawerE2, active ? 0.32 : 0.14),
        rgba(MGU22.SEMANTIC.drawerE2, 0)
    ]);

    if (vm.volEditing) {
        var coneW = 320;
        var coneX = Math.max(rt.boxX + 4, Math.min(rt.boxX + rt.boxW - coneW - 4, Math.round(markerX - coneW / 2)));
        MGU22.drawSprite(cv, 'surfaces', 'card_glow_top', coneX, rt.boxY + 1, coneW, 32, rgba(t.cursorA1, 0.45));
    }

    var marks = temperatureTickPolygons({
        left: rt.left, right: rt.right, top: rt.y,
        count: VOLUME_STEPS, gap: 2, height: segH, skew: segH
    });
    for (var i = 0; i < marks.length; i++) {
        var frac = i / (VOLUME_STEPS - 1);
        var lit = i <= selIdx;
        var col = MGU22.segmentGradientColor(frac, active && lit, active && i === selIdx);
        cv.quad(marks[i], col);
    }
    cv.fillRect(rt.left, rt.y + segH + 1, rt.right - rt.left, 1, rgba('#060a10', 0.72));

    // Analytic anti-aliased OEM vector pointer
    cv.quad([
        [markerX - 12, rt.y - 17],
        [markerX + 12, rt.y - 17],
        [markerX + 1.2, rt.y - 4],
        [markerX - 1.2, rt.y - 4]
    ], active ? t.cursorA0 : rgba(MGU22.SEMANTIC.climateFrame4, 0.74));

    cv.text('MASTER VOLUME', rt.left, rt.boxY + 18, 11, t.dim, { font: 'bold', spacing: 0.7 });
    cv.text(Math.round(vm.volume) + '%', rt.right, rt.boxY + 18, 13, active ? t.text : t.dim, { align: 'right', font: 'bold' });
    cv.text('10%', rt.left, rt.boxY + rt.boxH - 10, 12, rgba(MGU22.SEMANTIC.inactive, 0.72), { font: 'bold' });
    cv.text('100%', rt.right, rt.boxY + rt.boxH - 10, 12, rgba(MGU22.SEMANTIC.inactive, 0.72), { align: 'right', font: 'bold' });

    if (cv && typeof cv.target === 'function') {
        cv.target(rt.boxX, rt.boxY, rt.boxW, rt.boxH, actions.toggleVolEdit, 'vol_scale', 8, {
            first: true,
            focusStyle: 'mgu22_glow',
            focusColors: { a0: t.cursorA0, a1: t.cursorA1, a2: t.cursorA2, edge: t.edgeE2 },
            anchorFrac: volFrac,
            anchorPad: rt.left - rt.boxX,
            onStep: actions.stepVolume,
            onExit: actions.exitVolEdit,
            isEditing: function () { return !!vm.volEditing; }
        });
    }

    // Row 4: Compact 4-stem live level strip
    var bw = 300;
    var bg = 21;
    var by = 338;
    var bodyLbl = vm.ancActive ? 'ANC Tractor 2x-16x' : (vm.straightPipe ? 'Sub Body 32-175 Hz' : 'Sub Body 34-205 Hz');
    var rdLbl = vm.ancActive ? 'ANC Front Stage' : (vm.straightPipe ? 'Rear Doors 95-345 Hz' : 'Rear Doors 105-330 Hz');
    var exhLbl = vm.ancActive ? 'ANC Injector 0.9-2.6k' : (vm.straightPipe ? 'Pipe Exhaust 165-920 Hz' : 'Roof Exhaust 185-840 Hz');
    var tbLbl = vm.ancActive ? 'Phase: -180° Open-Loop' : 'R-Turbo B01+BV45';
    drawLevelBar(cv, t, innerX + 0 * (bw + bg), by, bw, 10, bodyLbl, eng ? eng.band1Pct : 0, t.accent);
    drawLevelBar(cv, t, innerX + 1 * (bw + bg), by, bw, 10, rdLbl, eng ? eng.rearPct : 0, '#6ad97d');
    drawLevelBar(cv, t, innerX + 2 * (bw + bg), by, bw, 10, exhLbl, eng ? eng.band2Pct : 0, t.hot);
    drawLevelBar(cv, t, innerX + 3 * (bw + bg), by, bw, 10, tbLbl, eng ? eng.turboPct : 0, t.warn);

    // Hairline + 5 Native MGU22 Chrome Trapezoid Buttons (224x80 px)
    cv.fillRect(innerX, 366, p.w - p.padX * 2, 1, rgba(MGU22.SEMANTIC.drawerE1, 0.42));
    var tileScale = 1.38;
    var tileW = Math.round(162 * tileScale);
    var tileGap = 24;
    var tileY = 386;
    var startX = p.x + Math.round((p.w - (5 * tileW + 4 * tileGap)) / 2);

    MGU22.drawClimateChromeTile(cv, t, startX + 0 * (tileW + tileGap), tileY,
        'fan_filled', vm.soundOn ? 'SOUND ON' : 'SOUND OFF', '', vm.soundOn, t.ok,
        { scale: tileScale, key: 'btn_toggle', onClick: actions.toggleSound });
    MGU22.drawClimateChromeTile(cv, t, startX + 1 * (tileW + tileGap), tileY,
        'air_dist', 'PRESET', vm.presetName, true, t.accent,
        { scale: tileScale, key: 'btn_preset', onClick: actions.cyclePreset });
    MGU22.drawClimateChromeTile(cv, t, startX + 2 * (tileW + tileGap), tileY,
        'auto', 'DEMO 8S', vm.demoActive ? 'RUNNING' : '', vm.demoActive, t.warn,
        { scale: tileScale, key: 'btn_demo', onClick: actions.runDemo });
    MGU22.drawClimateChromeTile(cv, t, startX + 3 * (tileW + tileGap), tileY,
        'sync', 'ANC', vm.ancActive ? 'B47 -180°' : 'IDLE TEST', vm.ancActive, t.accent,
        { scale: tileScale, key: 'btn_anc', onClick: actions.toggleAnc });
    MGU22.drawClimateChromeTile(cv, t, startX + 4 * (tileW + tileGap), tileY,
        'sync', 'OUTPUT', OUTPUT_SHORT[vm.outputMode], false, t.accent,
        { scale: tileScale, key: 'btn_output', onClick: actions.cycleOutput });
}

function drawSpeakerNode(cv, t, cx, cy, w, h, label, pct, color) {
    var intensity = clamp((Number(pct) || 0) / 100, 0, 1);
    var x = Math.round(cx - w / 2);
    var y = Math.round(cy - h / 2);
    cv.roundRect(x, y, w, h, 5, rgba(color, 0.14 + intensity * 0.42));
    cv.strokeRoundRect(x, y, w, h, 5, intensity > 0.25 ? 2 : 1, rgba(color, 0.48 + intensity * 0.50));
    cv.text(label, cx, cy + 4, 10, t.text, { align: 'center', font: 'bold' });
}

function renderStageTab(cv, t, vm, actions) {
    var p = MGU22.LAYOUT.panel;
    var innerX = p.x + p.padX;
    var eng = vm.engine;
    var b1 = eng ? eng.band1Pct : 0;
    var rd = eng ? eng.rearPct : 0;
    var b2 = eng ? eng.band2Pct : 0;
    var tb = eng ? eng.turboPct : 0;

    // Left card: Top-down G31 Touring SA688 Harman Kardon cabin acoustic map
    var mapX = innerX;
    var mapY = 116;
    var mapW = 540;
    var mapH = 242;
    MGU22.drawDrawerCard(cv, t, mapX, mapY, mapW, mapH, { alpha: 0.72, glow: false });
    MGU22.drawSectionLabel(cv, t, mapX + 16, mapY + 22,
        vm.straightPipe ? 'G31 SA688 · DPF OFF + STRAIGHT PIPE (TOP VIEW)' : 'G31 TOURING SA688 · LOGIC 7 MAP (TOP VIEW)');

    // Cabin silhouette (front = left, rear roof/D-pillar = right)
    var cx0 = mapX + 54;
    var cy0 = mapY + 46;
    var cw = 432;
    var ch = 162;
    cv.roundRect(cx0, cy0, cw, ch, 26, rgba(MGU22.SEMANTIC.sliderGrid, 0.78));
    cv.strokeRoundRect(cx0, cy0, cw, ch, 26, 2, rgba(MGU22.SEMANTIC.drawerE2, 0.36));
    cv.text('FRONT', cx0 + 18, cy0 + ch / 2 + 4, 10, t.off, { font: 'bold', spacing: 0.8 });
    cv.text('REAR', cx0 + cw - 18, cy0 + ch / 2 + 4, 10, t.off, { align: 'right', font: 'bold', spacing: 0.8 });

    // Front Center (quieter turbo bleed) & Front Right tweeter (main VTG turbo/intake)
    drawSpeakerNode(cv, t, cx0 + 74, cy0 + ch / 2, 74, 24, 'CTR -12dB', Math.round(tb * 0.45), t.warn);
    drawSpeakerNode(cv, t, cx0 + 82, cy0 + ch - 24, 92, 26, 'FR TURBO', tb, t.warn);
    drawSpeakerNode(cv, t, cx0 + 82, cy0 + 24, 68, 22, 'FL', Math.round(b1 * 0.25), t.dim);

    // Underseat woofers (Stem 1 in-phase body)
    drawSpeakerNode(cv, t, cx0 + 190, cy0 + 44, 86, 28, 'SUB L', b1, t.accent);
    drawSpeakerNode(cv, t, cx0 + 190, cy0 + ch - 44, 86, 28, 'SUB R', b1, t.accent);

    // Rear doors (Stem 2 mid-low, quieter -5 dB, 5 ms delay)
    drawSpeakerNode(cv, t, cx0 + 296, cy0 + 26, 86, 26, 'RL DOOR', rd, '#6ad97d');
    drawSpeakerNode(cv, t, cx0 + 296, cy0 + ch - 26, 86, 26, 'RR DOOR', rd, '#6ad97d');

    // Rear roof / D-pillar surround (Stem 3 exhaust highs, Logic 7 L-R, 8 ms delay)
    drawSpeakerNode(cv, t, cx0 + 382, cy0 + 48, 80, 30, vm.straightPipe ? 'PIPE L' : 'ROOF L', b2, t.hot);
    drawSpeakerNode(cv, t, cx0 + 382, cy0 + ch - 48, 80, 30, vm.straightPipe ? 'PIPE R' : 'ROOF R', b2, t.hot);

    cv.text('Note: mono overlay (24k) sums pre-matrix safely; 48k stereo uses Logic 7 L-R steering.',
        mapX + 16, mapY + mapH - 12, 11, t.dim);

    // Right column: 4 rotary-editable MGU22 stem level drawers
    var rx = mapX + mapW + 20;
    var rw = p.w - p.padX * 2 - mapW - 20;
    var rh = 52;
    var rg = 11;
    var stems = [
        { key: 'hump_pct',        label: vm.straightPipe ? 'Stem 1 · Body Subs (32-175 Hz)' : 'Stem 1 · Body Subs (34-205 Hz)',           val: vm.humpPct,        max: 150, col: t.accent,  step: actions.stepHump },
        { key: 'high_pct',        label: vm.straightPipe ? 'Stem 3 · Pipe Exhaust (165-920 Hz)' : 'Stem 3 · Roof Exhaust (185-840 Hz)',   val: vm.highPct,        max: 150, col: t.hot,     step: actions.stepHigh },
        { key: 'rear_door_pct',   label: 'Stem 2 · Rear Doors (-5 dB dist)',                                                                val: vm.rearDoorPct,    max: 100, col: '#6ad97d', step: actions.stepRearDoor },
        { key: 'turbo_right_pct', label: 'Stem 4 · R-Tweeter B01+BV45 Air',                                                                 val: vm.turboRightPct,  max: 150, col: t.warn,    step: actions.stepTurbo }
    ];
    for (var s = 0; s < stems.length; s++) {
        var st = stems[s];
        var sy = mapY + s * (rh + rg);
        MGU22.drawDrawerCard(cv, t, rx, sy, rw, rh, { alpha: 0.65 });
        drawLevelBar(cv, t, rx + 18, sy + 28, rw - 36, 12, st.label, Math.round((st.val / st.max) * 100), st.col);
        cv.text(st.val + '%', rx + rw - 18, sy + 22, 13, t.text, { align: 'right', font: 'bold' });
        if (cv && typeof cv.target === 'function') {
            cv.target(rx, sy, rw, rh, (function (fn) { return function () { fn(1); }; })(st.step), 'stem_' + st.key, 8, {
                focusStyle: 'mgu22_tile',
                onStep: st.step
            });
        }
    }

    // Bottom 5 MGU22 Chrome tiles (5 * 214 + 4 * 24 = 1166 px <= 1264 px)
    cv.fillRect(innerX, 370, p.w - p.padX * 2, 1, rgba(MGU22.SEMANTIC.drawerE1, 0.42));
    var tileScale = 1.32;
    var tileW = Math.round(162 * tileScale);
    var tileGap = 24;
    var tileY = 390;
    var startX = p.x + Math.round((p.w - (5 * tileW + 4 * tileGap)) / 2);

    MGU22.drawClimateChromeTile(cv, t, startX + 0 * (tileW + tileGap), tileY,
        'sync', 'LOGIC 7', vm.logic7 ? 'ON (REAR)' : 'STEREO', vm.logic7, t.accent,
        { scale: tileScale, key: 'btn_logic7', onClick: actions.toggleLogic7 });
    MGU22.drawClimateChromeTile(cv, t, startX + 1 * (tileW + tileGap), tileY,
        'air_dist', 'EXHAUST', vm.straightPipe ? 'DPF OFF' : 'STOCK', !!vm.straightPipe, t.hot,
        { scale: tileScale, key: 'btn_straight', onClick: actions.toggleStraightPipe });
    MGU22.drawClimateChromeTile(cv, t, startX + 2 * (tileW + tileGap), tileY,
        'arrow_up', 'BLOOM ATK', vm.highAttackMs + ' ms', false, t.hot,
        { scale: tileScale, key: 'btn_bloom', onClick: actions.cycleBloom });
    MGU22.drawClimateChromeTile(cv, t, startX + 3 * (tileW + tileGap), tileY,
        'arrow_down', 'SHIFT CUT', vm.highReleaseMs + ' ms', false, t.warn,
        { scale: tileScale, key: 'btn_cut', onClick: actions.cycleCut });
    MGU22.drawClimateChromeTile(cv, t, startX + 4 * (tileW + tileGap), tileY,
        'auto', 'AUTO MODE', vm.autoDriveMode ? 'ON' : 'OFF', vm.autoDriveMode, t.ok,
        { scale: tileScale, key: 'btn_automode', onClick: actions.toggleAutoMode });
}

function renderSignalsTab(cv, t, vm) {
    var p = MGU22.LAYOUT.panel;
    var innerX = p.x + p.padX;
    var width = p.w - p.padX * 2;
    var rows = vm.signalRows || [];

    MGU22.drawSectionLabel(cv, t, innerX, 128, 'LIVE BMW SOME/IP SIGNALS & PREDICTIVE PRIORITY');
    var y = 160;
    for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var valCol = r.status === 'live' ? t.textFocused : (r.status === 'warn' ? t.warn : t.off);
        var txt = r.value + '   (' + r.rate + ')   [' + r.source + ']';
        MGU22.drawDataRow(cv, t, innerX, y, width, r.label, txt, valCol, r.status === 'live', r.status === 'off', i);
        y += 30;
    }

    MGU22.drawFooterNotice(cv, t, 'Cut priority: 1) AcceleratorPedal lift -> 2) FES Torque drop -> 3) Upshift -> 4) RPM/Segeln', 'info');
}

function truncText(s, maxChars) {
    var str = String(s === undefined || s === null ? '' : s).replace(/[\r\n\t]+/g, ' ');
    var lim = maxChars > 3 ? maxChars : 4;
    if (str.length <= lim) return str;
    return str.slice(0, lim - 3) + '...';
}

function probeColor(t, status) {
    if (status === 'ok') return t.ok;
    if (status === 'warn') return t.warn;
    if (status === 'accent') return t.accent;
    return t.dim;
}

function drawProbeRow(cv, t, x, y, width, tag, text, status, rowIndex) {
    if (rowIndex % 2 === 0) {
        cv.fillRect(x - 6, y - 15, width + 12, 22, rgba('#ffffff', 0.025));
    }
    var tagCol = probeColor(t, status);
    var tagStr = truncText(tag, 18);
    cv.text(tagStr, x, y, 13, tagCol, { font: 'bold', spacing: 0.5 });

    var maxTxtW = width - 218;
    var detailStr = truncText(text, 96);
    if (cv && typeof cv.textWidth === 'function') {
        while (detailStr.length > 6 && cv.textWidth(detailStr, 14) > maxTxtW) {
            detailStr = detailStr.slice(0, detailStr.length - 4) + '...';
        }
    }
    var valCol = status === 'ok' ? t.textFocused : (status === 'warn' ? t.warn : (status === 'accent' ? t.text : t.dim));
    cv.text(detailStr, x + 210, y, 14, valCol);
    cv.fillRect(x, y + 7, width, 1, rgba(MGU22.SEMANTIC.drawerE1, 0.35));
}

function renderDebugTab(cv, t, vm, actions) {
    var p = MGU22.LAYOUT.panel;
    var innerX = p.x + p.padX;
    var width = p.w - p.padX * 2;
    var eng = vm.engine;

    MGU22.drawSectionLabel(cv, t, innerX, 128, 'ASD-20D v0.5.11 ENGINE & AUDIO MANAGER DIAGNOSTICS');
    var logSummary = vm.engineLogLast
        ? truncText(vm.engineLogLast, 62)
        : ('mix blocks: ' + (eng ? eng.mixedBlocks : 0));
    var items = [
        ['Engine socket', vm.engineConnected ? 'connected' : ('offline ' + (vm.engineError || '')), vm.engineConnected],
        ['Backend & RT', (OUTPUT_SHORT[vm.outputMode] || OUTPUT_SHORT[0]) + ' | SCHED_RR: ' + (eng && eng.realtime ? 'yes' : 'no'), !!(eng && eng.realtime)],
        ['DSP block cost', (eng ? eng.maxBlockUs : 0) + ' us / 5333 us budget | underruns: ' + (eng ? eng.underruns : 0), true],
        ['Engine log', logSummary, !!(vm.engineLogLast && /opened|ready|dropped root|avb diag/i.test(vm.engineLogLast))],
        ['AM route state', vm.routeState + (vm.routeWhy ? ' (' + vm.routeWhy + ')' : ''), vm.routeState === 'joined'],
        ['Active AM sources', vm.activeSources || 'unknown', false],
        ['Mute gate', vm.muteReason || 'clear (ready)', !vm.muteReason]
    ];
    var y = 160;
    for (var i = 0; i < items.length; i++) {
        MGU22.drawDataRow(cv, t, innerX, y, width, items[i][0], items[i][1], null, items[i][2], false, i);
        y += 30;
    }

    var tileScale = 1.22;
    var tileW = Math.round(162 * tileScale);
    var tileGap = 14;
    var tileY = 374;
    var startX = p.x + Math.round((p.w - (6 * tileW + 5 * tileGap)) / 2);
    var maxCh = vm.pingMaxCh || (vm.outputMode === 2 ? 8 : 6);
    var pingActive = vm.pingCh >= 1 && vm.pingCh <= maxCh;
    var pingTitle = pingActive ? ('PING ' + vm.pingCh + '/' + maxCh) : 'CH PING';
    var pingSub = pingActive ? ((vm.pingLabel || ('CH' + vm.pingCh)) + ' · 3s') : ('CH1..' + maxCh + ' · 3s');
    var collectBusy = !!vm.collectBusy;
    var collectTitle = collectBusy ? 'COLLECTING' : (vm.collectAt ? 'COLLECTED' : 'COLLECT LOGS');
    var collectSub = collectBusy ? 'PLEASE WAIT' : (vm.wifiActive ? 'WIFI READY' : 'ONE TAP');
    var restoreState = vm.restoreState || 'idle';
    var restoreTitle = restoreState === 'confirm' ? 'CONFIRM?'
        : (restoreState === 'pending' ? 'RESTORING'
        : (restoreState === 'done' ? 'RESTORED' : 'ROLLBACK'));
    var restoreSub = restoreState === 'confirm' ? 'TAP 5S'
        : (restoreState === 'pending' ? 'WAIT...'
        : (restoreState === 'done' ? 'REBOOT' : 'STOCK'));
    var restoreActive = (restoreState === 'confirm' || restoreState === 'pending' || restoreState === 'done');
    var restoreColor = restoreState === 'done' ? t.ok : (restoreState === 'error' ? (t.err || t.warn) : t.warn);

    MGU22.drawClimateChromeTile(cv, t, startX + 0 * (tileW + tileGap), tileY,
        'sync', 'REFRESH', 'AM', false, t.accent,
        { scale: tileScale, key: 'btn_refresh', onClick: actions.refreshRoute });
    MGU22.drawClimateChromeTile(cv, t, startX + 1 * (tileW + tileGap), tileY,
        'list_devices', 'RAM/AVB', 'TEST', false, t.ok,
        { scale: tileScale, key: 'btn_open_probe', onClick: actions.openAndRunProbe });
    MGU22.drawClimateChromeTile(cv, t, startX + 2 * (tileW + tileGap), tileY,
        'fan_filled', pingTitle, pingSub, pingActive, t.warn,
        { scale: tileScale, key: 'btn_ping', onClick: actions.runChannelPing });
    MGU22.drawClimateChromeTile(cv, t, startX + 3 * (tileW + tileGap), tileY,
        'list_devices', collectTitle, collectSub, collectBusy, collectBusy ? t.warn : (vm.collectAt ? t.ok : t.accent),
        { scale: tileScale, key: 'btn_collect_logs', onClick: actions.collectDiagnosticLogs });
    MGU22.drawClimateChromeTile(cv, t, startX + 4 * (tileW + tileGap), tileY,
        'sync', 'RESET', 'APP', false, t.warn,
        { scale: tileScale, key: 'btn_reset', onClick: actions.resetDefaults });
    MGU22.drawClimateChromeTile(cv, t, startX + 5 * (tileW + tileGap), tileY,
        'sync', restoreTitle, restoreSub, restoreActive, restoreColor,
        { scale: tileScale, key: 'btn_restore_sys', onClick: actions.requestSystemRestore });

    if (vm.restoreMsg) {
        var rLevel = restoreState === 'done' ? 'ok' : (restoreState === 'error' ? 'error' : 'warning');
        MGU22.drawFooterNotice(cv, t, truncText(vm.restoreMsg, 86), rLevel);
    } else if (vm.collectMsg) {
        MGU22.drawFooterNotice(cv, t, truncText(vm.collectMsg + (vm.wifiUrl ? ' | ' + vm.wifiUrl : ''), 86), vm.collectMsg.indexOf('failed') >= 0 ? 'error' : 'info');
    } else if (vm.wifiError) {
        MGU22.drawFooterNotice(cv, t, 'Wi-Fi export error: ' + truncText(vm.wifiError, 72), 'error');
    } else {
        MGU22.drawFooterNotice(cv, t, 'Tap COLLECT LOGS: fresh probe + engine/AVB/RAM logs, then export over BMW Wi-Fi.', 'info');
    }
}

function renderProbeTab(cv, t, vm, actions) {
    var p = MGU22.LAYOUT.panel;
    var innerX = p.x + p.padX;
    var width = p.w - p.padX * 2;
    var pages = Array.isArray(vm.probePages) ? vm.probePages : [];
    var sections = Array.isArray(vm.probeSections) ? vm.probeSections : [];
    var totalPages = pages.length;
    var curIdx = totalPages > 0 ? clamp(vm.probePageIdx || 0, 0, totalPages - 1) : 0;
    var curPage = totalPages > 0 ? pages[curIdx] : null;

    if (vm.probeBusy) {
        MGU22.drawSectionLabel(cv, t, innerX, 128, 'SCANNING RAM/AVB, /PROC, ALSA & AUDIOMANAGER...');
        drawProbeRow(cv, t, innerX, 158, width, 'RUNNING', 'Read-only metadata scan in progress (no PCM opened, audio undisturbed)...', 'accent', 0);
    } else if (!vm.probeHasReport || !curPage) {
        MGU22.drawSectionLabel(cv, t, innerX, 128, 'READ-ONLY AUDIO + RAM/AVB TEST (ZERO AUDIO INTERRUPTION)');
        var infoRows = [
            { tag: 'AVB / SHM', text: 'Lists /dev/shm/avb_* and smartx_* metadata (uid/gid/mode/size, no PCM open)', status: 'accent' },
            { tag: '5.1 CHECK', text: 'Checks for COMBINED_STEREO_MULTICHANNEL (8ch) and AVB MULTICHANNEL streams', status: 'ok' },
            { tag: 'AM GRAPH', text: 'Reads AudioManager MainSinks, MainSources & active routes (read-only)', status: 'accent' },
            { tag: 'RAM/AVB', text: 'Checks gateway config, /dev/shm endpoints, lock owners, AVB processes and ALSA aliases', status: 'ok' },
            { tag: 'ALSA / CFG', text: 'Lists audio daemons, ALSA cards/hw_params & /usr/share/audiomanager configs', status: 'dim' },
            { tag: 'LOG EXPORT', text: 'Saves ram-avb-test.log separately; downloadable from Wi-Fi Log (mode 0600)', status: 'dim' }
        ];
        if (vm.probeError) {
            infoRows.push({ tag: 'ERROR', text: truncText(vm.probeError, 90), status: 'warn' });
        }
        var iy = 158;
        for (var j = 0; j < infoRows.length; j++) {
            drawProbeRow(cv, t, innerX, iy, width, infoRows[j].tag, infoRows[j].text, infoRows[j].status, j);
            iy += 30;
        }
    } else {
        var hdr = 'AUDIO PROBE · ' + curPage.section + (vm.probeAt ? ('  (' + vm.probeAt + ')') : '');
        MGU22.drawSectionLabel(cv, t, innerX, 128, hdr);
        cv.text('PAGE ' + (curPage.pageIndex + 1) + ' / ' + curPage.totalPages,
            innerX + width, 128, 13, t.textFocused, { align: 'right', font: 'bold', spacing: 0.7 });

        var py = 158;
        var rows = curPage.rows || [];
        for (var k = 0; k < rows.length && k < PROBE_ROWS_PER_PAGE; k++) {
            var r = rows[k];
            drawProbeRow(cv, t, innerX, py, width, r.tag, r.text, r.status, k);
            py += 30;
        }
    }

    cv.fillRect(innerX, 366, width, 1, rgba(MGU22.SEMANTIC.drawerE1, 0.42));
    var tileScale = 1.5;
    var tileW = Math.round(162 * tileScale);
    var tileGap = 40;
    var tileY = 386;
    var startX = p.x + Math.round((p.w - (4 * tileW + 3 * tileGap)) / 2);
    var pageSub = totalPages > 0 ? ('PG ' + (curIdx + 1) + '/' + totalPages) : '--';
    var secSub = curPage ? curPage.section : '--';

    MGU22.drawClimateChromeTile(cv, t, startX + 0 * (tileW + tileGap), tileY,
        'sync', 'RUN PROBE', vm.probeBusy ? 'SCANNING' : (vm.probeHasReport ? 'RE-SCAN' : 'START'),
        !!vm.probeBusy, t.ok,
        { scale: tileScale, key: 'btn_probe_run', onClick: actions.runAudioProbe, targetOpts: { first: true } });
    MGU22.drawClimateChromeTile(cv, t, startX + 1 * (tileW + tileGap), tileY,
        'arrow_up', 'PREV PAGE', pageSub, false, t.accent,
        { scale: tileScale, key: 'btn_probe_prev', disabled: totalPages <= 1, onClick: actions.prevProbePage });
    MGU22.drawClimateChromeTile(cv, t, startX + 2 * (tileW + tileGap), tileY,
        'arrow_down', 'NEXT PAGE', pageSub, false, t.accent,
        { scale: tileScale, key: 'btn_probe_next', disabled: totalPages <= 1, onClick: actions.nextProbePage });
    MGU22.drawClimateChromeTile(cv, t, startX + 3 * (tileW + tileGap), tileY,
        'list_devices', 'SECTION', secSub, false, t.warn,
        { scale: tileScale, key: 'btn_probe_sec', disabled: sections.length <= 1, onClick: actions.nextProbeSection });
}

function render(cv, kitTheme, vm, actions) {
    var t = MGU22.resolveTheme(vm.themeKey, kitTheme);
    var tab = TABS[vm.page] || TABS[0];
    var showFooter = (vm.page === 2 || vm.page === 3);

    MGU22.drawMgu22Shell(cv, t, 'ASD 20d · ' + tab.label, tab.icon, { showFooter: showFooter });
    MGU22.drawSelectionRail(cv, t, TABS, vm.page, actions.setPage);

    if (vm.page === 0) renderSoundTab(cv, t, vm, actions);
    else if (vm.page === 1) renderStageTab(cv, t, vm, actions);
    else if (vm.page === 2) renderSignalsTab(cv, t, vm);
    else if (vm.page === 3) renderDebugTab(cv, t, vm, actions);
    else renderProbeTab(cv, t, vm, actions);
}

module.exports = {
    TABS: TABS,
    PROBE_ROWS_PER_PAGE: PROBE_ROWS_PER_PAGE,
    VOL_RECT: VOL_RECT,
    VOLUME_STEPS: VOLUME_STEPS,
    OUTPUT_SHORT: OUTPUT_SHORT,
    MODE_LABELS: MODE_LABELS,
    render: render
};
