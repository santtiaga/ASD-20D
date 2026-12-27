'use strict';
// SPDX-License-Identifier: MIT
// GENIVI AudioManager router supporting:
//   - mode 0 (smartx_overlay): OAPGenericOverlay (1048) -> MediaSink_Front (1024)
//   - mode 2 (smartx_stereo):  CarLifeMedia (287) -> MediaSink_Front (1024),
//       ONLY when MediaSink_Front has no other active entertainment source.
// Also inspects active sources to detect PDC/chime/nav/voice/phone prompts.
// Safety rules:
//   - Never sets or alters system volume.
//   - Only disconnects a connection ID created and confirmed by this app (persisted in route-open.json).
// Strict Node 8 / ES2017 compatible.
const fs = require('fs');
const path = require('path');

const AM_IFACE = 'org.genivi.am.commandinterface.CommandControl';
const OVERLAY_SOURCE_ID = 1048;
const STEREO_SOURCE_ID = 287;
const FRONT_SINK_ID = 1024;
const CALL_TIMEOUT_MS = 3500;
const ERR_OK = 0;

const ALWAYS_PROMPT_RE = /pdc|park|warn|gong|chime|alarm|emerg|ecall/i;
const SPEECH_PROMPT_RE = /nav|guid|speech|voice|sds|tts|dialog|phone|call|ringt|traffic|announc|notif|message|sms|interrupt/i;

function extractList(reply) {
    if (Array.isArray(reply)) return reply;
    if (!reply || typeof reply !== 'object') return [];
    var keys = Object.keys(reply);
    for (var i = 0; i < keys.length; i++) {
        if (Array.isArray(reply[keys[i]])) return reply[keys[i]];
    }
    return [];
}

function errorCodeOf(reply) {
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return ERR_OK;
    var e = reply.amError !== undefined ? reply.amError : reply.error;
    if (e === undefined || e === null) return ERR_OK;
    if (typeof e === 'number') return e;
    if (e === 'E_OK') return ERR_OK;
    if (e === 'E_ALREADY_EXISTS') return 5;
    if (e === 'E_NON_EXISTENT') return 8;
    return 1;
}

function connIdOf(reply) {
    if (!reply || typeof reply !== 'object') return Number(reply) || 0;
    if (reply.mainConnectionID !== undefined && reply.mainConnectionID !== null) return Number(reply.mainConnectionID) || 0;
    if (reply.connectionID !== undefined && reply.connectionID !== null) return Number(reply.connectionID) || 0;
    return 0;
}

function isConnectedState(cs) {
    return cs === 2 || cs === 'CS_CONNECTED';
}

function isPromptSourceName(name) {
    var n = String(name || '');
    if (!n) return false;
    if (ALWAYS_PROMPT_RE.test(n)) return true;
    return SPEECH_PROMPT_RE.test(n) && !/media|entertain/i.test(n);
}

function OverlayRoute(opts) {
    var o = opts || {};
    this.signals = o.signals;
    this.log = o.log || { info: function () {}, warn: function () {} };
    this.notePath = o.dataDir ? path.join(o.dataDir, 'route-open.json') : null;
    this.proxy = null;
    this.ownedId = 0;
    this.ownedSource = 0;
    this.state = 'idle';
    this.why = '';
    this.busy = false;
    this.lastActiveOther = '';
    this.activePrompt = '';
}

OverlayRoute.prototype._loadNote = function () {
    if (!this.notePath) return 0;
    try {
        var data = JSON.parse(fs.readFileSync(this.notePath, 'utf8'));
        return data && data.mainConnectionID ? Number(data.mainConnectionID) || 0 : 0;
    } catch (e) {
        return 0;
    }
};

OverlayRoute.prototype._saveNote = function (id, sourceId) {
    if (!this.notePath) return;
    try {
        if (id > 0) {
            fs.writeFileSync(this.notePath, JSON.stringify({
                mainConnectionID: id,
                source: sourceId || OVERLAY_SOURCE_ID,
                sink: FRONT_SINK_ID
            }));
        } else if (fs.existsSync(this.notePath)) {
            fs.unlinkSync(this.notePath);
        }
    } catch (e) {}
};

