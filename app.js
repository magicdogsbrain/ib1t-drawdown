/*
 * IB1T drawdown dashboard.
 * All personal data lives in this browser (see storage.js). The page cannot
 * connect anywhere: index.html sets connect-src 'none'.
 */
(function () {
  "use strict";
  var E = window.Engine, F = E.fmt;
  var store = window.Store.create({ backend: window.localStorage, crypto: window.crypto, prefix: "ib1t-drawdown" });

  var S = null;               // saved state (the plan, history, scenarios, log)
  var prices = { rows: [], fetched: "" };
  var V = null;               // computed view
  var prefs = store.loadPrefs();
  var session = { bannerHidden: false, draft: null, scenDraft: null };
  var idleTimer = null, IDLE_MS = 15 * 60 * 1000;

  var TABS = [
    { id: "overview", label: "Dashboard" },
    { id: "decision", label: "This month" },
    { id: "history", label: "History" },
    { id: "whatif", label: "What-if" },
    { id: "plan", label: "Settings" },
    { id: "rules", label: "How it works" }
  ];

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function pad(n) { return String(n).padStart(2, "0"); }
  function isoToday() { var d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function nowISO() { return new Date().toISOString(); }
  function numIn(s) { if (s == null) return NaN; var t = String(s).replace(/[£,\s]/g, ""); return t === "" ? NaN : Number(t); }
  var dtf = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  var dShortF = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  function when(iso) { try { return dtf.format(new Date(iso)); } catch (e) { return ""; } }
  function whenShort(iso) { try { return dShortF.format(new Date(iso)); } catch (e) { return ""; } }
  function ago(iso) {
    var s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 90) return "just now";
    if (s < 5400) return Math.round(s / 60) + " minutes ago";
    if (s < 129600) return Math.round(s / 3600) + " hours ago";
    return Math.round(s / 86400) + " days ago";
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : (many || one + "s")); }
  function li(l) { return "<li" + (l.level ? ' class="' + l.level + '"' : "") + ">" + esc(l.text) + "</li>"; }
  function pill(level, text) { return '<span class="pill ' + level + '">' + esc(text) + "</span>"; }
  function note(level, html) { return '<div class="note ' + level + '">' + html + "</div>"; }
  function bar(pctVal, cls) { return '<div class="bar ' + (cls || "") + '"><i data-w="' + Math.max(0, Math.min(100, pctVal)).toFixed(1) + '"></i></div>'; }
  function applyBars(root) { root.querySelectorAll(".bar > i[data-w]").forEach(function (i) { i.style.width = i.getAttribute("data-w") + "%"; }); }

  var toastTimer = null;
  function toast(text) {
    var t = $("toast"); t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }

  // Two-step buttons: first press arms, second within 4 s confirms.
  function armed(btn, label, action) {
    if (btn.getAttribute("data-armed") === "1") { btn.removeAttribute("data-armed"); btn.textContent = label; action(); return; }
    btn.setAttribute("data-armed", "1"); btn.textContent = "Press again to confirm";
    setTimeout(function () { if (btn.getAttribute("data-armed") === "1") { btn.removeAttribute("data-armed"); btn.textContent = label; } }, 4000);
  }

  // Simple modal. buttons: [{label, value, primary, danger}].
  // Resolves to { value, inputs } where inputs maps each input's id to its value.
  var dlgResolve = null;
  function dialog(title, bodyHTML, buttons) {
    var d = $("dlg"), f = $("dlg-form");
    if (dlgResolve) { dlgResolve({ value: null, inputs: {} }); dlgResolve = null; }
    f.innerHTML = "<h2>" + esc(title) + "</h2>" + bodyHTML + '<div class="row">' + buttons.map(function (b, i) {
      return '<button type="button" data-dlg="' + i + '" class="' + (b.primary ? "primary" : b.danger ? "danger" : "") + '">' + esc(b.label) + "</button>";
    }).join("") + "</div>";
    return new Promise(function (resolve) {
      dlgResolve = resolve;
      f.querySelectorAll("button[data-dlg]").forEach(function (b) {
        b.addEventListener("click", function () { closeDialog(buttons[+b.getAttribute("data-dlg")].value); });
      });
      d.showModal();
      var first = f.querySelector("input, button.primary"); if (first) first.focus();
    });
  }
  function closeDialog(value) {
    var d = $("dlg"), inputs = {};
    d.querySelectorAll("input").forEach(function (i) { inputs[i.id] = i.value; });
    var r = dlgResolve; dlgResolve = null;
    if (d.open) d.close();
    $("dlg-form").innerHTML = "";
    if (r) r({ value: value, inputs: inputs });
  }
  $("dlg").addEventListener("cancel", function (ev) { ev.preventDefault(); closeDialog(null); });
  $("dlg-form").addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && ev.target.tagName === "INPUT") { ev.preventDefault(); var b = $("dlg-form").querySelector("button.primary"); if (b) b.click(); }
  });

  /* ------------------------------------------------------------------ */
  /* State                                                               */
  /* ------------------------------------------------------------------ */

  function blankState() {
    var t = nowISO();
    return { v: 1, config: E.cleanConfig({}), months: {}, setupDone: false, triggers: [], scenarios: [], log: [],
      ui: { tab: "overview", viewKey: null, lastVisit: null, prevVisit: null, lastExport: null, changes: 0, sim: simDefaults() }, createdAt: t, updatedAt: t };
  }

  function cleanMonth(m) {
    var o = {};
    if (!m || typeof m !== "object") return o;
    ["high", "close", "csh"].forEach(function (k) { var n = Number(m[k]); if (m[k] != null && m[k] !== "" && isFinite(n) && n >= 0) o[k] = n; });
    if (m.fills != null && isFinite(Number(m.fills))) o.fills = Math.max(0, Math.min(12, Math.round(Number(m.fills))));
    if (typeof m.note === "string" && m.note.trim()) o.note = m.note.trim().slice(0, 500);
    if (typeof m.confirmedAt === "string") o.confirmedAt = m.confirmedAt.slice(0, 40);
    if (m.checks && typeof m.checks === "object") { o.checks = {}; Object.keys(m.checks).slice(0, 30).forEach(function (k) { if (/^[a-z0-9]{1,12}$/.test(k) && m.checks[k] === true) o.checks[k] = true; }); }
    return o;
  }

  function cleanState(raw) {
    var s = blankState();
    if (!raw || typeof raw !== "object") return s;
    s.config = E.cleanConfig(raw.config);
    if (raw.months && typeof raw.months === "object") Object.keys(raw.months).forEach(function (k) { if (E.isYM(k)) s.months[k] = cleanMonth(raw.months[k]); });
    s.setupDone = raw.setupDone === true || (E.configProblems(s.config).length === 0);
    if (Array.isArray(raw.triggers)) s.triggers = raw.triggers.slice(0, 30).filter(function (t) { return t && typeof t.text === "string"; }).map(function (t, i) { return { id: String(t.id || "t" + i).slice(0, 20), text: t.text.slice(0, 200), done: t.done === true }; });
    if (Array.isArray(raw.scenarios)) s.scenarios = raw.scenarios.slice(0, 30).filter(function (x) { return x && typeof x.name === "string"; }).map(function (x, i) { return { id: String(x.id || "s" + i).slice(0, 20), name: x.name.slice(0, 60), config: E.cleanConfig(x.config), createdAt: String(x.createdAt || "") }; });
    if (Array.isArray(raw.log)) s.log = raw.log.slice(0, 300).filter(function (l) { return l && typeof l.text === "string"; }).map(function (l) { return { at: String(l.at || ""), text: l.text.slice(0, 300) }; });
    var u = raw.ui || {};
    s.ui.tab = u.tab === "data" ? "plan" : TABS.some(function (t) { return t.id === u.tab; }) ? u.tab : "overview";
    s.ui.viewKey = E.isYM(u.viewKey) ? u.viewKey : null;
    ["lastVisit", "prevVisit", "lastExport"].forEach(function (k) { if (typeof u[k] === "string") s.ui[k] = u[k]; });
    s.ui.changes = Math.max(0, Math.round(Number(u.changes) || 0));
    s.ui.sim = cleanSim(u.sim);
    s.createdAt = String(raw.createdAt || s.createdAt); s.updatedAt = String(raw.updatedAt || s.updatedAt);
    return s;
  }

  var saving = Promise.resolve(), generation = 0;
  function persist() {
    S.updatedAt = nowISO();
    var snap = clone(S), gen = generation;
    // A save queued before an erase must not write the data back.
    saving = saving.then(function () { if (gen === generation) return store.save(snap); }).catch(function (e) { toast("Could not save in this browser: " + (e && e.message || e)); });
    requestPersist();
    return saving;
  }
  // Record something the user did, save, re-render.
  function commit(text, opts) {
    if (text) { S.log.unshift({ at: nowISO(), text: text }); if (S.log.length > 300) S.log.length = 300; }
    if (!(opts && opts.quiet)) S.ui.changes++;
    persist(); render();
  }

  var persistAsked = false;
  function requestPersist() {
    if (persistAsked || !navigator.storage || !navigator.storage.persist) return;
    persistAsked = true;
    navigator.storage.persisted().then(function (p) { if (!p) navigator.storage.persist(); }).catch(function () {});
  }

  /* ------------------------------------------------------------------ */
  /* Prices: the site's file, merged with this browser's cached copy     */
  /* ------------------------------------------------------------------ */

  function loadPrices() {
    var file = window.IB1T_PRICES || null, cached = store.loadPrices();
    // The price file wins whenever it loaded: it can drop or correct days (a
    // part day saved before the London close, say), and merging the cache in
    // would keep the bad row for ever. The cache is only a fallback.
    var useFile = !!(file && Array.isArray(file.rows) && file.rows.length);
    var src = useFile ? file : cached;
    var rows = E.cleanRows(src && src.rows);
    var fetched = (src && src.fetched) || "";
    var derived = (src && src.derived) || [];
    prices = { rows: rows, fetched: fetched, source: (src && src.source) || "", derived: Array.isArray(derived) ? derived.filter(E.isYMD) : [] };
    if (rows.length) store.savePrices(prices);
  }

  /* ------------------------------------------------------------------ */
  /* Compute                                                             */
  /* ------------------------------------------------------------------ */

  function compute() {
    var today = isoToday();
    var problems = E.configProblems(S.config);
    var v = { today: today, problems: problems, ready: problems.length === 0 };
    if (!v.ready) return v;
    var cfg = v.cfg = E.fromConfig(S.config);
    v.bought = !!(cfg.entryDate && cfg.firstMonth);
    v.res = E.replay(cfg, S.months, prices, today);
    v.st = v.res.st;
    var last = prices.rows[prices.rows.length - 1];
    var lastRec = v.res.recs[v.res.recs.length - 1];
    // Before the price file has a day after the purchase, value the shares at
    // the price paid, not at an older close from before the purchase.
    v.ref = !v.bought || !last || last.d <= cfg.entryDate ? { p: cfg.p0, why: "your entry price" }
      : lastRec && lastRec.close > 0 && (!last || last.d.slice(0, 7) <= E.monthKey(cfg, lastRec.k)) ? { p: lastRec.close, why: "the " + E.monthName(cfg, lastRec.k) + " close" }
      : last ? { p: last.c, why: "the close on " + E.niceDate(last.d) } : { p: cfg.p0, why: "your entry price" };
    v.status = E.status(cfg, v.st);
    v.unconfirmed = v.res.recs.filter(function (r) { var it = v.res.items[r.k - 1]; return !it.confirmed; });
    v.soFar = v.bought ? E.monthSoFar(cfg, v.st, prices.rows, today) : null;
    if (v.bought && !v.res.done) {
      v.nextDue = E.decisionISO(cfg, v.st.m + 1);
      v.daysToNext = E.daysBetween(today, v.nextDue);
    }
    return v;
  }

  function itemOf(k) { return V.res.items[k - 1]; }
  function recByKey(key) { var out = null; V.res.recs.forEach(function (r) { if (E.monthKey(V.cfg, r.k) === key) out = r; }); return out; }
  // Which decision the This month tab shows: chosen, else the earliest unconfirmed, else the latest.
  function viewRec() {
    var r = S.ui.viewKey ? recByKey(S.ui.viewKey) : null;
    if (r) return r;
    if (V.unconfirmed.length) return V.unconfirmed[0];
    return V.res.recs[V.res.recs.length - 1] || null;
  }

  /* ------------------------------------------------------------------ */
  /* Render                                                              */
  /* ------------------------------------------------------------------ */

  function render() {
    V = compute();
    renderHeader(); renderTabs();
    var tab = S.ui.tab;
    ({ overview: renderOverview, decision: renderDecision, history: renderHistory, whatif: renderWhatIf, plan: renderPlan, rules: renderRules })[tab]();
    TABS.forEach(function (t) { $("tab-" + t.id).hidden = t.id !== tab; });
    applyBars($("tab-" + tab));
    renderFooter();
  }

  function renderHeader() {
    var meta = [], cfg = V.cfg;
    $("hd-title").textContent = (cfg ? cfg.ticker : (S.config.ticker || "IB1T")) + " drawdown";
    $("hd-eyebrow").textContent = cfg ? "SIPP drawdown · " + cfg.ticker + " ladder with " + cfg.cashName + " buffer" : "SIPP drawdown";
    if (!V.ready) meta.push(pill("plain", "Set up your plan"));
    else if (!V.bought) meta.push(pill("plain", "Not bought yet"));
    else {
      var tot = E.total(cfg);
      meta.push('<span class="small">' + (V.res.done ? "All " + tot + " payments worked out" : "Payment " + (V.st.m + 1) + " of " + tot) + "</span>");
      meta.push(pill(V.status.level, V.status.text));
      if (V.unconfirmed.length) meta.push(pill("warn", V.unconfirmed.length === 1 ? "1 decision to confirm" : V.unconfirmed.length + " decisions to confirm"));
      else if (V.nextDue) meta.push('<span class="small muted">Next decision ' + esc(E.niceDate(V.nextDue)) + (V.daysToNext > 0 ? ", in " + V.daysToNext + (V.daysToNext === 1 ? " day" : " days") : "") + "</span>");
    }
    $("hd-meta").innerHTML = meta.join("");
    $("btn-lock").hidden = !store.isUnlocked();
    $("btn-theme").textContent = "Theme: " + (prefs.theme || "auto");
  }

  function renderTabs() {
    var dots = { decision: V.ready && V.unconfirmed && V.unconfirmed.length > 0, plan: backupDue() };
    $("tabs").innerHTML = TABS.map(function (t) {
      return '<button type="button" role="tab" id="t-' + t.id + '" aria-controls="tab-' + t.id + '" aria-selected="' + (S.ui.tab === t.id) + '" data-tab="' + t.id + '">' + esc(t.label) + (dots[t.id] ? '<span class="dot" aria-label="needs attention"></span>' : "") + "</button>";
    }).join("");
  }

  function backupDue() {
    if (!S.setupDone) return false;
    if (!S.ui.lastExport) return S.ui.changes >= 3;
    return S.ui.changes >= 5 || (S.ui.changes > 0 && (Date.now() - new Date(S.ui.lastExport).getTime()) > 30 * 864e5);
  }

  function renderFooter() {
    var enc = store.isEncrypted();
    $("ft-store").textContent = S.setupDone ? "Saved in this browser only" + (enc ? ", encrypted with your passphrase." : ". Not encrypted: set a passphrase under Settings if others use this computer.") : "Nothing saved yet.";
    var last = prices.rows[prices.rows.length - 1];
    $("ft-prices").textContent = last ? "Prices: " + (prices.source || "daily feed") + ", " + prices.rows.length + " trading days to " + E.niceDate(last.d) + ", fetched " + E.niceDate(prices.fetched) + "." : "Prices: none loaded. Enter each month's high and close by hand on the This month tab.";
  }

  /* ---------------- Overview ---------------- */

  function welcomeBanner() {
    if (session.bannerHidden || !S.ui.prevVisit) return "";
    var prev = S.ui.prevVisit;
    if (Date.now() - new Date(prev).getTime() < 10 * 60 * 1000) return "";
    var parts = ["<strong>Welcome back.</strong> Your last visit was " + esc(when(prev)) + "."];
    if (S.log[0]) parts.push("The last thing you did: " + esc(S.log[0].text) + " (" + esc(ago(S.log[0].at)) + ").");
    var since = [], prevDay = prev.slice(0, 10);
    var newRows = prices.rows.filter(function (r) { return r.d >= prevDay; });
    if (newRows.length) since.push("prices for " + newRows.length + (newRows.length === 1 ? " trading day" : " trading days") + " up to " + E.niceDate(newRows[newRows.length - 1].d));
    if (V.ready && V.bought) {
      var fresh = V.unconfirmed.filter(function (r) { return E.decisionISO(V.cfg, r.k) > prevDay; });
      if (fresh.length) since.push(fresh.length === 1 ? "the " + E.decisionDate(V.cfg, fresh[0].k) + " decision is ready" : fresh.length + " decisions are ready");
      if (V.soFar && V.soFar.touched.length) since.push("rung 1 at " + F.px(V.soFar.touched[0].price) + " has been reached this month");
    }
    if (since.length) parts.push("Since then: " + esc(since.join("; ")) + ".");
    return note("info", '<div class="row spread"><span>' + parts.join(" ") + '</span><button type="button" class="link" data-act="hide-banner">Dismiss</button></div>');
  }

  function renderOverview() {
    var h = [];
    h.push(welcomeBanner());
    if (!S.setupDone || !V.ready) { $("tab-overview").innerHTML = '<div class="stack">' + h.join("") + stepperHTML(1) + setupCard() + "</div>"; return; }
    var cfg = V.cfg, st = V.st;
    if (!V.bought) { $("tab-overview").innerHTML = '<div class="stack">' + h.join("") + stepperHTML(2) + startHTML() + "</div>"; wireChart(); return; }
    var anyConfirmed = V.res.items.some(function (it) { return it.confirmed; });
    h.push(stepperHTML(anyConfirmed ? 4 : 3));
    if (backupDue()) h.push(note("warn", "You have made " + S.ui.changes + " changes since your last backup" + (S.ui.lastExport ? " on " + esc(when(S.ui.lastExport)) : "") + ". Browser data can be lost if the browser is cleared. " + '<button type="button" class="link" data-act="go" data-tab="plan" data-focus="your-data">Save a backup</button>'));
    h.push('<div class="stack">');
    var justBought = !anyConfirmed && !V.unconfirmed.length && !V.res.pending && !V.res.done;
    h.push(justBought ? placeOrdersHero() : nextStepCard());
    h.push(tilesHTML());
    h.push('<div class="grid two"><div class="col">');
    h.push(chartCard());
    h.push('</div><div class="col">');
    if (V.bought && V.soFar && !V.res.done) h.push(soFarCard());
    if (!V.res.done && !justBought) h.push(ordersCard(anyConfirmed));
    h.push(outlookCard());
    h.push(recentCard());
    h.push("</div></div></div>");
    $("tab-overview").innerHTML = h.join("");
    wireChart();
  }

  function setupCard() {
    return '<section class="card hero stack"><p class="kicker">Get started</p><h2>Set up your drawdown plan</h2>' +
      '<p>This dashboard works out each monthly decision under your ladder rules, keeps your history, and remembers where you left off.</p>' +
      note("info", "<strong>Private by design.</strong> Everything you enter is kept in this browser only. The page is not allowed to connect to the internet, so nothing is sent anywhere. You can save a backup file to move it to another browser.") +
      '<div class="row"><button type="button" class="primary" data-act="go" data-tab="plan">Enter my plan</button><button type="button" data-act="import">Restore a backup or config.json</button></div></section>';
  }

  /* ---------------- Dashboard: where you are, what to buy, how to start ---------------- */

  var STAGES = ["Set your plan", "Buy", "Place your sell orders", "Monthly decisions"];
  function stepperHTML(cur) {
    return '<ol class="stepper" aria-label="Where you are">' + STAGES.map(function (t, i) {
      var n = i + 1, cls = n < cur ? "done" : n === cur ? "now" : "";
      return '<li class="' + cls + '"' + (n === cur ? ' aria-current="step"' : "") + '><span class="n">' + (n < cur ? "✓" : n) + "</span><span>" + esc(t) + "</span></li>";
    }).join("") + "</ol>";
  }

  // The plan sized as if bought today at the latest close. Before buying, the
  // share count follows the price; the pound amount hardly changes.
  function todayPlan() {
    var last = prices.rows[prices.rows.length - 1];
    var over = { entryDate: V.today, firstMonth: null };
    var atToday = !!last && !(S.config.sharesHeld > 0);
    if (atToday) over.entryPrice = last.c;
    var c = E.cleanConfig(Object.assign({}, S.config, over));
    if (E.configProblems(c).length) return null;
    return { cfg: E.fromConfig(c), last: last, atToday: atToday };
  }

  function bigTile(k, v, s, cls) { return '<div class="big ' + (cls || "") + '"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span><span class="s">' + s + "</span></div>"; }

  function startHTML() {
    var tp = todayPlan(), cfg = tp ? tp.cfg : V.cfg, T = cfg.ticker, C = cfg.cashName, tot = E.total(cfg);
    var ib = cfg.shares0 * cfg.p0, all = ib + cfg.csh0, lad = E.ladder(cfg, E.init(cfg), 1);
    var priceWhy = tp && tp.atToday ? "at " + F.px(cfg.p0) + ", the close on " + esc(E.niceDate(tp.last.d)) : "at your entry price of " + F.px(cfg.p0);
    var trig = S.triggers, met = trig.filter(function (x) { return x.done; }).length;
    var h = ['<div class="grid two"><div class="col">'];
    h.push('<section class="card hero stack"><p class="kicker">What you need to buy</p><h2>' + F.gbp0(all) + " in total</h2>");
    h.push('<div class="bigs">' +
      bigTile(T, F.int(cfg.shares0) + " shares", "about " + F.gbp0(ib) + " " + priceWhy) +
      bigTile(C, F.gbp0(cfg.csh0), "your cash buffer. It pays the months the ladder misses, then the last " + cfg.n2) +
      bigTile("It pays", F.gbp0(cfg.W) + " a month", tot + " payments, " + esc(E.decisionDate(cfg, 1)) + " to " + esc(E.decisionDate(cfg, tot)) + " if you buy today", "plain") + "</div>");
    h.push('<p class="small muted">The number of ' + esc(T) + " shares follows the price on the day you buy, but the pound amount hardly changes. These figures update with each day's price.</p></section>");
    h.push('<section class="card stack"><h2>How to start</h2><ol class="steps">');
    h.push('<li class="done"><strong>Your plan is set.</strong> ' + F.gbp0(cfg.W) + " a month for " + tot + " months: " + cfg.n1 + " months selling " + esc(T) + " up a ladder that rises " + cfg.g + "% a month, then " + cfg.n2 + " months paid from " + esc(C) + '. <button type="button" class="link" data-act="go" data-tab="plan">Change</button></li>');
    h.push('<li class="' + (trig.length && met === trig.length ? "done" : "") + '"><strong>Wait for your signal to buy.</strong> ' + (trig.length ? met + " of " + trig.length + " of your conditions met." : "Add any conditions you want met first, or skip this step.") +
      '<details class="small"' + (trig.length ? "" : " open") + "><summary>Your conditions</summary>" + triggersHTML() + "</details></li>");
    h.push("<li><strong>Buy in your SIPP:</strong> " + F.int(cfg.shares0) + " " + esc(T) + " shares and " + F.gbp0(cfg.csh0) + " of " + esc(C) + ".</li>");
    h.push("<li><strong>Record what you bought,</strong> using your real fill price and share count." + buyFormHTML(cfg) + "</li>");
    h.push("<li><strong>Place your " + lad.length + " " + esc(T) + " sell orders</strong> straight after buying. Once you have recorded the purchase, the dashboard works them out again from your real price.</li>");
    h.push("<li><strong>On the 1st of each month,</strong> open <em>This month</em>. It says where the " + F.gbp0(cfg.W) + " comes from and which orders to place next.</li>");
    h.push("</ol></section>");
    h.push('</div><div class="col">');
    h.push('<section class="card"><div class="card-h"><h2>Your first sell orders</h2><span class="small muted">' + (tp && tp.atToday ? "if bought at today's price" : "at your entry price") + "</span></div>" + ticketHTML(cfg, 1, lad) + "</section>");
    h.push(sureCard());
    h.push(chartCard(cfg));
    h.push("</div></div>");
    return h.join("");
  }

  function buyFormHTML(cfg) {
    function fld(id, label, val, type) { return '<div class="field"><label for="' + id + '">' + label + '</label><input id="' + id + '" type="' + (type || "text") + '"' + (type ? "" : ' inputmode="decimal"') + ' value="' + esc(val) + '" autocomplete="off"></div>'; }
    return '<div class="buyform"><div class="form-grid">' +
      fld("buy-date", "Date bought", V.today, "date") +
      fld("buy-price", "Price paid a share (£)", cfg.p0.toFixed(4)) +
      fld("buy-shares", esc(cfg.ticker) + " shares bought", String(cfg.shares0)) +
      fld("buy-cash", esc(cfg.cashName) + " bought (£)", String(Math.round(cfg.csh0))) +
      '</div><p class="err" id="buy-err" hidden></p><div class="row"><button type="button" class="primary" data-act="buy-save">Save my purchase</button><span class="small muted">This starts the plan. You can undo it until you confirm the first decision.</span></div></div>';
  }

  function saveBuy() {
    var err = $("buy-err");
    function fail(t) { err.textContent = t; err.hidden = false; }
    var d = $("buy-date").value, p = numIn($("buy-price").value), n = numIn($("buy-shares").value), c = numIn($("buy-cash").value);
    var T = S.config.ticker || "IB1T", C = S.config.cashName || "cash";
    if (!E.isYMD(d)) return fail("Enter the date you bought.");
    if (d > V.today) return fail("The date is in the future.");
    if (!(p > 0)) return fail("Enter the price you paid a share, for example 4.1234.");
    if (!(n > 0) || Math.round(n) !== n) return fail("Enter the number of shares bought, as a whole number.");
    if (!(c >= 0)) return fail("Enter the amount of " + C + " bought, in pounds.");
    var conf = E.cleanConfig(Object.assign({}, S.config, { entryDate: d, entryPrice: p, sharesHeld: n, cashStart: c, firstMonth: null }));
    var probs = E.configProblems(conf);
    if (probs.length) return fail(probs.join(" "));
    S.config = conf; session.draft = null;
    commit("Recorded the purchase on " + E.niceDate(d) + ": " + F.int(n) + " " + T + " at " + F.px(p) + " and " + F.gbp0(c) + " of " + C + ".");
    window.scrollTo(0, 0); toast("Purchase saved. Now place your sell orders.");
  }

  function undoBuy() {
    S.config = E.cleanConfig(Object.assign({}, S.config, { entryDate: null, firstMonth: null, sharesHeld: null }));
    Object.keys(S.months).forEach(function (k) { if (!S.months[k].confirmedAt) delete S.months[k]; });
    commit("Cleared the purchase: back to not bought.");
  }

  function sureCard() {
    var sim = S.ui.sim, r = sim && sim.last, s = r && r.summary;
    var h = ['<section class="card"><div class="card-h"><h2>How likely is it to pay out?</h2><button type="button" class="link" data-act="go" data-tab="whatif">Test it</button></div>'];
    if (s && s.paths) h.push('<p class="small">Your last test (' + esc(r.name) + ") paid all the months in <strong>" + pc(s.okShare) + "</strong> of " + F.int(s.paths) + " possible bitcoin price paths.</p>" + bar(s.okShare * 100, s.okShare >= 0.8 ? "good" : s.okShare >= 0.6 ? "" : "warn"));
    else h.push('<p class="small">Run your plan through thousands of possible bitcoin price paths, and see what it would take to be 80% sure.</p>');
    h.push("</section>");
    return h.join("");
  }

  function placeOrdersHero() {
    var cfg = V.cfg, k = V.st.m + 1, lad = V.res.ladder;
    return '<section class="card hero stack"><p class="kicker">Do this now</p><h2>Place your ' + lad.length + " " + esc(cfg.ticker) + " sell orders</h2>" +
      "<p>Then there is nothing to do until <strong>" + esc(E.niceDate(V.nextDue)) + "</strong>, when <em>This month</em> works out the first decision. " +
      "Bought " + esc(E.niceDate(cfg.entryDate)) + ": " + F.int(cfg.shares0) + " " + esc(cfg.ticker) + " at " + F.px(cfg.p0) + " and " + F.gbp0(cfg.csh0) + " of " + esc(cfg.cashName) + ".</p>" +
      ticketHTML(cfg, k, lad) +
      '<p class="tiny muted">Not bought after all? <button type="button" class="link" data-act="buy-undo">Clear the purchase</button></p></section>';
  }

  function ordersCard(anyConfirmed) {
    var cfg = V.cfg, k = V.st.m + 1, lad = V.res.ladder;
    var h = ['<section class="card"><div class="card-h"><h2>Sell orders to have in place</h2><button type="button" class="link" data-act="go" data-tab="decision">This month</button></div>'];
    h.push(ticketHTML(cfg, k, lad));
    if (!anyConfirmed) h.push('<p class="tiny muted">Not bought after all? <button type="button" class="link" data-act="buy-undo">Clear the purchase</button></p>');
    h.push("</section>");
    return h.join("");
  }

  function nextStepCard() {
    var cfg = V.cfg, st = V.st, T = cfg.ticker, C = cfg.cashName, h = [];
    if (!V.bought) {
      var lad = E.ladder(cfg, E.init(cfg), 1);
      h.push('<section class="card hero stack"><p class="kicker">Next step</p><h2>Not bought yet</h2>');
      h.push("<p>When you decide to buy, the plan needs <strong class=\"num\">" + F.int(cfg.shares0) + "</strong> " + esc(T) + " at about " + F.px(cfg.p0) + " (" + F.gbp(cfg.shares0 * cfg.p0) + ") and " + F.gbp(cfg.csh0) + " of " + esc(C) + ", " + F.gbp(cfg.shares0 * cfg.p0 + cfg.csh0) + " in total.</p>");
      h.push(triggersHTML());
      h.push('<div class="row"><button type="button" class="primary" data-act="go" data-tab="plan" data-focus="f-entryDate">I have bought: record the purchase</button><button type="button" data-act="go" data-tab="decision">See the starting ticket (' + lad.length + " orders)</button></div></section>");
      return h.join("");
    }
    if (V.res.done) return '<section class="card hero stack"><p class="kicker">Finished</p><h2>All ' + E.total(cfg) + " payments are worked out</h2><p>Total paid " + F.gbp(st.paid) + ". Left over: " + F.gbp(st.csh) + " in " + esc(C) + " and " + F.int(st.shares) + " " + esc(T) + ".</p></section>";
    if (V.unconfirmed.length) {
      var r = V.unconfirmed[0], it = itemOf(r.k), lines = E.actionLines(cfg, r);
      h.push('<section class="card hero stack"><p class="kicker">Action needed</p><h2>Decision for ' + esc(E.decisionDate(cfg, r.k)) + "</h2>");
      if (it.provisional) h.push(note("warn", "These prices were fetched before " + esc(E.monthName(cfg, r.k)) + " ended. Check the high and close before you confirm."));
      h.push('<ul class="lines">' + lines.slice(0, 3).map(li).join("") + "</ul>");
      h.push('<div class="row"><button type="button" class="primary" data-act="open-decision" data-key="' + it.key + '">Check and confirm</button>' + (V.unconfirmed.length > 1 ? '<span class="small muted">' + (V.unconfirmed.length - 1) + " more after this one</span>" : "") + "</div></section>");
      return h.join("");
    }
    if (V.res.pending) {
      var key = E.monthKey(cfg, V.res.pending);
      return '<section class="card hero stack"><p class="kicker">Action needed</p><h2>' + esc(E.ymName(key)) + " needs its prices</h2><p>The month has ended but the price file has no days for it. Enter the month's high and close, or wait for the next price update.</p>" +
        '<div class="row"><button type="button" class="primary" data-act="open-decision" data-key="' + key + '">Enter the prices</button></div></section>';
    }
    var lad2 = V.res.ladder, d = V.daysToNext;
    h.push('<section class="card hero stack"><p class="kicker">Next step</p><h2>' + (d > 0 ? "Nothing to do until " + esc(E.niceDate(V.nextDue)) : "Decision due today") + "</h2>");
    h.push("<p>" + (lad2.length ? "Your " + lad2.length + " " + esc(T) + " limit sell " + (lad2.length === 1 ? "order stays" : "orders stay") + " in place. Rung 1 is " + F.int(lad2[0].shares) + " shares at " + F.px(lad2[0].price) + "." : "No " + esc(T) + " orders are open.") + " The " + esc(E.monthName(cfg, st.m + 1)) + " decision is worked out on " + esc(E.niceDate(V.nextDue)) + ".</p>");
    if (V.soFar && V.soFar.touched.length) h.push(note("good", "<strong>Rung " + (V.soFar.touched.length > 1 ? "1 to " + V.soFar.touched.length : "1") + " reached this month.</strong> The high so far is " + F.px(V.soFar.stats.high) + " on " + esc(E.niceDate(V.soFar.stats.highDate)) + ". A price being reached is not a guaranteed fill: check your account."));
    h.push('<div class="row"><button type="button" data-act="go" data-tab="decision">See the current ticket</button></div></section>');
    return h.join("");
  }

  function triggersHTML() {
    var t = S.triggers, done = t.filter(function (x) { return x.done; }).length;
    var h = ['<fieldset><legend>Your entry conditions' + (t.length ? " · " + done + " of " + t.length + " met" : "") + "</legend>"];
    if (!t.length) h.push('<p class="small muted">Add the conditions you want met before you buy. They are kept in this browser with the rest of your plan.</p>');
    t.forEach(function (x) {
      h.push('<div class="row spread"><label class="check' + (x.done ? " done" : "") + '"><input type="checkbox" data-act="trigger-toggle" data-id="' + esc(x.id) + '"' + (x.done ? " checked" : "") + "><span>" + esc(x.text) + '</span></label><button type="button" class="link" data-act="trigger-del" data-id="' + esc(x.id) + '" aria-label="Remove condition">Remove</button></div>');
    });
    h.push('<div class="row"><div class="field"><label for="trig-new" class="sr">New condition</label><input id="trig-new" type="text" maxlength="200" placeholder="Add a condition"></div><button type="button" data-act="trigger-add">Add</button></div></fieldset>');
    return h.join("").replace("", "");
  }

  function tilesHTML() {
    var cfg = V.cfg, st = V.st, ref = V.ref, tot = E.total(cfg);
    function tile(k, v, s) { return '<div class="tile"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span><span class="s">' + s + "</span></div>"; }
    var bufMonths = st.csh / cfg.W;
    return '<section class="tiles" aria-label="Pot summary">' +
      tile(cfg.ticker + " held", F.int(st.shares), st.shares > 0 ? "about " + F.gbp0(st.shares * ref.p) + " at " + F.px(ref.p) : "all sold") +
      tile(cfg.cashName + " balance", F.gbp0(st.csh), E.capText(st.csh, cfg.cap).replace(/ the £[\d,]+ cap/, " the cap").toLowerCase().replace(/^at/, "At")) +
      tile("Buffer", F.one(bufMonths) + " mo", bar(bufMonths / Math.max(1, cfg.n2) * 100, bufMonths < 2 ? "warn" : "")) +
      tile("Paid out", F.gbp0(st.paid), st.m + " of " + tot + " payments " + bar(st.m / tot * 100, "good")) +
      tile("Pot value", F.gbp0(st.csh + st.shares * ref.p), "at " + esc(ref.why)) +
      "</section>";
  }

  function soFarCard() {
    var cfg = V.cfg, s = V.soFar, h = ['<section class="card"><h2>' + esc(E.ymName(s.key)) + " so far</h2>"];
    if (!s.open.length) { h.push('<p class="small muted">No ' + esc(cfg.ticker) + " orders are open this month.</p></section>"); return h.join(""); }
    var r1 = s.open[0];
    if (!s.stats) { h.push('<p class="small muted">No prices for this month yet. Rung 1 is at ' + F.px(r1.price) + ".</p></section>"); return h.join(""); }
    var hi = s.stats.high, reached = s.touched.length;
    h.push('<div class="meter-row"><span>High so far ' + (s.stats.countedFrom ? "(after " + esc(E.niceDate(s.stats.countedFrom)) + ")" : "") + '</span><span class="num">' + (hi > 0 ? F.px(hi) : "none yet") + "</span>");
    h.push('<span>Rung 1 limit</span><span class="num">' + F.px(r1.price) + "</span>");
    h.push('<span>Last close, ' + esc(E.niceDate(s.stats.last)) + '</span><span class="num">' + F.px(s.stats.close) + "</span></div>");
    var gap = (r1.price / Math.max(hi, 1e-9) - 1) * 100;
    h.push('<div class="stack"><p class="small">' + (reached ? "<strong>Rung 1 reached" + (reached > 1 ? ", and " + (reached - 1) + " more" : "") + ".</strong> Check your account for the fill." : (hi > 0 ? "The high so far is " + F.one(Math.abs(gap)) + "% below rung 1. " : "No trading has counted since you bought yet. ") + "The price needs to rise " + F.one(s.gapPct) + "% from the last close to reach it.") + "</p>" + bar(reached ? 100 : (Math.max(hi, 0) / r1.price) * 100, reached ? "good" : "") + "</div>");
    h.push("</section>");
    return h.join("").replace("", "");
  }

  function outlookCard() {
    var cfg = V.cfg, st = V.st, ref = V.ref, h = ['<section class="card"><div class="card-h"><h2>Outlook from here</h2><button type="button" class="link" data-act="go" data-tab="whatif">More what-ifs</button></div>'];
    if (V.res.done) return h.join("") + '<p class="small">Finished.</p></section>';
    var rates = [cfg.g, 2, 0, -2].filter(function (g, i, a) { return a.indexOf(g) === i; });
    h.push('<div class="tablewrap"><table><thead><tr><th>Price a month</th><th>Paid in full</th><th>Level supported</th></tr></thead><tbody>');
    rates.forEach(function (g) {
      var sim = E.simulate(cfg, st, ref.p, g, 0.01), lvl = E.supportable(cfg, st, ref.p, g);
      h.push("<tr><td>" + (g === 0 ? "Flat" : F.pct(g, 0)) + (g === cfg.g ? ' <span class="badge">plan</span>' : "") + '</td><td class="num">' + sim.paidFull + " of " + sim.left + (sim.paidFull < sim.left ? ' <span class="badge warn">short</span>' : "") + '</td><td class="num">' + F.gbp0(lvl) + "</td></tr>");
    });
    h.push("</tbody></table></div>");
    h.push('<p class="tiny muted">From ' + F.px(ref.p) + ", " + esc(ref.why) + ". \"Paid in full\" follows your rules with each month's high equal to its close. \"Level supported\" is the monthly amount the pot could pay every month left, selling at market.</p>");
    if (st.next <= cfg.n1) {
      var need = E.sharesToFinish(cfg, st), spare = st.shares - need;
      h.push('<p class="small">The rest of the ladder needs ' + F.int(need) + " shares. You hold " + F.int(st.shares) + ", " + (spare >= 0 ? F.int(spare) + " spare." : '<span class="badge warn">' + F.int(-spare) + " short</span>") + "</p>");
    }
    h.push("</section>");
    return h.join("");
  }

  function recentCard() {
    var items = S.log.slice(0, 5);
    return '<section class="card"><div class="card-h"><h2>What you did last</h2><button type="button" class="link" data-act="go" data-tab="history">Full log</button></div>' +
      (items.length ? '<ol class="log">' + items.map(function (l) { return '<li><time datetime="' + esc(l.at) + '">' + esc(whenShort(l.at)) + "</time><span>" + esc(l.text) + "</span></li>"; }).join("") + "</ol>" : '<p class="small muted">Nothing yet.</p>') + "</section>";
  }

  /* ---------------- Chart: price against the ladder ---------------- */

  var chartModel = null;
  function chartCard(cfgIn) {
    var cfg = cfgIn || V.cfg, rows = prices.rows;
    if (!rows.length) return '<section class="card"><h2>Price against the ladder</h2><p class="small muted">No prices loaded.</p></section>';
    var W = 720, H = 300, m = { l: 52, r: 16, t: 12, b: 28 };
    var lastD = rows[rows.length - 1].d;
    var start, end, steps = [];
    function dayN(iso) { return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5; }
    function isoOfN(n) { return new Date(n * 864e5).toISOString().slice(0, 10); }
    if (V.bought) {
      start = E.addMonths(cfg.firstMonth, -1) + "-01";
      var showK = Math.min(E.total(cfg), V.st.m + 3);
      end = E.addMonths(E.monthKey(cfg, showK), 1) + "-01";
      // Rung 1 during each judged month, the current month, and a projection.
      V.res.recs.forEach(function (r) { if (r.open.length) steps.push({ k: r.k, p: r.open[0].price, future: false, sold: r.sold.length ? r.sold[0].price : null, it: itemOf(r.k) }); });
      var st = V.st, k = st.m + 1;
      if (V.res.ladder.length && k <= E.total(cfg)) {
        steps.push({ k: k, p: V.res.ladder[0].price, future: false, current: true });
        for (var j = 1; k + j <= showK && st.next + j <= cfg.n1; j++) steps.push({ k: k + j, p: E.glide(cfg, st.next + j), future: true });
      }
    } else {
      var first = rows.length > 90 ? rows[rows.length - 90].d : rows[0].d;
      start = first; var nextM = E.addMonths(lastD.slice(0, 7), 1);
      end = E.addMonths(nextM, 4) + "-01";
      for (var q = 1; q <= 4; q++) steps.push({ ym: E.addMonths(nextM, q - 1), p: E.glide(cfg, q), future: true });
    }
    if (start < rows[0].d) start = rows[0].d;
    var vis = rows.filter(function (r) { return r.d >= start && r.d <= end; });
    var x0 = dayN(start), x1 = Math.max(dayN(end), x0 + 1);
    var lo = Infinity, hi = -Infinity;
    vis.forEach(function (r) { lo = Math.min(lo, r.l); hi = Math.max(hi, r.h); });
    steps.forEach(function (s) { lo = Math.min(lo, s.p); hi = Math.max(hi, s.p); });
    if (cfg.p0) { lo = Math.min(lo, cfg.p0); hi = Math.max(hi, cfg.p0); }
    var padY = (hi - lo) * 0.08 || 0.1; lo -= padY; hi += padY;
    function X(n) { return m.l + (n - x0) / (x1 - x0) * (W - m.l - m.r); }
    function Y(p) { return m.t + (hi - p) / (hi - lo) * (H - m.t - m.b); }
    var s = ['<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-labelledby="chart-t chart-d">'];
    s.push('<title id="chart-t">' + esc(cfg.ticker) + ' price against the ladder</title><desc id="chart-d">Daily closes with the daily range, and the rung 1 limit price for each month.</desc>');
    // Grid and y axis
    var ticks = 5, stepY = niceStep((hi - lo) / ticks), y = Math.ceil(lo / stepY) * stepY;
    s.push('<g class="grid">');
    var ylab = [];
    for (; y <= hi; y += stepY) { s.push('<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + Y(y).toFixed(1) + '" y2="' + Y(y).toFixed(1) + '"/>'); ylab.push('<text x="' + (m.l - 6) + '" y="' + (Y(y) + 4).toFixed(1) + '" text-anchor="end">£' + y.toFixed(stepY < 0.1 ? 2 : 1) + "</text>"); }
    s.push('</g><g class="axis">' + ylab.join(""));
    // x axis: month starts
    var mm = start.slice(0, 7), guard = 0;
    while ((mm + "-01") <= end && guard++ < 60) {
      var n = dayN(mm + "-01");
      if (n >= x0) s.push('<text x="' + X(n).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(E.ymShort(mm).replace(" 20", " ’")) + "</text>");
      mm = E.addMonths(mm, 1);
    }
    s.push("</g>");
    // High-low band
    if (vis.length) {
      var top = vis.map(function (r) { return X(dayN(r.d)).toFixed(1) + "," + Y(r.h).toFixed(1); });
      var bot = vis.slice().reverse().map(function (r) { return X(dayN(r.d)).toFixed(1) + "," + Y(r.l).toFixed(1); });
      s.push('<polygon class="hl" points="' + top.concat(bot).join(" ") + '"/>');
      s.push('<polyline class="price" points="' + vis.map(function (r) { return X(dayN(r.d)).toFixed(1) + "," + Y(r.c).toFixed(1); }).join(" ") + '"/>');
    }
    // Entry price
    if (cfg.p0) { s.push('<line class="entry" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + Y(cfg.p0).toFixed(1) + '" y2="' + Y(cfg.p0).toFixed(1) + '"/>'); }
    // Ladder steps
    var fills = [];
    steps.forEach(function (st2) {
      var ym = st2.ym || E.monthKey(cfg, st2.k), a = dayN(ym + "-01"), b = dayN(E.addMonths(ym, 1) + "-01");
      a = Math.max(a, x0); if (b <= a) return;
      s.push('<line class="ladder' + (st2.future ? " future" : "") + '" x1="' + X(a).toFixed(1) + '" x2="' + X(b).toFixed(1) + '" y1="' + Y(st2.p).toFixed(1) + '" y2="' + Y(st2.p).toFixed(1) + '"/>');
      if (st2.sold) {
        var hd = st2.it && st2.it.stats && st2.it.stats.highDate;
        var fx = hd ? dayN(hd) : (a + b) / 2;
        fills.push('<circle class="fill-mark" cx="' + X(fx).toFixed(1) + '" cy="' + Y(st2.sold).toFixed(1) + '" r="5"><title>Rung filled at ' + F.px(st2.sold) + "</title></circle>");
      }
    });
    s.push(fills.join(""));
    // Today
    var tn = dayN(V.today);
    if (tn > x0 && tn < x1) s.push('<line class="today" x1="' + X(tn).toFixed(1) + '" x2="' + X(tn).toFixed(1) + '" y1="' + m.t + '" y2="' + (H - m.b) + '"/>');
    // Direct labels
    if (vis.length) { var lr = vis[vis.length - 1]; s.push('<text class="lbl" x="' + (X(dayN(lr.d)) + 6).toFixed(1) + '" y="' + (Y(lr.c) + 4).toFixed(1) + '">' + F.px(lr.c) + "</text>"); }
    s.push('<line class="xhair" id="xh" x1="0" x2="0" y1="' + m.t + '" y2="' + (H - m.b) + '" visibility="hidden"/>');
    s.push('<rect id="chart-hit" x="' + m.l + '" y="' + m.t + '" width="' + (W - m.l - m.r) + '" height="' + (H - m.t - m.b) + '" fill="transparent"/>');
    s.push("</svg>");
    chartModel = { vis: vis, steps: steps, X: X, dayN: dayN, isoOfN: isoOfN, x0: x0, x1: x1, W: W, m: m, cfg: cfg };
    var legend = '<div class="legend"><span class="s1">' + esc(cfg.ticker) + ' daily close (shaded: day\'s range)</span><span class="s2">Rung 1 limit' + (V.bought ? "" : " if bought at " + F.px(cfg.p0)) + '</span>' + (V.bought ? '<span class="s3">Filled</span>' : "") + '<span class="s4">Entry ' + F.px(cfg.p0) + "</span></div>";
    return '<section class="card"><h2>Price against the ladder</h2>' + legend + '<div class="chart" id="chart">' + s.join("") + '<div class="tip" id="chart-tip" hidden></div></div><p class="tiny muted">Dashed orange is the projected rung for coming months. History tab has the figures as a table.</p></section>';
  }

  function niceStep(raw) { var p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p; return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p; }

  function wireChart() {
    var hit = $("chart-hit"), tip = $("chart-tip"), xh = $("xh"), box = $("chart");
    if (!hit || !chartModel || !chartModel.vis.length) return;
    var M = chartModel;
    function show(ev) {
      var svg = hit.ownerSVGElement, pt = svg.getBoundingClientRect();
      var sx = (ev.clientX - pt.left) / pt.width * M.W;
      var best = null, bd = Infinity;
      M.vis.forEach(function (r) { var d = Math.abs(M.X(M.dayN(r.d)) - sx); if (d < bd) { bd = d; best = r; } });
      if (!best) return;
      var xx = M.X(M.dayN(best.d));
      xh.setAttribute("x1", xx); xh.setAttribute("x2", xx); xh.setAttribute("visibility", "visible");
      var ym = best.d.slice(0, 7), rung = null;
      M.steps.forEach(function (s) { if ((s.ym || E.monthKey(M.cfg, s.k)) === ym) rung = s.p; });
      tip.innerHTML = "<strong>" + esc(E.niceDate(best.d)) + '</strong><div class="num">Close ' + F.px(best.c) + "<br>High " + F.px(best.h) + "<br>Low " + F.px(best.l) + (rung ? "<br>Rung 1 " + F.px(rung) + (best.h >= rung ? " ✓ reached" : "") : "") + "</div>";
      tip.hidden = false;
      var left = (xx / M.W) * pt.width + 12;
      if (left + 170 > pt.width) left -= 190;
      tip.style.left = left + "px"; tip.style.top = "10px";
    }
    hit.addEventListener("pointermove", show);
    hit.addEventListener("pointerdown", show);
    box.addEventListener("pointerleave", function () { tip.hidden = true; xh.setAttribute("visibility", "hidden"); });
  }

  /* ---------------- Decision ---------------- */

  var CHECK_KEYS = ["acct", "a0", "a1", "a2", "a3", "a4", "cancel", "place", "cash"];

  function renderDecision() {
    var el = $("tab-decision");
    if (!S.setupDone || !V.ready) { el.innerHTML = setupCard(); return; }
    var cfg = V.cfg, h = [];
    if (!V.bought) {
      var tp = todayPlan(); if (tp) cfg = tp.cfg;
      var st0 = E.init(cfg), lad = E.ladder(cfg, st0, 1);
      h.push('<section class="card dec stack"><h2>Not bought yet: your starting position</h2><p class="small muted">As if bought today at ' + F.px(cfg.p0) + (tp && tp.atToday ? ", the latest close" : "") + ", with the ladder rising " + cfg.g + "% a month.</p>");
      h.push('<h3><span class="n">1</span>Action</h3><ul class="lines">' + [
        { text: "Buy " + F.int(cfg.shares0) + " " + cfg.ticker + " at about " + F.px(cfg.p0) + ", which is " + F.gbp(cfg.shares0 * cfg.p0) + "." },
        { text: "Hold " + F.gbp(cfg.csh0) + " of " + cfg.cashName + " as the buffer." },
        { text: "Place the ticket below on the day you buy, then record the purchase date and real fills on the Dashboard." }].map(li).join("") + "</ul>");
      h.push('<h3><span class="n">2</span>Pot state</h3><ul class="lines">' + E.stateLines(cfg, st0, null, { p: cfg.p0 }).map(li).join("") + "</ul>");
      h.push('<h3><span class="n">3</span>Order ticket</h3>' + ticketHTML(cfg, 1, lad) + "</section>");
      el.innerHTML = h.join(""); return;
    }
    var r = viewRec();
    var pendingKey = V.res.pending ? E.monthKey(cfg, V.res.pending) : null;
    if (S.ui.viewKey && S.ui.viewKey === pendingKey) r = null;
    // Picker
    var opts = V.res.recs.map(function (x) { var it = itemOf(x.k); return '<option value="' + it.key + '"' + (r && r.k === x.k ? " selected" : "") + ">" + esc(E.decisionDate(cfg, x.k)) + (it.confirmed ? "" : " · to confirm") + "</option>"; });
    if (pendingKey) opts.push('<option value="' + pendingKey + '"' + (!r ? " selected" : "") + ">" + esc(E.decisionDate(cfg, V.res.pending)) + " · needs prices</option>");
    if (!opts.length) {
      var k1 = V.st.m + 1;
      h.push('<section class="card dec stack"><h2>Waiting for the first month to end</h2><p>The first decision, for ' + esc(E.monthName(cfg, k1)) + ", is due on " + esc(E.decisionDate(cfg, k1)) + ". These are the orders to have in place now.</p>");
      h.push('<h3><span class="n">3</span>Order ticket</h3>' + ticketHTML(cfg, k1, V.res.ladder) + "</section>");
      el.innerHTML = h.join(""); return;
    }
    h.push('<div class="row spread no-print"><div class="field"><label for="dec-pick">Decision</label><select id="dec-pick" data-act="pick-decision">' + opts.join("") + '</select></div><div class="row"><button type="button" data-act="print">Print or save as PDF</button></div></div>');
    h.push('<div class="grid two"><div class="col">');
    if (r) h.push(decisionCard(r)); else h.push('<section class="card"><h2>' + esc(E.ymName(pendingKey)) + " needs its prices</h2><p>Enter the month's high and close to work out the decision.</p></section>");
    h.push('</div><div class="col">');
    h.push(inputsCard(r, r ? itemOf(r.k).key : pendingKey, r ? r.k : V.res.pending));
    if (r) h.push(checklistCard(r));
    h.push("</div></div>");
    el.innerHTML = '<div class="stack">' + h.join("") + "</div>";
  }

  function decisionCard(r) {
    var cfg = V.cfg, it = itemOf(r.k), isLatest = r.k === V.res.recs.length;
    var orders = E.ladder(cfg, r.after, r.k + 1);
    var ref = { p: r.close > 0 ? r.close : V.ref.p };
    var src = { confirmed: '<span class="badge good">Confirmed</span>', feed: it.provisional ? '<span class="badge warn">Prices provisional</span>' : '<span class="badge">From the price feed</span>', manual: '<span class="badge warn">Your figures, not confirmed</span>' }[it.source] || "";
    var h = ['<section class="card dec"><div class="card-h"><h2>Decision for ' + esc(E.decisionDate(cfg, r.k)) + "</h2>" + src + "</div>"];
    h.push('<p class="small muted">Judges ' + esc(E.monthName(cfg, r.k)) + (r.high > 0 ? ": high " + F.px(r.high) + (it.stats && it.stats.highDate && it.source === "feed" ? " on " + esc(E.niceDate(it.stats.highDate)) : "") + ", close " + F.px(r.close) + "." : ".") + "</p>");
    if (it.confirmed && S.months[it.key].confirmedAt) h.push('<p class="tiny muted">Confirmed ' + esc(when(S.months[it.key].confirmedAt)) + ".</p>");
    if (S.months[it.key] && S.months[it.key].note) h.push(note("info", "<strong>Your note:</strong> " + esc(S.months[it.key].note)));
    h.push('<h3><span class="n">1</span>Monthly action</h3><ul class="lines">' + E.actionLines(cfg, r).map(li).join("") + "</ul>");
    h.push('<h3><span class="n">2</span>Pot state</h3><ul class="lines">' + E.stateLines(cfg, r.after, r, ref).map(li).join("") + "</ul>");
    h.push('<h3><span class="n">3</span>Order ticket</h3>');
    if (!isLatest) h.push('<p class="small muted">This is the ticket that was due after this decision. Later decisions have replaced it.</p>');
    h.push(ticketHTML(cfg, r.k + 1, orders));
    h.push("</section>");
    return h.join("");
  }

  function ticketHTML(cfg, k, orders) {
    if (!orders.length) return '<p class="small">No ' + esc(cfg.ticker) + " orders to place.</p>";
    var rows = orders.map(function (o, i) {
      return "<tr><td>" + (i + 1) + " · " + esc(o.sweep ? "all left" : E.monthShort(cfg, o.tranche)) + (o.stacked ? '<span class="tag">stacked</span>' : "") + '</td><td class="num">' + F.px(o.price) + '</td><td class="num">' + F.int(o.shares) + '</td><td class="num">' + F.gbp(o.value) + "</td></tr>";
    }).join("");
    var txt = E.ticketText(cfg, k, orders);
    return '<p class="small muted">Cancel any other ' + esc(cfg.ticker) + ' sell orders first, then place these. Your broker may keep a limit order for a limited time, so rebook the whole ladder each month.</p>' +
      '<div class="tablewrap"><table><thead><tr><th>Rung</th><th>Limit</th><th>Shares</th><th>Raises</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<div class="row no-print"><button type="button" data-act="copy-ticket">Copy ticket as text</button><span class="small muted copy-msg"></span></div>' +
      '<textarea class="ticket" readonly hidden aria-label="Order ticket as plain text">' + esc(txt) + "</textarea>";
  }

  function inputsCard(r, key, k) {
    var cfg = V.cfg, sv = S.months[key] || {}, it = r ? itemOf(r.k) : null;
    var before = r ? r.before : V.st;
    var needPx = before.shares > 0;
    var modelled = before.csh * (1 + E.monthly(cfg));
    var openN = r ? r.open.length : E.ladder(cfg, before, k).length;
    var confirmed = !!sv.confirmedAt;
    var hiV = sv.high != null ? sv.high : (r && r.high > 0 ? r.high : "");
    var clV = sv.close != null ? sv.close : (r && r.close > 0 ? r.close : "");
    var fillOpts = '<option value="">Work out from the high' + (r ? " (" + r.auto + ")" : "") + "</option>";
    for (var i = 0; i <= openN; i++) fillOpts += '<option value="' + i + '"' + (sv.fills === i ? " selected" : "") + ">" + (i === 0 ? "None" : i + (i === 1 ? " rung" : " rungs")) + "</option>";
    var h = ['<section class="card stack"><h2>' + (confirmed ? "Figures used" : "Check the figures") + "</h2>"];
    if (it && it.source === "feed") h.push('<p class="small muted">Filled in from the price feed' + (it.stats && it.stats.countedFrom ? ", counting the high only after your purchase on " + esc(E.niceDate(it.stats.countedFrom)) : "") + ". Change anything that does not match your account.</p>");
    if (it && it.source === "feed") {
      var worked = prices.derived.filter(function (d) { return d.slice(0, 7) === it.key; }).length;
      var hiWorked = !!(it.stats && it.stats.highDate && prices.derived.indexOf(it.stats.highDate) >= 0);
      if (worked) h.push(note(hiWorked ? "warn" : "info", worked + (worked === 1 ? " day" : " days") + " this month " + (worked === 1 ? "was" : "were") + " worked out from bitcoin's price in pounds, because " + esc(cfg.ticker) + "'s own quote was not available" + (hiWorked ? ", including the day of the high. Check the high against your account before you confirm." : ". These are usually within 0.5% of the real price.")));
    }
    h.push('<div class="form-grid">');
    if (needPx) {
      h.push('<div class="field"><label for="in-high">' + esc(cfg.ticker) + ' month high (£)</label><input id="in-high" inputmode="decimal" autocomplete="off" value="' + (hiV !== "" ? Number(hiV).toFixed(4) : "") + '"' + (confirmed ? " disabled" : "") + "></div>");
      h.push('<div class="field"><label for="in-close">' + esc(cfg.ticker) + ' month close (£)</label><input id="in-close" inputmode="decimal" autocomplete="off" value="' + (clV !== "" ? Number(clV).toFixed(4) : "") + '"' + (confirmed ? " disabled" : "") + "></div>");
      h.push('<div class="field"><label for="in-fills">Rungs that really filled</label><select id="in-fills"' + (confirmed ? " disabled" : "") + ">" + fillOpts + '</select><span class="help">Reaching a limit price is not a guaranteed fill. Check your account.</span></div>');
    }
    h.push('<div class="field"><label for="in-csh">' + esc(cfg.cashName) + ' balance before this month (£)</label><input id="in-csh" inputmode="decimal" autocomplete="off" placeholder="' + F.gbp(modelled).replace("£", "") + '" value="' + (sv.csh != null ? sv.csh.toFixed(2) : "") + '"' + (confirmed ? " disabled" : "") + '><span class="help">Leave empty to use the modelled balance shown in grey.</span></div>');
    h.push('<div class="field wide"><label for="in-note">Note (optional)</label><textarea id="in-note" maxlength="500"' + (confirmed ? " disabled" : "") + ">" + esc(sv.note || "") + "</textarea></div>");
    h.push("</div>");
    h.push('<p class="err" id="in-err" hidden></p>');
    if (confirmed) h.push('<div class="row"><button type="button" data-act="reopen" data-key="' + key + '">Reopen to change</button></div>');
    else {
      var canConfirm = !!r && V.unconfirmed.length && V.unconfirmed[0].k === r.k;
      h.push('<div class="row"><button type="button" data-act="recalc" data-key="' + key + '">Recalculate</button>' + (r ? '<button type="button" class="primary" data-act="confirm" data-key="' + key + '"' + (canConfirm ? "" : " disabled") + ">Confirm decision</button>" : "") + "</div>");
      if (r && !canConfirm) h.push('<p class="tiny muted">Confirm the earlier decisions first.</p>');
      else h.push('<p class="tiny muted">Confirming locks these figures, so later price corrections or setting changes do not rewrite what you did.</p>');
    }
    h.push("</section>");
    return h.join("");
  }

  function checklistCard(r) {
    var cfg = V.cfg, it = itemOf(r.k), checks = (S.months[it.key] && S.months[it.key].checks) || {};
    var lines = E.actionLines(cfg, r).filter(function (l) { return !/^(No fill\.|Rung|Rungs|The stacked|The remaining|Fills were)/.test(l.text) || /Sell|Withdraw|Move|Cancel/.test(l.text); });
    var items = [{ id: "acct", text: "Check in your account which " + cfg.ticker + " orders filled" }];
    lines.slice(0, 5).forEach(function (l, i) { items.push({ id: "a" + i, text: l.text }); });
    var orders = E.ladder(cfg, r.after, r.k + 1);
    if (orders.length) { items.push({ id: "cancel", text: "Cancel all open " + cfg.ticker + " sell orders" }); items.push({ id: "place", text: "Place the new ticket: " + orders.length + (orders.length === 1 ? " order" : " orders") }); }
    items.push({ id: "cash", text: "Note your " + cfg.cashName + " balance for next month" });
    var done = items.filter(function (x) { return checks[x.id]; }).length;
    return '<section class="card"><div class="card-h"><h2>Your checklist</h2><span class="small muted">' + done + " of " + items.length + " done</span></div>" + bar(done / items.length * 100, done === items.length ? "good" : "") +
      '<div class="stack">' + items.map(function (x) { return '<label class="check' + (checks[x.id] ? " done" : "") + '"><input type="checkbox" data-act="check" data-key="' + it.key + '" data-id="' + x.id + '"' + (checks[x.id] ? " checked" : "") + "><span>" + esc(x.text) + "</span></label>"; }).join("") + "</div></section>";
  }

  function readInputs(key) {
    var cfg = V.cfg, err = $("in-err"), o = {};
    function fail(t) { err.textContent = t; err.hidden = false; return null; }
    var hiEl = $("in-high");
    if (hiEl) {
      var hi = numIn(hiEl.value), cl = numIn($("in-close").value), fl = $("in-fills").value;
      if (!(hi > 0) || !(cl > 0)) return fail("Enter the month's high and the month-end close in pounds, for example 4.1200.");
      if (hi < cl) return fail("The high cannot be below the close. Check the two prices.");
      if (hi > cl * 3) return fail("The high is more than 3 times the close. Check the prices are in pounds, not pence.");
      o.high = Math.round(hi * 1e4) / 1e4; o.close = Math.round(cl * 1e4) / 1e4;
      if (fl !== "") o.fills = Number(fl);
    }
    var cs = $("in-csh").value.trim();
    if (cs !== "") { var c = numIn(cs); if (!(c >= 0)) return fail("The " + cfg.cashName + " balance must be a number in pounds, or left empty."); o.csh = Math.round(c * 100) / 100; }
    var n = $("in-note").value.trim(); if (n) o.note = n.slice(0, 500);
    err.hidden = true;
    return o;
  }

  function saveInputs(key, confirm) {
    var o = readInputs(key);
    if (!o) return;
    var prev = S.months[key] || {}, it = null;
    V.res.items.forEach(function (x) { if (x.key === key) it = x; });
    // Keep feed prices out of storage unless they were changed or the decision is confirmed.
    if (!confirm && it && it.stats && o.high === it.stats.high && o.close === it.stats.close) { delete o.high; delete o.close; }
    o.checks = prev.checks;
    if (confirm) {
      var r = recByKey(key);
      var test = clone(S.months); test[key] = cleanMonth(Object.assign({}, o, { high: o.high != null ? o.high : r.high, close: o.close != null ? o.close : r.close }));
      // Record what was used, including fills, so later changes cannot rewrite it.
      var res2 = E.replay(V.cfg, test, prices, V.today), r2 = null;
      res2.recs.forEach(function (x) { if (E.monthKey(V.cfg, x.k) === key) r2 = x; });
      o.high = r2 ? r2.high : o.high; o.close = r2 ? r2.close : o.close; o.fills = r2 ? r2.fills : o.fills;
      o.confirmedAt = nowISO();
    }
    S.months[key] = cleanMonth(o);
    var label = E.ymName(key);
    if (confirm) {
      var rr = null; E.replay(V.cfg, S.months, prices, V.today).recs.forEach(function (x) { if (E.monthKey(V.cfg, x.k) === key) rr = x; });
      S.ui.viewKey = null;
      commit("Confirmed the " + E.decisionDate(V.cfg, E.kOf(V.cfg, key)) + " decision: " + (rr ? E.KIND[rr.kind].toLowerCase() + (rr.sold.length ? ", " + rr.sold.reduce(function (a, b) { return a + b.shares; }, 0) + " " + V.cfg.ticker + " sold" : "") : "") + ".");
      toast("Decision confirmed and saved in this browser.");
    } else {
      commit("Updated the figures for " + label + ".");
      toast("Recalculated.");
    }
  }

  /* ---------------- History ---------------- */

  function renderHistory() {
    var el = $("tab-history");
    if (!S.setupDone || !V.ready) { el.innerHTML = setupCard(); return; }
    var cfg = V.cfg, h = [];
    if (V.bought && V.res.recs.length) {
      h.push('<section class="card"><div class="card-h"><h2>Decisions</h2><span class="small muted">Select a row to open it</span></div><div class="tablewrap"><table><thead><tr><th>Decision</th><th>High</th><th>Close</th><th class="l">Result</th><th>' + esc(cfg.ticker) + " sold</th><th>Paid</th><th>" + esc(cfg.cashName) + " after</th><th>" + esc(cfg.ticker) + ' after</th><th class="l">Status</th></tr></thead><tbody>');
      for (var i = V.res.recs.length - 1; i >= 0; i--) {
        var r = V.res.recs[i], it = itemOf(r.k), sh = r.mktShares;
        r.sold.forEach(function (x) { sh += x.shares; });
        var stt = it.confirmed ? '<span class="badge good">Confirmed</span>' : it.provisional ? '<span class="badge warn">Provisional</span>' : '<span class="badge warn">To confirm</span>';
        h.push('<tr class="click" data-act="open-decision" data-key="' + it.key + '" tabindex="0"><td>' + esc(E.decisionShort(cfg, r.k)) + '</td><td class="num">' + (r.high > 0 ? r.high.toFixed(4) : "") + '</td><td class="num">' + (r.close > 0 ? r.close.toFixed(4) : "") + '</td><td class="l">' + esc(E.KIND[r.kind] + (r.mktShares > 0 ? " + market sale" : "") + (r.shortfall > 0.005 ? " (short)" : "")) + '</td><td class="num">' + F.int(sh) + '</td><td class="num">' + F.gbp0(cfg.W - r.shortfall) + '</td><td class="num">' + F.gbp0(r.after.csh) + '</td><td class="num">' + F.int(r.after.shares) + '</td><td class="l">' + stt + "</td></tr>");
      }
      h.push("</tbody></table></div></section>");
    } else {
      h.push('<section class="card"><h2>Decisions</h2><p class="small muted">' + (V.bought ? "No month has ended since you bought." : "Nothing yet. Record your purchase on the Dashboard when you buy.") + "</p></section>");
    }
    h.push('<section class="card"><div class="card-h"><h2>Activity log</h2><span class="small muted">' + S.log.length + " entries, kept in this browser</span></div>");
    h.push(S.log.length ? '<ol class="log">' + S.log.slice(0, 100).map(function (l) { return '<li><time datetime="' + esc(l.at) + '">' + esc(whenShort(l.at)) + "</time><span>" + esc(l.text) + "</span></li>"; }).join("") + "</ol>" : '<p class="small muted">Nothing yet.</p>');
    h.push("</section>");
    el.innerHTML = '<div class="stack">' + h.join("") + "</div>";
  }

  /* ---------------- What-if ---------------- */

  var SCEN_FIELDS = [
    ["monthlyAmount", "Monthly amount (£)"], ["entryPrice", "Entry price (£)"], ["monthlyGrowthPct", "Ladder step a month (%)"],
    ["cashYieldPct", "Cash yield (% a year)"], ["sharesHeld", "Shares (empty = sized)"], ["cashStart", "Cash buffer (£, empty = sized)"]
  ];

  function scenEval(conf) {
    var cfg = E.fromConfig(conf), st = E.init(cfg);
    if (E.configProblems(E.cleanConfig(conf)).length) return null;
    return { cfg: cfg, capital: cfg.shares0 * cfg.p0 + cfg.csh0,
      atStep: E.simulate(cfg, st, cfg.p0, cfg.g, 0.01), flat: E.simulate(cfg, st, cfg.p0, 0, 0.01),
      levelFlat: E.supportable(cfg, st, cfg.p0, 0), levelStep: E.supportable(cfg, st, cfg.p0, cfg.g) };
  }

  /* ---------------- What-if: simulated prices (model.js) ---------------- */

  var PM = window.PriceModel || null, MP = window.IB1T_MODEL || null;
  var SIM_TRENDS = [
    ["slowing", "Slowing power law (default)", "Growth keeps slowing each cycle, as it has. Best match to 2021-2026 when tested."],
    ["curved", "Curved power law", "Growth eases slowly. More optimistic."],
    ["straight", "Classic power law", "Fixed growth rate. Most optimistic; failed the 2021-2026 test."]
  ];
  function simDefaults() {
    return { btc: null, trend: "slowing", paths: 1000, seed: 1, halfLife: null, volScale: 1, fx: "random",
      parts: { tight: { on: true, months: 18, multiple: 0.5 }, crash: { on: true, fall: 40, fromMonth: 3, toMonth: 18 }, rescue: { on: true, months: 18, multiple: 1.5 }, ai: { on: true }, cycle: { on: true } },
      target: 80, last: null, compare: null };
  }
  function nIn(x, lo, hi, def) { x = Number(x); return isFinite(x) && x >= lo && x <= hi ? x : def; }
  function numArr(a, n) { return Array.isArray(a) ? a.slice(0, n).map(function (x) { return Number(x) || 0; }) : []; }
  function cleanSimResult(r) {
    if (!r || typeof r !== "object" || !r.summary) return null;
    var s = r.summary;
    return { key: String(r.key || "").slice(0, 4), name: String(r.name || "").slice(0, 80), at: String(r.at || "").slice(0, 40), inputs: String(r.inputs || "").slice(0, 300),
      summary: { paths: nIn(s.paths, 0, 1e5, 0), okShare: nIn(s.okShare, 0, 1, 0), level: numArr(s.level, 4), mktShare: nIn(s.mktShare, 0, 1, 0), firstMktMedian: s.firstMktMedian == null ? null : nIn(s.firstMktMedian, 0, 100, null), usd32: numArr(s.usd32, 3),
        levelPct: numArr(s.levelPct, 101), cashPct: numArr(s.cashPct, 101), stepPct: numArr(s.stepPct, 101) },
      plan: r.plan && typeof r.plan === "object" ? { W: nIn(r.plan.W, 0, 1e8, 0), p0: nIn(r.plan.p0, 0, 1e6, 0), g: nIn(r.plan.g, 0, 50, 0), pot: nIn(r.plan.pot, 0, 1e11, 0) } : null,
      bands: Array.isArray(r.bands) ? r.bands.slice(0, 60).map(function (b) { return numArr(b, 5); }) : [],
      samples: Array.isArray(r.samples) ? r.samples.slice(0, 3).map(function (b) { return numArr(b, 60); }) : [],
      ladder: numArr(r.ladder, 60), entry: nIn(r.entry, 0, 1e6, 0) };
  }
  function cleanSim(u) {
    var d = simDefaults();
    if (!u || typeof u !== "object") return d;
    d.btc = u.btc == null ? null : nIn(u.btc, 1000, 1e7, null);
    d.trend = SIM_TRENDS.some(function (t) { return t[0] === u.trend; }) ? u.trend : "slowing";
    d.paths = [250, 500, 1000, 2000].indexOf(Number(u.paths)) >= 0 ? Number(u.paths) : 1000;
    d.seed = Math.round(nIn(u.seed, 1, 1e6, 1));
    d.halfLife = u.halfLife == null ? null : nIn(u.halfLife, 1, 60, null);
    d.volScale = nIn(u.volScale, 0.3, 3, 1);
    d.fx = u.fx === "fixed" ? "fixed" : "random";
    d.target = Math.round(nIn(u.target, 50, 99, 80));
    var p = u.parts || {}, q = d.parts;
    if (p.tight) { q.tight.on = p.tight.on === true; q.tight.months = Math.round(nIn(p.tight.months, 1, 40, 18)); q.tight.multiple = nIn(p.tight.multiple, 0.1, 5, 0.5); }
    if (p.crash) { q.crash.on = p.crash.on === true; q.crash.fall = nIn(p.crash.fall, 5, 90, 40); q.crash.fromMonth = Math.round(nIn(p.crash.fromMonth, 0, 39, 3)); q.crash.toMonth = Math.round(nIn(p.crash.toMonth, q.crash.fromMonth, 39, Math.max(18, q.crash.fromMonth))); }
    if (p.rescue) { q.rescue.on = p.rescue.on === true; q.rescue.months = Math.round(nIn(p.rescue.months, 1, 40, 18)); q.rescue.multiple = nIn(p.rescue.multiple, 0.1, 5, 1.5); }
    if (p.ai) q.ai.on = p.ai.on === true;
    if (p.cycle) q.cycle.on = p.cycle.on === true;
    d.last = cleanSimResult(u.last);
    if (u.compare && Array.isArray(u.compare.rows)) d.compare = { at: String(u.compare.at || "").slice(0, 40), inputs: String(u.compare.inputs || "").slice(0, 300), rows: u.compare.rows.slice(0, 10).map(cleanSimResult).filter(Boolean) };
    return d;
  }
  // Builder state -> model parts (only the parts switched on).
  function simParts(p) {
    var o = {};
    if (p.tight.on) o.tight = { months: p.tight.months, multiple: p.tight.multiple };
    if (p.crash.on) o.crash = { fall: p.crash.fall / 100, fromMonth: p.crash.fromMonth, toMonth: p.crash.toMonth };
    if (p.rescue.on && p.crash.on) o.rescue = { months: p.rescue.months, multiple: p.rescue.multiple };
    if (p.ai.on) o.ai = {};
    if (p.cycle.on) o.cycle = {};
    return o;
  }
  function partsToState(parts) {
    var p = clone(simDefaults().parts);
    ["tight", "crash", "rescue", "ai", "cycle"].forEach(function (k) { p[k].on = !!parts[k]; });
    if (parts.tight) { p.tight.months = parts.tight.months; p.tight.multiple = parts.tight.multiple; }
    if (parts.crash) { p.crash.fall = Math.round(parts.crash.fall * 100); p.crash.fromMonth = parts.crash.fromMonth; p.crash.toMonth = parts.crash.toMonth; }
    if (parts.rescue) { p.rescue.months = parts.rescue.months; p.rescue.multiple = parts.rescue.multiple; }
    return p;
  }
  function simInputsText(sim) {
    var t = SIM_TRENDS.filter(function (x) { return x[0] === sim.trend; })[0];
    return sim.paths + " paths from " + E.niceDate(V.today) + ", bitcoin at $" + F.int(sim.btc || MP.last.c) + ", " + t[1].replace(" (default)", "").toLowerCase() +
      (sim.halfLife ? ", half-life " + sim.halfLife + " months" : "") + (sim.volScale !== 1 ? ", volatility ×" + sim.volScale : "") + (sim.fx === "fixed" ? ", pound held fixed" : "") + ", seed " + sim.seed + ".";
  }
  function pc(x) { return Math.round(x * 100) + "%"; }
  function r4n(x) { return Math.round(x * 1e4) / 1e4; }

  function simCard() {
    var h = ['<section class="card stack" id="sim-card"><div class="card-h"><h2>Simulated prices: chance your rules pay every month</h2></div>'];
    if (!PM || !MP) { h.push('<p class="small muted">The price model files (model.js, data/model-params.js) are not loaded.</p></section>'); return h.join(""); }
    var sim = S.ui.sim, p = sim.parts, cfg = V.cfg;
    h.push('<p class="small">Makes ' + sim.paths + " bitcoin price paths shaped like its history, around a power-law trend, with the falling volatility built in. Each path is turned into " + esc(cfg.ticker) + " months from your entry price of " + F.px(cfg.p0) + ", and your rules run on it exactly as on the This month tab. Switch on any mix of the story below: they happen in turn.</p>");
    if (V.bought && V.st.m) h.push(note("info", "This runs the whole plan as if bought today at your entry price. It does not start from where you are now."));
    h.push('<div class="form-grid">');
    h.push('<div class="field"><label for="sim-btc">Bitcoin price at purchase ($)</label><input id="sim-btc" inputmode="decimal" data-sim="btc" value="' + (sim.btc ? sim.btc : "") + '" placeholder="' + F.int(MP.last.c) + ' (latest)"><span class="help">Latest in the model: $' + F.int(MP.last.c) + " on " + esc(E.niceDate(MP.last.d)) + ", " + MP.last.multipleCurved.toFixed(2) + "× the curved trend.</span></div>");
    h.push('<div class="field"><label for="sim-trend">Trend line</label><select id="sim-trend" data-sim="trend">' + SIM_TRENDS.map(function (t) { return '<option value="' + t[0] + '"' + (sim.trend === t[0] ? " selected" : "") + ">" + esc(t[1]) + "</option>"; }).join("") + '</select><span class="help">' + esc(SIM_TRENDS.filter(function (t) { return t[0] === sim.trend; })[0][2]) + "</span></div>");
    h.push('<div class="field"><label for="sim-paths">Paths</label><select id="sim-paths" data-sim="paths">' + [250, 500, 1000, 2000].map(function (n) { return '<option value="' + n + '"' + (sim.paths === n ? " selected" : "") + ">" + n + "</option>"; }).join("") + '</select><span class="help">More is steadier and slower.</span></div>');
    h.push("</div>");
    // The story.
    function mini(path, val, label) { return '<input class="mini" id="sim-' + path.replace(/\./g, "-") + '" inputmode="decimal" data-sim="' + path + '" value="' + val + '" aria-label="' + esc(label) + '">'; }
    function part(key, title, body, extra) {
      return '<div class="part' + (p[key].on ? " on" : "") + '"><label class="check"><input type="checkbox" id="sim-on-' + key + '" data-sim="parts.' + key + '.on"' + (p[key].on ? " checked" : "") + '><span><strong>' + title + "</strong></span></label><span class=\"small\">" + body + "</span>" + (extra || "") + "</div>";
    }
    h.push('<fieldset class="stack"><legend>The story (switch on any mix)</legend>');
    h.push(part("tight", "1. Tight money", "Price held towards " + mini("parts.tight.multiple", p.tight.multiple, "multiple of trend") + "× the trend for " + mini("parts.tight.months", p.tight.months, "months") + " months, or until a fall."));
    h.push(part("crash", "2. Something breaks", "A " + mini("parts.crash.fall", p.crash.fall, "fall in percent") + "% fall over 10 days, some time in months " + mini("parts.crash.fromMonth", p.crash.fromMonth, "earliest month") + " to " + mini("parts.crash.toMonth", p.crash.toMonth, "latest month") + "."));
    h.push(part("rescue", "3. Rescue", "After the fall, emergency easing pulls the price towards " + mini("parts.rescue.multiple", p.rescue.multiple, "multiple of trend") + "× the trend for " + mini("parts.rescue.months", p.rescue.months, "months") + " months.", p.rescue.on && !p.crash.on ? ' <span class="small warn-text">Needs 2 to be on.</span>' : ""));
    h.push(part("ai", "4. AI disinflation", "Whenever nothing above applies: a slow, calm return to trend (half-life 18 months, volatility ×0.9)."));
    h.push(part("cycle", "5. Old 4-year cycle", "Whenever nothing above applies: the halving wave, top about " + esc(E.niceDate(MP.nextCycle.nextTop)) + " at " + MP.nextCycle.topMultiple.toFixed(2) + "× the trend, each later top smaller."));
    h.push('<p class="small muted">With none switched on, the price is simply pulled back towards the trend (half the gap closes in about ' + MP.reversion.halfLifeMonths.toFixed(0) + " months). Story now: <strong>" + esc(PM.describe(simParts(p))) + "</strong>.</p>");
    h.push('<div class="row small"><span class="muted">Presets:</span>' + PM.PRESETS.map(function (ps) { return '<button type="button" class="link" data-act="sim-preset" data-key="' + ps.key + '">' + esc(ps.key + ". " + ps.name) + "</button>"; }).join("") + "</div></fieldset>");
    h.push('<details class="small"><summary>More settings</summary><div class="form-grid">' +
      '<div class="field"><label for="sim-hl">Half-life (months)</label><input id="sim-hl" inputmode="decimal" data-sim="halfLife" value="' + (sim.halfLife || "") + '" placeholder="' + MP.reversion.halfLifeMonths.toFixed(1) + ' (fitted)"><span class="help">Months for half the gap to the target to close.</span></div>' +
      '<div class="field"><label for="sim-vol">Volatility ×</label><input id="sim-vol" inputmode="decimal" data-sim="volScale" value="' + sim.volScale + '"><span class="help">1 = as fitted: ' + pc(MP.vol.c * Math.pow(PM.tOf(V.today) / 365.25, MP.vol.k)) + ' a year now, falling.</span></div>' +
      '<div class="field"><label for="sim-fx">Pound against dollar</label><select id="sim-fx" data-sim="fx"><option value="random"' + (sim.fx === "random" ? " selected" : "") + '>Moves as in the past</option><option value="fixed"' + (sim.fx === "fixed" ? " selected" : "") + '>Held at today\'s rate</option></select></div>' +
      '<div class="field"><label for="sim-seed">Seed</label><input id="sim-seed" inputmode="numeric" data-sim="seed" value="' + sim.seed + '"><span class="help">Same seed, same paths. Change it to see how much results wobble.</span></div></div>' +
      '<p class="muted">Model fitted on bitcoin prices to ' + esc(E.niceDate(MP.fittedTo)) + ". Full explanation of every input: docs/price-model.md.</p></details>");
    var job = session.simJob;
    h.push('<div class="row"><button type="button" class="primary" data-act="sim-run"' + (job ? " disabled" : "") + '>Run this story</button><button type="button" data-act="sim-compare"' + (job ? " disabled" : "") + ">Compare all presets and this story</button>" + (job ? '<button type="button" data-act="sim-stop">Stop</button>' : "") + "</div>");
    if (job) h.push('<div class="stack" id="sim-prog"><span class="small" id="sim-prog-t">Starting…</span>' + bar(0) + "</div>");
    if (sim.compare && sim.compare.rows.length) h.push(simCompareHTML(sim.compare));
    if (sim.last) h.push(simResultHTML(sim.last));
    h.push('<p class="tiny muted">A stress test of your own rules on made-up but history-shaped prices. Not a forecast and not advice.</p></section>');
    return h.join("");
  }

  function simCompareHTML(c) {
    var h = ['<div class="stack"><h3>Comparison</h3><p class="tiny muted">Run ' + esc(when(c.at)) + ". " + esc(c.inputs) + '</p><div class="tablewrap"><table><thead><tr><th>Story</th><th>All paid</th><th></th><th>Level amount: worst 1 in 20 / median</th><th>IB1T sold at market</th><th>Bitcoin at month 32 (median)</th><th></th></tr></thead><tbody>'];
    c.rows.forEach(function (r, i) {
      var s = r.summary;
      h.push("<tr><td>" + esc(r.name) + '</td><td class="num">' + pc(s.okShare) + '</td><td class="barcell">' + bar(s.okShare * 100, s.okShare >= 0.8 ? "good" : s.okShare >= 0.6 ? "" : "warn") + '</td><td class="num">' + F.gbp0(s.level[0]) + " / " + F.gbp0(s.level[2]) + '</td><td class="num">' + pc(s.mktShare) + '</td><td class="num">$' + F.int(s.usd32[1]) + '</td><td><button type="button" class="link" data-act="sim-show" data-i="' + i + '">Chart</button></td></tr>');
    });
    h.push("</tbody></table></div></div>");
    return h.join("");
  }

  function simResultHTML(r) {
    var s = r.summary, cfg = V.cfg, tot = r.bands.length;
    function tile(k, v, sub) { return '<div class="tile"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span><span class="s">' + sub + "</span></div>"; }
    var h = ['<div class="stack"><h3>' + esc(r.name) + '</h3><p class="tiny muted">Run ' + esc(when(r.at)) + ". " + esc(r.inputs) + "</p>"];
    h.push('<div class="tiles">' +
      tile("All " + tot + " paid", pc(s.okShare), "of paths. Ending at £0 counts") +
      tile("Typical level amount", F.gbp0(s.level[2]), "the most the pot pays every month (median)") +
      tile("Worst 1 in 20", F.gbp0(s.level[0]), "level amount in the 5% worst paths") +
      tile(cfg.ticker + " sold at market", pc(s.mktShare), s.firstMktMedian ? "of paths, typically from month " + Math.round(s.firstMktMedian) : "of paths") +
      tile("Bitcoin at month " + cfg.n1, "$" + F.int(s.usd32[1]), "median; 90% between $" + F.int(s.usd32[0]) + " and $" + F.int(s.usd32[2])) + "</div>");
    if (s.levelPct && s.levelPct.length === 101) {
      var tg = S.ui.sim.target;
      h.push('<div class="sure stack"><div class="row"><label for="sim-target"><strong>How sure do you want to be?</strong></label><output id="sim-target-out" for="sim-target">' + tg + '%</output></div>' +
        '<input type="range" id="sim-target" min="50" max="99" step="1" value="' + tg + '" aria-describedby="sim-need">' +
        '<div class="row tiny muted between"><span>50%</span><span>75%</span><span>99%</span></div><div id="sim-need">' + needHTML(r, tg) + "</div></div>");
    }
    h.push('<div class="legend"><span class="f90">90% of paths</span><span class="f50">Middle half</span><span class="s1">Median</span><span class="fs">3 example paths</span><span class="fl">Your sell ladder: rung price each month</span></div>');
    h.push('<div class="chart" id="sim-chart">' + simChartSVG(r) + '<div class="tip" id="sim-tip" hidden></div></div>');
    h.push('<p class="tiny muted">' + esc(cfg.ticker) + "'s simulated month-end price (log scale) against your ladder. Where the blue sits under the orange, rungs are not filling: " + esc(cfg.cashName) + " pays and the missed amount stacks. Hover for each month.</p></div>");
    return h.join("");
  }

  function potOf(base) { var c = E.fromConfig(base); return c.shares0 * c.p0 + c.csh0; }
  // What each lever needs, on its own, for the chosen chance. Read from the run's paths, so it is instant.
  function needHTML(r, target) {
    var s = r.summary, cfg = V.cfg, n = PM.needFor(s, target / 100), tot = r.bands.length, plan = r.plan;
    var items = [], h = ['<p class="small">Your plan as set pays all ' + tot + " in <strong>" + pc(s.okShare) + "</strong> of these paths. To reach <strong>" + target + "%</strong>, change one of these:</p>"];
    if (plan && (Math.abs(plan.W - cfg.W) > 0.5 || Math.abs(plan.p0 - cfg.p0) > 1e-6 || Math.abs(plan.g - cfg.g) > 1e-9)) h.unshift(note("warn", "Your settings have changed since this run. Run it again for figures that match."));
    var W = plan ? plan.W : cfg.W, g = plan ? plan.g : cfg.g, pot = plan ? plan.pot : potOf(S.config);
    // 1. Take less from the same pot.
    var lv = Math.floor(n.level / 10) * 10;
    items.push(["Take less", lv >= W ? "Not needed: the same pot pays " + F.gbp0(W) + " a month (up to " + F.gbp0(lv) + ")." : F.gbp0(lv) + " a month instead of " + F.gbp0(W) + ", from the same pot of " + F.gbp0(pot) + "."]);
    // 2. A bigger CSH2 buffer.
    items.push(["Add to " + cfg.cashName, n.extraCash < 0 ? "Cash alone won't do it: even " + F.gbp0(W * tot) + " more is not enough in enough paths." : n.extraCash === 0 ? "Not needed." :
      F.gbp0(Math.ceil(n.extraCash / 500) * 500) + " more at the start, with the cap raised to match: a pot of " + F.gbp0(pot + Math.ceil(n.extraCash / 500) * 500) + "."]);
    // 3. A gentler ladder step.
    var st = Math.floor(n.step * 10) / 10;
    if (n.step < 0) items.push(["Lower the ladder step", "A lower step won't do it on its own, even a flat ladder."]);
    else if (st >= g) items.push(["Lower the ladder step", "Not needed: your " + g + "% step is enough" + (st > g ? " (up to " + (n.step >= 10 ? "10% or more" : st + "%") + " would do)" : "") + "."]);
    else {
      var b = Object.assign({}, E.cleanConfig(S.config), { monthlyGrowthPct: st, sharesHeld: null });
      var c0 = E.fromConfig(S.config), b2 = Object.assign(b, { cashStart: c0.csh0, cashCap: c0.cap });
      items.push(["Lower the ladder step", st + "% a month instead of " + g + "%. Rungs sit lower so fill more often, but need more shares: a pot of " + F.gbp0(potOf(b2)) + "."]);
    }
    h.push('<ul class="need">' + items.map(function (x) { return "<li><strong>" + esc(x[0]) + ":</strong> " + esc(x[1]) + "</li>"; }).join("") + "</ul>");
    h.push('<p class="tiny muted">Each change is on its own, not combined, and read from this run\'s paths, so the slider is instant. A lower bitcoin price at purchase changes the paths themselves: set it above and run again. ' + (V.bought ? "The step option assumes you have not bought yet. " : "") + "Calculator results for your own rules, not advice.</p>");
    return h.join("");
  }

  var simChartModel = null;
  function simChartSVG(r) {
    var W = 760, H = 300, m = { l: 52, r: 70, t: 14, b: 34 }, n = r.bands.length;
    var vals = [r.entry].concat(r.ladder); r.bands.forEach(function (b) { vals.push(b[0], b[4]); }); r.samples.forEach(function (sp) { vals = vals.concat(sp); });
    vals = vals.filter(function (v) { return v > 0; });
    var lo = Math.min.apply(null, vals) * 0.92, hi = Math.max.apply(null, vals) * 1.08;
    function Y(v) { return m.t + (H - m.t - m.b) * (1 - (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))); }
    function X(k) { return m.l + (W - m.l - m.r) * (k / n); }
    var s = ['<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Simulated price bands against the sell ladder">'];
    [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 75, 100].filter(function (v) { return v >= lo && v <= hi; }).forEach(function (v) {
      s.push('<g class="grid"><line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '"/></g><g class="axis"><text x="' + (m.l - 6) + '" y="' + (Y(v) + 4).toFixed(1) + '" text-anchor="end">£' + v + "</text></g>");
    });
    [0, 8, 16, 24, 32, 40].filter(function (k) { return k <= n; }).forEach(function (k) { s.push('<g class="axis"><text x="' + X(k).toFixed(1) + '" y="' + (H - m.b + 16) + '" text-anchor="middle">' + k + "</text></g>"); });
    s.push('<g class="axis"><text x="' + ((m.l + W - m.r) / 2) + '" y="' + (H - 3) + '" text-anchor="middle">Months after buying</text></g>');
    var n1 = r.ladder.length;
    if (n1 && n1 < n) s.push('<line class="end" x1="' + X(n1).toFixed(1) + '" x2="' + X(n1).toFixed(1) + '" y1="' + m.t + '" y2="' + (H - m.b) + '"/><g class="axis"><text x="' + (X(n1) + 4).toFixed(1) + '" y="' + (m.t + 10) + '">ladder ends</text></g>');
    var B = [[r.entry, r.entry, r.entry, r.entry, r.entry]].concat(r.bands);
    function band(a, b) { var up = B.map(function (x, k) { return X(k).toFixed(1) + "," + Y(x[a]).toFixed(1); }), dn = B.map(function (x, k) { return X(k).toFixed(1) + "," + Y(x[b]).toFixed(1); }).reverse(); return '<path d="M' + up.join(" L") + " L" + dn.join(" L") + ' Z"'; }
    s.push(band(0, 4) + ' class="fan90"/>', band(1, 3) + ' class="fan50"/>');
    r.samples.forEach(function (sp) { s.push('<polyline class="fansample" points="' + [r.entry].concat(sp).map(function (v, k) { return X(k).toFixed(1) + "," + Y(v).toFixed(1); }).join(" ") + '"/>'); });
    s.push('<polyline class="price" points="' + B.map(function (x, k) { return X(k).toFixed(1) + "," + Y(x[2]).toFixed(1); }).join(" ") + '"/>');
    if (n1) s.push('<polyline class="fanlad" points="' + r.ladder.map(function (v, k) { return X(k + 1).toFixed(1) + "," + Y(v).toFixed(1); }).join(" ") + '"/>');
    if (n1) s.push('<text class="lbl" x="' + (X(n1) + 6).toFixed(1) + '" y="' + (Y(r.ladder[n1 - 1]) - 6).toFixed(1) + '">Ladder</text>');
    s.push('<text class="lbl" x="' + (X(n) + 6).toFixed(1) + '" y="' + (Y(B[n][2]) + 4).toFixed(1) + '">Median</text>');
    s.push('<line class="xhair" id="sim-xh" x1="0" x2="0" y1="' + m.t + '" y2="' + (H - m.b) + '" visibility="hidden"/>');
    s.push('<rect id="sim-hit" x="' + m.l + '" y="' + m.t + '" width="' + (W - m.l - m.r) + '" height="' + (H - m.t - m.b) + '" fill="transparent"/></svg>');
    simChartModel = { r: r, X: X, W: W, n: n, m: m };
    return s.join("");
  }
  function wireSimChart() {
    var hit = $("sim-hit"), tip = $("sim-tip"), xh = $("sim-xh"), box = $("sim-chart"), M = simChartModel;
    if (!hit || !M) return;
    function show(ev) {
      var rect = hit.ownerSVGElement.getBoundingClientRect(), sx = (ev.clientX - rect.left) / rect.width * M.W;
      var k = Math.max(1, Math.min(M.n, Math.round((sx - M.m.l) / (M.W - M.m.l - M.m.r) * M.n))), b = M.r.bands[k - 1], xx = M.X(k);
      xh.setAttribute("x1", xx); xh.setAttribute("x2", xx); xh.setAttribute("visibility", "visible");
      tip.innerHTML = "<strong>Month " + k + '</strong><div class="num">Median ' + F.px(b[2]) + "<br>Middle half " + F.px(b[1]) + " to " + F.px(b[3]) + "<br>90%: " + F.px(b[0]) + " to " + F.px(b[4]) + (M.r.ladder[k - 1] ? "<br>Ladder rung " + F.px(M.r.ladder[k - 1]) : "") + "</div>";
      tip.hidden = false;
      var left = (xx / M.W) * rect.width + 12; if (left + 190 > rect.width) left -= 210;
      tip.style.left = left + "px"; tip.style.top = "10px";
    }
    hit.addEventListener("pointermove", show); hit.addEventListener("pointerdown", show);
    box.addEventListener("pointerleave", function () { tip.hidden = true; xh.setAttribute("visibility", "hidden"); });
  }

  function simSpec(sim, story) {
    var base = Object.assign({}, E.cleanConfig(S.config), { entryDate: V.today });
    return { P: MP, E: E, base: base, months: E.total(V.cfg), start: V.today, startBtcUsd: sim.btc || MP.last.c, startFx: MP.last.fx,
      trend: sim.trend, paths: sim.paths, seed: sim.seed, halfLifeMonths: sim.halfLife || null, volScale: sim.volScale, fx: sim.fx,
      cycle: { followMonths: 6, sizeSd: 0.3, lowSd: 0.15, timingSdDays: 60 }, scenario: PM.buildScenario(story.parts, story.key, story.name) };
  }
  function simFinish(story, spec, rs) {
    var s = PM.summarize(rs), cfg = V.cfg, ladder = [];
    for (var k = 1; k <= cfg.n1; k++) ladder.push(E.glide(cfg, k));
    return cleanSimResult({ key: story.key, name: story.name, at: nowISO(), inputs: simInputsText(S.ui.sim),
      summary: { paths: s.paths, okShare: s.okShare, level: s.level, mktShare: s.mktShare, firstMktMedian: s.firstMktMedian, usd32: s.usd32, levelPct: s.levelPct, cashPct: s.cashPct, stepPct: s.stepPct },
      plan: { W: cfg.W, p0: cfg.p0, g: cfg.g, pot: potOf(spec.base) },
      bands: PM.bands(rs, spec.months).map(function (b) { return b.map(r4n); }), samples: rs.slice(0, 3).map(function (x) { return x.closes.map(r4n); }),
      ladder: ladder, entry: spec.base.entryPrice });
  }
  function startSims(stories, mode) {
    var sim = S.ui.sim, job = session.simJob = { stories: stories, i: 0, out: [], runner: null, spec: null, done: 0, total: stories.length * sim.paths };
    render();
    function tick() {
      if (session.simJob !== job) return;
      var story = job.stories[job.i];
      if (!job.runner) { job.spec = simSpec(sim, story); job.runner = PM.runner(job.spec); }
      var before = job.runner.results.length, got = job.runner.step(20);
      job.done += got - before;
      var t = $("sim-prog-t"); if (t) t.textContent = "Running " + story.name + ": " + got + " of " + sim.paths + " paths" + (job.stories.length > 1 ? " (story " + (job.i + 1) + " of " + job.stories.length + ")" : "") + ".";
      var bi = document.querySelector("#sim-prog .bar > i"); if (bi) bi.style.width = (job.done / job.total * 100).toFixed(1) + "%";
      if (job.runner.done()) {
        job.out.push(simFinish(story, job.spec, job.runner.results));
        job.i++; job.runner = null;
        if (job.i >= job.stories.length) {
          session.simJob = null;
          if (mode === "compare") { S.ui.sim.compare = { at: nowISO(), inputs: simInputsText(sim), rows: job.out }; S.ui.sim.last = job.out[job.out.length - 1]; }
          else S.ui.sim.last = job.out[0];
          var r = S.ui.sim.last;
          commit(mode === "compare" ? "Compared " + job.out.length + " price stories: " + job.out.map(function (x) { return x.key + " " + pc(x.summary.okShare); }).join(", ") + "." : "Ran the price model (" + r.name + "): all paid in " + pc(r.summary.okShare) + " of paths, typical level " + F.gbp0(r.summary.level[2]) + ".", { quiet: true });
          return;
        }
      }
      setTimeout(tick, 0);
    }
    setTimeout(tick, 30);
  }
  function setSim(path, raw) {
    var sim = S.ui.sim, keys = path.split("."), o = sim;
    for (var i = 0; i < keys.length - 1; i++) o = o[keys[i]];
    var k = keys[keys.length - 1], v;
    if (k === "on") v = !!raw;
    else if (k === "trend" || k === "fx") v = raw;
    else { v = raw === "" ? null : numIn(raw); if (v !== null && !isFinite(v)) return; }
    o[k] = v;
    S.ui.sim = cleanSim(sim);
  }

  function renderWhatIf() {
    var el = $("tab-whatif");
    if (!S.setupDone || !V.ready) { el.innerHTML = setupCard(); return; }
    var cfg = V.cfg, st = V.st, ref = V.ref, h = [];
    h.push('<div class="stack">');
    h.push(simCard());
    // Stress table from where the plan stands now.
    h.push('<section class="card"><h2>Price paths from ' + (V.bought && st.m ? "where you are now" : "the start") + "</h2>");
    if (V.res.done) h.push('<p class="small">The plan is finished.</p>');
    else {
      h.push('<div class="tablewrap"><table><thead><tr><th>Price a month</th><th>Paid in full</th><th>Months missed</th><th>Short by</th><th>Left at end</th><th>Level supported</th></tr></thead><tbody>');
      [-4, -2, 0, 2, 3, cfg.g, 5, 6].filter(function (g, i, a) { return a.indexOf(g) === i; }).sort(function (a, b) { return a - b; }).forEach(function (g) {
        var sim = E.simulate(cfg, st, ref.p, g, 0.01);
        h.push("<tr" + (g === cfg.g ? ' class="sel"' : "") + "><td>" + (g === 0 ? "Flat" : F.pct(g, 0)) + '</td><td class="num">' + sim.paidFull + " of " + sim.left + '</td><td class="num">' + sim.misses + '</td><td class="num">' + (sim.st.short > 0.005 ? F.gbp0(sim.st.short - st.short) : "") + '</td><td class="num">' + F.gbp0(sim.spare) + '</td><td class="num">' + F.gbp0(E.supportable(cfg, st, ref.p, g)) + "</td></tr>");
      });
      h.push("</tbody></table></div>");
      h.push('<p class="tiny muted">Starts from ' + F.px(ref.p) + ", " + esc(ref.why) + ". Each path follows your rules month by month with the high equal to the close, so it never fills more than one rung at a time. \"Left at end\" counts any shares still held at the final price. \"Level supported\" is the monthly amount the pot could pay every month left if sold at market.</p>");
    }
    h.push("</section>");
    // Break-even growth.
    if (!V.res.done) {
      var lo = -10, hi = 20;
      for (var it = 0; it < 30; it++) { var mid = (lo + hi) / 2; if (E.simulate(cfg, st, ref.p, mid, 0.01).paidFull === E.total(cfg) - st.m) hi = mid; else lo = mid; }
      var mult = Math.pow(1 + hi / 100, Math.max(0, cfg.n1 - st.m));
      h.push('<section class="card"><h2>Break-even</h2><p>Under your rules every remaining payment is met if the price rises about <strong class="num">' + F.pct(hi, 2) + "</strong> a month from " + F.px(ref.p) + ". That is " + F.one(mult) + " times the price by the end of month " + cfg.n1 + ".</p></section>");
    }
    h.push(scenarioCard());
    h.push("</div>");
    el.innerHTML = h.join("");
    wireSimChart();
  }

  function scenarioCard() {
    var d = session.scenDraft || (session.scenDraft = Object.assign({ name: "" }, clone(S.config)));
    var ev = scenEval(d), base = scenEval(S.config);
    var h = ['<section class="card stack"><h2>Compare plans</h2><p class="small muted">Try other amounts or entry prices from the start of the plan. Saved scenarios stay in this browser and are included in backups.</p>'];
    h.push('<div class="grid halves"><div class="col">');
    h.push('<div class="form-grid"><div class="field"><label for="sc-name">Name</label><input id="sc-name" data-scen="name" value="' + esc(d.name || "") + '" maxlength="60" placeholder="e.g. Lower monthly amount"></div>');
    SCEN_FIELDS.forEach(function (f) { h.push('<div class="field"><label for="sc-' + f[0] + '">' + esc(f[1]) + '</label><input id="sc-' + f[0] + '" data-scen="' + f[0] + '" inputmode="decimal" value="' + (d[f[0]] != null ? esc(d[f[0]]) : "") + '"></div>'); });
    h.push("</div>");
    if (ev) h.push('<ul class="lines small">' + [
      { text: "Needs " + F.int(ev.cfg.shares0) + " shares and " + F.gbp0(ev.cfg.csh0) + " of cash: " + F.gbp0(ev.capital) + " in total" + (base ? " (" + (ev.capital >= base.capital ? "+" : "-") + F.gbp0(Math.abs(ev.capital - base.capital)).replace("-", "") + " against your plan)." : ".") },
      { text: "At +" + ev.cfg.g + "% a month: pays " + ev.atStep.paidFull + " of " + ev.atStep.left + (ev.atStep.paidFull === ev.atStep.left ? ", about " + F.gbp0(ev.atStep.spare) + " left." : "."), level: ev.atStep.paidFull < ev.atStep.left ? "warn" : "" },
      { text: "Flat price: pays " + ev.flat.paidFull + " of " + ev.flat.left + ". Level amount supported if flat: " + F.gbp0(ev.levelFlat) + " a month.", level: ev.flat.paidFull < ev.flat.left ? "warn" : "" }].map(li).join("") + "</ul>");
    else h.push('<p class="small muted">Enter a monthly amount and entry price.</p>');
    h.push('<div class="row"><button type="button" class="primary" data-act="scen-save"' + (ev ? "" : " disabled") + '>Save scenario</button><button type="button" data-act="scen-reset">Reset to my plan</button></div></div><div class="col">');
    if (S.scenarios.length) {
      h.push('<div class="tablewrap"><table><thead><tr><th>Scenario</th><th>Monthly</th><th>Entry</th><th>Capital</th><th>Pays at step</th><th>Pays flat</th></tr></thead><tbody>');
      var rowsList = [{ id: "", name: "Your plan", config: S.config, plan: true }].concat(S.scenarios);
      rowsList.forEach(function (sc) {
        var e2 = scenEval(sc.config); if (!e2) return;
        h.push("<tr" + (sc.plan ? ' class="sel"' : "") + "><td>" + esc(sc.name) + '</td><td class="num">' + F.gbp0(e2.cfg.W) + '</td><td class="num">' + F.px(e2.cfg.p0) + '</td><td class="num">' + F.gbp0(e2.capital) + '</td><td class="num">' + e2.atStep.paidFull + "/" + e2.atStep.left + " at " + e2.cfg.g + '%</td><td class="num">' + e2.flat.paidFull + "/" + e2.flat.left + "</td></tr>");
      });
      h.push("</tbody></table></div>");
      h.push('<ul class="lines small">' + S.scenarios.map(function (sc) {
        return "<li>" + esc(sc.name) + ': <button type="button" class="link" data-act="scen-load" data-id="' + esc(sc.id) + '">Load</button> · <button type="button" class="link" data-act="scen-use" data-id="' + esc(sc.id) + '">Use as plan</button> · <button type="button" class="link" data-act="scen-del" data-id="' + esc(sc.id) + '">Delete</button></li>';
      }).join("") + "</ul>");
    } else h.push('<p class="small muted">Saved scenarios appear here, side by side with your plan.</p>');
    h.push("</div></div></section>");
    return h.join("");
  }

  /* ---------------- Settings: the plan ---------------- */

  var PLAN_GROUPS = [
    { title: "Your purchase", hint: "Fill these in on the day you buy, from your real fills.", fields: [
      ["entryDate", "Date you bought", "date", "Nothing is judged until this is set. In the first month only the high after this date counts."],
      ["entryPrice", "Entry price (£ a share)", "decimal", "The ladder starts here. Rung k is at entry price × (1 + step)^k."],
      ["sharesHeld", "Shares bought", "numeric", "Leave empty and the dashboard works it out from the monthly amount (shown in grey as auto). Enter your real number once you have bought."],
      ["cashStart", "Cash buffer at the start (£)", "decimal", "Leave empty and the dashboard works it out for the phase 2 months (shown in grey)."],
      ["firstMonth", "First month judged", "month", "Leave empty to use the month you bought."] ] },
    { title: "The plan", fields: [
      ["monthlyAmount", "Monthly amount (£)", "decimal", "Changing it re-works every month not yet confirmed."],
      ["monthlyGrowthPct", "Ladder step a month (%)", "decimal", ""],
      ["cashYieldPct", "Cash yield assumed (% a year)", "decimal", ""],
      ["cashCap", "Cash buffer cap (£)", "decimal", "Leave empty to use the starting buffer (shown in grey)."],
      ["phase1Months", "Ladder months (phase 1)", "numeric", ""],
      ["phase2Months", "Cash months (phase 2)", "numeric", ""],
      ["rungs", "Rungs on each ticket", "numeric", ""] ] },
    { title: "Names", fields: [
      ["ticker", "Growth holding ticker", "text", ""], ["assetName", "Growth holding name", "text", ""], ["cashName", "Cash holding ticker", "text", ""] ] }
  ];
  var FIELD_LABEL = {}; PLAN_GROUPS.forEach(function (g) { g.fields.forEach(function (f) { FIELD_LABEL[f[0]] = f[1]; }); });

  function renderPlan() {
    var c = session.draft || S.config, h = [], wo = workedOut(c);
    h.push('<div class="grid two"><div class="col"><section class="card stack"><h2>' + (S.setupDone ? "Your plan" : "Enter your plan") + "</h2>");
    if (!S.setupDone) h.push(note("info", "Only the monthly amount and entry price are needed to start. Everything is kept in this browser only."));
    // The plan first; the purchase after it, because before buying its boxes
    // are meant to be empty and read as if nothing were saved.
    var bought = !!c.entryDate;
    PLAN_GROUPS.slice().sort(function (a, b) { return (a.title === "Your purchase") - (b.title === "Your purchase"); }).forEach(function (g) {
      var hint = g.title === "Your purchase" && !bought ? "Not bought yet, so these stay empty. Fill them in on the day you buy, or use the form on the Dashboard. Grey figures are what the dashboard will use until then." : g.hint;
      h.push("<fieldset><legend>" + esc(g.title) + (g.title === "Your purchase" && !bought ? ' <span class="badge">not bought yet</span>' : "") + "</legend>" + (hint ? '<p class="small muted">' + esc(hint) + "</p>" : "") + '<div class="form-grid">');
      g.fields.forEach(function (f) {
        var v = c[f[0]], type = f[2] === "date" ? "date" : f[2] === "month" ? "month" : "text";
        h.push('<div class="field"><label for="f-' + f[0] + '">' + esc(f[1]) + '</label><input id="f-' + f[0] + '" data-cfg="' + f[0] + '" type="' + type + '"' + (f[2] === "decimal" || f[2] === "numeric" ? ' inputmode="' + f[2] + '"' : "") + ' value="' + (v == null ? "" : esc(v)) + '"' + (wo[f[0]] ? ' placeholder="' + esc(wo[f[0]]) + '"' : "") + ' autocomplete="off">' + (f[3] ? '<span class="help">' + esc(f[3]) + "</span>" : "") + "</div>");
      });
      h.push("</div></fieldset>");
    });
    h.push('<p class="err" id="plan-err" hidden></p><div class="row"><button type="button" class="primary" data-act="plan-save">Save settings</button>' + (session.draft ? '<button type="button" data-act="plan-discard">Discard changes</button>' : "") + "</div></section></div>");
    h.push('<div class="col"><section class="card" id="plan-preview">' + planPreview(c) + "</section></div></div>");
    $("tab-plan").innerHTML = '<div class="stack">' + h.join("") + '<h2 class="section-h" id="your-data" tabindex="-1">Your data and privacy</h2>' + dataHTML() + "</div>";
    checkPersist();
  }

  // Figures shown in grey in the empty boxes: what the dashboard will use.
  function workedOut(c) {
    var cl = E.cleanConfig(c), out = {};
    if (E.configProblems(cl).length) return out;
    var cfg = E.fromConfig(cl);
    out.sharesHeld = F.int(cfg.shares0) + " (auto)";
    out.cashStart = F.gbp(cfg.csh0).slice(1) + " (auto)";
    out.cashCap = F.gbp(cfg.cap).slice(1) + " (auto)";
    return out;
  }
  function showWorkedOut(c) {
    var wo = workedOut(c);
    ["sharesHeld", "cashStart", "cashCap"].forEach(function (k) { var el = $("f-" + k); if (el) el.placeholder = wo[k] || ""; });
  }

  function planPreview(c) {
    var cl = E.cleanConfig(c), probs = E.configProblems(cl);
    if (probs.length) return "<h2>What this means</h2><p class=\"small muted\">" + esc(probs.join(" ")) + "</p>";
    var cfg = E.fromConfig(cl), need = E.sharesForPlan(cfg), lad = E.ladder(cfg, E.init(cfg), 1);
    var lines = [
      { text: "Rung 1 at " + F.px(E.glide(cfg, 1)) + ", rung " + cfg.n1 + " at " + F.px(E.glide(cfg, cfg.n1)) + "." },
      { text: "The " + cfg.n1 + "-rung ladder needs " + F.int(need) + " shares, costing " + F.gbp(need * cfg.p0) + " at " + F.px(cfg.p0) + "." + (cfg.sized.shares ? "" : " You entered " + F.int(cfg.shares0) + (cfg.shares0 < need ? ", " + F.int(need - cfg.shares0) + " short." : ".")), level: !cfg.sized.shares && cfg.shares0 < need ? "warn" : "" },
      { text: cfg.cashName + " buffer " + F.gbp(cfg.csh0) + (cfg.sized.cash ? " (sized: " + cfg.n2 + " payments at " + cfg.aer + "% a year)" : "") + ". Phase 2 needs " + F.gbp(E.cashForPhase2(cfg)) + " at its start." },
      { text: "Total " + F.gbp(cfg.shares0 * cfg.p0 + cfg.csh0) + " for " + E.total(cfg) + " payments of " + F.gbp(cfg.W) + " (" + F.gbp0(cfg.W * E.total(cfg)) + ")." },
      { text: cfg.entryDate ? "Bought " + E.niceDate(cfg.entryDate) + ". First month judged " + E.ymName(cfg.firstMonth) + ", first decision " + E.decisionDate(cfg, 1) + ", last payment " + E.decisionDate(cfg, E.total(cfg)) + "." : "Not bought yet: no month is judged." }
    ];
    return "<h2>What this means</h2><ul class=\"lines small\">" + lines.map(li).join("") + '</ul><h3 class="small">Starting ticket</h3>' + '<div class="tablewrap"><table><thead><tr><th>Rung</th><th>Limit</th><th>Shares</th></tr></thead><tbody>' + lad.map(function (o, i) { return "<tr><td>" + (i + 1) + '</td><td class="num">' + F.px(o.price) + '</td><td class="num">' + F.int(o.shares) + "</td></tr>"; }).join("") + "</tbody></table></div>";
  }

  function readPlanForm() {
    var o = clone(S.config);
    document.querySelectorAll("[data-cfg]").forEach(function (inp) {
      var k = inp.getAttribute("data-cfg"), v = inp.value.trim();
      if (["ticker", "assetName", "cashName"].indexOf(k) >= 0) o[k] = v || E.CONFIG_FIELDS[k];
      else if (k === "entryDate" || k === "firstMonth") o[k] = v || null;
      else o[k] = v === "" ? (E.CONFIG_FIELDS[k] != null ? E.CONFIG_FIELDS[k] : null) : numIn(v);
    });
    return o;
  }

  function savePlan() {
    var raw = readPlanForm(), err = $("plan-err"), bad = [];
    Object.keys(raw).forEach(function (k) { if (typeof raw[k] === "number" && !isFinite(raw[k])) bad.push(FIELD_LABEL[k] || k); });
    if (bad.length) { err.textContent = "Check: " + bad.join(", ") + ". Use plain numbers, for example 4.25."; err.hidden = false; return; }
    var c = E.cleanConfig(raw), probs = E.configProblems(c);
    if (probs.length) { err.textContent = probs.join(" "); err.hidden = false; return; }
    if (c.entryDate && c.entryDate > V.today) { err.textContent = "The purchase date is in the future."; err.hidden = false; return; }
    var changes = [];
    Object.keys(c).forEach(function (k) { if (String(c[k]) !== String(S.config[k])) changes.push((FIELD_LABEL[k] || k) + " " + (S.config[k] == null ? "empty" : S.config[k]) + " → " + (c[k] == null ? "empty" : c[k])); });
    var first = !S.setupDone;
    S.config = c; S.setupDone = true; session.draft = null; session.scenDraft = null;
    if (first) { S.ui.tab = "overview"; commit("Set up the plan: " + F.gbp0(c.monthlyAmount) + " a month from " + F.px(c.entryPrice) + "."); toast("Plan saved in this browser."); return; }
    if (!changes.length) { toast("No changes."); return; }
    commit("Changed plan settings: " + changes.join("; ") + ".");
    toast("Settings saved.");
  }

  /* ---------------- Your data (shown under Settings) ---------------- */

  function dataHTML() {
    var enc = store.isEncrypted(), kb = (store.bytes() / 1024).toFixed(1), h = [];
    h.push('<div class="grid halves"><div class="col">');
    h.push('<section class="card stack"><h2>Where your data is</h2>');
    h.push('<ul class="lines small">' + [
      { text: "Your plan, decisions, checklists, scenarios and activity log are saved in this browser's storage for this site, " + kb + " KB in all." },
      { text: "The page is not allowed to connect to the internet. Its security policy blocks every connection, so nothing you enter can be sent anywhere." },
      { text: "Other people who open this site see their own empty dashboard. They cannot see yours, because each browser keeps its own copy." },
      { text: enc ? "Encrypted with your passphrase. Without it the saved data cannot be read, even on this computer." : "Not encrypted. Anyone using this browser profile could open the page and see your plan. Set a passphrase if others use this computer.", level: enc ? "" : "warn" },
      { text: "Prices are public market data and are cached separately, unencrypted." }].map(li).join("") + "</ul>");
    h.push('<p class="small muted" id="persist-line">Checking whether the browser will keep this data…</p></section>');
    h.push('<section class="card stack"><h2>Passphrase</h2>');
    if (!store.canEncrypt()) h.push(note("warn", "This browser cannot encrypt on this address. Open the dashboard on an https:// or localhost address."));
    else if (enc) {
      h.push('<p class="small">Your plan is encrypted. It locks after 15 minutes without use, and when you press Lock.</p>');
      h.push('<div class="form-grid"><div class="field"><label for="pp-new">New passphrase</label><input id="pp-new" type="password" autocomplete="new-password"></div><div class="field"><label for="pp-new2">Repeat it</label><input id="pp-new2" type="password" autocomplete="new-password"></div></div>');
      h.push('<p class="err" id="pp-err" hidden></p><div class="row"><button type="button" data-act="pp-set">Change passphrase</button><button type="button" data-act="lock">Lock now</button><button type="button" class="danger" data-act="pp-remove">Remove encryption</button></div>');
    } else {
      h.push('<p class="small">Encrypt what this browser stores. You will need the passphrase each time you open the dashboard. It cannot be recovered if you forget it, so keep a backup.</p>');
      h.push('<div class="form-grid"><div class="field"><label for="pp-new">Passphrase, 8 characters or more</label><input id="pp-new" type="password" autocomplete="new-password"></div><div class="field"><label for="pp-new2">Repeat it</label><input id="pp-new2" type="password" autocomplete="new-password"></div></div>');
      h.push('<p class="err" id="pp-err" hidden></p><div class="row"><button type="button" class="primary" data-act="pp-set">Encrypt with this passphrase</button></div>');
    }
    h.push("</section></div><div class=\"col\">");
    h.push('<section class="card stack"><h2>Save a backup</h2><p class="small">Download everything as one file. Use it to move to another browser or computer, or to recover if this browser is cleared.</p>');
    h.push('<p class="small muted">' + (S.ui.lastExport ? "Last backup " + esc(when(S.ui.lastExport)) + ". " + S.ui.changes + (S.ui.changes === 1 ? " change" : " changes") + " since." : "No backup saved yet.") + "</p>");
    h.push('<div class="form-grid"><div class="field"><label for="bk-pass">Passphrase for the file (recommended)</label><input id="bk-pass" type="password" autocomplete="new-password"><span class="help">Leave empty for a plain file you can read and use with the command-line scripts. A plain file shows your numbers to anyone who opens it.</span></div></div>');
    h.push('<div class="row"><button type="button" class="primary" data-act="export">Save backup file</button></div></section>');
    h.push('<section class="card stack"><h2>Restore</h2><p class="small">Load a backup file from this dashboard, or a config.json from the command-line version. You will see what is in it before anything is replaced.</p><div class="row"><button type="button" data-act="import">Choose a file</button></div></section>');
    h.push('<section class="card stack"><h2>Erase from this browser</h2><p class="small">Removes your plan, history, scenarios and log from this browser. Public prices are reloaded from the site. Save a backup first if you want to keep your data.</p><div class="row"><button type="button" class="danger" data-act="wipe">Erase everything</button></div></section>');
    h.push("</div></div>");
    return h.join("");
  }
  function checkPersist() {
    if (navigator.storage && navigator.storage.persisted) navigator.storage.persisted().then(function (p) {
      var el = $("persist-line"); if (el) el.textContent = p ? "The browser has agreed to keep this data and not clear it to save space." : "The browser may clear this data if space runs low, or if you clear site data. Keep a backup.";
    }).catch(function () {}); else { var pl = $("persist-line"); if (pl) pl.textContent = "Keep a backup: the browser may clear site data."; }
  }

  function doExport() {
    var pass = ($("bk-pass") || {}).value || "";
    if (pass && pass.length < 8) { toast("Use at least 8 characters for the file passphrase."); return; }
    var snap = clone(S);
    store.exportText(snap, pass || null).then(function (text) {
      var blob = new Blob([text], { type: "application/json" }), url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = "ib1t-backup-" + V.today + (pass ? "-encrypted" : "") + ".json";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      S.ui.lastExport = nowISO(); S.ui.changes = 0;
      commit("Saved a " + (pass ? "passphrase-protected" : "plain") + " backup file.", { quiet: true });
      toast("Backup file saved to your downloads.");
    }).catch(function (e) { toast("Could not make the backup: " + e.message); });
  }

  function doImport(text) {
    var info;
    try { info = store.readImport(text); } catch (e) { toast(e.message); return; }
    var p = Promise.resolve(info);
    if (info.kind === "backup-locked") {
      p = dialog("Passphrase for this backup", '<div class="field"><label for="imp-pass">Passphrase</label><input id="imp-pass" type="password" autocomplete="off"></div>', [{ label: "Open", value: "ok", primary: true }, { label: "Cancel", value: null }])
        .then(function (res) {
          if (!res.value) return null;
          return store.openImport(info.enc, res.inputs["imp-pass"] || "").then(function (st) { return { kind: "backup", state: st, savedAt: info.savedAt }; });
        });
    }
    p.then(function (got) {
      if (!got) return;
      if (got.kind === "config") {
        var c = E.cleanConfig(got.config);
        return dialog("Use these plan settings?", '<p class="small">A config.json with ' + (c.monthlyAmount ? F.gbp0(c.monthlyAmount) + " a month" : "no monthly amount") + (c.entryPrice ? " from " + F.px(c.entryPrice) : "") + ". Your history, scenarios and log stay as they are.</p>", [{ label: "Use these settings", value: "ok", primary: true }, { label: "Cancel", value: null }]).then(function (res) {
          if (!res.value) return;
          S.config = c; S.setupDone = E.configProblems(c).length === 0; session.draft = null;
          commit("Loaded plan settings from a config.json file."); toast("Settings loaded.");
        });
      }
      var ns = cleanState(got.state), months = Object.keys(ns.months).length;
      return dialog("Replace what is in this browser?", '<ul class="lines small"><li>Backup saved ' + esc(got.savedAt ? when(got.savedAt) : "at an unknown time") + ".</li><li>Plan: " + (ns.config.monthlyAmount ? F.gbp0(ns.config.monthlyAmount) + " a month from " + F.px(ns.config.entryPrice || 0) : "not set") + (ns.config.entryDate ? ", bought " + esc(E.niceDate(ns.config.entryDate)) : ", not bought") + ".</li><li>" + plural(months, "month") + " recorded, " + plural(ns.scenarios.length, "scenario") + ", " + plural(ns.log.length, "log entry", "log entries") + ".</li></ul>" + (S.setupDone ? note("warn", "Your current plan in this browser will be replaced. Save a backup of it first if you may need it.") : ""), [{ label: "Replace", value: "ok", danger: true }, { label: "Cancel", value: null }]).then(function (res) {
        if (!res.value) return;
        var keep = { lastVisit: S.ui.lastVisit, prevVisit: S.ui.prevVisit };
        S = ns; S.ui.lastVisit = keep.lastVisit; S.ui.prevVisit = keep.prevVisit; S.ui.tab = "overview"; S.ui.changes = 0; S.ui.lastExport = nowISO();
        session.draft = null; session.scenDraft = null;
        commit("Restored from a backup saved " + (got.savedAt ? when(got.savedAt) : "earlier") + ".", { quiet: true });
        toast("Backup restored.");
      });
    }).catch(function (e) { toast(e.message); });
  }

  /* ---------------- Rules ---------------- */

  function renderRules() {
    var c = V.cfg || E.fromConfig(Object.assign({}, S.config, { monthlyAmount: S.config.monthlyAmount || 1, entryPrice: S.config.entryPrice || 1 }));
    var T = esc(c.ticker), C = esc(c.cashName);
    $("tab-rules").innerHTML = '<section class="card"><h2>Rules this dashboard applies</h2><div class="rules">' +
      "<p>Each decision is made on the 1st and judges the month before. The first month judged is the month you bought, and in that month only the high after the purchase date counts. Payments 1 to " + c.n1 + " are phase 1, payments " + (c.n1 + 1) + " to " + E.total(c) + " are phase 2.</p><ol>" +
      "<li><strong>Rung 1 filled.</strong> Withdraw the monthly amount from the " + T + " proceeds. Anything over goes to " + C + ".</li>" +
      "<li><strong>No fill.</strong> Leave " + T + " alone and sell the monthly amount of " + C + ". The missed amount is stacked onto next month's rung, one step higher.</li>" +
      "<li><strong>Several rungs filled.</strong> Withdraw the monthly amount and move the rest into " + C + ". Months sold early are later paid from " + C + " and do not count as misses.</li>" +
      "<li><strong>Buffer empty.</strong> If " + C + " cannot cover the month and no rung filled, sell enough " + T + " at the month-end price to make up the difference. The ladder and the stack stay as they are.</li>" +
      "<li><strong>" + T + " left when the ladder ends.</strong> One order for all remaining shares follows the ladder up each month. The dashboard flags it so you can choose to sell at market instead.</li>" +
      "<li><strong>Phase 2.</strong> Sell the monthly amount of " + C + " until the last payment.</li></ol>" +
      "<p>Rung k is at entry price × (1 + step)^k, rounded to 4 decimal places. Orders are whole shares, rounded up so each rung raises at least its amount. The ticket shows up to " + c.rungs + " rungs.</p>" +
      "<p>Reaching a limit price is not a guaranteed fill. Check your account and set the real number of rungs filled before you confirm a decision. Confirming locks the figures used.</p>" +
      "<p>" + C + " is modelled growing at the assumed yield. Enter your real balance on the This month tab to replace the model for that month.</p></div></section>";
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  function goTab(id, focus) {
    S.ui.tab = id; persist(); render();
    window.scrollTo(0, 0);
    if (focus) { var f = $(focus); if (f) f.focus(); }
  }

  document.addEventListener("click", function (ev) {
    var t = ev.target.closest("[data-tab],[data-act]");
    if (!t || !S) return;
    var act = t.getAttribute("data-act");
    if (t.getAttribute("role") === "tab") { goTab(t.getAttribute("data-tab")); return; }
    switch (act) {
      case "go": goTab(t.getAttribute("data-tab"), t.getAttribute("data-focus")); break;
      case "hide-banner": session.bannerHidden = true; render(); break;
      case "open-decision": S.ui.viewKey = t.getAttribute("data-key"); goTab("decision"); break;
      case "recalc": saveInputs(t.getAttribute("data-key"), false); break;
      case "confirm": saveInputs(t.getAttribute("data-key"), true); break;
      case "reopen": armed(t, "Reopen to change", function () { var k = t.getAttribute("data-key"); delete S.months[k].confirmedAt; S.ui.viewKey = k; commit("Reopened the " + E.ymName(k) + " decision to change it."); }); break;
      case "copy-ticket": {
        var root = $("tab-" + S.ui.tab), ta = root.querySelector("textarea.ticket"), msg = root.querySelector(".copy-msg");
        var fallback = function () { ta.hidden = false; ta.focus(); ta.select(); msg.textContent = "Copy it from the box below."; };
        try { navigator.clipboard.writeText(ta.value).then(function () { msg.textContent = "Copied."; S.log.unshift({ at: nowISO(), text: "Copied the order ticket." }); persist(); }, fallback); } catch (e) { fallback(); }
        break;
      }
      case "print": window.print(); break;
      case "buy-save": saveBuy(); break;
      case "buy-undo": armed(t, "Clear the purchase", undoBuy); break;
      case "trigger-add": {
        var inp = $("trig-new"), txt = inp && inp.value.trim();
        if (!txt) return;
        S.triggers.push({ id: "t" + Date.now().toString(36), text: txt.slice(0, 200), done: false });
        commit("Added an entry condition: " + txt.slice(0, 80) + "."); break;
      }
      case "trigger-del": S.triggers = S.triggers.filter(function (x) { return x.id !== t.getAttribute("data-id"); }); commit("Removed an entry condition."); break;
      case "plan-save": savePlan(); break;
      case "plan-discard": session.draft = null; render(); break;
      case "scen-save": {
        var d = session.scenDraft, name = (d.name || "").trim() || "Scenario " + (S.scenarios.length + 1);
        if (S.scenarios.length >= 30) { toast("You have 30 scenarios. Delete one first."); return; }
        var cc = E.cleanConfig(d); delete cc.entryDate; delete cc.firstMonth;
        S.scenarios.push({ id: "s" + Date.now().toString(36), name: name.slice(0, 60), config: cc, createdAt: nowISO() });
        session.scenDraft = null; commit("Saved the scenario \"" + name + "\"."); break;
      }
      case "scen-reset": session.scenDraft = null; render(); break;
      case "sim-run": { var stx = S.ui.sim.parts; startSims([{ key: "S", name: PM.describe(simParts(stx)), parts: simParts(stx) }], "run"); break; }
      case "sim-compare": {
        var mine = simParts(S.ui.sim.parts), mineJ = JSON.stringify(mine);
        var list = PM.PRESETS.map(function (ps) { return { key: ps.key, name: ps.key + ". " + ps.name, parts: ps.parts }; });
        if (!list.some(function (x) { return JSON.stringify(x.parts) === mineJ; })) list.push({ key: "S", name: "Your story: " + PM.describe(mine), parts: mine });
        startSims(list, "compare"); break;
      }
      case "sim-stop": session.simJob = null; render(); break;
      case "sim-preset": { var ps = PM.PRESETS.filter(function (x) { return x.key === t.getAttribute("data-key"); })[0]; if (ps) { S.ui.sim.parts = partsToState(ps.parts); persist(); render(); } break; }
      case "sim-show": { var row = S.ui.sim.compare && S.ui.sim.compare.rows[+t.getAttribute("data-i")]; if (row) { S.ui.sim.last = row; persist(); render(); var sc = $("sim-chart"); if (sc) sc.scrollIntoView({ block: "center" }); } break; }
      case "scen-load": { var sc = S.scenarios.filter(function (x) { return x.id === t.getAttribute("data-id"); })[0]; if (sc) { session.scenDraft = Object.assign({ name: sc.name }, clone(sc.config)); render(); } break; }
      case "scen-del": armed(t, "Delete", function () { var id = t.getAttribute("data-id"), sc2 = S.scenarios.filter(function (x) { return x.id === id; })[0]; S.scenarios = S.scenarios.filter(function (x) { return x.id !== id; }); commit("Deleted the scenario \"" + (sc2 ? sc2.name : "") + "\"."); }); break;
      case "scen-use": {
        var sc3 = S.scenarios.filter(function (x) { return x.id === t.getAttribute("data-id"); })[0];
        if (!sc3) return;
        dialog("Use \"" + sc3.name + "\" as your plan?", '<p class="small">Its amounts replace your plan settings. Your purchase date, confirmed decisions and log are kept. Unconfirmed months are re-worked at the new settings.</p>', [{ label: "Use as plan", value: "ok", primary: true }, { label: "Cancel", value: null }]).then(function (res) {
          if (!res.value) return;
          var keep = { entryDate: S.config.entryDate, firstMonth: S.config.firstMonth };
          S.config = E.cleanConfig(Object.assign({}, sc3.config, keep));
          commit("Made the scenario \"" + sc3.name + "\" the plan."); toast("Plan updated.");
        });
        break;
      }
      case "pp-set": {
        var a = $("pp-new").value, b = $("pp-new2").value, err = $("pp-err");
        if (a !== b) { err.textContent = "The two passphrases do not match."; err.hidden = false; return; }
        var was = store.isEncrypted();
        store.setPassphrase(a, clone(S)).then(function () { S.log.unshift({ at: nowISO(), text: was ? "Changed the passphrase." : "Encrypted the saved plan with a passphrase." }); persist(); render(); toast("Encrypted. Keep your passphrase safe: it cannot be recovered."); armIdle(); }, function (e) { err.textContent = e.message; err.hidden = false; });
        break;
      }
      case "pp-remove": armed(t, "Remove encryption", function () { store.removePassphrase(clone(S)).then(function () { commit("Removed the passphrase encryption."); toast("Saved without encryption."); }); }); break;
      case "lock": doLock(); break;
      case "export": doExport(); break;
      case "import": $("file-in").value = ""; $("file-in").click(); break;
      case "wipe": armed(t, "Erase everything", function () { generation++; store.wipe(); S = blankState(); session = { bannerHidden: true, draft: null, scenDraft: null }; loadPrices(); render(); toast("Erased from this browser."); }); break;
    }
  });

  document.addEventListener("change", function (ev) {
    var t = ev.target;
    if (!S) return;
    var act = t.getAttribute("data-act");
    if (t.hasAttribute("data-sim")) {
      setSim(t.getAttribute("data-sim"), t.type === "checkbox" ? t.checked : t.value); persist();
      // Re-render after focus has moved on, then put focus back where it went.
      setTimeout(function () { var a = document.activeElement && document.activeElement.id; render(); if (a && $(a)) $(a).focus(); }, 0);
      return;
    }
    if (act === "pick-decision") { S.ui.viewKey = t.value; persist(); render(); }
    else if (act === "check") {
      var key = t.getAttribute("data-key"), id = t.getAttribute("data-id");
      if (CHECK_KEYS.indexOf(id) < 0) return;
      var m = S.months[key] || (S.months[key] = {}); m.checks = m.checks || {};
      if (t.checked) m.checks[id] = true; else delete m.checks[id];
      S.ui.changes++; persist(); render();
    } else if (act === "trigger-toggle") {
      var x = S.triggers.filter(function (y) { return y.id === t.getAttribute("data-id"); })[0];
      if (x) { x.done = t.checked; commit((x.done ? "Marked met: " : "Marked not met: ") + x.text.slice(0, 80) + "."); }
    }
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!S) return;
    if (t.id === "sim-target") {
      var tv = Math.round(nIn(t.value, 50, 99, 80)), r = S.ui.sim.last;
      S.ui.sim.target = tv; $("sim-target-out").textContent = tv + "%";
      if (r) $("sim-need").innerHTML = needHTML(r, tv);
      clearTimeout(session.simSave); session.simSave = setTimeout(persist, 400);
      return;
    }
    if (t.hasAttribute("data-cfg")) {
      session.draft = readPlanForm();
      var pv = $("plan-preview"); if (pv) pv.innerHTML = planPreview(session.draft);
      showWorkedOut(session.draft);
    } else if (t.hasAttribute("data-scen")) {
      var d = session.scenDraft, k = t.getAttribute("data-scen");
      d[k] = k === "name" ? t.value : (t.value.trim() === "" ? null : numIn(t.value));
      clearTimeout(session.scenT); session.scenT = setTimeout(function () { var pos = t.id, sel = t.selectionStart; render(); var el = $(pos); if (el) { el.focus(); try { el.setSelectionRange(sel, sel); } catch (e) {} } }, 400);
    }
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && ev.target.id === "trig-new") { ev.preventDefault(); var b = document.querySelector('[data-act="trigger-add"]'); if (b) b.click(); }
    if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches && ev.target.matches("tr[data-act]")) { ev.preventDefault(); ev.target.click(); }
  });

  $("file-in").addEventListener("change", function () {
    var f = this.files && this.files[0];
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) { toast("That file is too large to be a backup."); return; }
    var rd = new FileReader();
    rd.onload = function () { doImport(String(rd.result)); };
    rd.readAsText(f);
  });

  $("btn-theme").addEventListener("click", function () {
    var order = ["auto", "light", "dark"], cur = prefs.theme || "auto";
    prefs.theme = order[(order.indexOf(cur) + 1) % 3]; store.savePrefs(prefs); applyTheme(); if (S) renderHeader();
  });
  $("btn-lock").addEventListener("click", doLock);

  function applyTheme() {
    if (!prefs.theme || prefs.theme === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prefs.theme);
  }

  /* ------------------------------------------------------------------ */
  /* Lock, idle lock, other tabs                                          */
  /* ------------------------------------------------------------------ */

  function doLock() {
    if (!store.isEncrypted()) return;
    saving.then(function () {
      store.lock(); S = null; V = null;
      ["tab-overview", "tab-decision", "tab-history", "tab-whatif", "tab-plan", "tab-rules"].forEach(function (id) { $(id).innerHTML = ""; });
      $("hd-meta").innerHTML = "";
      showLock();
    });
  }

  function showLock() {
    $("app").hidden = true; $("lock").hidden = false; $("lock-err").hidden = true; $("lock-pass").value = ""; $("lock-pass").focus();
  }

  $("lock-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var pass = $("lock-pass").value, btn = this.querySelector("button");
    btn.disabled = true; btn.textContent = "Unlocking…";
    store.unlock(pass).then(function (state) { start(state); }, function (e) { $("lock-err").textContent = e.message; $("lock-err").hidden = false; })
      .then(function () { btn.disabled = false; btn.textContent = "Unlock"; });
  });
  $("lock-wipe").addEventListener("click", function () { armed(this, "Erase the locked plan", function () { generation++; store.wipe(); start(null); }); });

  function armIdle() {
    clearTimeout(idleTimer);
    if (store.isUnlocked()) idleTimer = setTimeout(doLock, IDLE_MS);
  }
  ["pointerdown", "keydown", "scroll"].forEach(function (e) { window.addEventListener(e, function () { if (S) armIdle(); }, { passive: true }); });

  window.addEventListener("storage", function (ev) {
    if (ev.key !== store.KEY || !S) return;
    store.reload().then(function (r) {
      if (r.status === "plain") { var tab = S.ui.tab; S = cleanState(r.state); S.ui.tab = tab; render(); toast("Updated from another tab."); }
      else if (r.status === "locked") doLock();
      else if (r.status === "empty") { S = blankState(); render(); }
    });
  });

  /* ------------------------------------------------------------------ */
  /* Start                                                               */
  /* ------------------------------------------------------------------ */

  function start(state) {
    S = state ? cleanState(state) : blankState();
    loadPrices();
    // Remember the visit so the next one can say what changed.
    if (S.setupDone) { S.ui.prevVisit = S.ui.lastVisit; S.ui.lastVisit = nowISO(); persist(); }
    $("lock").hidden = true; $("app").hidden = false;
    render(); armIdle();
  }

  applyTheme();
  var initial = store.load();
  if (initial.status === "locked") showLock();
  else if (initial.status === "broken") { start(null); toast("The saved data could not be read, so the dashboard started empty. Restore a backup if you have one."); }
  else start(initial.state || null);
})();
