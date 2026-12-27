'use strict';
// SPDX-License-Identifier: MIT
// Read-only Wi-Fi diagnostic & AVB log HTTP server for BMW HU_MGU (iDrive 7/8).
// Serves full engine log, AVB deep diagnostic dump, mediaconfig snippets, and
// Audio Bus Probe JSON over BMW Wi-Fi (wlan_bridge, port 18895).
// Strictly Node 8 / ES2017 compatible (no optional chaining, nullish coalescing, or spread).
var http = require('http');
var os = require('os');
var url = require('url');

var DEFAULT_PORT = 18895;
var FALLBACK_HOST = '172.16.222.97';

var SEC_HEADERS = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
};

function bareIp(ip) {
    return String(ip || '').replace(/^::ffff:/, '');
}

function privateAddress(ip) {
    var clean = bareIp(ip);
    if (clean === '::1' || clean === '127.0.0.1') return true;
    var m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(clean);
    if (!m) return false;
    var a = Number(m[1]);
    var b = Number(m[2]);
    var c = Number(m[3]);
    var d = Number(m[4]);
    if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
}

function ownAddresses() {
    var ifaces;
    try {
        ifaces = os.networkInterfaces();
    } catch (e) {
        return { primary: FALLBACK_HOST, all: [FALLBACK_HOST] };
    }
    var wlan = [];
    var bmw172 = [];
    var others = [];
    var names = Object.keys(ifaces || {});
    for (var i = 0; i < names.length; i++) {
        var name = names[i];
        var list = ifaces[name] || [];
        for (var j = 0; j < list.length; j++) {
            var info = list[j];
            if (!info || info.family !== 'IPv4' || info.internal) continue;
            if (!privateAddress(info.address)) continue;
            if (name === 'wlan_bridge') wlan.push(info.address);
            else if (info.address.indexOf('172.16.222.') === 0) bmw172.push(info.address);
            else others.push(info.address);
        }
    }
    var merged = [];
    var seen = {};
    var src = wlan.concat(bmw172, others);
    for (var k = 0; k < src.length; k++) {
        if (!seen[src[k]]) {
            seen[src[k]] = true;
            merged.push(src[k]);
        }
    }
    if (!merged.length) merged.push(FALLBACK_HOST);
    return { primary: merged[0], all: merged };
}

function escapeHtml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function sendText(res, status, body, contentType, extraHeaders) {
    var hdrs = { 'Content-Type': contentType || 'text/plain; charset=utf-8' };
    var k;
    for (k in SEC_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(SEC_HEADERS, k)) hdrs[k] = SEC_HEADERS[k];
    }
    if (extraHeaders) {
        for (k in extraHeaders) {
            if (Object.prototype.hasOwnProperty.call(extraHeaders, k)) hdrs[k] = extraHeaders[k];
        }
    }
    res.writeHead(status, hdrs);
    res.end(body);
}

function buildHtml(data) {
    var ips = (data.addrs && data.addrs.length) ? data.addrs.join(', ') : FALLBACK_HOST;
    var engineLog = data.engineLog || '(empty)';
    var avbDiag = data.avbDiag || '(empty)';
    var combined = '=== ENGINE LOG ===\n' + engineLog + '\n\n=== AVB DIAG ===\n' + avbDiag;
    return '<!doctype html><html><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>ASD-20D Logs &amp; AVB Diagnostics</title>' +
        '<style>' +
        'body{margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0c1118;color:#eef2f7;}' +
        'h1{font-size:20px;margin:0 0 4px 0;color:#ffffff;}' +
        '.sub{font-size:12px;color:#8fa3ba;margin-bottom:14px;}' +
        '.row{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px;}' +
        'a.btn,button.btn{display:inline-block;padding:11px 14px;border-radius:8px;text-decoration:none;border:0;font-size:14px;font-weight:600;cursor:pointer;color:#fff;background:#1e2d40;}' +
        'a.primary{background:#1b73e8;}' +
        'button.copy{background:#2d7d46;}' +
        'h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#6fb2ff;margin:16px 0 6px 0;}' +
        'pre{margin:0;padding:12px;border-radius:8px;background:#131b26;border:1px solid #263547;color:#d6e3f0;font-size:11px;line-height:1.45;overflow-x:auto;white-space:pre-wrap;word-break:break-word;}' +
        '</style></head><body>' +
        '<h1>ASD-20D Diagnostics &amp; Logs</h1>' +
        '<div class="sub">BMW G31 LCI · HU_MGU ID7 · IP: ' + escapeHtml(ips) + ' · Read-only Wi-Fi export</div>' +
        '<div class="row">' +
        '<a class="btn primary" href="/bundle.txt?fresh=1">Download Full Bundle (asd20d-diag.txt)</a>' +
        '<button class="btn copy" type="button" onclick="copyAll()">Copy All</button>' +
        '<a class="btn" href="/engine.log">Engine Log</a>' +
        '<a class="btn" href="/avb.txt">AVB Diag</a>' +
        '<a class="btn" href="/probe.json">Probe JSON</a>' +
        '</div>' +
        '<h2>Engine Log (/run/asd20d-engine.log)</h2>' +
        '<pre id="eng">' + escapeHtml(engineLog) + '</pre>' +
        '<h2>AVB Diagnostics (/run/asd20d-avb-diag.txt)</h2>' +
        '<pre id="avb">' + escapeHtml(avbDiag) + '</pre>' +
        '<textarea id="allbuf" style="position:fixed;left:-9999px;top:-9999px;">' + escapeHtml(combined) + '</textarea>' +
        '<script>function copyAll(){var t=document.getElementById("allbuf");t.select();try{document.execCommand("copy");alert("Copied to clipboard!");}catch(e){alert("Tap Download Full Bundle instead");}}</script>' +
        '</body></html>';
}