OverlayRoute.prototype._ensureProxy = function () {
    var self = this;
    if (this.proxy) return Promise.resolve(this.proxy);
    if (!this.signals || !this.signals.proxy) {
        this.state = 'unavailable';
        this.why = 'SOME/IP signals unavailable';
        return Promise.reject(new Error(this.why));
    }
    return this.signals.proxy(AM_IFACE, '1').then(function (p) {
        self.proxy = p;
        return p;
    });
};

OverlayRoute.prototype.recoverStale = function () {
    var self = this;
    var staleId = this._loadNote();
    if (!staleId) return Promise.resolve();
    return this._ensureProxy().then(function (p) {
        return self.signals.call(p, 'disconnect', { mainConnectionID: staleId }, CALL_TIMEOUT_MS);
    }).then(function () {
        self._saveNote(0);
    }, function () {
        self._saveNote(0);
    });
};

OverlayRoute.prototype.inspect = function () {
    var self = this;
    return this._ensureProxy().then(function (p) {
        return Promise.all([
            self.signals.call(p, 'getListMainSources', {}, CALL_TIMEOUT_MS),
            self.signals.call(p, 'getListMainConnections', {}, CALL_TIMEOUT_MS)
        ]);
    }).then(function (res) {
        var sources = extractList(res[0]);
        var conns = extractList(res[1]);
        var srcName = {};
        for (var i = 0; i < sources.length; i++) {
            var s = sources[i];
            if (s && s.sourceID !== undefined) srcName[s.sourceID] = String(s.name || s.sourceID);
        }
        var active = [];
        var frontBusy = [];
        var promptName = '';
        for (var j = 0; j < conns.length; j++) {
            var c = conns[j];
            if (!c || !isConnectedState(c.connectionState)) continue;
            var nm = srcName[c.sourceID] || String(c.sourceID);
            active.push(nm);
            var cid = connIdOf(c);
            var isOurs = (self.ownedId > 0 && cid === self.ownedId) ||
                         (c.sourceID === OVERLAY_SOURCE_ID || (self.ownedSource === STEREO_SOURCE_ID && c.sourceID === STEREO_SOURCE_ID));
            if (!isOurs) {
                if (c.sinkID === FRONT_SINK_ID || c.sinkID === undefined) {
                    frontBusy.push(nm);
                }
                if (!promptName && isPromptSourceName(nm)) {
                    promptName = nm;
                }
            }
        }
        self.lastActiveOther = active.join(', ');
        self.activePrompt = promptName;
        return { sources: sources, connections: conns, activeNames: active, frontBusy: frontBusy, prompt: promptName };
    });
};

function availText(a) {
    if (a === undefined || a === null) return '?';
    if (typeof a === 'object') {
        return a.availability !== undefined ? String(a.availability) : '?';
    }
    return String(a);
}

OverlayRoute.prototype.inspectAll = function () {
    var self = this;
    var errors = [];
    return this._ensureProxy().then(function (p) {
        function safeCall(method) {
            return self.signals.call(p, method, {}, CALL_TIMEOUT_MS).then(function (res) {
                return res;
            }, function (err) {
                errors.push(method + ': ' + (err && err.message ? err.message : String(err)));
                return null;
            });
        }
        return Promise.all([
            safeCall('getListMainSinks'),
            safeCall('getListMainSources'),
            safeCall('getListMainConnections')
        ]);
    }).then(function (res) {
        var rawSinks = res[0] ? extractList(res[0]) : [];
        var rawSources = res[1] ? extractList(res[1]) : [];
        var rawConns = res[2] ? extractList(res[2]) : [];

        var sinkMap = {};
        var sinks = [];
        for (var i = 0; i < rawSinks.length; i++) {
            var sk = rawSinks[i];
            if (!sk || sk.sinkID === undefined) continue;
            var srec = {
                sinkID: Number(sk.sinkID),
                name: String(sk.name || sk.sinkID),
                volume: sk.volume !== undefined ? sk.volume : '?',
                availability: availText(sk.availability)
            };
            sinkMap[srec.sinkID] = srec.name;
            sinks.push(srec);
        }

        var srcMap = {};
        var sources = [];
        for (var j = 0; j < rawSources.length; j++) {
            var sr = rawSources[j];
            if (!sr || sr.sourceID === undefined) continue;
            var srRec = {
                sourceID: Number(sr.sourceID),
                name: String(sr.name || sr.sourceID),
                availability: availText(sr.availability)
            };
            srcMap[srRec.sourceID] = srRec.name;
            sources.push(srRec);
        }

        var connections = [];
        for (var k = 0; k < rawConns.length; k++) {
            var c = rawConns[k];
            if (!c) continue;
            var cid = connIdOf(c);
            var srcId = c.sourceID !== undefined ? Number(c.sourceID) : -1;
            var snkId = c.sinkID !== undefined ? Number(c.sinkID) : -1;
            connections.push({
                id: cid,
                sourceID: srcId,
                sourceName: srcMap[srcId] || String(srcId),
                sinkID: snkId,
                sinkName: sinkMap[snkId] || String(snkId),
                state: c.connectionState !== undefined ? String(c.connectionState) : '?'
            });
        }

        return {
            available: !!(res[0] || res[1] || res[2]),
            sinks: sinks,
            sources: sources,
            connections: connections,
            errors: errors
        };
    }, function (err) {
        return {
            available: false,
            sinks: [],
            sources: [],
            connections: [],
            errors: [err && err.message ? err.message : String(err)]
        };
    });
};

