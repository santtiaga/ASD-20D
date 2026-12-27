'use strict';
// SPDX-License-Identifier: MIT
// GENIVI AudioManager router for OAPGenericOverlay (1048) -> MediaSink_Front (1024).
// Safety rules:
//   - Never sets or alters system volume.
//   - Only disconnects a connection ID created and confirmed by this app (persisted in route-open.json).
//   - Gracefully reports refusal reasons so the user can switch to CarPlay Mix fallback.
// Strict Node 8 / ES2017 compatible.
const fs = require('fs');
const path = require('path');

const AM_IFACE = 'org.genivi.am.commandinterface.CommandControl';
const OVERLAY_SOURCE_ID = 1048;
const FRONT_SINK_ID = 1024;
const CALL_TIMEOUT_MS = 3500;
const ERR_OK = 0;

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

function OverlayRoute(opts) {
    var o = opts || {};
    this.signals = o.signals;
    this.log = o.log || { info: function () {}, warn: function () {} };
    this.notePath = o.dataDir ? path.join(o.dataDir, 'route-open.json') : null;
    this.proxy = null;
    this.ownedId = 0;
    this.state = 'idle';
    this.why = '';
    this.busy = false;
    this.lastActiveOther = '';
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

OverlayRoute.prototype._saveNote = function (id) {
    if (!this.notePath) return;
    try {
        if (id > 0) {
            fs.writeFileSync(this.notePath, JSON.stringify({ mainConnectionID: id, source: OVERLAY_SOURCE_ID, sink: FRONT_SINK_ID }));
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
        for (var j = 0; j < conns.length; j++) {
            var c = conns[j];
            if (!c) continue;
            var cs = c.connectionState;
            if (cs === 2 || cs === 'CS_CONNECTED') {
                active.push(srcName[c.sourceID] || String(c.sourceID));
            }
        }
        self.lastActiveOther = active.join(', ');
        return { sources: sources, connections: conns, activeNames: active };
    });
};

OverlayRoute.prototype.connect = function () {
    var self = this;
    if (this.ownedId > 0 || this.busy) return Promise.resolve(this.ownedId > 0);
    this.busy = true;
    this.state = 'joining';
    this.why = '';

    return this._ensureProxy().then(function (p) {
        return self.signals.call(p, 'connect', {
            sourceID: OVERLAY_SOURCE_ID,
            sinkID: FRONT_SINK_ID
        }, CALL_TIMEOUT_MS);
    }).then(function (reply) {
        self.busy = false;
        var code = errorCodeOf(reply);
        if (code !== ERR_OK) {
            self.state = 'refused';
            self.why = 'AudioManager error ' + code + ' (try CarPlay Mix fallback)';
            self.log.warn('overlay connect refused: ' + self.why);
            return false;
        }
        var cid = connIdOf(reply);
        if (cid > 0) {
            self.ownedId = cid;
            self._saveNote(cid);
            self.state = 'joined';
            self.why = '';
            self.log.info('overlay connected id=' + cid);
            return true;
        }
        self.state = 'refused';
        self.why = 'AudioManager returned no connectionID';
        return false;
    }, function (err) {
        self.busy = false;
        self.state = 'unavailable';
        self.why = err && err.message ? err.message : String(err);
        self.log.warn('overlay connect error: ' + self.why);
        return false;
    });
};

OverlayRoute.prototype.disconnect = function () {
    var self = this;
    var cid = this.ownedId;
    if (!cid) {
        this.state = 'idle';
        return Promise.resolve(true);
    }
    this.ownedId = 0;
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
    FRONT_SINK_ID: FRONT_SINK_ID
};
