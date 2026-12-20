/*
 * MOD HOZON: runtime plugin novel untuk mesin JS di LN-mihon (QuickJS).
 * Berkas ini dijalankan SEBELUM plugin dimuat. Ia menyediakan fungsi global yang
 * dipakai plugin gaya LNReader (fetch, URL, Headers, TextDecoder, Buffer, dll.)
 * dan Promise sinkron (supaya tidak butuh pemompa job bawaan QuickJS).
 * Jembatan ke aplikasi: objek global `__host` (diisi oleh Kotlin), berisi:
 *   fetch(reqJson): String     -> JSON {status,statusText,url,headers:[[k,v]],bodyId} atau {error,kind}
 *   bodyText(id, charset): String
 *   bodyBase64(id): String
 *   decode(base64, charset): String   (cadangan)
 *   log(level, message)
 *   sleep(ms)
 * Tidak memakai async/await di sini (disengaja).
 */
(function (global) {
  'use strict';
  var HOST = global.__host || {};

  // ---------------------------------------------------------------- Promise sinkron
  var queue = [];
  var timers = [];
  var timerSeq = 1;
  function enqueue(fn) { queue.push(fn); }

  function drain() {
    var guard = 0;
    for (;;) {
      while (queue.length) {
        var job = queue.shift();
        job();
        if (++guard > 20000000) throw new Error('Antrean Promise tak berujung');
      }
      if (!timers.length) break;
      // jalankan timer terdekat (tidur sungguhan secukupnya, maks 10 detik)
      timers.sort(function (a, b) { return a.due - b.due || a.id - b.id; });
      var t = timers.shift();
      var wait = t.due - Date.now();
      if (wait > 0 && HOST.sleep) HOST.sleep(Math.min(wait, 10000));
      t.fn.apply(undefined, t.args);
    }
  }

  function SyncPromise(executor) {
    if (!(this instanceof SyncPromise)) throw new TypeError('Promise harus dipanggil dengan new');
    this._s = 0; this._v = undefined; this._h = [];
    var self = this, done = false;
    function res(v) { if (done) return; done = true; resolveWith(self, v); }
    function rej(e) { if (done) return; done = true; settle(self, 2, e); }
    try { executor(res, rej); } catch (e) { rej(e); }
  }
  function settle(p, state, value) {
    if (p._s !== 0) return;
    p._s = state; p._v = value;
    var hs = p._h; p._h = null;
    for (var i = 0; i < hs.length; i++) schedule(p, hs[i]);
  }
  function resolveWith(p, x) {
    if (x === p) { settle(p, 2, new TypeError('Promise tidak boleh menyelesaikan dirinya sendiri')); return; }
    if (x !== null && (typeof x === 'object' || typeof x === 'function')) {
      var then;
      try { then = x.then; } catch (e) { settle(p, 2, e); return; }
      if (typeof then === 'function') {
        enqueue(function () {
          var once = false;
          try {
            then.call(x,
              function (v) { if (once) return; once = true; resolveWith(p, v); },
              function (e) { if (once) return; once = true; settle(p, 2, e); });
          } catch (e) { if (!once) { once = true; settle(p, 2, e); } }
        });
        return;
      }
    }
    settle(p, 1, x);
  }
  function schedule(p, h) {
    enqueue(function () {
      var cb = p._s === 1 ? h.onF : h.onR;
      if (typeof cb !== 'function') {
        if (p._s === 1) h.resolve(p._v); else h.reject(p._v);
        return;
      }
      try { h.resolve(cb(p._v)); } catch (e) { h.reject(e); }
    });
  }
  SyncPromise.prototype.then = function (onF, onR) {
    var child = new SyncPromise(function () {});
    var h = {
      onF: onF, onR: onR,
      resolve: function (v) { resolveWith(child, v); },
      reject: function (e) { settle(child, 2, e); },
    };
    if (this._s === 0) this._h.push(h); else schedule(this, h);
    return child;
  };
  SyncPromise.prototype['catch'] = function (onR) { return this.then(undefined, onR); };
  SyncPromise.prototype['finally'] = function (fn) {
    return this.then(
      function (v) { return SyncPromise.resolve(fn()).then(function () { return v; }); },
      function (e) { return SyncPromise.resolve(fn()).then(function () { throw e; }); });
  };
  SyncPromise.resolve = function (v) { return v instanceof SyncPromise ? v : new SyncPromise(function (r) { r(v); }); };
  SyncPromise.reject = function (e) { return new SyncPromise(function (_, r) { r(e); }); };
  SyncPromise.all = function (list) {
    return new SyncPromise(function (resolve, reject) {
      var items = Array.prototype.slice.call(list), out = new Array(items.length), left = items.length;
      if (!left) { resolve(out); return; }
      items.forEach(function (it, i) {
        SyncPromise.resolve(it).then(function (v) { out[i] = v; if (--left === 0) resolve(out); }, reject);
      });
    });
  };
  SyncPromise.allSettled = function (list) {
    return SyncPromise.all(Array.prototype.slice.call(list).map(function (it) {
      return SyncPromise.resolve(it).then(
        function (value) { return { status: 'fulfilled', value: value }; },
        function (reason) { return { status: 'rejected', reason: reason }; });
    }));
  };
  SyncPromise.race = function (list) {
    return new SyncPromise(function (resolve, reject) {
      Array.prototype.slice.call(list).forEach(function (it) { SyncPromise.resolve(it).then(resolve, reject); });
    });
  };
  SyncPromise.any = function (list) {
    return new SyncPromise(function (resolve, reject) {
      var items = Array.prototype.slice.call(list), errs = [], left = items.length;
      if (!left) { reject(new Error('Semua Promise ditolak')); return; }
      items.forEach(function (it, i) {
        SyncPromise.resolve(it).then(resolve, function (e) { errs[i] = e; if (--left === 0) reject(new Error('Semua Promise ditolak')); });
      });
    });
  };
  global.Promise = SyncPromise;

  global.setTimeout = function (fn, ms) {
    var args = Array.prototype.slice.call(arguments, 2), id = timerSeq++;
    timers.push({ id: id, due: Date.now() + (+ms || 0), fn: fn, args: args });
    return id;
  };
  global.clearTimeout = function (id) { timers = timers.filter(function (t) { return t.id !== id; }); };
  global.setInterval = function () { return 0; }; // tidak didukung
  global.clearInterval = function () {};
  global.queueMicrotask = function (fn) { enqueue(fn); };

  // ---------------------------------------------------------------- console
  function fmt(args) {
    return Array.prototype.map.call(args, function (a) {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }).join(' ');
  }
  global.console = {
    log: function () {}, debug: function () {}, info: function () {},
    warn: function () { if (HOST.log) HOST.log('warn', fmt(arguments)); },
    error: function () { if (HOST.log) HOST.log('error', fmt(arguments)); },
  };

  // ---------------------------------------------------------------- base64 / UTF-8
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var B64REV = {};
  for (var bi = 0; bi < B64.length; bi++) B64REV[B64.charAt(bi)] = bi;
  function bytesToB64(u8) {
    var out = [], chunk = '';
    for (var i = 0; i < u8.length; i += 3) {
      var a = u8[i], b = i + 1 < u8.length ? u8[i + 1] : 0, c = i + 2 < u8.length ? u8[i + 2] : 0;
      chunk += B64.charAt(a >> 2) + B64.charAt(((a & 3) << 4) | (b >> 4)) +
        (i + 1 < u8.length ? B64.charAt(((b & 15) << 2) | (c >> 6)) : '=') +
        (i + 2 < u8.length ? B64.charAt(c & 63) : '=');
      if (chunk.length > 8000) { out.push(chunk); chunk = ''; }
    }
    out.push(chunk);
    return out.join('');
  }
  function b64ToBytes(s) {
    s = String(s).replace(/[\s=]+/g, '');
    var n = Math.floor(s.length * 3 / 4), u8 = new Uint8Array(n), p = 0;
    for (var i = 0; i < s.length; i += 4) {
      var a = B64REV[s.charAt(i)], b = B64REV[s.charAt(i + 1)];
      var c = B64REV[s.charAt(i + 2)], d = B64REV[s.charAt(i + 3)];
      if (p < n) u8[p++] = (a << 2) | (b >> 4);
      if (c !== undefined && p < n) u8[p++] = ((b & 15) << 4) | (c >> 2);
      if (d !== undefined && p < n) u8[p++] = ((c & 3) << 6) | d;
    }
    return u8;
  }
  function utf8Encode(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
        var lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); i++; }
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return new Uint8Array(out);
  }
  function utf8Decode(u8) {
    var out = [], chunk = [], i = 0;
    if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) i = 3;
    while (i < u8.length) {
      var b = u8[i++], cp;
      if (b < 0x80) cp = b;
      else if (b >= 0xc2 && b < 0xe0 && i < u8.length) cp = ((b & 31) << 6) | (u8[i++] & 63);
      else if (b >= 0xe0 && b < 0xf0 && i + 1 < u8.length) { cp = ((b & 15) << 12) | ((u8[i] & 63) << 6) | (u8[i + 1] & 63); i += 2; }
      else if (b >= 0xf0 && b < 0xf5 && i + 2 < u8.length) { cp = ((b & 7) << 18) | ((u8[i] & 63) << 12) | ((u8[i + 1] & 63) << 6) | (u8[i + 2] & 63); i += 3; }
      else cp = 0xfffd;
      if (cp >= 0x10000) { cp -= 0x10000; chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); }
      else chunk.push(cp);
      if (chunk.length > 8000) { out.push(String.fromCharCode.apply(null, chunk)); chunk = []; }
    }
    if (chunk.length) out.push(String.fromCharCode.apply(null, chunk));
    return out.join('');
  }
  global.btoa = function (s) {
    s = String(s); var u8 = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 255;
    return bytesToB64(u8);
  };
  global.atob = function (s) {
    var u8 = b64ToBytes(s), out = '';
    for (var i = 0; i < u8.length; i++) out += String.fromCharCode(u8[i]);
    return out;
  };

  function toU8(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer instanceof ArrayBuffer) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    return new Uint8Array(0);
  }
  function TextDecoder(label) { this.encoding = String(label || 'utf-8').toLowerCase().trim(); }
  TextDecoder.prototype.decode = function (input) {
    if (input === undefined) return '';
    var id = input.__bodyId;
    if (id === undefined && input.buffer) id = input.buffer.__bodyId;
    var enc = this.encoding;
    if (id !== undefined && HOST.bodyText && toU8(input).byteLength === input.__bodyLen) return HOST.bodyText(id, enc);
    var u8 = toU8(input);
    if (enc === 'utf-8' || enc === 'utf8' || enc === 'unicode-1-1-utf-8') return utf8Decode(u8);
    if (HOST.decode) return HOST.decode(bytesToB64(u8), enc);
    return utf8Decode(u8);
  };
  function TextEncoder() { this.encoding = 'utf-8'; }
  TextEncoder.prototype.encode = function (s) { return utf8Encode(String(s === undefined ? '' : s)); };
  global.TextDecoder = TextDecoder; global.TextEncoder = TextEncoder;

  // ---------------------------------------------------------------- Buffer (secukupnya)
  function Buffer() {}
  Buffer.from = function (v, enc) {
    var u8;
    if (typeof v === 'string') {
      enc = (enc || 'utf8').toLowerCase();
      if (enc === 'base64') u8 = b64ToBytes(v);
      else if (enc === 'hex') { u8 = new Uint8Array(v.length >> 1); for (var i = 0; i < u8.length; i++) u8[i] = parseInt(v.substr(i * 2, 2), 16); }
      else if (enc === 'latin1' || enc === 'binary') { u8 = new Uint8Array(v.length); for (var j = 0; j < v.length; j++) u8[j] = v.charCodeAt(j) & 255; }
      else u8 = utf8Encode(v);
    } else if (v instanceof ArrayBuffer) u8 = new Uint8Array(v.slice(0));
    else if (v && v.buffer instanceof ArrayBuffer) u8 = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
    else u8 = Uint8Array.from(v || []);
    return decorate(u8);
  };
  Buffer.alloc = function (n) { return decorate(new Uint8Array(n)); };
  Buffer.isBuffer = function (b) { return !!(b && b.__isBuffer); };
  Buffer.concat = function (list) {
    var n = 0; list.forEach(function (b) { n += b.length; });
    var out = new Uint8Array(n), p = 0;
    list.forEach(function (b) { out.set(b, p); p += b.length; });
    return decorate(out);
  };
  Buffer.byteLength = function (s) { return utf8Encode(String(s)).length; };
  function decorate(u8) {
    u8.__isBuffer = true;
    u8.toString = function (enc) {
      enc = (enc || 'utf8').toLowerCase();
      if (enc === 'base64') return bytesToB64(u8);
      if (enc === 'hex') { var s = ''; for (var i = 0; i < u8.length; i++) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16); return s; }
      if (enc === 'latin1' || enc === 'binary') { var r = ''; for (var j = 0; j < u8.length; j++) r += String.fromCharCode(u8[j]); return r; }
      return utf8Decode(u8);
    };
    return u8;
  }
  global.Buffer = Buffer;

  // ---------------------------------------------------------------- URLSearchParams
  function enc(s) {
    return encodeURIComponent(s).replace(/%20/g, '+').replace(/[!'()~]/g, function (c) {
      return '%' + c.charCodeAt(0).toString(16).toUpperCase();
    });
  }
  function dec(s) {
    s = s.replace(/\+/g, ' ');
    try { return decodeURIComponent(s); } catch (e) { return s; }
  }
  function URLSearchParams(init) {
    this._l = [];
    if (init === undefined || init === null) return;
    if (typeof init === 'string') {
      if (init.charAt(0) === '?') init = init.slice(1);
      if (init) init.split('&').forEach(function (kv) {
        if (!kv) return;
        var i = kv.indexOf('=');
        this._l.push(i < 0 ? [dec(kv), ''] : [dec(kv.slice(0, i)), dec(kv.slice(i + 1))]);
      }, this);
    } else if (init instanceof URLSearchParams) {
      this._l = init._l.map(function (p) { return [p[0], p[1]]; });
    } else if (typeof init[Symbol.iterator] === 'function') {
      for (var it of init) this._l.push([String(it[0]), String(it[1])]);
    } else {
      Object.keys(init).forEach(function (k) { this._l.push([k, String(init[k])]); }, this);
    }
  }
  var USP = URLSearchParams.prototype;
  USP.append = function (k, v) { this._l.push([String(k), String(v)]); this._u && this._u(); };
  USP['delete'] = function (k) { this._l = this._l.filter(function (p) { return p[0] !== k; }); this._u && this._u(); };
  USP.get = function (k) { for (var i = 0; i < this._l.length; i++) if (this._l[i][0] === k) return this._l[i][1]; return null; };
  USP.getAll = function (k) { return this._l.filter(function (p) { return p[0] === k; }).map(function (p) { return p[1]; }); };
  USP.has = function (k) { return this._l.some(function (p) { return p[0] === k; }); };
  USP.set = function (k, v) {
    k = String(k); v = String(v);
    var found = false, out = [];
    this._l.forEach(function (p) {
      if (p[0] === k) { if (!found) { out.push([k, v]); found = true; } } else out.push(p);
    });
    if (!found) out.push([k, v]);
    this._l = out; this._u && this._u();
  };
  USP.sort = function () { this._l.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; }); this._u && this._u(); };
  USP.forEach = function (cb, t) { this._l.forEach(function (p) { cb.call(t, p[1], p[0], this); }, this); };
  USP.keys = function () { return this._l.map(function (p) { return p[0]; })[Symbol.iterator](); };
  USP.values = function () { return this._l.map(function (p) { return p[1]; })[Symbol.iterator](); };
  USP.entries = function () { return this._l.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); };
  USP[Symbol.iterator] = USP.entries;
  USP.toString = function () { return this._l.map(function (p) { return enc(p[0]) + '=' + enc(p[1]); }).join('&'); };
  Object.defineProperty(USP, 'size', { get: function () { return this._l.length; } });
  global.URLSearchParams = URLSearchParams;

  // ---------------------------------------------------------------- URL
  var DEFAULT_PORT = { 'http:': '80', 'https:': '443', 'ftp:': '21', 'ws:': '80', 'wss:': '443' };
  function parseAbs(str) {
    var m = /^([a-zA-Z][a-zA-Z0-9+.\-]*:)(?:\/\/([^\/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(str);
    if (!m) return null;
    var protocol = m[1].toLowerCase(), auth = m[2], host = '', username = '', password = '', port = '';
    if (auth !== undefined) {
      var at = auth.lastIndexOf('@');
      if (at >= 0) {
        var cred = auth.slice(0, at); auth = auth.slice(at + 1);
        var ci = cred.indexOf(':');
        username = ci < 0 ? cred : cred.slice(0, ci); password = ci < 0 ? '' : cred.slice(ci + 1);
      }
      var pm = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(auth);
      host = pm ? pm[1].toLowerCase() : auth.toLowerCase();
      port = pm && pm[2] ? pm[2] : '';
      if (port === DEFAULT_PORT[protocol]) port = '';
    }
    var path = m[3] || '';
    var special = protocol in DEFAULT_PORT || protocol === 'file:';
    if (special && auth !== undefined && path === '') path = '/';
    return { protocol: protocol, username: username, password: password, hostname: host, port: port,
      pathname: auth !== undefined ? normPath(path) : path, search: m[4] && m[4] !== '?' ? m[4] : '', hash: m[5] && m[5] !== '#' ? m[5] : '', hasAuth: auth !== undefined };
  }
  function normPath(p) {
    var segs = p.split('/'), out = [];
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (s === '..') { if (out.length > 1) out.pop(); if (i === segs.length - 1) out.push(''); }
      else if (s === '.') { if (i === segs.length - 1) out.push(''); }
      else out.push(s);
    }
    var r = out.join('/');
    if (r.charAt(0) !== '/' && p.charAt(0) === '/') r = '/' + r;
    return r;
  }
  function pctEncode(str, re) {
    return str.replace(re, function (ch) { try { return encodeURIComponent(ch); } catch (e) { return '%EF%BF%BD'; } });
  }
  function encPath(x) { return pctEncode(x, /[^\x21-\x7e]|["<>`{}]/gu); }
  function encQuery(x) { return pctEncode(x, /[^\x21-\x7e]|["<>']/gu); }
  function encHash(x) { return pctEncode(x, /[^\x21-\x7e]|["<>`]/gu); }
  function URL(url, base) {
    url = String(url).trim();
    var parts = parseAbs(url);
    if (!parts) {
      if (base === undefined) throw new TypeError('URL tidak valid: ' + url);
      var b = base instanceof URL ? base : new URL(base);
      var rest = url.replace(/[\t\n\r]/g, '');
      var q = null, h = '';
      var hi = rest.indexOf('#'); if (hi >= 0) { h = rest.slice(hi); rest = rest.slice(0, hi); }
      var qi = rest.indexOf('?'); if (qi >= 0) { q = rest.slice(qi); rest = rest.slice(0, qi); }
      parts = { protocol: b.protocol, username: b.username, password: b.password, hostname: b.hostname, port: b.port, hasAuth: true, hash: h === '#' ? '' : h };
      if (rest.indexOf('//') === 0) {
        var again = parseAbs(b.protocol + rest + (q || ''));
        if (!again) throw new TypeError('URL tidak valid: ' + url);
        parts = again; parts.hash = h === '#' ? '' : h;
      } else if (rest === '') {
        parts.pathname = b.pathname; parts.search = q === null ? b.search : (q === '?' ? '' : q);
      } else if (rest.charAt(0) === '/') {
        parts.pathname = normPath(rest); parts.search = q && q !== '?' ? q : '';
      } else {
        var dir = b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1);
        parts.pathname = normPath(dir + rest); parts.search = q && q !== '?' ? q : '';
      }
    }
    parts.pathname = encPath(parts.pathname); parts.search = encQuery(parts.search || ''); parts.hash = encHash(parts.hash || '');
    this.protocol = parts.protocol; this.username = parts.username; this.password = parts.password;
    this.hostname = parts.hostname; this.port = parts.port; this.pathname = parts.pathname;
    this._search = parts.search; this.hash = parts.hash; this._hasAuth = parts.hasAuth;
    var self = this;
    this.searchParams = new URLSearchParams(this._search);
    this.searchParams._u = function () { var s = self.searchParams.toString(); self._search = s ? '?' + s : ''; };
  }
  var UP = URL.prototype;
  Object.defineProperty(UP, 'search', {
    get: function () { return this._search; },
    set: function (v) { v = String(v); this._search = v && v !== '?' ? (v.charAt(0) === '?' ? v : '?' + v) : ''; this.searchParams._l = new URLSearchParams(this._search)._l; },
  });
  Object.defineProperty(UP, 'host', { get: function () { return this.hostname + (this.port ? ':' + this.port : ''); } });
  Object.defineProperty(UP, 'origin', {
    get: function () { return this.protocol in DEFAULT_PORT ? this.protocol + '//' + this.host : 'null'; },
  });
  Object.defineProperty(UP, 'href', {
    get: function () {
      var cred = this.username ? this.username + (this.password ? ':' + this.password : '') + '@' : '';
      return this.protocol + (this._hasAuth ? '//' + cred + this.host : '') + this.pathname + this._search + this.hash;
    },
  });
  UP.toString = function () { return this.href; };
  UP.toJSON = function () { return this.href; };
  global.URL = URL;

  // ---------------------------------------------------------------- Headers / FormData
  function Headers(init) {
    this._m = {};
    if (!init) return;
    var self = this;
    if (init instanceof Headers) init.forEach(function (v, k) { self.append(k, v); });
    else if (Array.isArray(init)) init.forEach(function (p) { self.append(p[0], p[1]); });
    else Object.keys(init).forEach(function (k) { if (init[k] !== undefined && init[k] !== null) self.append(k, init[k]); });
  }
  var HP = Headers.prototype;
  HP.append = function (k, v) { k = String(k).toLowerCase(); v = String(v); this._m[k] = this._m[k] !== undefined ? this._m[k] + ', ' + v : v; };
  HP.set = function (k, v) { this._m[String(k).toLowerCase()] = String(v); };
  HP.get = function (k) { var v = this._m[String(k).toLowerCase()]; return v === undefined ? null : v; };
  HP.has = function (k) { return this._m[String(k).toLowerCase()] !== undefined; };
  HP['delete'] = function (k) { delete this._m[String(k).toLowerCase()]; };
  HP.forEach = function (cb, t) { var m = this._m; Object.keys(m).sort().forEach(function (k) { cb.call(t, m[k], k, this); }, this); };
  HP.entries = function () { var m = this._m; return Object.keys(m).sort().map(function (k) { return [k, m[k]]; })[Symbol.iterator](); };
  HP.keys = function () { return Object.keys(this._m).sort()[Symbol.iterator](); };
  HP.values = function () { var m = this._m; return Object.keys(m).sort().map(function (k) { return m[k]; })[Symbol.iterator](); };
  HP[Symbol.iterator] = HP.entries;
  global.Headers = Headers;

  function FormData() { this._l = []; }
  var FP = FormData.prototype;
  FP.append = function (k, v) { this._l.push([String(k), typeof v === 'object' && v !== null ? v : String(v)]); };
  FP.set = function (k, v) { this['delete'](k); this.append(k, v); };
  FP.get = function (k) { for (var i = 0; i < this._l.length; i++) if (this._l[i][0] === k) return this._l[i][1]; return null; };
  FP.getAll = function (k) { return this._l.filter(function (p) { return p[0] === k; }).map(function (p) { return p[1]; }); };
  FP.has = function (k) { return this._l.some(function (p) { return p[0] === k; }); };
  FP['delete'] = function (k) { this._l = this._l.filter(function (p) { return p[0] !== k; }); };
  FP.forEach = function (cb, t) { this._l.forEach(function (p) { cb.call(t, p[1], p[0], this); }, this); };
  FP.entries = function () { return this._l.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); };
  FP[Symbol.iterator] = FP.entries;
  global.FormData = FormData;
  function encodeMultipart(fd) {
    var boundary = '----HozonBoundary' + Math.random().toString(16).slice(2) + Date.now().toString(16), body = '';
    fd._l.forEach(function (p) {
      body += '--' + boundary + '\r\nContent-Disposition: form-data; name="' + String(p[0]).replace(/"/g, '%22') + '"\r\n\r\n' + p[1] + '\r\n';
    });
    return { type: 'multipart/form-data; boundary=' + boundary, body: body + '--' + boundary + '--\r\n' };
  }

  // ---------------------------------------------------------------- fetch / Response
  function charsetOf(headers) {
    var ct = headers.get('content-type') || '', m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(ct);
    return m ? m[1].toLowerCase() : 'utf-8';
  }
  function Response(info) {
    this.status = info.status; this.statusText = info.statusText || '';
    this.ok = info.status >= 200 && info.status < 300;
    this.url = info.url; this.redirected = !!info.redirected;
    this.headers = new Headers(info.headers || []);
    this._id = info.bodyId; this._used = false;
  }
  var RP = Response.prototype;
  RP.text = function () {
    var self = this;
    return new SyncPromise(function (resolve) {
      self._used = true;
      resolve(self._id === undefined ? '' : HOST.bodyText(self._id, charsetOf(self.headers)));
    });
  };
  RP.json = function () { return this.text().then(function (t) { return JSON.parse(t); }); };
  RP.arrayBuffer = function () {
    var self = this;
    return new SyncPromise(function (resolve) {
      self._used = true;
      var u8 = self._id === undefined ? new Uint8Array(0) : b64ToBytes(HOST.bodyBase64(self._id));
      var buf = u8.buffer.byteLength === u8.length ? u8.buffer : u8.buffer.slice(0, u8.length);
      buf.__bodyId = self._id; buf.__bodyLen = u8.length;
      resolve(buf);
    });
  };
  RP.clone = function () {
    var r = new Response({ status: this.status, statusText: this.statusText, url: this.url, redirected: this.redirected, headers: [], bodyId: this._id });
    r.headers = new Headers(this.headers); return r;
  };

  function fetch(input, init) {
    return new SyncPromise(function (resolve, reject) {
      try {
        init = init || {};
        var url = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
        url = String(url);
        var method = String(init.method || (input && input.method) || 'GET').toUpperCase();
        var headers = new Headers(init.headers || (input && input.headers));
        var body = init.body, bodyB64;
        if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
          if (body instanceof URLSearchParams) {
            if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
            body = body.toString();
          } else if (body instanceof FormData) {
            var mp = encodeMultipart(body);
            headers.set('content-type', mp.type); body = mp.body;
          } else if (typeof body !== 'string') {
            bodyB64 = bytesToB64(toU8(body)); body = undefined;
          }
        } else { body = undefined; }
        var hs = []; headers.forEach(function (v, k) { hs.push([k, v]); });
        var req = JSON.stringify({ url: url, method: method, headers: hs, body: body, bodyBase64: bodyB64, redirect: init.redirect || 'follow' });
        var out = JSON.parse(HOST.fetch(req));
        if (out.error) {
          var err = new TypeError(out.error); err.kind = out.kind; reject(err); return;
        }
        resolve(new Response(out));
      } catch (e) { reject(e); }
    });
  }
  global.fetch = fetch; global.Response = Response;

  // ---------------------------------------------------------------- localStorage sederhana
  function makeStorage(kind) {
    var mem = {};
    return {
      getItem: function (k) {
        if (HOST.storageGet) { var v = HOST.storageGet(kind, String(k)); return v === undefined ? null : v; }
        return k in mem ? mem[k] : null;
      },
      setItem: function (k, v) { if (HOST.storageSet) HOST.storageSet(kind, String(k), String(v)); else mem[k] = String(v); },
      removeItem: function (k) { if (HOST.storageRemove) HOST.storageRemove(kind, String(k)); else delete mem[k]; },
      clear: function () { if (HOST.storageClear) HOST.storageClear(kind); else mem = {}; },
    };
  }
  global.localStorage = makeStorage('local');
  global.sessionStorage = makeStorage('session');

  // ---------------------------------------------------------------- registry modul + pemanggil plugin
  var registry = {};
  function normName(n) {
    if (registry[n]) return n;
    var m = /(?:^|\/)types\/(constants|filters|plugin|types)$/.exec(n);
    if (m) return 'types/' + m[1];
    m = /^@libs\/(.+)$/.exec(n);
    if (m) return '@libs/' + m[1];
    return n;
  }
  function requireFn(name) {
    var key = normName(name);
    if (registry[key] !== undefined) return registry[key];
    throw new Error('Modul tidak tersedia di runtime: ' + name);
  }
  var plugin = null;
  function errInfo(e) {
    e = e || {};
    return { name: e.name || 'Error', message: String(e.message !== undefined ? e.message : e), kind: e.kind, stack: e.stack ? String(e.stack).slice(0, 2000) : undefined };
  }
  global.__hozon = {
    version: 1,
    register: function (map) { for (var k in map) registry[k] = map[k]; },
    modules: function () { return Object.keys(registry); },
    load: function (code) {
      var module = { exports: {} };
      (new Function('require', 'module', 'exports', code))(requireFn, module, module.exports);
      var inst = module.exports && module.exports['default'] !== undefined ? module.exports['default'] : module.exports;
      if (!inst || typeof inst.popularNovels !== 'function') throw new Error('Berkas bukan plugin yang valid');
      plugin = inst;
      return JSON.stringify({ id: inst.id, name: inst.name, site: inst.site, version: inst.version, hasFilters: inst.filters !== undefined });
    },
    // Menjalankan metode plugin lalu menunggu sampai selesai (semua Promise sinkron).
    invoke: function (method, argsJson) {
      var out = null;
      try {
        if (!plugin || typeof plugin[method] !== 'function') throw new Error('Metode tidak ada: ' + method);
        var args = argsJson ? JSON.parse(argsJson) : [];
        SyncPromise.resolve(plugin[method].apply(plugin, args)).then(
          function (v) { out = { ok: true, value: v === undefined ? null : v }; },
          function (e) { out = { ok: false, error: errInfo(e) }; });
        drain();
      } catch (e) { return JSON.stringify({ ok: false, error: errInfo(e) }); }
      if (out === null) return JSON.stringify({ ok: false, error: { name: 'Error', message: 'Plugin tidak selesai (menunggu sesuatu yang tidak pernah selesai)' } });
      try { return JSON.stringify(out); } catch (e) { return JSON.stringify({ ok: false, error: errInfo(e) }); }
    },
    filters: function () { return plugin && plugin.filters !== undefined ? JSON.stringify(plugin.filters) : 'null'; },
  };
})(globalThis);
