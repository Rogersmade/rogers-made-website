/* =========================================================
   Rogers Made — admin dashboard
   Login uses Netlify Identity. No passwords or keys are stored
   in this file: every change is checked on the server, which
   only accepts logged-in users with the "admin" role.
   ========================================================= */
(function () {
  "use strict";

  var IDENTITY = "/.netlify/identity";
  var SESSION_KEY = "rm_admin_session";
  var MAX_PHOTOS = 5;
  var PHOTO_LONG_EDGE = 2000;
  var VIDEO_CHUNK = 3 * 1024 * 1024;
  var VIDEO_MAX = 20 * 1024 * 1024;
  var VIDEO_WARN = 10 * 1024 * 1024;

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var state = { categories: [], products: [], editing: null, photos: [], video: null, pendingToken: null, passwordMode: null, orders: null, orderFilter: "all", openOrders: {} };

  function esc(v) {
    return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function money(n) { return "£" + Number(n || 0).toFixed(2).replace(/\.00$/, ""); }
  function mb(bytes) { return (bytes / 1024 / 1024).toFixed(1) + " MB"; }
  function thumb(src, w) { return src && src.charAt(0) === "/" && location.protocol.indexOf("http") === 0 ? "/.netlify/images?url=" + encodeURIComponent(src) + "&w=" + w + "&q=70" : src; }

  /* ---------- Views & messages ---------- */

  function show(view) {
    $$("[data-view]").forEach(function (el) { el.hidden = el.getAttribute("data-view") !== view; });
    var signedIn = ["products", "editor", "video", "orders", "past-projects"].indexOf(view) !== -1;
    $$("[data-when=in]").forEach(function (el) { el.hidden = !signedIn; });
    $$(".a-tab").forEach(function (t) {
      var tab = t.getAttribute("data-tab");
      t.classList.toggle("is-active", tab === view || (tab === "products" && view === "editor"));
    });
    window.scrollTo(0, 0);
  }

  var toastTimer;
  function toast(msg, isError) {
    var el = $(".a-toast");
    el.textContent = msg;
    el.classList.toggle("is-error", !!isError);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, isError ? 6000 : 3500);
  }

  function setError(root, msg) {
    var el = $("[data-error]", root) || root;
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  function busy(btn, on, label) {
    if (!btn) return;
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || "Saving…"; btn.disabled = true; }
    else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
  }

  /* ---------- Login session (Netlify Identity) ---------- */

  function loadSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch (e) { return null; }
  }
  function saveSession(t) {
    var s = { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000 };
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    return s;
  }
  function clearSession() { localStorage.removeItem(SESSION_KEY); }

  function identity(path, opts) {
    opts = opts || {};
    return fetch(IDENTITY + path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var err = new Error(body.error_description || body.msg || body.error || "Request failed");
          err.status = res.status;
          throw err;
        }
        return body;
      });
    });
  }

  function tokenRequest(params) {
    return identity("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString()
    }).then(saveSession);
  }

  var refreshing = null;
  function accessToken() {
    var s = loadSession();
    if (!s) return Promise.reject(Object.assign(new Error("Please log in."), { status: 401 }));
    if (s.expires_at - Date.now() > 60000) return Promise.resolve(s.access_token);
    if (!refreshing) {
      refreshing = tokenRequest({ grant_type: "refresh_token", refresh_token: s.refresh_token })
        .then(function (n) { return n.access_token; })
        .catch(function (e) { clearSession(); e.status = 401; throw e; })
        .then(function (t) { refreshing = null; return t; }, function (e) { refreshing = null; throw e; });
    }
    return refreshing;
  }

  // Calls the private admin API with the login token
  function api(path, opts) {
    opts = opts || {};
    return accessToken().then(function (token) {
      var headers = Object.assign({ Authorization: "Bearer " + token }, opts.headers || {});
      if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
      return fetch("/api/admin/" + path, { method: opts.method || "GET", headers: headers, body: opts.body });
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var err = new Error(body.error || "Something went wrong. Please try again.");
          err.status = res.status;
          throw err;
        }
        return body;
      });
    }).catch(function (err) {
      if (err.status === 401 || err.status === 403) {
        clearSession();
        show("login");
        setError($("[data-form=login]"), err.message);
      }
      throw err;
    });
  }

  function enterDashboard() {
    show("loading");
    return api("me").then(function (me) {
      applyEmailMode(me && me.emailMode);
      return loadProducts();
    }).then(function () {
      show("products");
      // Fetch orders quietly so the Orders tab can show how many are new
      loadOrders().catch(function () {});
    }).catch(function (err) {
      if (err.status !== 401 && err.status !== 403) { show("login"); setError($("[data-form=login]"), err.message); }
    });
  }

  function initAuth() {
    var loginForm = $("[data-form=login]");
    loginForm.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(loginForm, "");
      var email = loginForm.email.value.trim();
      var password = loginForm.password.value;
      if (!email || !password) { setError(loginForm, "Please enter your email and password."); return; }
      var btn = $("button[type=submit]", loginForm);
      busy(btn, true, "Logging in…");
      tokenRequest({ grant_type: "password", username: email, password: password })
        .then(function () { loginForm.reset(); return enterDashboard(); })
        .catch(function (err) {
          if (err.status === 400 || err.status === 401) setError(loginForm, "Incorrect email or password.");
          else if (err.status === 404) setError(loginForm, "Login isn't switched on for this site yet.");
          else if (err.status === 429) setError(loginForm, "Too many attempts. Please wait a few minutes.");
          else if (!err.status || err.status >= 500 || err.message === "Request failed") setError(loginForm, "Couldn't log in just now. Please try again.");
          else setError(loginForm, err.message);
        })
        .then(function () { busy(btn, false); });
    });

    var forgotForm = $("[data-form=forgot]");
    forgotForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var email = forgotForm.email.value.trim();
      if (!email) { setError(forgotForm, "Please enter your email."); return; }
      var btn = $("button[type=submit]", forgotForm);
      busy(btn, true, "Sending…");
      identity("/recover", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: email }) })
        .catch(function () { /* same message either way */ })
        .then(function () {
          busy(btn, false);
          show("login");
          toast("If that email has an admin account, a reset link is on its way.");
        });
    });

    var pwForm = $("[data-form=password]");
    pwForm.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(pwForm, "");
      var pw = pwForm.password.value;
      if (pw.length < 10) { setError(pwForm, "Please use at least 10 characters."); return; }
      if (pw !== pwForm.confirm.value) { setError(pwForm, "The two passwords don't match."); return; }
      var btn = $("button[type=submit]", pwForm);
      busy(btn, true);
      var done;
      if (state.passwordMode === "invite") {
        done = identity("/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "signup", token: state.pendingToken, password: pw }) }).then(saveSession);
      } else {
        done = accessToken().then(function (t) {
          return identity("/user", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + t }, body: JSON.stringify({ password: pw }) });
        });
      }
      done.then(function () {
        pwForm.reset();
        toast("Password saved.");
        return enterDashboard();
      }).catch(function (err) {
        setError(pwForm, err.status === 422 ? "That password isn't allowed. Try a longer one." : "This link has expired. Ask for a new one from the login page.");
      }).then(function () { busy(btn, false); });
    });

    $$("[data-show]").forEach(function (b) {
      b.addEventListener("click", function () { show(b.getAttribute("data-show")); });
    });

    $("[data-logout]").addEventListener("click", function () {
      var s = loadSession();
      clearSession();
      if (s) fetch(IDENTITY + "/logout", { method: "POST", headers: { Authorization: "Bearer " + s.access_token } }).catch(function () {});
      show("login");
    });
  }

  // Links from invite / password reset emails
  function handleEmailLink() {
    var params = new URLSearchParams(location.hash.slice(1));
    var invite = params.get("invite_token");
    var recovery = params.get("recovery_token");
    var confirm = params.get("confirmation_token");
    if (!invite && !recovery && !confirm) return false;
    history.replaceState(null, "", location.pathname);

    if (invite) {
      state.pendingToken = invite;
      state.passwordMode = "invite";
      show("password");
      return true;
    }
    show("loading");
    identity("/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: recovery ? "recovery" : "signup", token: recovery || confirm }) })
      .then(saveSession)
      .then(function () {
        if (recovery) { state.passwordMode = "recovery"; show("password"); }
        else enterDashboard();
      })
      .catch(function () {
        show("login");
        setError($("[data-form=login]"), "That link has expired or was already used.");
      });
    return true;
  }

  /* ---------- Products ---------- */

  function loadProducts() {
    return api("products").then(function (data) {
      // The server's order is the saved order. An arrangement that hasn't been saved
      // yet (e.g. after editing a product) is kept, with any new products at the end.
      var pending = orderChanged() ? productIds() : null;
      state.categories = data.categories || [];
      state.products = data.products || [];
      state.savedOrder = state.products.map(function (p) { return p.id; });
      if (pending) {
        var at = {};
        pending.forEach(function (id, i) { at[id] = i; });
        state.products = state.products.map(function (p, i) { return { p: p, i: i }; }).sort(function (a, b) {
          var x = a.p.id in at ? at[a.p.id] : pending.length + a.i;
          var y = b.p.id in at ? at[b.p.id] : pending.length + b.i;
          return x - y;
        }).map(function (o) { return o.p; });
      }
      renderProducts();
    });
  }

  /* Manual shop order (drag and drop) */

  function productIds() { return state.products.map(function (p) { return p.id; }); }
  function orderChanged() { return !!state.savedOrder && productIds().join("\n") !== state.savedOrder.join("\n"); }

  function syncOrderBar() {
    var changed = orderChanged();
    $("[data-order-bar]").hidden = !changed;
    $("[data-order-hint]").hidden = state.products.length < 2;
  }

  function announce(msg) {
    var live = $("[data-order-live]");
    live.textContent = "";
    setTimeout(function () { live.textContent = msg; }, 30);
  }

  // Moves product `from` to index `to`, redraws the list and keeps focus on its handle
  function moveProduct(from, to, focus) {
    var n = state.products.length;
    to = Math.max(0, Math.min(n - 1, to));
    if (from === to) return;
    var p = state.products.splice(from, 1)[0];
    state.products.splice(to, 0, p);
    renderProducts();
    if (focus) {
      var handle = $('[data-drag="' + p.id + '"]');
      if (handle) handle.focus();
      announce(p.name + " moved to position " + (to + 1) + " of " + n + ".");
    }
  }

  function initDrag(list) {
    var drag = null;

    function onMove(e) {
      if (!drag || e.pointerId !== drag.pointer) return;
      drag.clientY = e.clientY;
      update();
    }

    function update() {
      var li = drag.li;
      var dy = drag.clientY + window.scrollY - drag.startY;
      // Swap with a neighbour once the dragged row's middle passes the neighbour's middle
      var moved = true;
      while (moved) {
        moved = false;
        var prev = li.previousElementSibling, next = li.nextElementSibling;
        var mid = li.offsetTop + li.offsetHeight / 2 + dy;
        if (prev && mid < prev.offsetTop + prev.offsetHeight / 2) {
          list.insertBefore(li, prev);
          drag.startY -= prev.offsetHeight; dy += prev.offsetHeight; moved = true;
        } else if (next && mid > next.offsetTop + next.offsetHeight / 2) {
          list.insertBefore(next, li);
          drag.startY += next.offsetHeight; dy -= next.offsetHeight; moved = true;
        }
      }
      li.style.transform = "translateY(" + dy + "px)";
      numberRows();
    }

    // Keeps scrolling while the dragged row is held near the top or bottom of the screen
    function autoScroll() {
      if (!drag) return;
      var top = 110, edge = 70, speed = 0;
      if (drag.clientY < top) speed = -Math.min(18, (top - drag.clientY) / 4 + 4);
      else if (drag.clientY > window.innerHeight - edge) speed = Math.min(18, (drag.clientY - (window.innerHeight - edge)) / 4 + 4);
      if (speed) {
        var before = window.scrollY;
        window.scrollBy(0, speed);
        if (window.scrollY !== before) update();
      }
      drag.frame = requestAnimationFrame(autoScroll);
    }

    function numberRows() {
      $$("[data-pos]", list).forEach(function (el, i) { el.textContent = i + 1; });
    }

    function end(e) {
      if (!drag || (e && e.pointerId !== drag.pointer)) return;
      cancelAnimationFrame(drag.frame);
      var li = drag.li;
      li.style.transform = "";
      li.classList.remove("is-dragging");
      list.classList.remove("is-sorting");
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      var id = li.getAttribute("data-id");
      var order = $$("[data-id]", list).map(function (el) { return el.getAttribute("data-id"); });
      drag = null;
      var byId = {};
      state.products.forEach(function (p) { byId[p.id] = p; });
      state.products = order.map(function (k) { return byId[k]; });
      renderProducts();
      var handle = $('[data-drag="' + id + '"]');
      if (handle) handle.focus({ preventScroll: true });
    }

    list.addEventListener("pointerdown", function (e) {
      var handle = e.target.closest("[data-drag]");
      if (!handle || drag || (e.pointerType === "mouse" && e.button !== 0)) return;
      e.preventDefault();
      var li = handle.closest("[data-id]");
      drag = { li: li, pointer: e.pointerId, startY: e.clientY + window.scrollY, clientY: e.clientY };
      li.classList.add("is-dragging");
      list.classList.add("is-sorting");
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", end);
      document.addEventListener("pointercancel", end);
      drag.frame = requestAnimationFrame(autoScroll);
    });

    list.addEventListener("keydown", function (e) {
      var handle = e.target.closest("[data-drag]");
      if (!handle) return;
      var from = Number(handle.getAttribute("data-index"));
      var to = { ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: state.products.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      moveProduct(from, to, true);
    });
  }

  function saveOrder() {
    var btn = $("[data-order-save]");
    var ids = productIds();
    busy(btn, true, "Saving…");
    api("product-order", { method: "PUT", json: { ids: ids } })
      .then(function () {
        state.savedOrder = ids;
        syncOrderBar();
        toast("Order saved. The shop now shows products in this order.");
      })
      .catch(function (err) {
        toast(err.message, true);
        // Someone added or removed a product meanwhile: show the current list (keeping this arrangement)
        if (err.status === 409) loadProducts().catch(function () {});
      })
      .then(function () { busy(btn, false); });
  }

  function undoOrder() {
    var byId = {};
    state.products.forEach(function (p) { byId[p.id] = p; });
    state.products = state.savedOrder.map(function (id) { return byId[id]; }).filter(Boolean);
    renderProducts();
    announce("Order changes undone.");
  }

  function categoryName(id) {
    for (var i = 0; i < state.categories.length; i++) if (state.categories[i].id === id) return state.categories[i].name;
    return id;
  }

  function imgSrc(im) { return typeof im === "string" ? im : (im && im.src) || ""; }

  function renderProducts() {
    var list = $("[data-product-list]");
    var n = state.products.length;
    $("[data-product-count]").textContent = n + (n === 1 ? " product" : " products") + " in the shop";
    if (!n) { syncOrderBar(); list.innerHTML = '<li class="a-empty">No products yet. Press “Add product” to create one.</li>'; return; }
    syncOrderBar();
    var sortable = n > 1;
    list.classList.toggle("is-sortable", sortable);
    list.innerHTML = state.products.map(function (p, i) {
      var first = imgSrc((p.images || [])[0]);
      var out = !p.stock;
      return '<li class="a-item" data-id="' + esc(p.id) + '">' +
        '<span class="a-order-cell">' +
          (sortable ? '<button type="button" class="a-drag" data-drag="' + esc(p.id) + '" data-index="' + i + '" aria-label="Move ' + esc(p.name) + ', position ' + (i + 1) + ' of ' + n + '. Use the up and down arrow keys to move it." title="Drag to change the order">' +
            '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><g fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></g></svg>' +
          "</button>" : "") +
          '<span class="a-pos" data-pos aria-hidden="true">' + (i + 1) + "</span>" +
        "</span>" +
        (first ? '<img class="a-thumb" src="' + esc(thumb(first, 140)) + '" alt="" loading="lazy">' : '<span class="a-thumb"></span>') +
        '<div><div class="a-item-name">' + esc(p.name) + '</div>' +
        '<div class="a-item-meta">' + esc(categoryName(p.category)) + ' · ' + money(p.price) + ' · delivery ' + (p.delivery ? money(p.delivery) : "free") + '</div></div>' +
        '<span class="a-stock' + (out ? " is-out" : "") + '">' + (out ? "Sold out" : p.stock + " in stock") + '</span>' +
        '<button type="button" class="a-btn a-btn-ghost" data-edit="' + esc(p.id) + '">Edit</button>' +
        '</li>';
    }).join("");
  }

  function openEditor(p) {
    var form = $("[data-form=product]");
    state.editing = p || null;
    form.reset();
    setError(form, "");
    $("[data-editor-title]").textContent = p ? "Edit product" : "New product";
    $("[data-delete]").hidden = !p;
    form.category.innerHTML = '<option value="">Choose…</option>' + state.categories.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>';
    }).join("");

    p = p || { price: "", delivery: 3.95, stock: 1, description: [], features: [], details: [], images: [] };
    form.name.value = p.name || "";
    form.category.value = p.category || "";
    form.price.value = p.price === "" ? "" : Number(p.price);
    form.delivery.value = Number(p.delivery || 0);
    form.stock.value = p.stock == null ? 0 : p.stock;
    form.deliveryNote.value = p.deliveryNote || "";
    form.badge.value = p.badge || "";
    form.summary.value = p.summary || "";
    form.description.value = (p.description || []).join("\n\n");
    form.features.value = (p.features || []).join("\n");
    form.details.value = (p.details || []).map(function (d) { return d[0] + ": " + d[1]; }).join("\n");
    form.hasPersonalisation.checked = !!p.personalisation;
    form.personalisation.value = p.personalisation || "";
    form.dataset.featuresTitle = p.featuresTitle || "";
    syncPersonalisation();

    state.photos = (p.images || []).map(function (im) {
      return { src: imgSrc(im), fit: typeof im === "object" && im.fit === "contain" };
    });
    renderPhotos();
    show("editor");
    if (!state.editing) form.name.focus();
  }

  function syncPersonalisation() {
    var form = $("[data-form=product]");
    $("[data-personal-hint]").hidden = !form.hasPersonalisation.checked;
  }

  function renderPhotos() {
    var ul = $("[data-photos]");
    var n = state.photos.length;
    $("[data-photo-count]").textContent = n + " of " + MAX_PHOTOS;
    $("[data-add-photo]").hidden = n >= MAX_PHOTOS;
    ul.innerHTML = state.photos.map(function (ph, i) {
      var src = ph.preview || thumb(ph.src, 320);
      return '<li class="a-photo">' +
        (i === 0 ? '<span class="a-photo-main">Main photo</span>' : "") +
        '<img src="' + esc(src) + '" alt="Photo ' + (i + 1) + '"' + (ph.fit ? ' class="is-contain"' : "") + '>' +
        '<div class="a-photo-tools">' +
          '<button type="button" data-photo-move="-1" data-i="' + i + '" aria-label="Move earlier"' + (i === 0 ? " disabled" : "") + '>&larr;</button>' +
          '<button type="button" data-photo-move="1" data-i="' + i + '" aria-label="Move later"' + (i === n - 1 ? " disabled" : "") + '>&rarr;</button>' +
          '<button type="button" data-photo-remove data-i="' + i + '">Remove</button>' +
          '<label class="a-photo-fit"><input type="checkbox" data-photo-fit data-i="' + i + '"' + (ph.fit ? " checked" : "") + '> Show whole photo (no cropping)</label>' +
        '</div></li>';
    }).join("");
  }

  // Resize in the browser so uploads are quick and storage stays small
  function resizePhoto(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, PHOTO_LONG_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = document.createElement("canvas");
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        var ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob(function (blob) { blob ? resolve(blob) : reject(new Error("resize failed")); }, "image/jpeg", 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("unreadable")); };
      img.src = url;
    });
  }

  function addPhotos(files) {
    var room = MAX_PHOTOS - state.photos.length;
    var list = Array.prototype.slice.call(files, 0, room);
    if (files.length > room) toast("Only " + MAX_PHOTOS + " photos per product. Extra photos were skipped.", true);
    return Promise.all(list.map(function (f) {
      return resizePhoto(f).then(function (blob) {
        state.photos.push({ blob: blob, preview: URL.createObjectURL(blob), fit: false });
      }).catch(function () {
        toast("“" + f.name + "” couldn't be read. Please use a JPEG or PNG photo.", true);
      });
    })).then(renderPhotos);
  }

  function uploadPendingPhotos() {
    return state.photos.reduce(function (chain, ph) {
      return chain.then(function () {
        if (!ph.blob) return;
        return api("photos", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: ph.blob }).then(function (r) {
          ph.src = r.src;
          delete ph.blob;
        });
      });
    }, Promise.resolve());
  }

  function lines(v) { return v.split("\n").map(function (s) { return s.trim(); }).filter(Boolean); }

  function readProductForm(form) {
    return {
      name: form.name.value.trim(),
      category: form.category.value,
      price: form.price.value,
      delivery: form.delivery.value || 0,
      stock: Number(form.stock.value),
      deliveryNote: form.deliveryNote.value.trim(),
      badge: form.badge.value.trim(),
      summary: form.summary.value.trim(),
      description: form.description.value.split(/\n\s*\n/).map(function (s) { return s.trim(); }).filter(Boolean),
      features: lines(form.features.value),
      featuresTitle: form.dataset.featuresTitle || "",
      details: lines(form.details.value).map(function (l) {
        var i = l.indexOf(":");
        return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : ["Detail", l];
      }),
      personalisation: form.hasPersonalisation.checked ? (form.personalisation.value.trim() || "Tell me how you'd like this personalised.") : "",
      images: state.photos.map(function (ph) { return ph.fit ? { src: ph.src, fit: "contain" } : ph.src; })
    };
  }

  function initProducts() {
    var form = $("[data-form=product]");

    $("[data-new-product]").addEventListener("click", function () { openEditor(null); });
    initDrag($("[data-product-list]"));
    $("[data-order-save]").addEventListener("click", saveOrder);
    $("[data-order-undo]").addEventListener("click", undoOrder);
    window.addEventListener("beforeunload", function (e) {
      if (!orderChanged()) return;
      e.preventDefault();
      e.returnValue = "";
    });
    $("[data-product-list]").addEventListener("click", function (e) {
      var b = e.target.closest("[data-edit]");
      if (!b) return;
      var id = b.getAttribute("data-edit");
      openEditor(state.products.filter(function (p) { return p.id === id; })[0]);
    });
    $$("[data-back]").forEach(function (b) { b.addEventListener("click", function () { show("products"); }); });
    form.hasPersonalisation.addEventListener("change", syncPersonalisation);

    $("[data-add-photo] input").addEventListener("change", function (e) {
      var input = e.target;
      addPhotos(input.files).then(function () { input.value = ""; });
    });
    $("[data-photos]").addEventListener("click", function (e) {
      var b = e.target.closest("button[data-i]");
      if (!b) return;
      var i = Number(b.getAttribute("data-i"));
      if (b.hasAttribute("data-photo-remove")) state.photos.splice(i, 1);
      else {
        var j = i + Number(b.getAttribute("data-photo-move"));
        var tmp = state.photos[i]; state.photos[i] = state.photos[j]; state.photos[j] = tmp;
      }
      renderPhotos();
    });
    $("[data-photos]").addEventListener("change", function (e) {
      if (!e.target.hasAttribute("data-photo-fit")) return;
      state.photos[Number(e.target.getAttribute("data-i"))].fit = e.target.checked;
      renderPhotos();
    });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(form, "");
      var data = readProductForm(form);
      if (!data.name) return setError(form, "Please enter a product name.");
      if (!data.category) return setError(form, "Please choose a category.");
      if (data.price === "" || Number(data.price) < 0) return setError(form, "Please enter a price.");
      if (!Number.isInteger(data.stock) || data.stock < 0) return setError(form, "Stock must be a whole number (0 or more).");
      if (!state.photos.length) return setError(form, "Please add at least one photo.");

      var btn = $("button[type=submit]", form);
      busy(btn, true, state.photos.some(function (p) { return p.blob; }) ? "Uploading photos…" : "Saving…");
      uploadPendingPhotos().then(function () {
        btn.textContent = "Saving…";
        data.images = readProductForm(form).images;
        return state.editing
          ? api("products/" + encodeURIComponent(state.editing.id), { method: "PUT", json: data })
          : api("products", { method: "POST", json: data });
      }).then(function () {
        return loadProducts();
      }).then(function () {
        show("products");
        toast("Saved. The website is updated.");
      }).catch(function (err) {
        setError(form, err.message);
      }).then(function () { busy(btn, false); });
    });

    $("[data-delete]").addEventListener("click", function () {
      var p = state.editing;
      if (!p || !confirm("Delete “" + p.name + "”? This removes it from the shop and can't be undone.")) return;
      var btn = $("[data-delete]");
      busy(btn, true, "Deleting…");
      api("products/" + encodeURIComponent(p.id), { method: "DELETE" })
        .then(loadProducts)
        .then(function () { show("products"); toast("Product deleted."); })
        .catch(function (err) { setError(form, err.message); })
        .then(function () { busy(btn, false); });
    });
  }

  /* ---------- Homepage video ---------- */

  var preview = { file: null, url: null, poster: null };

  function loadVideo() {
    return api("video").then(function (r) { state.video = r.video; renderVideo(); });
  }

  function renderVideo() {
    var v = state.video;
    $("[data-video-enabled]").checked = !!v.enabled;
    $("[data-video-state]").textContent = v.enabled ? "The video is showing on the homepage." : "The video banner is hidden. The homepage starts with the main hero.";
    var cur = $("[data-current-video]");
    cur.removeAttribute("src");
    cur.load();
    cur.poster = v.poster;
    cur.controls = false;
    $("[data-play-current]").hidden = false;
    $("[data-current-info]").textContent = v.custom
      ? "Your uploaded video" + (v.size ? " (" + mb(v.size) + ")" : "") + (v.updatedAt ? ", published " + new Date(v.updatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "") + "."
      : "The original workshop video.";
    $("[data-restore]").hidden = !v.custom;
  }

  function resetPreview() {
    if (preview.url) URL.revokeObjectURL(preview.url);
    preview = { file: null, url: null, poster: null };
    var pv = $("[data-preview-video]");
    pv.removeAttribute("src");
    pv.load();
    $("[data-preview]").hidden = true;
    $("[data-video-file]").value = "";
    $("[data-progress]").hidden = true;
    setError($("[data-video-error]"), "");
  }

  // Grab a still frame to use as the poster while the video loads
  function capturePoster(video) {
    return new Promise(function (resolve) {
      try {
        var w = Math.min(1280, video.videoWidth || 1280);
        var h = Math.round(w * (video.videoHeight / video.videoWidth)) || 550;
        var canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(video, 0, 0, w, h);
        canvas.toBlob(function (b) { resolve(b); }, "image/jpeg", 0.8);
      } catch (e) { resolve(null); }
    });
  }

  function chooseVideo(file) {
    resetPreview();
    if (!file) return;
    var err = $("[data-video-error]");
    $("[data-preview]").hidden = false;
    if (!/\.mp4$/i.test(file.name) && file.type !== "video/mp4") {
      $("[data-preview-info]").textContent = "";
      $("[data-publish]").disabled = true;
      return setError(err, "Please choose an MP4 video file.");
    }
    if (file.size > VIDEO_MAX) {
      $("[data-preview-info]").textContent = "";
      $("[data-publish]").disabled = true;
      return setError(err, "This video is " + mb(file.size) + ". The limit is 20 MB, so please compress it first (see the tip above).");
    }
    $("[data-publish]").disabled = false;
    preview.file = file;
    preview.url = URL.createObjectURL(file);
    var pv = $("[data-preview-video]");
    pv.muted = true;
    $("[data-preview-sound]").textContent = "Sound off";
    pv.src = preview.url;
    pv.play().catch(function () {});
    pv.addEventListener("loadeddata", function grab() {
      pv.removeEventListener("loadeddata", grab);
      capturePoster(pv).then(function (b) { preview.poster = b; });
      var secs = Math.round(pv.duration || 0);
      $("[data-preview-info]").textContent = file.name + " · " + mb(file.size) + (secs ? " · " + secs + " seconds" : "") +
        (file.size > VIDEO_WARN ? " — this is quite large; a smaller file will load faster for visitors and cost less bandwidth." : "");
    });
    pv.addEventListener("error", function () {
      setError(err, "This video can't be played in the browser. Please export it as an MP4 (H.264) file.");
      $("[data-publish]").disabled = true;
    }, { once: true });
  }

  function publishVideo() {
    var file = preview.file;
    if (!file) return;
    var btn = $("[data-publish]");
    var bar = $("[data-progress]");
    var fill = $("span", bar);
    var err = $("[data-video-error]");
    setError(err, "");
    busy(btn, true, "Uploading…");
    $("[data-preview-cancel]").disabled = true;
    bar.hidden = false;
    fill.style.width = "0%";

    var id = null; // picked by the server when the upload starts
    var chunks = Math.ceil(file.size / VIDEO_CHUNK);
    var done = 0;
    var posterSrc = null;

    function sendChunk(i) {
      var part = file.slice(i * VIDEO_CHUNK, Math.min(file.size, (i + 1) * VIDEO_CHUNK));
      var attempt = function (tries) {
        return api("video/upload/" + id + "/" + i, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: part })
          .catch(function (e) { if (tries > 0 && e.status !== 401 && e.status !== 403) return attempt(tries - 1); throw e; });
      };
      return attempt(2).then(function () {
        done++;
        fill.style.width = Math.round((done / (chunks + 1)) * 100) + "%";
      });
    }

    var chain = api("video/upload", { method: "POST" }).then(function (r) { id = r.uploadId; });
    if (preview.poster) {
      chain = chain.then(function () {
        return api("photos", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: preview.poster })
          .then(function (r) { posterSrc = r.src; })
          .catch(function () { /* poster is optional */ });
      });
    }
    for (var i = 0; i < chunks; i++) chain = chain.then(sendChunk.bind(null, i));

    chain.then(function () {
      btn.textContent = "Publishing…";
      return api("video/publish", { method: "POST", json: { uploadId: id, size: file.size, poster: posterSrc } });
    }).then(function (r) {
      fill.style.width = "100%";
      state.video = r.video;
      resetPreview();
      renderVideo();
      toast("New homepage video published.");
    }).catch(function (e) {
      setError(err, e.message || "The upload didn't finish. Please try again.");
    }).then(function () {
      busy(btn, false);
      $("[data-preview-cancel]").disabled = false;
    });
  }

  function initVideo() {
    $("[data-video-enabled]").addEventListener("change", function (e) {
      var box = e.target;
      box.disabled = true;
      api("video", { method: "PUT", json: { enabled: box.checked } }).then(function (r) {
        state.video = r.video;
        renderVideo();
        toast(r.video.enabled ? "Video banner switched on." : "Video banner switched off.");
      }).catch(function (err) {
        box.checked = !box.checked;
        toast(err.message, true);
      }).then(function () { box.disabled = false; });
    });

    $("[data-play-current]").addEventListener("click", function () {
      var v = $("[data-current-video]");
      v.src = state.video.src;
      v.controls = true;
      v.play().catch(function () {});
      $("[data-play-current]").hidden = true;
    });

    $("[data-restore]").addEventListener("click", function () {
      if (!confirm("Go back to the original workshop video? Your uploaded video will be removed.")) return;
      api("video", { method: "PUT", json: { restoreOriginal: true } }).then(function (r) {
        state.video = r.video;
        renderVideo();
        toast("The original video is back on the homepage.");
      }).catch(function (err) { toast(err.message, true); });
    });

    $("[data-video-file]").addEventListener("change", function (e) { chooseVideo(e.target.files[0]); });
    $("[data-preview-cancel]").addEventListener("click", resetPreview);
    $("[data-publish]").addEventListener("click", publishVideo);
    $("[data-preview-sound]").addEventListener("click", function () {
      var pv = $("[data-preview-video]");
      pv.muted = !pv.muted;
      if (!pv.muted && pv.paused) pv.play().catch(function () {});
      this.textContent = pv.muted ? "Sound off" : "Sound on";
      this.setAttribute("aria-label", pv.muted ? "Turn sound on" : "Turn sound off");
    });
  }

  /* ---------- Orders ---------- */
  // Payment status is set only by the verified Stripe webhook. The admin can
  // only move paid orders through New → Processing → Dispatched → Completed.

  var FULFILMENT = [["new", "New"], ["processing", "Processing"], ["dispatched", "Dispatched"], ["completed", "Completed"]];
  var PAYMENT = {
    paid: { label: "Paid", cls: "is-paid" },
    pending: { label: "Pending", cls: "is-pending" },
    failed: { label: "Failed", cls: "is-failed" },
    expired: { label: "Failed", cls: "is-failed" },
    refunded: { label: "Refunded", cls: "is-refunded" }
  };

  function pounds(n) { return "£" + Number(n || 0).toFixed(2); }
  function when(d) {
    if (!d) return "";
    return new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  }
  function fulfilmentLabel(v) {
    for (var i = 0; i < FULFILMENT.length; i++) if (FULFILMENT[i][0] === v) return FULFILMENT[i][1];
    return "New";
  }
  function isPaidOrder(o) { return o.payment === "paid" || o.payment === "refunded"; }
  function paymentGroup(o) { return o.payment === "expired" ? "failed" : o.payment; }

  // The TEST MODE banner is visible by default and hidden only when the server
  // confirms this is the published live site, so it stays up if anything goes wrong.
  function applyEmailMode(mode) {
    $("[data-email-test-mode]").hidden = !!(mode && mode.live === true);
    if (mode && mode.testRecipient) $$("[data-test-recipient]").forEach(function (el) { el.textContent = mode.testRecipient; });
  }

  // Which Stripe mode checkout is using, from the server
  function applyPaymentMode(mode) {
    var el = $("[data-payment-mode]");
    var text = {
      test: "Payments: Stripe TEST mode. No real money is taken; customers pay with test cards.",
      live: "Payments: LIVE. Customers are charged real money.",
      unavailable: "Payments: unavailable. Checkout can't start: the Stripe key is missing or invalid (live keys only work on the live site)."
    }[mode];
    el.hidden = !text;
    el.textContent = text || "";
    el.className = "a-pay-mode is-" + (mode || "unknown");
  }

  // Which database this deploy uses, whether it's the live one, and where the preview
  // clean-up stands (read-only, admins only, from the server). Never blocks the Orders
  // tab; if it can't load, it says so instead of staying hidden.
  function databaseStatusLines(d) {
    var production = d.productionDatabase === true
      ? "Production database: yes, this is the live database" + (d.productionDatabaseBasis === "branch-id" ? " (its branch ID matches the pinned live ID)." : " (Netlify reports this as the published live site).")
      : d.productionDatabase === false
        ? "Production database: no, this is a separate copy" + (d.productionDatabaseBasis === "branch-id" ? " (its branch ID differs from the pinned live ID)." : " (Netlify reports this as a Deploy Preview).")
        : "Production database: not confirmed for this deploy.";
    var cleanup;
    if (d.cleaned) cleanup = "Preview data clean-up: done (" + d.cleaned.orders + " orders and " + d.cleaned.emails + " email records now hold test data).";
    else if (!d.productionBranchPinned) cleanup = "Preview data clean-up: not active yet (the live database's branch ID hasn't been pinned).";
    else if (d.isProductionBranch) cleanup = "Preview data clean-up: never runs here (this is the live database).";
    else if (!d.deployPreview) cleanup = "Preview data clean-up: doesn't run here (not a deploy preview).";
    else if (!d.switchedOn) cleanup = "Preview data clean-up: switched off.";
    else cleanup = "Preview data clean-up: waiting to run.";
    return ["Database branch ID: " + (d.branchId || "not reported"), production, cleanup];
  }
  function loadDatabaseStatus() {
    var el = $("[data-db-status]");
    function showLines(lines) {
      el.textContent = "";
      lines.forEach(function (line, i) {
        if (i) el.appendChild(document.createElement("br"));
        el.appendChild(document.createTextNode(line));
      });
      el.hidden = false;
    }
    return api("database").then(function (d) { showLines(databaseStatusLines(d || {})); })
      .catch(function (err) {
        if (err && (err.status === 401 || err.status === 403)) return;
        showLines(["Database status couldn't be loaded. Use Refresh to try again."]);
      });
  }

  function loadOrders() {
    loadDatabaseStatus();
    return api("orders").then(function (data) {
      state.orders = data.orders || [];
      applyEmailMode(data.emailMode);
      applyPaymentMode(data.paymentMode);
      $("[data-customer-hidden]").hidden = data.customerDetailsHidden !== true;
      renderOrders();
    });
  }

  function updateNewCount() {
    var n = (state.orders || []).filter(function (o) { return o.payment === "paid" && o.fulfilment === "new"; }).length;
    var badge = $("[data-new-orders]");
    badge.textContent = n;
    badge.hidden = !n;
    badge.setAttribute("aria-label", n + " new paid " + (n === 1 ? "order" : "orders"));
  }

  function paymentNote(o) {
    if (o.payment === "paid") return "Paid " + when(o.paidAt) + (o.refunded > 0 ? " · " + pounds(o.refunded) + " refunded" : "");
    if (o.payment === "refunded") return "Refunded " + pounds(o.refunded || o.total) + (o.refundedAt ? " on " + when(o.refundedAt) : "");
    if (o.payment === "pending") return "Awaiting payment. The customer is on (or left) the Stripe payment page. Their items are reserved, without reducing stock, until Stripe confirms payment or the checkout ends unpaid (normally within 30 minutes).";
    if (o.payment === "failed") return "The payment failed. No money was taken and stock was not reduced.";
    if (o.payment === "expired") return "Checkout was abandoned or expired. No money was taken and stock was not reduced.";
    return "";
  }

  function addressLines(a) {
    a = a || {};
    return [a.line1, a.line2, a.town, a.county, a.postcode, a.country].filter(function (s) { return s && String(s).trim(); });
  }

  function emailNote(e, kind) {
    if (!e) return '<span class="a-muted">' + (kind === "dispatch" ? "Sent when you mark the order Dispatched" : "Not sent") + '</span>';
    var to = e.test ? " (test, sent to you instead of the customer)" : (e.to ? " to " + esc(e.to) : "");
    if (e.status === "sent") return '<span class="a-o-email is-sent">Sent</span> ' + esc(when(e.sentAt)) + to;
    if (e.status === "skipped") return '<span class="a-o-email is-skipped">Not sent</span> <span class="a-muted">' + esc(e.error || "") + '</span>';
    if (e.status === "failed") return '<span class="a-o-email is-failed">Not sent yet</span> <span class="a-muted">Retrying automatically</span>' + (e.error ? ' <span class="a-muted" title="' + esc(e.error) + '">(details)</span>' : "");
    if (e.status === "queued") return '<span class="a-muted">Waiting to send</span>';
    return '<span class="a-muted">Sending…</span>';
  }

  function orderHTML(o) {
    var pay = PAYMENT[o.payment] || { label: o.payment, cls: "" };
    var paid = isPaidOrder(o);
    var count = o.items.reduce(function (n, i) { return n + i.qty; }, 0);
    var open = state.openOrders[o.ref] ? " open" : "";

    var items = o.items.map(function (i) {
      return '<tr><td><div class="a-o-item">' + esc(i.name) + '</div>' +
        (i.note ? '<div class="a-o-note"><span>Personalisation:</span> ' + esc(i.note) + '</div>' : "") +
        '</td><td class="a-num">' + i.qty + '</td><td class="a-num">' + pounds(i.unit) + '</td><td class="a-num">' + pounds(i.unit * i.qty) + '</td></tr>';
    }).join("");

    var status = paid
      ? '<label class="a-o-status">Order status<select data-fulfilment="' + esc(o.ref) + '">' +
          FULFILMENT.map(function (f) { return '<option value="' + f[0] + '"' + (o.fulfilment === f[0] ? " selected" : "") + '>' + f[1] + '</option>'; }).join("") +
        '</select><small>' + (o.fulfilmentUpdatedAt ? "Last changed " + esc(when(o.fulfilmentUpdatedAt)) : "Saved automatically when changed") + '</small></label>'
      : '<p class="a-muted a-small">Order status can be set once Stripe confirms payment.</p>';

    var t = o.tracking || {};
    var tracking = paid
      ? '<fieldset class="a-o-tracking" data-tracking="' + esc(o.ref) + '"><legend>Tracking (optional)</legend>' +
          '<p class="a-small a-muted">Add these before choosing Dispatched and they\'re included in the customer\'s dispatch email.</p>' +
          '<div class="a-o-tracking-row">' +
            '<label>Carrier<input name="carrier" maxlength="60" value="' + esc(t.carrier || "") + '" placeholder="e.g. Royal Mail"></label>' +
            '<label>Tracking number<input name="number" maxlength="80" value="' + esc(t.number || "") + '"></label>' +
            '<label>Tracking link<input name="url" type="url" maxlength="500" value="' + esc(t.url || "") + '" placeholder="https://"></label>' +
          '</div></fieldset>'
      : "";

    // One pair of refund emails per refund recorded from Stripe (full or partial), oldest first
    var refundEmails = Object.keys(o.emails || {}).filter(function (key) {
      var e = o.emails[key];
      return e && e.refund && (e.kind === "refund" || e.kind === "refund_owner");
    }).map(function (key) {
      var e = o.emails[key];
      var what = (e.refund.full ? "full refund" : "partial refund") + ", " + pounds(e.refund.amount);
      return '<li>' + (e.kind === "refund" ? "Refund email" : "Your refund notification") + ' (' + esc(what) + '): ' + emailNote(e, e.kind) + '</li>';
    });
    var emails = paid ? '<div class="a-o-emails"><h3>Customer emails</h3><ul>' +
      [["confirmation", "Order confirmation"], ["owner_copy", "Your copy"], ["dispatch", "Dispatch email"]].map(function (k) {
        return '<li>' + k[1] + ': ' + emailNote((o.emails || {})[k[0]], k[0]) + '</li>';
      }).join("") + refundEmails.join("") + '</ul></div>' : "";

    return '<li class="a-order' + (paid ? "" : " is-unpaid") + '"><details data-order="' + esc(o.ref) + '"' + open + '>' +
      '<summary>' +
        '<span class="a-o-ref"><strong>' + esc(o.ref) + '</strong><span>' + esc(when(o.createdAt)) + '</span></span>' +
        '<span class="a-o-who"><strong>' + (o.customerHidden ? '<span class="a-muted">Customer hidden</span>' : esc(o.customerName)) + '</strong><span>' + count + (count === 1 ? " item" : " items") + '</span></span>' +
        '<span class="a-o-total">' + (o.stockConflict ? '<span class="a-o-flag" title="Stock conflict">!</span> ' : "") + pounds(o.total) + '</span>' +
        '<span class="a-badge a-o-pay ' + pay.cls + '">' + esc(pay.label) + '</span>' +
        '<span class="a-badge a-badge-stage' + (paid ? " is-" + esc(o.fulfilment) : " is-none") + '">' + (paid ? esc(fulfilmentLabel(o.fulfilment)) : "—") + '</span>' +
      '</summary>' +
      '<div class="a-o-body">' +
        '<div class="a-o-grid">' +
          (o.customerHidden
            ? '<div><h3>Customer</h3><p class="a-muted">Customer details are hidden on previews.</p></div>' +
              '<div><h3>Delivery address</h3><p class="a-muted">Hidden on previews.</p></div>'
            : '<div><h3>Customer</h3><p>' + esc(o.customerName) + '</p>' +
                '<p><a class="a-link" href="mailto:' + esc(o.email) + '">' + esc(o.email) + '</a></p>' +
                '<p>' + (o.phone ? '<a class="a-link" href="tel:' + esc(o.phone.replace(/[^\d+]/g, "")) + '">' + esc(o.phone) + '</a>' : '<span class="a-muted">No phone number given</span>') + '</p></div>' +
              '<div><h3>Delivery address</h3><p>' + addressLines(o.address).map(esc).join("<br>") + '</p></div>') +
          '<div><h3>Payment</h3><p><span class="a-badge ' + pay.cls + '">' + esc(pay.label) + '</span></p><p class="a-small a-muted">' + esc(paymentNote(o)) + '</p>' +
            (o.paymentIntentId ? '<p class="a-small a-muted">Stripe payment: <code>' + esc(o.paymentIntentId) + '</code></p>' : "") + '</div>' +
        '</div>' +
        '<table class="a-o-items"><thead><tr><th>Product</th><th class="a-num">Qty</th><th class="a-num">Price</th><th class="a-num">Total</th></tr></thead>' +
          '<tbody>' + items + '</tbody>' +
          '<tfoot><tr><td colspan="3">Subtotal</td><td class="a-num">' + pounds(o.subtotal) + '</td></tr>' +
          '<tr><td colspan="3">Delivery</td><td class="a-num">' + (o.delivery ? pounds(o.delivery) : "Free") + '</td></tr>' +
          '<tr class="a-o-grand"><td colspan="3">Order total</td><td class="a-num">' + pounds(o.total) + '</td></tr></tfoot>' +
        '</table>' +
        (o.stockConflict ? '<p class="a-o-conflict"><strong>Stock conflict:</strong> this order was paid but there wasn\'t enough stock left, so stock wasn\'t reduced for it. Check you can make it, otherwise refund it in Stripe and contact the customer.</p>' : "") +
        (o.notes ? '<div class="a-o-notes"><h3>Customer notes</h3><p>' + esc(o.notes) + '</p></div>' : "") +
        emails +
        tracking +
        status +
      '</div></details></li>';
  }

  function renderOrders() {
    var all = state.orders || [];
    var f = state.orderFilter;
    var list = f === "all" ? all : all.filter(function (o) { return paymentGroup(o) === f; });
    var paid = all.filter(isPaidOrder).length;
    var fresh = all.filter(function (o) { return o.payment === "paid" && o.fulfilment === "new"; }).length;
    $("[data-order-count]").textContent = all.length
      ? all.length + (all.length === 1 ? " order" : " orders") + " · " + paid + " paid" + (fresh ? " · " + fresh + " new to process" : "")
      : "No orders yet";
    $$("[data-filter]").forEach(function (b) { b.classList.toggle("is-active", b.getAttribute("data-filter") === f); b.setAttribute("aria-pressed", String(b.getAttribute("data-filter") === f)); });
    updateNewCount();
    var ul = $("[data-order-list]");
    if (!list.length) {
      ul.innerHTML = '<li class="a-empty">' + (all.length ? "No orders with this payment status." : "No orders yet. Orders appear here when customers check out.") + '</li>';
      return;
    }
    ul.innerHTML = list.map(orderHTML).join("");
  }

  function trackingFrom(box) {
    return { carrier: box.querySelector('[name="carrier"]').value, number: box.querySelector('[name="number"]').value, url: box.querySelector('[name="url"]').value };
  }

  function initOrders() {
    var ul = $("[data-order-list]");
    // Remember which orders are expanded so a refresh doesn't close them
    ul.addEventListener("toggle", function (e) {
      var d = e.target;
      if (d.matches && d.matches("details[data-order]")) state.openOrders[d.getAttribute("data-order")] = d.open;
    }, true);

    ul.addEventListener("change", function (e) {
      // Tracking details save on their own when a field is changed (no re-render, so typing isn't interrupted)
      var box = e.target.closest("fieldset[data-tracking]");
      if (box) {
        var tref = box.getAttribute("data-tracking");
        api("orders/" + encodeURIComponent(tref), { method: "PUT", json: { tracking: trackingFrom(box) } }).then(function (r) {
          for (var j = 0; j < state.orders.length; j++) if (state.orders[j].ref === tref) state.orders[j] = r.order;
          updateNewCount();
          toast("Tracking details saved for " + tref + ".");
        }).catch(function (err) { toast(err.message, true); });
        return;
      }
      var sel = e.target.closest("select[data-fulfilment]");
      if (!sel) return;
      var ref = sel.getAttribute("data-fulfilment");
      var order = state.orders.filter(function (o) { return o.ref === ref; })[0];
      var previous = order ? order.fulfilment : "new";
      var trackBox = ul.querySelector('fieldset[data-tracking="' + ref.replace(/[^A-Za-z0-9-]/g, "") + '"]');
      var payload = { fulfilment: sel.value };
      if (trackBox) payload.tracking = trackingFrom(trackBox);
      sel.disabled = true;
      api("orders/" + encodeURIComponent(ref), { method: "PUT", json: payload }).then(function (r) {
        for (var i = 0; i < state.orders.length; i++) if (state.orders[i].ref === ref) state.orders[i] = r.order;
        renderOrders();
        var msg = "Order " + ref + " marked as " + fulfilmentLabel(r.order.fulfilment) + ".";
        var de = (r.order.emails || {}).dispatch;
        if (r.dispatchEmail === "sent") msg += de && de.test ? " Test dispatch email sent to you." : " Dispatch email sent to the customer.";
        else if (r.dispatchEmail === "failed") msg += " The dispatch email couldn't be sent yet and will be retried automatically.";
        toast(msg, r.dispatchEmail === "failed");
      }).catch(function (err) {
        sel.value = previous;
        sel.disabled = false;
        toast(err.message, true);
      });
    });

    $("[data-order-filters]").addEventListener("click", function (e) {
      var b = e.target.closest("[data-filter]");
      if (!b) return;
      state.orderFilter = b.getAttribute("data-filter");
      renderOrders();
    });

    // Sample emails for a made-up order; neither changes anything stored
    [["[data-test-email]", "emails/test", "Test email"], ["[data-test-dispatch-email]", "emails/test-dispatch", "Test dispatch email"]].forEach(function (t) {
      $(t[0]).addEventListener("click", function () {
        var btn = this;
        busy(btn, true, "Sending…");
        api(t[1], { method: "POST", json: {} }).then(function (r) {
          applyEmailMode(r.emailMode);
          toast(t[2] + " sent to " + r.to + ". Subject: " + r.subject);
        }).catch(function (err) { toast(err.message, true); }).then(function () { busy(btn, false); });
      });
    });

    $("[data-refresh-orders]").addEventListener("click", function () {
      var btn = this;
      busy(btn, true, "Refreshing…");
      loadOrders().catch(function (err) { toast(err.message, true); }).then(function () { busy(btn, false); });
    });
  }

  /* ---------- Past Projects gallery ---------- */

  // Up to 60 photos on the public Past Projects page. Photos are resized in the
  // browser (same as product photos), then saved on the server, which checks the
  // login and the 60-photo limit on every change.
  var PP_MAX = 60;
  var ppBusy = false;

  function loadPastProjects() {
    return api("past-projects").then(applyPastProjects);
  }

  function applyPastProjects(r) {
    state.pastPhotos = (r && r.photos) || [];
    if (r && r.max) PP_MAX = r.max;
    renderPastProjects();
  }

  function ppStatus(msg) {
    var el = $("[data-pp-status]");
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  function setPPBusy(on) {
    ppBusy = on;
    $$("[data-pp-file], [data-pp-replace], [data-pp-delete]").forEach(function (el) { el.disabled = on; });
    $$("[data-pp-add], .a-pp-replace").forEach(function (el) { el.classList.toggle("is-disabled", on); });
  }

  function renderPastProjects() {
    var photos = state.pastPhotos || [];
    var n = photos.length;
    var full = n >= PP_MAX;
    $("[data-pp-count]").textContent = n + " of " + PP_MAX + " spaces used" + (full ? " (gallery full)" : "");
    $("[data-pp-meter]").style.width = Math.min(100, Math.round((n / PP_MAX) * 100)) + "%";
    $("[data-pp-add]").hidden = full;
    if (full && !ppBusy) ppStatus("All " + PP_MAX + " spaces are in use. Delete or replace a photo to add another.");
    else if (!ppBusy) ppStatus("");
    $("[data-pp-list]").innerHTML = n ? photos.map(function (p, i) {
      return '<li class="a-photo">' +
        '<span class="a-photo-main">Photo ' + (i + 1) + '</span>' +
        '<img src="' + esc(thumb(p.src, 320)) + '" alt="Past project photo ' + (i + 1) + '" loading="lazy">' +
        '<div class="a-photo-tools">' +
          '<label class="a-pp-replace">Replace<input type="file" accept="image/jpeg,image/png,image/webp,image/*" hidden data-pp-replace="' + esc(p.id) + '"></label>' +
          '<button type="button" data-pp-delete="' + esc(p.id) + '">Delete</button>' +
        '</div></li>';
    }).join("") : '<li class="a-empty a-pp-empty">No photos yet. Upload your first past project photos above.</li>';
    setPPBusy(ppBusy);
  }

  function unreadable(file) { return "“" + file.name + "” couldn't be read. Please use a JPEG or PNG photo."; }
  function stopsUploads(err) { return err.status === 401 || err.status === 403 || err.status === 409; }

  function uploadPastPhotos(files) {
    var room = Math.max(0, PP_MAX - (state.pastPhotos || []).length);
    var list = Array.prototype.slice.call(files, 0, room);
    if (files.length > room) toast("Only " + room + " space" + (room === 1 ? " is" : "s are") + " left, so " + (files.length - room) + " photo" + (files.length - room === 1 ? " was" : "s were") + " skipped.", true);
    if (!list.length) return Promise.resolve();
    // Each new photo goes first in the gallery, so the last one chosen is uploaded first:
    // the photos then appear in the order they were chosen.
    list.reverse();
    var added = 0;
    setPPBusy(true);
    return list.reduce(function (chain, file, i) {
      return chain.then(function () {
        ppStatus("Uploading photo " + (i + 1) + " of " + list.length + "…");
        return resizePhoto(file).catch(function () { throw new Error(unreadable(file)); }).then(function (blob) {
          return api("past-projects", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
        }).then(function (r) { applyPastProjects(r); added++; }, function (err) {
          toast(err.message, true);
          if (stopsUploads(err)) throw err;
        });
      });
    }, Promise.resolve()).catch(function () { /* already shown */ }).then(function () {
      setPPBusy(false);
      renderPastProjects();
      if (added) toast(added === 1 ? "Photo uploaded. It's now on the Past Projects page." : added + " photos uploaded. They're now on the Past Projects page.");
    });
  }

  function replacePastPhoto(id, file) {
    setPPBusy(true);
    ppStatus("Replacing photo…");
    return resizePhoto(file).catch(function () { throw new Error(unreadable(file)); }).then(function (blob) {
      return api("past-projects/" + encodeURIComponent(id), { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: blob });
    }).then(function (r) { applyPastProjects(r); toast("Photo replaced."); }, function (err) { toast(err.message, true); })
      .then(function () { setPPBusy(false); renderPastProjects(); });
  }

  function deletePastPhoto(id) {
    var i = (state.pastPhotos || []).map(function (p) { return p.id; }).indexOf(id);
    if (!window.confirm("Delete photo " + (i + 1) + " from the Past Projects gallery? This can't be undone.")) return;
    setPPBusy(true);
    ppStatus("Deleting photo…");
    api("past-projects/" + encodeURIComponent(id), { method: "DELETE" })
      .then(function (r) { applyPastProjects(r); toast("Photo deleted."); }, function (err) { toast(err.message, true); })
      .then(function () { setPPBusy(false); renderPastProjects(); });
  }

  function initPastProjects() {
    $("[data-pp-file]").addEventListener("change", function (e) {
      var input = e.target;
      var files = Array.prototype.slice.call(input.files || []);
      input.value = "";
      if (files.length && !ppBusy) uploadPastPhotos(files);
    });
    var ul = $("[data-pp-list]");
    ul.addEventListener("change", function (e) {
      var input = e.target.closest("[data-pp-replace]");
      if (!input) return;
      var file = input.files && input.files[0];
      var id = input.getAttribute("data-pp-replace");
      input.value = "";
      if (file && !ppBusy) replacePastPhoto(id, file);
    });
    ul.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-pp-delete]");
      if (btn && !ppBusy) deletePastPhoto(btn.getAttribute("data-pp-delete"));
    });
  }

  /* ---------- Tabs & start ---------- */

  function initTabs() {
    $$(".a-tab").forEach(function (t) {
      t.addEventListener("click", function () {
        var tab = t.getAttribute("data-tab");
        if (tab === "video") {
          show("video");
          if (!state.video) loadVideo().catch(function (err) { toast(err.message, true); });
          else renderVideo();
        } else if (tab === "past-projects") {
          resetPreview();
          show("past-projects");
          if (state.pastPhotos) renderPastProjects();
          loadPastProjects().catch(function (err) { toast(err.message, true); });
        } else if (tab === "orders") {
          resetPreview();
          show("orders");
          if (state.orders) renderOrders();
          else $("[data-order-list]").innerHTML = '<li class="a-empty">Loading orders…</li>';
          loadOrders().catch(function (err) { toast(err.message, true); });
        } else {
          resetPreview();
          show("products");
        }
      });
    });
  }

  initAuth();
  initProducts();
  initVideo();
  initOrders();
  initPastProjects();
  initTabs();

  if (!handleEmailLink()) {
    if (loadSession()) enterDashboard();
    else show("login");
  }
})();