function WifiLogServer(opts) {
    var o = opts || {};
    this.port = typeof o.port === 'number' ? o.port : DEFAULT_PORT;
    this.bindHost = o.host || '0.0.0.0';
    this.actualPort = this.port;
    this.getBundle = o.getBundle || function () { return Promise.resolve(''); };
    this.getEngineLog = o.getEngineLog || function () { return ''; };
    this.getAvbDiag = o.getAvbDiag || function () { return ''; };
    this.getProbeJson = o.getProbeJson || function () { return '{}'; };
    this.resolveAddresses = o.resolveAddresses || ownAddresses;
    this.log = o.log || { info: function () {}, warn: function () {} };
    this.server = null;
    this.listening = false;
    this.error = '';
    this.lastAddr = FALLBACK_HOST;
}

WifiLogServer.prototype.primaryHost = function () {
    var info = this.resolveAddresses();
    this.lastAddr = info.primary || FALLBACK_HOST;
    return this.lastAddr;
};

WifiLogServer.prototype.url = function () {
    return 'http://' + this.primaryHost() + ':' + this.actualPort;
};

WifiLogServer.prototype._handleRequest = function (req, res) {
    var remote = req && req.socket ? req.socket.remoteAddress : '';
    if (!privateAddress(remote)) {
        return sendText(res, 403, 'Local network only\n');
    }
    if (req.method !== 'GET') {
        return sendText(res, 405, 'Method not allowed\n', 'text/plain; charset=utf-8', { 'Allow': 'GET' });
    }
    var parsed = url.parse(req.url || '/', true);
    var pathname = parsed.pathname || '/';
    var self = this;

    if (pathname === '/favicon.ico') {
        res.writeHead(204, SEC_HEADERS);
        return res.end();
    }
    if (pathname === '/') {
        var addrInfo = this.resolveAddresses();
        var html = buildHtml({
            addrs: addrInfo.all,
            engineLog: this.getEngineLog(),
            avbDiag: this.getAvbDiag()
        });
        return sendText(res, 200, html, 'text/html; charset=utf-8');
    }
    if (pathname === '/engine.log') {
        return sendText(res, 200, String(this.getEngineLog() || ''), 'text/plain; charset=utf-8');
    }
    if (pathname === '/avb.txt') {
        return sendText(res, 200, String(this.getAvbDiag() || ''), 'text/plain; charset=utf-8');
    }
    if (pathname === '/probe.json') {
        return sendText(res, 200, String(this.getProbeJson() || '{}'), 'application/json; charset=utf-8');
    }
    if (pathname === '/bundle.txt') {
        var fresh = parsed.query && (parsed.query.fresh === '1' || parsed.query.fresh === 'true');
        Promise.resolve().then(function () {
            return self.getBundle(fresh);
        }).then(function (txt) {
            sendText(res, 200, String(txt || ''), 'text/plain; charset=utf-8', {
                'Content-Disposition': 'attachment; filename="asd20d-diag.txt"'
            });
        }, function (err) {
            sendText(res, 500, 'Error building diagnostic bundle: ' + String(err && err.message ? err.message : err) + '\n');
        });
        return;
    }
    return sendText(res, 404, 'Not found\n');
};

WifiLogServer.prototype.start = function () {
    var self = this;
    if (this.server) return Promise.resolve(this.actualPort);
    this.error = '';
    return new Promise(function (resolve) {
        var srv = http.createServer(function (req, res) {
            self._handleRequest(req, res);
        });
        var settled = false;
        srv.on('error', function (err) {
            self.listening = false;
            self.error = err && err.message ? err.message : String(err);
            if (self.log && self.log.warn) self.log.warn('wifi_log: ' + self.error);
            if (self.server === srv) self.server = null;
            try { srv.close(); } catch (e) {}
            if (!settled) { settled = true; resolve(0); }
        });
        srv.on('listening', function () {
            var a = srv.address();
            if (a && typeof a.port === 'number') self.actualPort = a.port;
            self.listening = true;
            self.error = '';
            if (!settled) { settled = true; resolve(self.actualPort); }
        });
        self.server = srv;
        try {
            srv.listen(self.port, self.bindHost);
        } catch (e) {
            self.listening = false;
            self.error = e && e.message ? e.message : String(e);
            self.server = null;
            if (!settled) { settled = true; resolve(0); }
        }
    });
};

WifiLogServer.prototype.stop = function () {
    var self = this;
    var srv = this.server;
    this.server = null;
    this.listening = false;
    if (!srv) return Promise.resolve();
    return new Promise(function (resolve) {
        try {
            srv.close(function () { resolve(); });
        } catch (e) {
            resolve();
        }
    });
};

module.exports = {
    WifiLogServer: WifiLogServer,
    ownAddresses: ownAddresses,
    privateAddress: privateAddress,
    DEFAULT_PORT: DEFAULT_PORT
};
