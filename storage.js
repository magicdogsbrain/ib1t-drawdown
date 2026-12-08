/*
 * Browser storage for the dashboard. Everything personal stays in this
 * browser's own storage for this site. Nothing is sent anywhere.
 *
 * - The plan, history, scenarios and activity log are one state object saved
 *   under one key.
 * - With a passphrase set, that object is encrypted with AES-GCM using a key
 *   derived by PBKDF2-SHA256. The passphrase and key are held in memory only.
 * - Backups are the same envelope written to a file you keep.
 *
 * Testable in Node: pass a localStorage-like backend and a WebCrypto object.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Store = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var APP = "ib1t-drawdown", VERSION = 1, ITER = 310000;

  function b64(buf) { var s = "", a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
  function unb64(s) { var b = atob(s), a = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }

  function create(opts) {
    var ls = opts.backend, cr = opts.crypto, prefix = opts.prefix || APP;
    var KEY = prefix + ":state", PRICES = prefix + ":prices", PREFS = prefix + ":prefs";
    var key = null, salt = null; // in memory only

    function canEncrypt() { return !!(cr && cr.subtle); }

    function derive(pass, saltBytes, iter) {
      var enc = new TextEncoder().encode(pass);
      return cr.subtle.importKey("raw", enc, "PBKDF2", false, ["deriveKey"]).then(function (base) {
        return cr.subtle.deriveKey({ name: "PBKDF2", salt: saltBytes, iterations: iter || ITER, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      });
    }

    function seal(obj, k, s) {
      var iv = cr.getRandomValues(new Uint8Array(12));
      var data = new TextEncoder().encode(JSON.stringify(obj));
      return cr.subtle.encrypt({ name: "AES-GCM", iv: iv }, k, data).then(function (ct) {
        return { alg: "AES-GCM-256", kdf: "PBKDF2-SHA256", iter: ITER, salt: b64(s), iv: b64(iv), ct: b64(ct) };
      });
    }

    function open(enc, k) {
      return cr.subtle.decrypt({ name: "AES-GCM", iv: unb64(enc.iv) }, k, unb64(enc.ct)).then(function (pt) {
        return JSON.parse(new TextDecoder().decode(pt));
      });
    }

    function envelope(kind, body) {
      var e = { app: APP, kind: kind, v: VERSION, savedAt: new Date().toISOString() };
      for (var k in body) e[k] = body[k];
      return e;
    }

    function readRaw() {
      var s = ls.getItem(KEY);
      if (!s) return null;
      try { return JSON.parse(s); } catch (e) { return { broken: true }; }
    }

    return {
      canEncrypt: canEncrypt,
      isEncrypted: function () { var r = readRaw(); return !!(r && r.enc); },
      isUnlocked: function () { return !!key; },

      // { status: "empty" | "plain" | "locked" | "broken", state }
      load: function () {
        var r = readRaw();
        if (!r) return { status: "empty" };
        if (r.broken || r.app !== APP) return { status: "broken" };
        if (r.enc) return { status: "locked" };
        return { status: "plain", state: r.state };
      },

      unlock: function (pass) {
        var r = readRaw();
        if (!r || !r.enc) return Promise.reject(new Error("Nothing is locked."));
        var s = unb64(r.enc.salt);
        return derive(pass, s, r.enc.iter).then(function (k) {
          return open(r.enc, k).then(function (state) { key = k; salt = s; return state; }, function () { throw new Error("That passphrase does not open the saved plan."); });
        });
      },

      save: function (state) {
        if (key) return seal(state, key, salt).then(function (enc) { ls.setItem(KEY, JSON.stringify(envelope("state", { enc: enc }))); });
        ls.setItem(KEY, JSON.stringify(envelope("state", { state: state })));
        return Promise.resolve();
      },

      setPassphrase: function (pass, state) {
        if (!canEncrypt()) return Promise.reject(new Error("This browser cannot encrypt here. Use a https:// or localhost address."));
        if (!pass || pass.length < 8) return Promise.reject(new Error("Use at least 8 characters."));
        var s = cr.getRandomValues(new Uint8Array(16));
        var self = this;
        return derive(pass, s).then(function (k) { key = k; salt = s; return self.save(state); });
      },

      removePassphrase: function (state) { key = null; salt = null; return this.save(state); },

      lock: function () { key = null; salt = null; },

      // Re-read after another tab saved. Uses the key already in memory.
      reload: function () {
        var r = readRaw();
        if (!r) return Promise.resolve({ status: "empty" });
        if (!r.enc) return Promise.resolve({ status: "plain", state: r.state });
        if (!key) return Promise.resolve({ status: "locked" });
        return open(r.enc, key).then(function (state) { return { status: "plain", state: state }; }, function () { key = null; return { status: "locked" }; });
      },

      // Backup file text. With pass, the file is encrypted with that passphrase.
      exportText: function (state, pass) {
        if (!pass) return Promise.resolve(JSON.stringify(envelope("backup", { state: state }), null, 1));
        var s = cr.getRandomValues(new Uint8Array(16));
        return derive(pass, s).then(function (k) { return seal(state, k, s); }).then(function (enc) {
          return JSON.stringify(envelope("backup", { enc: enc }), null, 1);
        });
      },

      // What a file holds: { kind: "backup", state } | { kind: "backup-locked", enc }
      // | { kind: "config", config }. Throws on anything else.
      readImport: function (text) {
        var o;
        try { o = JSON.parse(text); } catch (e) { throw new Error("That file is not JSON."); }
        if (o && o.app === APP && o.enc) return { kind: "backup-locked", enc: o.enc, savedAt: o.savedAt };
        if (o && o.app === APP && o.state) return { kind: "backup", state: o.state, savedAt: o.savedAt };
        if (o && typeof o === "object" && ("monthlyAmount" in o || "entryPrice" in o)) return { kind: "config", config: o };
        throw new Error("That file is not a backup from this dashboard or a config.json.");
      },

      openImport: function (enc, pass) {
        return derive(pass, unb64(enc.salt), enc.iter).then(function (k) { return open(enc, k); }).catch(function () { throw new Error("That passphrase does not open the backup."); });
      },

      // Price cache: public market data, kept plain so the page works before unlock.
      loadPrices: function () { try { return JSON.parse(ls.getItem(PRICES) || "null"); } catch (e) { return null; } },
      savePrices: function (p) { try { ls.setItem(PRICES, JSON.stringify(p)); } catch (e) {} },

      // Display preferences only (theme). Nothing personal.
      loadPrefs: function () { try { return JSON.parse(ls.getItem(PREFS) || "{}") || {}; } catch (e) { return {}; } },
      savePrefs: function (p) { try { ls.setItem(PREFS, JSON.stringify(p)); } catch (e) {} },

      bytes: function () { var n = 0; [KEY, PRICES, PREFS].forEach(function (k) { var v = ls.getItem(k); if (v) n += (k.length + v.length) * 2; }); return n; },

      wipe: function () { key = null; salt = null; [KEY, PRICES, PREFS].forEach(function (k) { ls.removeItem(k); }); },

      KEY: KEY
    };
  }

  return { create: create, APP: APP };
});
