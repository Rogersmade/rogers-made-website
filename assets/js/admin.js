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
    var signedIn = ["products", "editor", "video", "orders", "past-projects", "qr"].indexOf(view) !== -1;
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
          err.currentStock = body.currentStock;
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
    form.qrType.value = p.qrType || "";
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
      qrType: form.qrType.value,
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
    // Suggest the agreed delivery wording when a plaque type is chosen; it can be edited
    form.qrType.addEventListener("change", function () {
      var note = form.deliveryNote;
      var ours = Object.keys(QR_DELIVERY).some(function (k) { return QR_DELIVERY[k] === note.value; });
      if (!note.value.trim() || ours) note.value = QR_DELIVERY[form.qrType.value] || "";
    });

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
      if (data.qrType && !data.deliveryNote) return setError(form, "QR plaques need a delivery note, so customers see how long production and delivery take before they pay.");

      var btn = $("button[type=submit]", form);
      busy(btn, true, state.photos.some(function (p) { return p.blob; }) ? "Uploading photos…" : "Saving…");
      uploadPendingPhotos().then(function () {
        btn.textContent = "Saving…";
        data.images = readProductForm(form).images;
        // The stock this editor started from, so saving never undoes a sale made since
        if (state.editing) data.stockWas = state.editing.stock;
        return state.editing
          ? api("products/" + encodeURIComponent(state.editing.id), { method: "PUT", json: data })
          : api("products", { method: "POST", json: data });
      }).then(function () {
        return loadProducts();
      }).then(function () {
        show("products");
        toast("Saved. The website is updated.");
      }).catch(function (err) {
        // Stock changed meanwhile: the admin has now been told the new number, so the next Save starts from it
        if (state.editing && Number.isInteger(err.currentStock)) state.editing.stock = err.currentStock;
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
  // only move paid orders through New → Processing → Dispatched → Completed
  // (orders with a weekly plaque also have Made, which ends its production time).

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
    var all = FULFILMENT.concat(STAGES);
    for (var i = 0; i < all.length; i++) if (all[i][0] === v) return all[i][1];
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
      var codes = state.orders.some(function (o) { return o.plaque && o.plaque.codes.length; });
      return (codes ? loadQrLibrary().catch(function () {}) : Promise.resolve()).then(renderOrders);
    });
  }

  function updateNewCount() {
    var n = (state.orders || []).filter(function (o) { return o.payment === "paid" && (o.fulfilment === "new" || o.fulfilment === "awaiting_video"); }).length;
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

    var status = o.plaque ? "" : paid
      ? '<label class="a-o-status">Order status<select data-fulfilment="' + esc(o.ref) + '">' +
          (o.weekly ? FULFILMENT.slice(0, 2).concat([["made", "Made"]], FULFILMENT.slice(2)) : FULFILMENT).map(function (f) { return '<option value="' + f[0] + '"' + (o.fulfilment === f[0] ? " selected" : "") + '>' + f[1] + '</option>'; }).join("") +
        '</select><small>' + (o.fulfilmentUpdatedAt ? "Last changed " + esc(when(o.fulfilmentUpdatedAt)) : "Saved automatically when changed") + '</small></label>'
      : '<p class="a-muted a-small">Order status can be set once Stripe confirms payment.</p>';

    var t = o.tracking || {};
    var tracking = paid
      ? '<fieldset class="a-o-tracking" data-tracking="' + esc(o.ref) + '"><legend>Tracking (optional)</legend>' +
          '<p class="a-small a-muted">Add these before choosing Dispatched and they\'re included in the customer\'s dispatch email.</p>' +
          '<div class="a-o-tracking-row">' +
            '<label>Carrier<input name="carrier" maxlength="60" value="' + esc(t.carrier || "") + '" placeholder="e.g. Royal Mail or Evri"></label>' +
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
    // "Your video can't be used" emails and reminders, oldest first
    var videoEmails = Object.keys(o.emails || {}).filter(function (key) { return o.emails[key] && o.emails[key].kind === "video_replacement"; })
      .map(function (key) { return "<li>Request or reminder for a new video: " + emailNote(o.emails[key], "video_replacement") + "</li>"; });
    var emails = paid ? '<div class="a-o-emails"><h3>Customer emails</h3><ul>' +
      [["confirmation", "Order confirmation"], ["owner_copy", "Your copy"], ["dispatch", "Dispatch email"]].map(function (k) {
        return '<li>' + k[1] + ': ' + emailNote((o.emails || {})[k[0]], k[0]) + '</li>';
      }).join("") + videoEmails.join("") + refundEmails.join("") + '</ul></div>' : "";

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
        weeklyHtml(o) +
        plaqueHtml(o) +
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
    var fresh = all.filter(function (o) { return o.payment === "paid" && (o.fulfilment === "new" || o.fulfilment === "awaiting_video"); }).length;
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
          for (var j = 0; j < state.orders.length; j++) if (state.orders[j].ref === tref) state.orders[j].tracking = r.order.tracking;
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

  /* ---------- QR codes ---------- */

  // Suggested delivery notes for the two plaque types (edit the note on the product itself)
  var QR_DELIVERY = {
    weekly: "Up to 5 working days to make, starting when your order is successfully paid. Delivery time is additional: normally 2–4 working days after dispatch by Royal Mail or Evri.",
    personalised: "Up to 7 working days to make, starting once I've approved your video and have the required permissions. Delivery time is additional: normally 2–4 working days after dispatch by Royal Mail or Evri."
  };
  var DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
  state.qr = null;

  // The QR generator is only downloaded when there is a QR code to draw
  var qrLibrary = null;
  function loadQrLibrary() {
    if (!qrLibrary) {
      qrLibrary = new Promise(function (resolve, reject) {
        if (window.qrcode) return resolve();
        var s = document.createElement("script");
        s.src = "/assets/js/vendor/qrcode.js";
        s.onload = function () { resolve(); };
        s.onerror = function () { qrLibrary = null; reject(new Error("The QR code drawing tool couldn't load. Please refresh the page.")); };
        document.head.appendChild(s);
      });
    }
    return qrLibrary;
  }

  // Error correction Q: still scans with about a quarter of the code damaged or faint,
  // which suits engraved wood. The clear border of 4 squares is part of the QR standard.
  var QR_BORDER = 4;
  function qrGrid(text) {
    var q = window.qrcode(0, "Q");
    q.addData(text);
    q.make();
    return q;
  }
  function qrSvg(text) {
    var q = qrGrid(text), n = q.getModuleCount(), size = n + QR_BORDER * 2, d = "";
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (!q.isDark(r, c)) continue;
        var run = 1;
        while (c + run < n && q.isDark(r, c + run)) run++;
        d += "M" + (c + QR_BORDER) + " " + (r + QR_BORDER) + "h" + run + "v1h-" + run + "z";
        c += run - 1;
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + " " + size + '" width="40mm" height="40mm" shape-rendering="crispEdges"><rect width="' + size + '" height="' + size + '" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
  }
  function qrPng(text) {
    var q = qrGrid(text), n = q.getModuleCount(), size = n + QR_BORDER * 2, scale = Math.ceil(1600 / size);
    var canvas = document.createElement("canvas");
    canvas.width = canvas.height = size * scale;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (q.isDark(r, c)) ctx.fillRect((c + QR_BORDER) * scale, (r + QR_BORDER) * scale, scale, scale);
    return new Promise(function (resolve) { canvas.toBlob(resolve, "image/png"); });
  }
  function download(blob, name) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000); // iPhones ask before downloading
  }

  // On the live site the code shown is the real one. On a preview it opens this preview
  // instead, and so do a personalised plaque's downloads: a code made here doesn't exist on
  // the live site. Those files are named PREVIEW-TEST so they aren't engraved by mistake.
  function qrShown(code, live) { return live ? "https://rogersmade.co.uk/q/" + code : location.origin + "/q/" + code; }
  function qrBoxHtml(code, address, live) {
    var real = live || code === "weekly", shown = qrShown(code, live);
    function downloadButton(type) {
      return '<button type="button" class="a-btn a-btn-ghost" data-qr-download="' + type + '" data-code="' + esc(code) + '" data-address="' + esc(real ? "https://rogersmade.co.uk/q/" + code : shown) +
        '" data-name="' + (real ? "" : "PREVIEW-TEST-") + "rogers-made-qr-" + esc(code) + '">Download ' + type.toUpperCase() + "</button>";
    }
    return (window.qrcode ? '<img class="a-qr-img" src="data:image/svg+xml,' + encodeURIComponent(qrSvg(shown)) + '" alt="QR code for ' + esc(shown) + '">' : '<p class="a-small">Press Refresh to show the QR code.</p>') +
      '<div><p class="a-qr-address">' + esc(address) + "</p>" +
      (live ? "" : '<p class="a-muted a-small">' + (real
        ? "The picture is a <strong>preview test code</strong> that opens this preview. Don't engrave it. The downloads contain the real address above, which starts working once this is live."
        : "The picture and downloads are <strong>preview test codes</strong> that open this preview. Don't engrave them: the address above won't work on the live site.") + "</p>") +
      '<div class="a-qr-tools">' +
        '<a class="a-btn a-btn-ghost" href="' + esc(shown) + '" target="_blank" rel="noopener noreferrer">Test link</a>' +
        downloadButton("svg") + downloadButton("png") +
      "</div></div>";
  }
  function initQrDownloads() {
    document.addEventListener("click", function (e) {
      var b = e.target.closest("[data-qr-download]");
      if (!b) return;
      var address = b.getAttribute("data-address"), name = b.getAttribute("data-name");
      if (b.getAttribute("data-qr-download") === "svg") download(new Blob([qrSvg(address)], { type: "image/svg+xml" }), name + ".svg");
      else qrPng(address).then(function (blob) { download(blob, name + ".png"); });
    });
  }
  function ukDate(d) { return new Date(d).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }); }

  /* ---------- QR Codes tab: the weekday videos ---------- */

  function renderQr() {
    var w = state.qr.weekly, now = w.playing, note = $("[data-qr-preview]");
    note.hidden = state.qr.live;
    note.textContent = "This is a private preview. Videos and codes added here stay here and never reach the live site.";
    var added = state.products.some(function (p) { return p.id === "sample-personalised-video-qr-plaque"; });
    $("[data-qr-testing]").hidden = !state.qr.canAddSamples;
    $("[data-qr-add-samples]").hidden = added;
    $("[data-qr-sample-link]").hidden = !added;
    $("[data-qr-weekly-videos]").innerHTML = DAYS.map(function (day, i) {
      var v = w.videos[i];
      return '<div class="a-qr-video"><label>' + day + (i === 4 ? ' <span class="a-opt">also plays Saturday and Sunday</span>' : "") +
        '<input type="url" inputmode="url" name="v' + i + '" maxlength="500" placeholder="https://youtu.be/…" value="' + esc(v ? v.url : "") + '"></label>' +
        (v ? '<a class="a-link a-small" href="' + esc(v.url) + '" target="_blank" rel="noopener noreferrer">Watch</a>' : "") + "</div>";
    }).join("");
    $("[data-qr-now]").innerHTML = now
      ? "<p><span>Playing now</span><strong>" + now.current + "'s video</strong></p><p><span>Next</span><strong>" + now.next + "'s video</strong></p><p><span>Changes</span><strong>" + esc(ukDate(now.changesAt)) + "</strong></p>"
      : '<p class="a-small">Not live yet. Add a video for every weekday.</p>';
    $("[data-qr-weekly-box]").innerHTML = qrBoxHtml("weekly", w.address, state.qr.live);
  }

  function loadQr() {
    return Promise.all([api("qr"), loadQrLibrary()]).then(function (r) { state.qr = r[0]; renderQr(); });
  }

  function initQr() {
    var weekly = $("[data-form=qr-weekly]");
    weekly.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(weekly, "");
      var btn = $("button[type=submit]", weekly);
      busy(btn, true);
      api("qr/weekly", { method: "PUT", json: { videos: DAYS.map(function (d, i) { return weekly["v" + i].value.trim(); }) } })
        .then(function (r) {
          state.qr.weekly = r.weekly;
          renderQr();
          showPublishProblem(r);
          toast(r.unchanged ? "Nothing had changed." : ["Weekday videos saved."].concat(r.warnings).join(" "), r.warnings.length > 0);
        })
        .catch(function (err) { setError(weekly, err.message); })
        .then(function () { busy(btn, false); });
    });
    $("[data-qr-republish]").addEventListener("click", function () {
      var btn = this;
      busy(btn, true, "Publishing…");
      api("qr/publish", { method: "POST", json: {} })
        .then(function () { $$("[data-qr-problem]").forEach(function (el) { el.hidden = true; }); toast("All QR codes are up to date."); })
        .catch(function (err) { toast(err.message, true); })
        .then(function () { busy(btn, false); });
    });
    $("[data-qr-add-samples]").addEventListener("click", function () {
      var btn = this;
      busy(btn, true, "Adding…");
      api("qr/samples", { method: "POST", json: {} }).then(loadProducts)
        .then(function () { renderQr(); toast("Two sample plaques added to this preview's shop."); })
        .catch(function (err) { toast(err.message, true); })
        .then(function () { busy(btn, false); });
    });
  }

  // Previews only: makes a pretend paid order for two plaques, then opens it in the Orders tab
  function initTestOrder() {
    $("[data-qr-test-order]").addEventListener("click", function () {
      var btn = this;
      busy(btn, true, "Creating…");
      api("qr/test-order", { method: "POST", json: {} }).then(function (r) {
        state.openOrders[r.ref] = true;
        state.orderFilter = "all";
        return loadOrders().then(function () {
          show("orders");
          var box = $('[data-plaque-order="' + r.ref + '"]');
          if (box) box.scrollIntoView({ block: "center" });
          toast("Test order " + r.ref + " created.");
        });
      }).catch(function (err) { toast(err.message, true); })
        .then(function () { busy(btn, false); });
    });
  }

  // If a change was saved but didn't reach the live code, that stays on screen (in both
  // tabs) until "Publish again" works
  function showPublishProblem(r) {
    if (r.published === false) $$("[data-qr-problem]").forEach(function (el) { el.textContent = r.warnings[0]; el.hidden = false; });
  }

  /* ---------- Personalised video plaques (inside an order) ---------- */

  var STAGES = [
    ["awaiting_video", "Awaiting video"], ["video_received", "Video received"], ["video_replacement", "Video needs replacement"],
    ["permissions_confirmed", "Permissions confirmed"], ["qr_created", "QR created"], ["qr_tested", "QR tested"],
    ["ready", "Ready for production"], ["made", "Made"], ["dispatched", "Dispatched"]
  ];
  var REASONS = [["too_long", "Longer than 40 seconds"], ["children", "Shows a child (under 18)"], ["unsuitable", "Not suitable for a plaque"], ["unusable", "Can't be used properly (quality or file problem)"]];
  var UNDO = { video_received: 1, video_replacement: 1, permissions_confirmed: 1, made: 1, dispatched: 1 };
  var CHECKED = "I've watched this video. It's 40 seconds or less, shows no children, and is suitable.";

  function tick(name, text) { return '<label class="a-check"><input type="checkbox" name="' + name + '"> <span>' + text + "</span></label>"; }
  function plaqueButton(action, text, cls) { return '<button type="button" class="a-btn ' + (cls || "a-btn-primary") + '" data-plaque="' + action + '">' + text + "</button>"; }

  function stagesHtml(o) {
    var at = STAGES.map(function (s) { return s[0]; }).indexOf(o.fulfilment);
    return '<ol class="a-stages">' + STAGES.map(function (s, i) {
      if (s[0] === "video_replacement" && i !== at) return ""; // only a step when it happens
      return '<li class="' + (i === at ? "is-now" : i < at ? "is-done" : "") + '"' + (i === at ? ' aria-current="step"' : "") + ">" + s[1] + "</li>";
    }).join("") + "</ol>";
  }

  // "2027-01-05" as "Tuesday 5 January 2027"
  function dayText(day) { return esc(new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })); }
  function ukDay(d) { return esc(new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" })); }

  function permissionsHtml(p) {
    var g = p.permissions;
    if (!g) return '<p class="a-o-conflict"><strong>No permissions recorded.</strong> The video for this order can\'t be approved.</p>';
    var w = g.wording, marketing = g.marketing
      ? (g.marketingWithdrawnAt
        ? "<strong>Marketing: withdrawn</strong> on " + esc(when(g.marketingWithdrawnAt)) + ". Don't use this video to promote Rogers Made, and take down anything already posted."
        : '<strong>Marketing: allowed.</strong> Check that everyone recognisable in the video has agreed before you use it. <button type="button" class="a-link a-small" data-plaque="withdraw-marketing">Record that the customer withdrew this</button>')
      : "<strong>Marketing: not allowed.</strong> Don't use this video to promote Rogers Made.";
    return '<p>&#10003; All three permissions given on ' + esc(when(g.agreedAt)) + '.</p>' +
      (w.delivery ? "<p>&#10003; Agreed that the 30 days for delivery start when you approve the video.</p>" : "") + '<p class="a-small">' + marketing + "</p>" +
      '<details class="a-wording"><summary>Exact wording agreed (version ' + esc(g.version) + ')</summary><ol><li>' + esc(w.own) + "</li><li>" + esc(w.youtube) + "</li><li>" + esc(w.children) + "</li>" + (w.delivery ? "<li>" + esc(w.delivery) + "</li>" : "") + "</ol><p>Optional, " + (g.marketing ? "ticked" : "not ticked") + ": " + esc(w.marketing) + "</p></details>";
  }

  function plaqueStepHtml(o, p) {
    var stage = o.fulfilment, many = p.bought > 1, left = p.bought - p.codes.length;
    var reject = '<details class="a-reject"><summary>The video can\'t be used</summary>' +
      '<p class="a-small a-muted">This emails the customer to ask for a replacement and tells them the 7 working days haven\'t started. It never counts as the customer\'s change of video.</p>' +
      '<label>Reason<select name="reason"><option value="">Choose…</option>' + REASONS.map(function (r) { return '<option value="' + r[0] + '">' + r[1] + "</option>"; }).join("") + "</select></label>" +
      '<label>Anything to add <span class="a-opt">optional, included in the email</span><textarea name="note" rows="2" maxlength="500"></textarea></label>' +
      plaqueButton("reject", "Ask for a replacement", "a-btn-danger") + "</details>";
    // Asked for by the customer before dispatch: one is free for each plaque
    var freeLeft = p.changesUsed < p.bought;
    var change = '<details class="a-reject"><summary>The customer wants a different video</summary>' +
      '<p class="a-small a-muted">' + (freeLeft ? "<strong>This is free.</strong> It uses " + (many ? "one of the free changes" : "the free change") + " before dispatch, not the one after dispatch."
        : "<strong>The free change before dispatch has been used.</strong> You can decline another. If you agree to it, first tell the customer any price and that the delivery date will change.") +
        " Don't use this for a video you couldn't accept or your own mistake.</p>" +
      '<p class="a-small a-muted">Tell the customer to send the new video within 14 days, and that the 7 working days and the 30 days for delivery start again when you approve it. The QR code stays the same but needs testing again. Keep the approved video until the new one works. No email is sent.</p>' +
      (freeLeft ? "" : tick("agreed", "I've told the customer any price and the new delivery date, and they've agreed.")) +
      plaqueButton("change", "Wait for the new video", "a-btn-ghost") + "</details>";
    reject += change;
    if (stage === "awaiting_video") return "<p>Waiting for the customer to send " + (many ? p.bought + " videos" : "their video") + " on WhatsApp.</p>" + plaqueButton("received", many ? "All videos received" : "Video received");
    if (stage === "video_replacement") return pendingHtml(p) + "<p>Waiting for a new video. The 7 working days and the 30 days for delivery start when you approve it." + (p.codes.length ? " <strong>This order already has a QR code: deactivate it if its video shouldn't be seen.</strong>" : "") + "</p>" + plaqueButton("received", "New video received");
    if (stage === "video_received") return "<p>Watch " + (many ? "every video" : "the video") + ", then approve it. The 7 working days and the 30 days for delivery start when you do. Let the customer know on WhatsApp, with the latest delivery date.</p>" +
      tick("checked", many ? "I've watched every video. Each is 40 seconds or less, shows no children, and is suitable." : CHECKED) + plaqueButton("approve", "Approve and start the 7 working days") + reject;
    if (stage === "permissions_confirmed") return '<p><strong>Create the QR code' + (many ? "s (" + left + " of " + p.bought + " left)" : "") + '.</strong> Upload the video to YouTube as <strong>Unlisted</strong>, then paste its link.</p>' +
      '<label>YouTube link<input type="url" inputmode="url" name="url" maxlength="500" placeholder="https://youtu.be/…"></label>' +
      tick("checked", CHECKED) + plaqueButton("create", "Create QR Code") + reject;
    if (stage === "qr_created") return "<p>Scan " + (many ? "each code" : "the code") + " below with your phone. When it opens the right video, press <strong>It works</strong>. The order then moves to Ready for production.</p><p class=\"a-small a-muted\">If you've just approved a new video, first save its link under <strong>Correct or replace the video</strong>. Until then, the code opens the earlier one.</p>" + reject;
    if (stage === "ready") return "<p>Tested and ready. Download the QR code" + (many ? "s" : "") + " below and make the plaque" + (many ? "s" : "") + ".</p>" + plaqueButton("made", "Mark as made") + reject;
    if (stage === "made") return "<p>Add the Royal Mail or Evri tracking number below if you have one, then mark the order as dispatched. The customer is emailed.</p>" + plaqueButton("dispatch", "Mark as dispatched") + change;
    return "<p>Dispatched on " + esc(when(o.fulfilmentUpdatedAt)) + ".</p>";
  }

  // While waiting for the video the customer asked to change to: the 14 days, the reminder, then
  // the 7 days after which the order can go ahead with the last approved video
  function pendingHtml(p) {
    var w = p.pending;
    if (!w) return "";
    var html = "<p><strong>The customer asked to change the video</strong> on " + ukDay(w.askedAt) + ". They have until the end of " + dayText(w.sendBy) + " to send it.</p>";
    if (w.canRemind) html += "<p>It hasn't arrived in time. Send a reminder, which gives them 7 more days.</p>" + plaqueButton("remind", "Email a reminder");
    if (w.remindedAt) html += "<p>Reminder sent on " + ukDay(w.remindedAt) + ". They have until the end of " + dayText(w.continueAfter) + ".</p>" +
      (!p.lastApprovedAt ? "<p>No earlier video has been approved, so there's nothing to fall back on. If there's no suitable video within 30 days of the order, either of you can cancel for a full refund.</p>" : "");
    if (w.canContinue) html += '<details class="a-reject" open><summary>Finish the order with the last approved video</summary><p class="a-small a-muted">Approved on ' + ukDay(p.lastApprovedAt) + ". Check it hasn't been deleted, and that nobody has asked you not to use it. The 7 working days and the 30 days for delivery start again today. Tell the customer you're going ahead, with the latest delivery date.</p>" +
      tick("checked", "I still have permission to use the last approved video.") + plaqueButton("continue", "Continue with the last approved video") + "</details>";
    return html;
  }

  var CHANGE_REASONS = [["customer", "The customer wants a different video"], ["content", "Removed because of its content, and I couldn't have spotted it when I approved it"], ["fault", "A fault, my mistake (including something I should have spotted), a YouTube mistake, or a problem with my channel"]];

  function codeHtml(o, p, c, n) {
    var paid = o.payment === "paid", off = c.status === "deactivated";
    // After dispatch only: what each reason costs, and what must be agreed first
    var sent = !!p.freeReplacementUntil, now = new Date();
    var free = sent && !c.replacementUsedAt && new Date(p.freeReplacementUntil) > now, inTerm = sent && new Date(p.availableUntil) > now;
    var rules = !sent
      ? '<p class="a-small a-muted">If the customer wants a different video, choose <strong>The customer wants a different video</strong> above first, and approve the new one before saving it here. The free change after dispatch isn\'t affected.</p>'
      : '<p class="a-small">' + (free ? "<strong>Free change after dispatch: available</strong> until " + ukDay(p.freeReplacementUntil) + "."
          : c.replacementUsedAt ? "<strong>Free change after dispatch: used</strong> on " + ukDay(c.replacementUsedAt) + "."
          : "<strong>Free change after dispatch: expired</strong> on " + ukDay(p.freeReplacementUntil) + ".") + '</p><ul class="a-small a-muted">' +
        "<li><strong>The customer wants a different video:</strong> " + (free ? "uses the free change." : "at your discretion, so you can decline it. Tell them the price first, and don't go ahead or charge unless they agree.") + "</li>" +
        "<li><strong>YouTube or you removed it because of its content</strong> (it broke YouTube's rules or your video rules), <strong>and you couldn't reasonably have spotted the problem when you approved it</strong>: " + (free ? "uses the free change." : inTerm ? "<strong>accept a suitable replacement and charge no more than " + esc(p.contentCharge) + "</strong>, until " + ukDay(p.availableUntil) + ". Tell them the charge first, and don't go ahead or charge unless they agree." : "the 24 months have passed, so it's at your discretion. Agree any price first.") + " Tell them why it was removed if you know, and ask YouTube for a review if its decision looks wrong. You can refuse a new video that breaks the rules, but explain why. If the code needs to be off while you wait, deactivate it. Don't delete it, or the plaque can never work again.</li>" +
        "<li><strong>A fault, your mistake, a YouTube mistake, or a problem with your channel:</strong> always free, and never uses the free change. This includes a video you removed in error, and <strong>anything already visible that you should reasonably have spotted when you approved the video</strong>, such as a child in the background. Accept a suitable replacement for the same QR code and don't charge.</li></ul>";
    var history = c.changes.length ? '<p class="a-small a-muted">Changes since dispatch: ' + c.changes.map(function (h) {
      return ukDay(h.at) + ", " + { customer: "customer's choice", content: "removed for its content", fault: "fault or mistake (free)" }[h.reason] + (h.usedFree ? " (free change used)" : "");
    }).join("; ") + ".</p>" : "";
    return '<li class="a-plaque-code" data-code-id="' + esc(c.id) + '"><h4>' + (p.bought > 1 ? "Plaque " + n : "QR code") +
        ' <span class="a-badge ' + (off ? "is-failed" : "is-paid") + '">' + (off ? "Deactivated" : "Active") + '</span> <span class="a-badge ' + (c.testedAt ? "is-paid" : "is-pending") + '">' + (c.testedAt ? "Tested" : "Not tested") + "</span></h4>" +
      '<div class="a-qr-box">' + qrBoxHtml(c.id, c.address, p.live) + "</div>" +
      '<p class="a-small">Opens: ' + (c.url ? '<a class="a-link" href="' + esc(c.url) + '" target="_blank" rel="noopener noreferrer">' + esc(c.url) + "</a>" : "no video") + (c.testedAt ? " · Tested " + esc(when(c.testedAt)) : "") + "</p>" +
      history + '<div class="a-qr-tools">' +
        (paid && !off && !c.testedAt ? '<button type="button" class="a-btn a-btn-primary" data-code-action="tested">I\'ve scanned it. It works</button>' : "") +
        (off ? (paid ? '<button type="button" class="a-btn a-btn-ghost" data-code-action="reactivate">Reactivate</button>' : "") + '<button type="button" class="a-btn a-btn-danger" data-code-action="delete">Delete permanently</button>'
          : '<button type="button" class="a-btn a-btn-ghost" data-code-action="deactivate">Deactivate</button>') + "</div>" +
      (paid ? '<details class="a-reject"><summary>Correct or replace the video</summary><p class="a-small a-muted">The QR code stays the same, so the plaque keeps working. Test it again afterwards.</p>' + rules +
        (sent ? '<label>Why is it changing?<select name="reason"><option value="">Choose…</option>' + CHANGE_REASONS.map(function (r) { return '<option value="' + r[0] + '">' + r[1] + "</option>"; }).join("") + "</select></label>" : "") +
        '<label>New YouTube link<input type="url" inputmode="url" name="url" maxlength="500" placeholder="https://youtu.be/…"></label>' + tick("checked", CHECKED) +
        (sent && !free ? tick("agreed", "The customer has agreed to this change and any price. (Not needed for a fault.)") : "") +
        '<button type="button" class="a-btn a-btn-primary" data-code-action="replace">Save new video</button></details>' : "") + "</li>";
  }

  // The day production should finish, for both plaque types
  function finishBy(due) {
    return '<p><strong>Finish making by ' + esc(new Date(due + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })) + '</strong></p><p class="a-small a-muted">The date to finish the plaque and mark it as made, not the delivery date. Leaves out weekends and bank holidays in England. Delivery is additional: normally 2–4 working days after dispatch.</p>';
  }

  // The latest day the order can arrive: 30 calendar days from payment or video approval
  function deliveryHtml(o, d, from) {
    if (!d) return "";
    var gone = o.fulfilment === "dispatched" || o.fulfilment === "completed";
    return "<p><strong>Latest delivery date: " + dayText(d.latest) + '</strong></p><p class="a-small a-muted">30 days from ' + from + ". The whole order must arrive by then." +
      (d.workingDay !== d.latest ? " That's a weekend or bank holiday in England, so aim for " + dayText(d.workingDay) + "." : "") + "</p>" +
      (d.passed && !gone && o.payment === "paid" ? '<p class="a-o-conflict"><strong>This date has passed.</strong> Tell the customer and offer a new date. If they\'d rather cancel, they\'re due a full refund, including delivery.</p>' : "");
  }
  function availableHtml(until) { return until ? "<p><strong>Video available until at least " + ukDay(until) + '</strong></p><p class="a-small a-muted">24 months from dispatch. A minimum: keep it going for as long as you run the service.</p>' : ""; }

  function weeklyHtml(o) {
    var w = o.weekly;
    if (!w || o.payment !== "paid" || !w.productionDue) return "";
    var finished = ["made", "dispatched", "completed"].indexOf(o.fulfilment) > -1;
    return '<section class="a-plaque"><h3>Weekly motivational plaque</h3><p class="a-small a-muted">' + w.bought + (w.bought === 1 ? " plaque" : " plaques") + ' bought</p>' +
      '<div class="a-plaque-facts"><div><h4>Production: 5 working days</h4><p>Started ' + esc(when(o.paidAt)) + ", when the order was paid.</p>" +
      (finished ? "<p><strong>Production finished.</strong></p>" : finishBy(w.productionDue) +
        '<p class="a-small a-muted">' + (o.plaque ? "Sent with the personalised plaque, once that is finished. Marking the order as made covers both." : "When it's finished, set the order status to Made.") + "</p>") +
      (o.plaque ? '<p class="a-small a-muted">The latest delivery date for the whole order is 30 days from approval of the personalised video, shown below.</p>' : deliveryHtml(o, w.deliveryDue, "payment")) + availableHtml(w.availableUntil) +
      "</div></div></section>";
  }

  function plaqueHtml(o) {
    var p = o.plaque;
    if (!p || !isPaidOrder(o)) return "";
    var inner = p.codesHidden ? '<p class="a-muted">' + esc(p.codesHidden) + "</p>" :
      stagesHtml(o) +
      '<div class="a-plaque-facts"><div><h4>Customer\'s permissions</h4>' + permissionsHtml(p) + "</div><div><h4>Production: 7 working days</h4>" +
        (p.productionStartedAt
          ? "<p>Started " + esc(when(p.productionStartedAt)) + '.</p>' + (o.fulfilment === "made" || o.fulfilment === "dispatched" ? "<p><strong>Production finished.</strong></p>" : finishBy(p.productionDue)) + deliveryHtml(o, p.deliveryDue, "video approval")
          : "<p>Not started. The 7 working days, and the 30 days for delivery, start when you approve the video.</p>") +
        (p.missedDelivery ? '<p class="a-o-conflict"><strong>This order was already late</strong> when its clock was stopped: it was due by ' + dayText(p.missedDelivery) + ". A new delivery date doesn't take away the customer's right to cancel for a full refund.</p>" : "") +
        (p.firstApprovedAt ? '<p class="a-small">Video first approved: ' + esc(when(p.firstApprovedAt)) + "</p>" : "") +
        '<p class="a-small">Free change before dispatch: <strong>' + (p.bought > 1 ? Math.min(p.changesUsed, p.bought) + " of " + p.bought + " used" : p.changesUsed ? "used" : "available") + "</strong>" +
          (p.changesUsed > p.bought ? " (" + p.changesUsed + " changes in all)" : "") + "</p>" + availableHtml(p.availableUntil) + "</div></div>" +
      (o.payment === "paid" ? '<div class="a-plaque-step"><h4>Next step</h4>' + plaqueStepHtml(o, p) + (UNDO[o.fulfilment] ? '<p><button type="button" class="a-link a-small" data-plaque="undo">Pressed by mistake? Undo the last step</button></p>' : "") + "</div>"
        : '<p class="a-o-conflict"><strong>Refunded in full.</strong> No new QR codes can be made. ' + (p.codes.length ? "Deactivate the QR code, then delete it, and delete the video from YouTube." : "") + "</p>") +
      (p.codes.length ? '<ul class="a-plaque-codes">' + p.codes.map(function (c, i) { return codeHtml(o, p, c, i + 1); }).join("") + "</ul>" : "");
    return '<section class="a-plaque" data-plaque-order="' + esc(o.ref) + '"><h3>Personalised video plaque</h3>' +
      '<p class="a-small a-muted">Order ' + esc(o.ref) + (o.customerName ? " · " + esc(o.customerName) : "") + " · " + p.bought + (p.bought === 1 ? " plaque" : " plaques") + " bought · " + p.codes.length + " of " + p.bought + " QR " + (p.bought === 1 ? "code" : "codes") + " created</p>" +
      inner + '<p class="a-error" data-error role="alert" hidden></p></section>';
  }

  var DELETE_WARNING = "Permanently delete this QR code?\n\nThe plaque will never work again and this can't be undone. The code is retired and its video link and order link are removed.\n\nYou also need to delete, by hand: the YouTube video, the WhatsApp messages and video, and any copies on your phone or computer.";

  function initPlaques() {
    $("[data-order-list]").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-plaque], [data-code-action]");
      if (!btn) return;
      var box = btn.closest("[data-plaque-order]"), ref = box.getAttribute("data-plaque-order"), base = "orders/" + encodeURIComponent(ref);
      var action = btn.getAttribute("data-plaque"), codeAction = btn.getAttribute("data-code-action"), code = btn.closest("[data-code-id]");
      var near = btn.closest(".a-reject") || btn.closest(".a-plaque-step") || box;
      function field(name) { return $('[name="' + name + '"]', near); }
      function ticked(name) { var f = field(name); return !!(f && f.checked); }
      var path = base + "/plaque", method = "POST", body = { action: action }, done = "Saved.";
      if (action === "create") { path = base + "/codes"; body = { url: field("url").value.trim(), checked: ticked("checked") }; done = "QR code created. Now scan it to test it."; }
      else if (action === "approve") { body.checked = ticked("checked"); done = "Video approved. The 7 working days and the 30 days for delivery have started."; }
      else if (action === "remind") done = "Reminder recorded. The customer has 7 more days.";
      else if (action === "continue") { body.checked = ticked("checked"); done = "Going ahead with the last approved video. Scan the code to check it opens that one."; }
      else if (action === "reject") { body.reason = field("reason").value; body.note = field("note").value; }
      else if (action === "change") {
        if (!confirm("Wait for a different video from the customer?\n\nThe 7 working days and the 30 days for delivery stop, and start again when you approve the new video. This counts as a change before dispatch. No email is sent.")) return;
        body.agreed = ticked("agreed");
        done = "Waiting for the customer's new video.";
      } else if (action === "undo") {
        if (!confirm("Undo the last step?" + (/video_replacement|dispatched/.test(state.orders.filter(function (o) { return o.ref === ref; })[0].fulfilment) ? "\n\nThe customer's email can't be taken back." : ""))) return;
      } else if (action === "withdraw-marketing") {
        if (!confirm("Record that the customer has withdrawn marketing permission?\n\nThis can't be undone. You must stop using the video to promote Rogers Made and take down anything already posted.")) return;
        done = "Marketing permission withdrawn.";
      } else if (action === "dispatch") { path = base; method = "PUT"; body = { fulfilment: "dispatched", tracking: trackingFrom(box.parentNode.querySelector("fieldset[data-tracking]")) }; }
      else if (codeAction) {
        path = base + "/codes/" + code.getAttribute("data-code-id");
        body = { action: codeAction };
        if (codeAction === "replace") { method = "PUT"; body = { url: field("url").value.trim(), checked: ticked("checked"), reason: field("reason") ? field("reason").value : undefined, agreed: ticked("agreed") }; done = "Video changed. The QR code is the same. Now test it again."; }
        if (codeAction === "tested") done = "QR code marked as tested.";
        if (codeAction === "deactivate") {
          if (!confirm("Deactivate this QR code?\n\nAnyone scanning the plaque will see “This video isn't available”. The video stays on YouTube until you make it private or delete it there.")) return;
          done = "QR code deactivated.";
        }
        if (codeAction === "reactivate") done = "QR code switched back on.";
        if (codeAction === "delete") { if (!confirm(DELETE_WARNING)) return; done = "QR code deleted. Now delete the YouTube video, WhatsApp messages and any saved copies."; }
      }
      setError(box, "");
      busy(btn, true, "Working…");
      api(path, { method: method, json: body }).then(function (r) {
        return loadQrLibrary().catch(function () {}).then(function () {
          state.orders = state.orders.map(function (o) { return o.ref === ref ? r.order : o; });
          renderOrders();
          showPublishProblem(r);
          var warnings = r.warnings || [], email = r.email || r.dispatchEmail;
          if (r.order.fulfilment === "ready" && codeAction === "tested") done += " The order is ready for production.";
          if (action === "dispatch") done = "Order " + ref + " marked as dispatched.";
          if (email === "sent") done += r.order.customerHidden ? " Test email sent to you." : " The customer has been emailed.";
          if (email === "failed") done += " The email couldn't be sent yet and will be retried automatically.";
          if (email === "skipped") done += " No email was sent.";
          toast([done].concat(warnings).join(" "), warnings.length > 0 || email === "failed");
        });
      }).catch(function (err) { busy(btn, false); setError($("[data-error]", box), err.message); });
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
        } else if (tab === "qr") {
          resetPreview();
          show("qr");
          loadQr().catch(function (err) { toast(err.message, true); });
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
  initQr();
  initTestOrder();
  initPlaques();
  initQrDownloads();
  initTabs();

  if (!handleEmailLink()) {
    if (loadSession()) enterDashboard();
    else show("login");
  }
})();
