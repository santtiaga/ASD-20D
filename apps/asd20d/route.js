'use strict';
// SPDX-License-Identifier: MIT
// GENIVI AudioManager router supporting real G31 LCI A_AVAILABLE sources:
//   - mode 0 (smartx_overlay): OAPGenericOverlay (1048) -> MediaSink_Front (1024) / MainSink (1)
//   - mode 2 (smartx_51):      OAPGenericMedia (1046)   -> MediaSink_Front (1024) / MainSink (1),
//       ONLY when MediaSink_Front has no other active entertainment source.
//   - interrupt helper:        OAPGenericInterrupt (1047)
//   - mode 4 (smartx_navi):    Navigation (275)         -> MediaSink_Front (1024) / MainSink (1)
// Also inspects active sources to detect PDC/chime/nav/voice/phone prompts.
// Safety rules:
//   - Never sets or alters system volume.
//   - Only disconnects a connection ID created and confirmed by this app (persisted in route-open.json).
// Strict Node 8 / ES2017 compatible.
const fs = require('fs');
const path = require('path');

const AM_IFACE = 'org.genivi.am.commandinterface.CommandControl';
const AM_ROUTING_IFACE = 'org.genivi.am.routinginterface.RoutingControlObserver';
const OVERLAY_SOURCE_ID = 1048;   // OAPGenericOverlay
const MEDIA_51_SOURCE_ID = 1046;  // OAPGenericMedia
const INTERRUPT_SOURCE_ID = 1047; // OAPGenericInterrupt
const NAVI_SOURCE_ID = 275;       // Navigation
const STEREO_SOURCE_ID = MEDIA_51_SOURCE_ID;
const FRONT_SINK_ID = 1024;       // MediaSink_Front
const MAIN_SINK_ID = 1;           // MainSink
const CALL_TIMEOUT_MS = 3500;
const ERR_OK = 0;

var ROUTING_PEEK_DOMAINS = [
    'DOMAIN_RAM', 'DOMAIN_AVB', 'DOMAIN_MGU', 'DOMAIN_MGU_ENCODED'
];
var ROUTING_PEEK_SOURCES = [
    'RAM_GW_1_SOURCE', 'RAM_GW_2_SOURCE', 'RAM_GW_3_SOURCE', 'RAM_GW_4_SOURCE',
    'AVB_RAM_GW_1_SOURCE', 'AVB_RAM_GW_2_SOURCE', 'AVB_RAM_GW_3_SOURCE',
    'AVB_RAM_GW_4_SOURCE', 'AVB_RAM_GW_5_SOURCE', 'AVB_RAM_GW_6_SOURCE',
    'AVB_MGU_GW_1_SOURCE', 'AVB_MGU_GW_2_SOURCE', 'AVB_MGU_GW_5_SOURCE',
    'CarLifeMedia', 'OAPGenericMedia', 'OAPGenericOverlay'
];
var ROUTING_PEEK_SINKS = [
    'MainSink', 'InputA_Main', 'InputB_Main',
    'RAM_GW_1_SINK', 'RAM_GW_2_SINK', 'RAM_GW_3_SINK',
    'RAM_GW_4_SINK', 'RAM_GW_5_SINK', 'RAM_GW_6_SINK',
    'MGU_GW_1_SINK', 'MGU_GW_2_SINK', 'MGU_GW_5_SINK'
];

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
    this.routingProxy = null;
    this.ownedId = 0;
    this.ownedSource = 0;
    this.reusedSource = 0;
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