OverlayRoute.prototype.connect = function (sourceId) {
    var self = this;
    var targetSrc = sourceId === STEREO_SOURCE_ID ? STEREO_SOURCE_ID : OVERLAY_SOURCE_ID;
    if (this.ownedId > 0 && this.ownedSource === targetSrc) return Promise.resolve(true);
    if (this.busy) return Promise.resolve(false);
    this.busy = true;
    this.state = 'joining';
    this.why = '';

    var prep = Promise.resolve();
    if (this.ownedId > 0 && this.ownedSource !== targetSrc) {
        prep = this.disconnect();
    }

    return prep.then(function () {
        if (targetSrc === STEREO_SOURCE_ID) {
            return self.inspect().then(function (info) {
                if (info.frontBusy && info.frontBusy.length > 0) {
                    self.busy = false;
                    self.state = 'refused';
                    self.why = 'MediaSink_Front busy (' + info.frontBusy.join(', ') + ')';
                    self.log.warn('stereo route skipped: ' + self.why);
                    return null;
                }
                return self._ensureProxy();
            }, function () {
                return self._ensureProxy();
            });
        }
        return self._ensureProxy();
    }).then(function (p) {
        if (!p) return null;
        return self.signals.call(p, 'connect', {
            sourceID: targetSrc,
            sinkID: FRONT_SINK_ID
        }, CALL_TIMEOUT_MS);
    }).then(function (reply) {
        self.busy = false;
        if (!reply) return false;
        var code = errorCodeOf(reply);
        if (code !== ERR_OK) {
            self.state = 'refused';
            self.why = 'AudioManager error ' + code + ' (try CarPlay Mix fallback)';
            self.log.warn('route connect refused: ' + self.why);
            return false;
        }
        var cid = connIdOf(reply);
        if (cid > 0) {
            self.ownedId = cid;
            self.ownedSource = targetSrc;
            self._saveNote(cid, targetSrc);
            self.state = 'joined';
            self.why = '';
            self.log.info('route connected src=' + targetSrc + ' id=' + cid);
            return true;
        }
        self.state = 'refused';
        self.why = 'AudioManager returned no connectionID';
        return false;
    }, function (err) {
        self.busy = false;
        self.state = 'unavailable';
        self.why = err && err.message ? err.message : String(err);
        self.log.warn('route connect error: ' + self.why);
        return false;
    });
};

OverlayRoute.prototype.disconnect = function () {
    var self = this;
    var cid = this.ownedId;
    if (!cid) {
        this.state = 'idle';
        this.ownedSource = 0;
        return Promise.resolve(true);
    }
    this.ownedId = 0;
    this.ownedSource = 0;
    this._saveNote(0);
    return this._ensureProxy().then(function (p) {
        return self.signals.call(p, 'disconnect', { mainConnectionID: cid }, CALL_TIMEOUT_MS);
    }).then(function () {
        self.state = 'idle';
        self.why = '';
        return true;
    }, function () {
        self.state = 'idle';
        return false;
    });
};

module.exports = {
    OverlayRoute: OverlayRoute,
    AM_IFACE: AM_IFACE,
    OVERLAY_SOURCE_ID: OVERLAY_SOURCE_ID,
    STEREO_SOURCE_ID: STEREO_SOURCE_ID,
    FRONT_SINK_ID: FRONT_SINK_ID,
    isPromptSourceName: isPromptSourceName
};