OverlayRoute.prototype._saveNote = function (id, sourceId, sinkId) {
    if (!this.notePath) return;
    try {
        if (id > 0) {
            fs.writeFileSync(this.notePath, JSON.stringify({
                mainConnectionID: id,
                source: sourceId || OVERLAY_SOURCE_ID,
                sink: sinkId || FRONT_SINK_ID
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

OverlayRoute.prototype._ensureRoutingProxy = function () {
    var self = this;
    if (this.routingProxy) return Promise.resolve(this.routingProxy);
    if (!this.signals || !this.signals.proxy) {
        return Promise.reject(new Error('SOME/IP signals unavailable'));
    }
    return this.signals.proxy(AM_ROUTING_IFACE, '1').then(function (p) {
        self.routingProxy = p;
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
        var frontActive = [];
        var promptName = '';
        var ownedStillPresent = false;
        for (var j = 0; j < conns.length; j++) {
            var c = conns[j];
            if (!c || !isConnectedState(c.connectionState)) continue;
            var nm = srcName[c.sourceID] || String(c.sourceID);
            active.push(nm);
            var cid = connIdOf(c);
            if (self.ownedId > 0 && cid === self.ownedId) {
                ownedStillPresent = true;
            }
            var isFront = (c.sinkID === FRONT_SINK_ID || c.sinkID === undefined);
            if (isFront) {
                frontActive.push({ sourceID: Number(c.sourceID), cid: cid, name: nm });
            }
            var isOurs = (self.ownedId > 0 && cid === self.ownedId) ||
                         (c.sourceID === OVERLAY_SOURCE_ID) ||
                         (self.ownedSource > 0 && c.sourceID === self.ownedSource);
            if (!isOurs) {
                if (isFront) {
                    frontBusy.push(nm);
                }
                if (!promptName && isPromptSourceName(nm)) {
                    promptName = nm;
                }
            }
        }
        if (self.ownedId > 0 && !ownedStillPresent) {
            self.ownedId = 0;
            self.ownedSource = 0;
            self._saveNote(0);
            if (frontBusy.length > 0) {
                self.state = 'refused';
                self.why = 'yielded to ' + frontBusy.join(', ');
            } else {
                self.state = 'idle';
                self.why = '';
            }
        } else if (self.state === 'refused' && frontBusy.length === 0 &&
                   /^(MediaSink_Front busy|yielded to )/i.test(self.why || '')) {
            self.state = 'idle';
            self.why = '';
        }
        self.lastActiveOther = active.join(', ');
        self.activePrompt = promptName;
        return { sources: sources, connections: conns, activeNames: active, frontBusy: frontBusy, frontActive: frontActive, prompt: promptName };
    });
};

function availText(a) {
    if (a === undefined || a === null) return '?';
    if (typeof a === 'object') {
        return a.availability !== undefined ? String(a.availability) : '?';
    }
    return String(a);
}

function peekIdOf(reply, fieldName) {
    if (reply === undefined || reply === null) return null;
    if (typeof reply === 'number') return reply > 0 ? reply : null;
    if (typeof reply !== 'object') return null;
    if (reply[fieldName] !== undefined && reply[fieldName] !== null) {
        var n = Number(reply[fieldName]);
        return isFinite(n) && n > 0 ? n : null;
    }
    var keys = Object.keys(reply);
    for (var i = 0; i < keys.length; i++) {
        if (/ID$/i.test(keys[i])) {
            var v = Number(reply[keys[i]]);
            if (isFinite(v) && v > 0) return v;
        }
    }
    return null;
}

OverlayRoute.prototype.inspectRouting = function () {
    var self = this;
    var empty = {
        available: false,
        iface: AM_ROUTING_IFACE,
        domains: [],
        sources: [],
        sinks: [],
        ramSourcesFound: [],
        ramSinksFound: [],
        errors: []
    };
    return this._ensureRoutingProxy().then(function (p) {
        var errors = [];
        function peekList(method, names, idField) {
            var out = [];
            var chain = Promise.resolve();
            for (var i = 0; i < names.length; i++) {
                (function (targetName) {
                    chain = chain.then(function () {
                        return self.signals.call(p, method, { name: targetName }, CALL_TIMEOUT_MS).then(function (reply) {
                            var errCode = errorCodeOf(reply);
                            var idVal = (errCode === ERR_OK) ? peekIdOf(reply, idField) : null;
                            out.push({
                                name: targetName,
                                id: idVal,
                                found: idVal !== null && errCode === ERR_OK,
                                amError: errCode
                            });
                        }, function (err) {
                            errors.push(method + '(' + targetName + '): ' + (err && err.message ? err.message : String(err)));
                            out.push({
                                name: targetName,
                                id: null,
                                found: false,
                                error: err && err.message ? err.message : String(err)
                            });
                        });
                    });
                })(names[i]);
            }
            return chain.then(function () { return out; });
        }
        return peekList('peekDomain', ROUTING_PEEK_DOMAINS, 'domainID').then(function (domains) {
            return peekList('peekSource', ROUTING_PEEK_SOURCES, 'sourceID').then(function (sources) {
                return peekList('peekSink', ROUTING_PEEK_SINKS, 'sinkID').then(function (sinks) {
                    var ramSourcesFound = [];
                    var ramSinksFound = [];
                    var anyFound = false;
                    for (var d = 0; d < domains.length; d++) {
                        if (domains[d].found) anyFound = true;
                    }
                    for (var s = 0; s < sources.length; s++) {
                        if (sources[s].found) {
                            anyFound = true;
                            if (/^RAM_GW_/i.test(sources[s].name)) ramSourcesFound.push(sources[s]);
                        }
                    }
                    for (var k = 0; k < sinks.length; k++) {
                        if (sinks[k].found) {
                            anyFound = true;
                            if (/^(InputA_Main|InputB_Main|RAM_GW_)/i.test(sinks[k].name)) ramSinksFound.push(sinks[k]);
                        }
                    }
                    return {
                        available: anyFound || errors.length === 0,
                        iface: AM_ROUTING_IFACE,
                        domains: domains,
                        sources: sources,
                        sinks: sinks,
                        ramSourcesFound: ramSourcesFound,
                        ramSinksFound: ramSinksFound,
                        errors: errors
                    };
                });
            });
        });
    }, function (err) {
        empty.errors.push(err && err.message ? err.message : String(err));
        return empty;
    });
};

OverlayRoute.prototype.inspectAll = function () {
    var self = this;
    var errors = [];
    var routingPromise = this.inspectRouting().then(function (rt) {
        return rt;
    }, function (err) {
        return {
            available: false,
            iface: AM_ROUTING_IFACE,
            domains: [],
            sources: [],
            sinks: [],
            ramSourcesFound: [],
            ramSinksFound: [],
            errors: [err && err.message ? err.message : String(err)]
        };
    });
    return this._ensureProxy().then(function (p) {
        function safeCall(method, args) {
            return self.signals.call(p, method, args || {}, CALL_TIMEOUT_MS).then(function (res) {
                return res;
            }, function (err) {
                errors.push(method + ': ' + (err && err.message ? err.message : String(err)));
                return null;
            });
        }
        return Promise.all([
            safeCall('getListMainSinks'),
            safeCall('getListMainSources'),
            safeCall('getListMainConnections'),
            routingPromise
        ]);
    }).then(function (res) {
        var rawSinks = res[0] ? extractList(res[0]) : [];
        var rawSources = res[1] ? extractList(res[1]) : [];
        var rawConns = res[2] ? extractList(res[2]) : [];
        var routingInfo = res[3] || null;
        var mainSinkSoundProps = [];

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
            mainSinkSoundProps: mainSinkSoundProps,
            routing: routingInfo,
            errors: errors
        };
    }, function (err) {
        return routingPromise.then(function (routingInfo) {
            return {
                available: false,
                sinks: [],
                sources: [],
                connections: [],
                mainSinkSoundProps: [],
                routing: routingInfo,
                errors: [err && err.message ? err.message : String(err)]
            };
        });
    });
};

OverlayRoute.prototype.connect = function (sourceId) {
    var self = this;
    var targetSrc = OVERLAY_SOURCE_ID;
    if (sourceId === MEDIA_51_SOURCE_ID || sourceId === INTERRUPT_SOURCE_ID || sourceId === NAVI_SOURCE_ID) {
        targetSrc = sourceId;
    }
    if ((this.ownedId > 0 && this.ownedSource === targetSrc) ||
        (this.state === 'reused' && this.reusedSource === targetSrc)) {
        return Promise.resolve(true);
    }
    if (this.busy) return Promise.resolve(false);
    if (this.state === 'reused' && this.reusedSource !== targetSrc) {
        this.reusedSource = 0;
        this.state = 'idle';
        this.why = '';
    }
    this.busy = true;
    this.state = 'joining';
    this.why = '';

    var prep = Promise.resolve();
    if (this.ownedId > 0 && this.ownedSource !== targetSrc) {
        prep = this.disconnect();
    }

    function tryConnectSink(p, sinkId) {
        return self.signals.call(p, 'connect', {
            sourceID: targetSrc,
            sinkID: sinkId
        }, CALL_TIMEOUT_MS).then(function (reply) {
            var code = errorCodeOf(reply);
            var cid = connIdOf(reply);
            return { ok: code === ERR_OK && cid > 0, code: code, cid: cid, sinkId: sinkId, reply: reply };
        });
    }

    return prep.then(function () {
        if (targetSrc === MEDIA_51_SOURCE_ID) {
            return self.inspect().then(function (info) {
                var sameMedia = [];
                var otherFront = [];
                if (info.frontActive && info.frontActive.length > 0) {
                    for (var i = 0; i < info.frontActive.length; i++) {
                        var fa = info.frontActive[i];
                        var isOurs = (self.ownedId > 0 && fa.cid === self.ownedId) ||
                                     (fa.sourceID === OVERLAY_SOURCE_ID) ||
                                     (self.ownedSource > 0 && fa.sourceID === self.ownedSource);
                        if (isOurs) continue;
                        if (fa.sourceID === MEDIA_51_SOURCE_ID) {
                            sameMedia.push(fa);
                        } else {
                            otherFront.push(fa.name);
                        }
                    }
                } else if (info.frontBusy && info.frontBusy.length > 0) {
                    otherFront = info.frontBusy.slice();
                }
                if (otherFront.length > 0) {
                    self.busy = false;
                    self.reusedSource = 0;
                    self.state = 'refused';
                    self.why = 'MediaSink_Front busy (' + otherFront.join(', ') + ')';
                    self.log.warn('5.1 route skipped: ' + self.why);
                    return null;
                }
                if (sameMedia.length > 0) {
                    self.busy = false;
                    self.ownedId = 0;
                    self.ownedSource = 0;
                    self.reusedSource = MEDIA_51_SOURCE_ID;
                    self.state = 'reused';
                    self.why = 'reusing active OAPGenericMedia cid=' + sameMedia[0].cid;
                    self.log.info('5.1 route reused: ' + self.why);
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
        return tryConnectSink(p, FRONT_SINK_ID).then(function (first) {
            if (first.ok) return first;
            return tryConnectSink(p, MAIN_SINK_ID).then(function (second) {
                if (second.ok) return second;
                second.firstCode = first.code;
                return second;
            }, function () {
                return first;
            });
        });
    }).then(function (res) {
        self.busy = false;
        if (!res) return self.state === 'reused';
        if (!res.ok) {
            self.reusedSource = 0;
            self.state = 'refused';
            self.why = 'AM src=' + targetSrc + ' err=' + res.code + (res.firstCode !== undefined ? (' (front err=' + res.firstCode + ')') : '');
            self.log.warn('route connect refused: ' + self.why);
            return false;
        }
        self.ownedId = res.cid;
        self.ownedSource = targetSrc;
        self.reusedSource = 0;
        self._saveNote(res.cid, targetSrc, res.sinkId);
        self.state = 'joined';
        self.why = 'src=' + targetSrc + ' sink=' + res.sinkId + ' cid=' + res.cid;
        self.log.info('route connected ' + self.why);
        return true;
    }, function (err) {
        self.busy = false;
        self.reusedSource = 0;
        self.state = 'unavailable';
        self.why = err && err.message ? err.message : String(err);
        self.log.warn('route connect error: ' + self.why);
        return false;
    });
};

OverlayRoute.prototype.disconnect = function () {
    var self = this;
    var cid = this.ownedId;
    this.reusedSource = 0;
    if (!cid) {
        this.state = 'idle';
        this.ownedSource = 0;
        this.why = '';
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
    MEDIA_51_SOURCE_ID: MEDIA_51_SOURCE_ID,
    INTERRUPT_SOURCE_ID: INTERRUPT_SOURCE_ID,
    NAVI_SOURCE_ID: NAVI_SOURCE_ID,
    STEREO_SOURCE_ID: STEREO_SOURCE_ID,
    FRONT_SINK_ID: FRONT_SINK_ID,
    MAIN_SINK_ID: MAIN_SINK_ID,
    isPromptSourceName: isPromptSourceName
};
