/* =========================================================
   Rogers Made — site behaviour
   You shouldn't need to edit this file. Products are managed
   in the admin dashboard (/admin/) and contact details live in
   settings.js.
   ========================================================= */
(function () {
  "use strict";

  document.documentElement.classList.add("js");

  // Admin login emails (invite / password reset) link to the homepage:
  // send them on to the admin page.
  if (/^#(invite|recovery|confirmation|email_change)_token=/.test(location.hash)) {
    location.replace("/admin/" + location.hash);
    return;
  }

  var SETTINGS = window.ROGERS_SETTINGS || { social: {}, currency: "£" };
  var PRODUCTS = window.ROGERS_PRODUCTS || [];
  var CATEGORIES = window.ROGERS_CATEGORIES || [];

  // Photos can be listed as "/path.jpg" or { src: "/path.png", fit: "contain" }.
  // "contain" photos (e.g. charts) are shown in full instead of cropped.
  var CONTAIN = {};
  var MAX_PHOTOS = 5;
  PRODUCTS.forEach(function (p) {
    if (!Array.isArray(p.images)) return;
    p.images = p.images.map(function (im) {
      if (im && typeof im === "object") {
        if (im.fit === "contain") CONTAIN[im.src] = true;
        return im.src || "";
      }
      return im;
    }).filter(Boolean).slice(0, MAX_PHOTOS);
  });

  // Links to products that were renamed keep working
  var OLD_IDS = {
    "oak-house-number-plaque": "personalised-oak-house-sign",
    "christmas-tree-of-life-light": "christmas-led-lamp",
    "christmas-moon-sleigh-light": "christmas-led-lamp",
    "christmas-star-tree-light": "christmas-led-lamp"
  };

  /* ---------- Helpers ---------- */

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Serve local images through Netlify Image CDN so large phone
  // photos are resized and compressed automatically.
  // If the CDN isn't available (e.g. opening the files locally) the
  // original image is used instead.
  var useImageCdn = location.protocol.indexOf("http") === 0;

  function imgUrl(src, width) {
    if (!src) return "";
    if (!useImageCdn || /^https?:\/\//.test(src) || src.charAt(0) !== "/") return src;
    return "/.netlify/images?url=" + encodeURIComponent(src) + "&w=" + width + "&q=75";
  }

  function srcset(src, widths) {
    if (!useImageCdn || !src || src.charAt(0) !== "/") return "";
    return widths.map(function (w) { return imgUrl(src, w) + " " + w + "w"; }).join(", ");
  }

  // The main product photo. Keep these in step with PHOTO_WIDTHS and PHOTO_SIZES in
  // netlify/lib/product-seo.ts: the product page's HTML asks for this photo early, and the
  // browser only reuses it here if the addresses match exactly.
  var PHOTO_WIDTHS = [800, 1200, 1600];
  var PHOTO_SIZES = "(max-width: 900px) 92vw, 50vw";

  // priority: "high" or "low" tells the browser which photos to fetch first (optional)
  function picture(src, alt, widths, sizes, eager, priority) {
    var set = srcset(src, widths);
    return '<img src="' + esc(imgUrl(src, widths[widths.length - 1])) + '"' +
      (CONTAIN[src] ? ' class="fit-contain"' : "") +
      (set ? ' srcset="' + esc(set) + '" sizes="' + esc(sizes) + '"' : "") +
      ' alt="' + esc(alt) + '"' +
      (set ? ' data-fallback="' + esc(src) + '" onerror="this.onerror=null;this.removeAttribute(\'srcset\');this.src=this.dataset.fallback"' : "") +
      (eager ? "" : ' loading="lazy"') + (priority ? ' fetchpriority="' + priority + '"' : "") + ' decoding="async">';
  }

  function categoryById(id) {
    for (var i = 0; i < CATEGORIES.length; i++) if (CATEGORIES[i].id === id) return CATEGORIES[i];
    return null;
  }

  function productById(id) {
    if (OLD_IDS[id]) id = OLD_IDS[id];
    for (var i = 0; i < PRODUCTS.length; i++) if (PRODUCTS[i].id === id) return PRODUCTS[i];
    return null;
  }

  // How many can be bought. Products without a stock number
  // are treated as made to order (no limit shown).
  function stockOf(p) {
    if (p.sold === true || p.available === false) return 0;
    var n = Number(p.stock);
    return p.stock === undefined || p.stock === null || p.stock === "" || isNaN(n) ? 99 : Math.max(0, Math.floor(n));
  }

  function isSold(p) {
    return stockOf(p) <= 0;
  }

  function deliveryOf(p) {
    var n = Number(p.delivery);
    return isNaN(n) || n < 0 ? 0 : n;
  }

  function hasPrice(p) {
    return !(p.price === null || p.price === undefined || p.price === "" || isNaN(Number(p.price)));
  }

  function formatMoney(value) {
    var n = Number(value);
    var fixed = n % 1 === 0 ? n.toFixed(0) : n.toFixed(2);
    return (SETTINGS.currency || "£") + fixed;
  }

  // Always two decimal places, e.g. £4.95 or £25.00 (basket & checkout)
  function money(value) {
    return (SETTINGS.currency || "£") + (Math.round(Number(value) * 100) / 100).toFixed(2);
  }

  function priceHtml(p, cls) {
    if (!hasPrice(p)) {
      return '<div class="' + cls + ' on-request"><small>Price</small>Price on request</div>';
    }
    return '<div class="' + cls + '"><small>' + (p.priceFrom ? "From" : "Price") + "</small>" +
      formatMoney(p.price) + "</div>";
  }

  function deliveryText(p) {
    var d = deliveryOf(p);
    return d === 0 ? "Free" : money(d);
  }

  function stockHtml(p) {
    var n = stockOf(p);
    if (n <= 0) return '<p class="stock-status is-out"><i aria-hidden="true"></i>Sold out</p>';
    if (n >= 99) return '<p class="stock-status"><i aria-hidden="true"></i>Made to order</p>';
    if (n === 1) return '<p class="stock-status is-low"><i aria-hidden="true"></i>In stock — only 1 available</p>';
    return '<p class="stock-status"><i aria-hidden="true"></i>In stock — ' + n + " available</p>";
  }

  function productUrl(p) { return "/product?id=" + encodeURIComponent(p.id); }
  function enquireUrl(p) { return "/?enquire=" + encodeURIComponent(p.id) + "#contact"; }

  function cardHtml(p, index) {
    var cat = categoryById(p.category);
    var image = (p.images && p.images[0]) || "";
    var sold = isSold(p);
    var badge = sold ? "Sold out" : p.badge;
    var delay = " reveal-delay-" + (index % 3);
    return '' +
      '<article class="product reveal' + delay + (sold ? " is-sold" : "") + '">' +
        '<a class="product-image" href="' + productUrl(p) + '" tabindex="-1" aria-hidden="true">' +
          (badge ? '<span class="product-badge' + (sold ? " sold" : "") + '">' + esc(badge) + "</span>" : "") +
          (image
            ? picture(image, "", [480, 720, 960], "(max-width: 800px) 92vw, (max-width: 1100px) 45vw, 30vw")
            : "PHOTO COMING SOON") +
        "</a>" +
        '<div class="product-info">' +
          (cat ? '<div class="product-category">' + esc(cat.name) + "</div>" : "") +
          '<h3><a href="' + productUrl(p) + '">' + esc(p.name) + "</a></h3>" +
          '<div class="product-meta">' +
            priceHtml(p, "product-price") +
            '<a class="button button-outline button-small" href="' + productUrl(p) + '" aria-label="View product: ' + esc(p.name) + '">View product</a>' +
          "</div>" +
        "</div>" +
      "</article>";
  }

  var ARROW = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

  /* ---------- Reveal on scroll ---------- */

  var observer = "IntersectionObserver" in window
    ? new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 })
    : null;

  function observeReveals(root) {
    var items = (root || document).querySelectorAll(".reveal:not(.is-visible)");
    items.forEach(function (el) {
      if (observer) observer.observe(el); else el.classList.add("is-visible");
    });
  }

  /* ---------- Navigation ---------- */

  function initNav() {
    var toggle = document.querySelector(".nav-toggle");
    var backdrop = document.querySelector(".nav-backdrop");

    // Shrink the header logo once the page is scrolled
    var compact = false;
    function onScroll() {
      var y = window.scrollY, next = compact ? y > 10 : y > 60;
      if (next !== compact) { compact = next; document.body.classList.toggle("header-compact", next); }
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    if (!toggle) return;

    function setOpen(open) {
      document.body.classList.toggle("nav-open", open);
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    }

    toggle.addEventListener("click", function () {
      setOpen(!document.body.classList.contains("nav-open"));
    });
    if (backdrop) backdrop.addEventListener("click", function () { setOpen(false); });
    document.querySelectorAll(".site-nav a").forEach(function (a) {
      a.addEventListener("click", function () { setOpen(false); });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") setOpen(false);
    });
  }

  /* ---------- Contact details & socials ---------- */

  var ICONS = {
    instagram: '<rect x="3.5" y="3.5" width="17" height="17" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.3" cy="6.7" r=".6" fill="currentColor"/>',
    facebook: '<path d="M14.5 8.5h2.5V5h-2.6C11.7 5 10 6.8 10 9.4V11H7.5v3.4H10V21h3.5v-6.6h2.8l.5-3.4h-3.3V9.6c0-.7.4-1.1 1-1.1z"/>',
    tiktok: '<path d="M15.5 3.5c.4 2.3 1.9 3.8 4.2 4v3.1c-1.6 0-3-.5-4.2-1.3v6.1a5.7 5.7 0 1 1-5.7-5.7v3.2a2.5 2.5 0 1 0 2.5 2.5V3.5z"/>',
    pinterest: '<circle cx="12" cy="12" r="8.5"/><path d="M10.5 20.2l1.6-7M10 10.4c.3-1.6 1.5-2.6 3-2.6 1.8 0 2.9 1.2 2.9 2.9 0 2-1.1 3.7-2.7 3.7-1 0-1.6-.6-1.4-1.6"/>',
    youtube: '<rect x="2.5" y="5.5" width="19" height="13" rx="3.5"/><path d="M10 9.2v5.6l4.8-2.8z" fill="currentColor"/>',
    etsy: '<path d="M8.5 5.5h7.5M8.5 5.5v13h7.5M8.5 12h5.5"/>'
  };
  var LABELS = { instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", pinterest: "Pinterest", youtube: "YouTube", etsy: "Etsy" };

  function initContactDetails() {
    var social = SETTINGS.social || {};
    var links = Object.keys(LABELS).filter(function (k) { return social[k]; });

    document.querySelectorAll("[data-socials]").forEach(function (el) {
      if (!links.length) {
        var wrap = el.closest("[data-socials-wrap]");
        if (wrap) wrap.hidden = true;
        el.hidden = true;
        return;
      }
      el.innerHTML = links.map(function (k) {
        return '<a href="' + esc(social[k]) + '" target="_blank" rel="noopener" aria-label="Rogers Made on ' + LABELS[k] + '">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          ICONS[k] + "</svg></a>";
      }).join("");
    });

    document.querySelectorAll("[data-social-list]").forEach(function (el) {
      el.innerHTML = links.map(function (k) {
        return '<li><a href="' + esc(social[k]) + '" target="_blank" rel="noopener">' + LABELS[k] + "</a></li>";
      }).join("");
      if (!links.length) el.hidden = true;
    });

    document.querySelectorAll("[data-setting]").forEach(function (el) {
      var key = el.getAttribute("data-setting");
      var value = SETTINGS[key];
      var row = el.closest("[data-setting-row]") || el;
      if (!value) { row.hidden = true; return; }
      if (key === "email") {
        el.innerHTML = '<a href="mailto:' + esc(value) + '">' + esc(value) + "</a>";
      } else if (key === "phone") {
        el.innerHTML = '<a href="tel:' + esc(String(value).replace(/[^\d+]/g, "")) + '">' + esc(value) + "</a>";
      } else {
        el.textContent = value;
      }
    });

    // Legal pages: business details from settings.js, clearly marked until filled in
    document.querySelectorAll("[data-legal]").forEach(function (el) {
      var key = el.getAttribute("data-legal");
      var value = SETTINGS[key] || (key === "returnsAddress" ? SETTINGS.address : "");
      if (!value) { el.innerHTML = '<span class="legal-tbc">To be confirmed</span>'; return; }
      if (key === "email") el.innerHTML = '<a href="mailto:' + esc(value) + '">' + esc(value) + "</a>";
      else el.textContent = value;
    });

    document.querySelectorAll("[data-year]").forEach(function (el) {
      el.textContent = new Date().getFullYear();
    });
  }

  /* ---------- Home: featured & categories ---------- */

  function initFeatured() {
    var grid = document.querySelector("[data-featured-products]");
    if (!grid) return;
    var featured = PRODUCTS.filter(function (p) { return p.featured; });
    if (!featured.length) featured = PRODUCTS.slice(0, 6);
    featured = featured.slice(0, 6);

    if (!featured.length) {
      grid.innerHTML = '<div class="empty-state"><h3>New pieces are on the bench</h3>' +
        "<p>The first collection is being made in the workshop. In the meantime, get in touch to commission something of your own.</p>" +
        '<a class="button" href="#contact" data-enquiry-type="Custom commission">Start an enquiry</a></div>';
      return;
    }
    grid.innerHTML = featured.map(cardHtml).join("");
    observeReveals(grid);
  }

  function initCategories() {
    var wrap = document.querySelector("[data-categories]");
    if (!wrap) return;
    wrap.innerHTML = CATEGORIES.map(function (c, i) {
      var count = PRODUCTS.filter(function (p) { return p.category === c.id; }).length;
      return '<a class="category reveal reveal-delay-' + (i % 3) + '" href="/shop?category=' + encodeURIComponent(c.id) + '">' +
        picture(c.image, "", [600, 1000, 1400], i === 0 ? "(max-width: 900px) 92vw, 50vw" : "(max-width: 900px) 92vw, 40vw") +
        '<div class="category-body"><div>' +
          '<span class="category-number">0' + (i + 1) + (count ? " — " + count + (count === 1 ? " piece" : " pieces") : "") + "</span>" +
          "<h3>" + esc(c.name) + "</h3>" +
          "<p>" + esc(c.summary) + "</p>" +
        '</div><span class="category-arrow">' + ARROW + "</span></div></a>";
    }).join("");
    observeReveals(wrap);
  }

  /* ---------- Shop page ---------- */

  function initShop() {
    var grid = document.querySelector("[data-shop-grid]");
    var filters = document.querySelector("[data-shop-filters]");
    if (!grid || !filters) return;

    var title = document.querySelector("[data-shop-title]");
    var intro = document.querySelector("[data-shop-intro]");
    var defaultTitle = title ? title.innerHTML : "";
    var defaultIntro = intro ? intro.textContent : "";

    // Categories with no products are left out of the filter bar
    var startCat = new URLSearchParams(location.search).get("category");
    var options = [{ id: "all", name: "All pieces" }].concat(CATEGORIES);
    filters.innerHTML = options.map(function (c) {
      var count = c.id === "all" ? PRODUCTS.length : PRODUCTS.filter(function (p) { return p.category === c.id; }).length;
      if (!count && c.id !== startCat) return "";
      return '<button type="button" class="filter" data-filter="' + esc(c.id) + '" aria-pressed="false">' +
        esc(c.name) + '<span class="count">' + count + "</span></button>";
    }).join("");

    function render(categoryId, push) {
      var cat = categoryById(categoryId);
      if (!cat) categoryId = "all";
      filters.querySelectorAll(".filter").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-filter") === categoryId ? "true" : "false");
      });

      var list = categoryId === "all" ? PRODUCTS : PRODUCTS.filter(function (p) { return p.category === categoryId; });

      if (title) title.innerHTML = cat ? esc(cat.name) : defaultTitle;
      if (intro) intro.textContent = cat ? cat.summary : defaultIntro;
      document.title = (cat ? cat.name + " | " : "Shop | ") + "Rogers Made";

      if (!list.length) {
        grid.innerHTML = '<div class="empty-state"><h3>New pieces coming soon</h3>' +
          "<p>There's nothing listed in " + esc(cat ? cat.name : "the shop") + " right now, but I can make something for you.</p>" +
          '<a class="button" href="/?type=commission#contact">Request a commission</a></div>';
      } else {
        grid.innerHTML = list.map(cardHtml).join("");
        observeReveals(grid);
      }

      if (push) {
        var url = categoryId === "all" ? "/shop" : "/shop?category=" + encodeURIComponent(categoryId);
        history.pushState({ category: categoryId }, "", url);
      }
    }

    filters.addEventListener("click", function (e) {
      var btn = e.target.closest(".filter");
      if (btn) render(btn.getAttribute("data-filter"), true);
    });

    window.addEventListener("popstate", function () {
      render(new URLSearchParams(location.search).get("category") || "all", false);
    });

    render(new URLSearchParams(location.search).get("category") || "all", false);
  }

  /* ---------- Product gallery & photo viewer ---------- */

  var CHEVRON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
  var ZOOM = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  var CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  // Calls back with -1 / 1 when the element is swiped left or right
  function onSwipe(el, callback) {
    var startX = null, startY = null;
    el.addEventListener("touchstart", function (e) {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
    }, { passive: true });
    el.addEventListener("touchend", function (e) {
      if (startX === null) return;
      var dx = e.changedTouches[0].clientX - startX;
      var dy = e.changedTouches[0].clientY - startY;
      startX = null;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) callback(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  function initGallery(root, images, photoAlt) {
    var main = root.querySelector("[data-gallery-main]");
    if (!main || !images[0]) return;

    var holder = main.querySelector("[data-gallery-image]");
    var count = main.querySelector("[data-gallery-count]");
    var thumbs = root.querySelectorAll(".gallery-thumbs button");
    var current = 0;
    var swiped = false;

    // Each further photo is only downloaded when the customer asks for it (arrow, thumbnail,
    // swipe or full-screen viewer). The photo already showing stays until the next is ready.
    function show(i) {
      var next = (i + images.length) % images.length;
      if (next === current) return;
      current = next;
      var box = document.createElement("div");
      box.innerHTML = picture(images[next], photoAlt(next), PHOTO_WIDTHS, PHOTO_SIZES, true);
      var img = box.firstChild;
      function swap() {
        if (current !== next || img.parentNode === holder) return;
        holder.innerHTML = "";
        holder.appendChild(img);
        holder.classList.remove("is-loading");
      }
      holder.classList.add("is-loading");
      img.addEventListener("load", swap);
      img.addEventListener("error", swap);
      if (img.complete) swap();
      if (count) count.textContent = (current + 1) + " / " + images.length;
      thumbs.forEach(function (b, n) {
        if (n === current) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
      });
    }

    thumbs.forEach(function (btn) {
      btn.addEventListener("click", function () { show(Number(btn.getAttribute("data-index"))); });
    });
    main.querySelectorAll("[data-gallery-step]").forEach(function (btn) {
      btn.addEventListener("click", function () { show(current + Number(btn.getAttribute("data-gallery-step"))); });
    });
    if (images.length > 1) {
      onSwipe(main, function (dir) {
        swiped = true;
        setTimeout(function () { swiped = false; }, 400);
        show(current + dir);
      });
    }
    main.querySelector("[data-gallery-open]").addEventListener("click", function (e) {
      if (swiped) { swiped = false; e.preventDefault(); return; }
      openViewer(images, current, photoAlt, show);
    });
  }

  // onClose (optional) is told which photo was showing when the viewer closed
  function openViewer(images, start, photoAlt, onClose) {
    var multi = images.length > 1;
    var current = start;
    var opener = document.activeElement;

    var box = document.createElement("div");
    box.className = "viewer";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", "Photo viewer");
    box.innerHTML =
      '<div class="viewer-stage" data-viewer-stage></div>' +
      '<button type="button" class="viewer-close" aria-label="Close photo viewer">' + CLOSE + "</button>" +
      (multi
        ? '<button type="button" class="viewer-arrow prev" data-step="-1" aria-label="Previous photo">' + CHEVRON + "</button>" +
          '<button type="button" class="viewer-arrow next" data-step="1" aria-label="Next photo">' + CHEVRON + "</button>" +
          '<div class="viewer-count" aria-live="polite" data-viewer-count></div>'
        : "");

    var stage = box.querySelector("[data-viewer-stage]");
    var countEl = box.querySelector("[data-viewer-count]");

    function show(i) {
      current = (i + images.length) % images.length;
      stage.innerHTML = picture(images[current], photoAlt(current), [1000, 1536], "100vw", true);
      if (countEl) countEl.textContent = (current + 1) + " / " + images.length;
    }

    function close() {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("viewer-open");
      box.remove();
      if (onClose) onClose(current);
      if (opener && opener.focus) opener.focus();
    }

    function onKey(e) {
      if (e.key === "Escape") close();
      else if (multi && e.key === "ArrowRight") show(current + 1);
      else if (multi && e.key === "ArrowLeft") show(current - 1);
      else if (e.key === "Tab") {
        var focusable = box.querySelectorAll("button");
        var first = focusable[0], last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }

    box.querySelector(".viewer-close").addEventListener("click", close);
    box.querySelectorAll("[data-step]").forEach(function (btn) {
      btn.addEventListener("click", function () { show(current + Number(btn.getAttribute("data-step"))); });
    });
    stage.addEventListener("click", function (e) { if (e.target === stage) close(); });
    if (multi) onSwipe(stage, function (dir) { show(current + dir); });
    document.addEventListener("keydown", onKey);

    show(current);
    document.body.appendChild(box);
    document.body.classList.add("viewer-open");
    box.querySelector(".viewer-close").focus();
  }

  /* ---------- Past Projects gallery ---------- */

  // Photos are managed in the admin (Past Projects tab) and loaded from
  // /api/past-projects.json. Only uploaded photos are shown: no empty spaces.
  // Clicking a photo opens it in the same full-screen viewer as product photos.
  function initPastProjects() {
    var grid = document.querySelector("[data-past-projects]");
    if (!grid) return;
    var empty = document.querySelector("[data-past-projects-empty]");

    function done(message) {
      grid.removeAttribute("aria-busy");
      if (message && empty) { empty.textContent = message; empty.hidden = false; }
    }

    fetch("/api/past-projects.json", { headers: { Accept: "application/json" } })
      .then(function (res) { if (!res.ok) throw new Error("HTTP " + res.status); return res.json(); })
      .then(function (data) {
        var images = (data && Array.isArray(data.photos) ? data.photos : [])
          .map(function (p) { return p && typeof p.src === "string" ? p.src : ""; })
          .filter(function (src) { return /^\/uploads\/[a-z0-9-]+\.(jpg|png|webp)$/.test(src); })
          .slice(0, 60);
        if (!images.length) { done(empty ? empty.textContent : ""); return; }
        var alt = function (i) { return "Past project by Rogers Made, photo " + (i + 1) + " of " + images.length; };
        grid.innerHTML = images.map(function (src, i) {
          return '<li class="pp-item"><button type="button" class="pp-open" data-index="' + i + '" aria-label="View larger: ' + esc(alt(i)) + '">' +
            picture(src, alt(i), [400, 600, 800], "(max-width: 700px) 46vw, (max-width: 1400px) 27vw, 380px", i < 6) +
            "</button></li>";
        }).join("");
        grid.addEventListener("click", function (e) {
          var btn = e.target.closest ? e.target.closest(".pp-open") : null;
          if (btn) openViewer(images, Number(btn.getAttribute("data-index")), alt);
        });
        done();
      })
      .catch(function (err) {
        console.error("Past projects could not be loaded", err);
        done("The gallery couldn't be loaded just now. Please refresh the page to try again.");
      });
  }

  /* ---------- Basket (saved in this browser) ---------- */

  var BASKET_KEY = "rogers-made-basket";

  // Each line: { key, id, qty, note }. Lines for the same product
  // with different personalisation are kept separate.
  function readBasket() {
    var lines = [];
    try { lines = JSON.parse(localStorage.getItem(BASKET_KEY)) || []; } catch (e) { lines = []; }
    if (!Array.isArray(lines)) lines = [];
    var used = {};
    return lines.filter(function (l) {
      var p = l && productById(l.id);
      if (!p || isSold(p) || !hasPrice(p)) return false;
      l.id = p.id;
      l.note = String(l.note || "").slice(0, 500);
      var left = stockOf(p) - (used[p.id] || 0);
      l.qty = Math.min(Math.max(1, Math.floor(Number(l.qty)) || 1), left);
      if (l.qty < 1) return false;
      used[p.id] = (used[p.id] || 0) + l.qty;
      if (!l.key) l.key = p.id + "-" + Math.random().toString(36).slice(2, 8);
      return true;
    });
  }

  function saveBasket(lines) {
    try { localStorage.setItem(BASKET_KEY, JSON.stringify(lines)); } catch (e) { /* storage unavailable */ }
    updateBasketCount();
  }

  function qtyInBasket(lines, id, exceptKey) {
    return lines.reduce(function (n, l) { return n + (l.id === id && l.key !== exceptKey ? l.qty : 0); }, 0);
  }

  function addToBasket(p, qty, note) {
    var lines = readBasket();
    note = String(note || "").trim();
    var room = stockOf(p) - qtyInBasket(lines, p.id);
    qty = Math.min(qty, room);
    if (qty < 1) return 0;
    var same = null;
    lines.forEach(function (l) { if (l.id === p.id && l.note === note) same = l; });
    if (same) same.qty += qty;
    else lines.push({ key: p.id + "-" + Date.now().toString(36), id: p.id, qty: qty, note: note });
    saveBasket(lines);
    return qty;
  }

  // Totals. One delivery charge per order: the highest charge
  // of the products in the basket.
  function basketTotals(lines) {
    var items = 0, subtotal = 0, delivery = 0, notes = [];
    lines.forEach(function (l) {
      var p = productById(l.id);
      items += l.qty;
      subtotal += Number(p.price) * l.qty;
      delivery = Math.max(delivery, deliveryOf(p));
      if (p.deliveryNote && notes.indexOf(p.deliveryNote) === -1) notes.push(p.deliveryNote);
    });
    // A personalised video plaque holds up everything ordered with it, so say so before payment
    var waiting = lines.filter(function (l) { return productById(l.id).qrType === "personalised"; }).length;
    if (waiting && lines.some(function (l) { return productById(l.id).qrType !== "personalised"; })) {
      notes.push("Everything in this order is sent together, once your personalised video plaque is finished. If you'd like the other items sooner, please order them separately.");
    }
    // The latest delivery date for the whole order. Orders without a plaque have the usual 30 days (see the Delivery Policy)
    var weekly = lines.some(function (l) { return productById(l.id).qrType === "weekly"; });
    if (waiting) notes.push("Latest delivery date for the whole order: 30 days after I approve your video and have all the required permissions. This starts from video approval, not from the day you order.");
    else if (weekly) notes.push((lines.some(function (l) { return productById(l.id).qrType !== "weekly"; }) ? "Everything in this order is sent together. " : "") + "Latest delivery date for the whole order: 30 days after your payment is successful.");
    subtotal = Math.round(subtotal * 100) / 100;
    return { items: items, subtotal: subtotal, delivery: delivery, total: Math.round((subtotal + delivery) * 100) / 100, notes: notes };
  }

  function updateBasketCount() {
    var count = basketTotals(readBasket()).items;
    document.querySelectorAll("[data-basket-count]").forEach(function (el) {
      el.textContent = count;
      el.hidden = count === 0;
    });
    document.querySelectorAll("[data-basket-link]").forEach(function (el) {
      el.setAttribute("aria-label", "Basket, " + count + (count === 1 ? " item" : " items"));
    });
  }

  var MINUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 12h12"/></svg>';
  var PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 12h12M12 6v12"/></svg>';

  function qtyHtml(id, value, max, label, key) {
    var k = key ? ' data-qty-key="' + esc(key) + '"' : "";
    return '<div class="qty">' +
      '<button type="button" data-step="-1"' + k + ' aria-label="Decrease quantity' + (label ? " of " + esc(label) : "") + '"' + (value <= 1 ? " disabled" : "") + ">" + MINUS + "</button>" +
      '<input type="number" inputmode="numeric" id="' + esc(id) + '" name="quantity" min="1" max="' + max + '" value="' + value + '"' + k +
        (label ? ' aria-label="Quantity of ' + esc(label) + '"' : "") + ">" +
      '<button type="button" data-step="1"' + k + ' aria-label="Increase quantity' + (label ? " of " + esc(label) : "") + '"' + (value >= max ? " disabled" : "") + ">" + PLUS + "</button>" +
    "</div>";
  }

  /* ---------- Product descriptions ----------
     Lays out the text saved in the admin, without changing any wording:
     lines starting "- " or "* " become bullet points, "1. " a numbered list,
     **words** bold, and a short line on its own (e.g. "How to order:") a heading. */

  var BULLET = /^[-*\u2022]\s+/;
  var NUMBER = /^(\d{1,2})[.)]\s+/;

  function boldHtml(text) {
    return esc(text).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  function isHeading(line) {
    if (/^\*\*[^*]+\*\*$/.test(line)) return true;
    return line.length <= 40 && line.split(/\s+/).length <= 6 && !/[.!?,;]$/.test(line) && !BULLET.test(line) && !NUMBER.test(line);
  }

  function descriptionHtml(paragraphs) {
    var texts = paragraphs.map(function (t) { return String(t == null ? "" : t).trim(); }).filter(Boolean);
    return texts.map(function (text, i) {
      var lines = text.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
      if (lines.length === 1 && i < texts.length - 1 && isHeading(lines[0])) {
        return '<h2 class="detail-heading">' + esc(lines[0].replace(/^\*\*|\*\*$/g, "")) + "</h2>";
      }
      // Neighbouring lines of the same kind are kept together as one list or paragraph
      var groups = [];
      lines.forEach(function (line) {
        var number = NUMBER.exec(line);
        var kind = BULLET.test(line) ? "ul" : number ? "ol" : "p";
        var last = groups[groups.length - 1];
        if (!last || last.kind !== kind) groups.push(last = { kind: kind, start: number ? Number(number[1]) : 1, lines: [] });
        last.lines.push(boldHtml(line.replace(kind === "ul" ? BULLET : kind === "ol" ? NUMBER : "", "")));
      });
      return groups.map(function (g) {
        if (g.kind === "p") return "<p>" + g.lines.join("<br>") + "</p>";
        return "<" + g.kind + (g.start !== 1 ? ' start="' + g.start + '"' : "") + "><li>" + g.lines.join("</li><li>") + "</li></" + g.kind + ">";
      }).join("");
    }).join("");
  }

  /* ---------- Product page ---------- */

  function initProduct() {
    var root = document.querySelector("[data-product-detail]");
    if (!root) return;

    var id = new URLSearchParams(location.search).get("id");
    var p = productById(id);

    if (!p) {
      root.innerHTML = '<div class="empty-state"><h3>This piece couldn\'t be found</h3>' +
        "<p>It may have been sold or renamed. Have a look through the shop, or get in touch about something similar.</p>" +
        '<a class="button" href="/shop">Browse the shop</a></div>';
      return;
    }

    var cat = categoryById(p.category);
    var images = (p.images && p.images.length) ? p.images : [""];
    var paragraphs = Array.isArray(p.description) ? p.description : [p.description || p.summary];
    var multi = images.length > 1;
    var sold = isSold(p);
    var canBuy = !sold && hasPrice(p);

    function photoAlt(i) {
      return multi ? p.name + " — photo " + (i + 1) + " of " + images.length : p.name;
    }

    document.title = p.name + " | Rogers Made";
    var meta = document.querySelector('meta[name="description"]');
    if (meta && p.summary) meta.setAttribute("content", p.summary);

    var crumb = document.querySelector("[data-breadcrumb]");
    if (crumb) {
      crumb.innerHTML = '<a href="/">Home</a><span>/</span><a href="/shop">Shop</a>' +
        (cat ? '<span>/</span><a href="/shop?category=' + esc(cat.id) + '">' + esc(cat.name) + "</a>" : "");
    }

    var details = (p.details || []).map(function (d) {
      return "<li><span>" + esc(d[0]) + "</span><span>" + esc(d[1]) + "</span></li>";
    }).join("");
    var features = (p.features || []).map(function (f) { return "<li>" + esc(String(f).replace(BULLET, "")) + "</li>"; }).join("");

    // WhatsApp design enquiry: every Moments in Wood product, plus the Personalised Oak Name Sign
    var whatsappDesign = p.category === "moments-in-wood" || p.id === "personalised-oak-name-sign"
      ? '<div class="whatsapp-design">' +
          '<h2 class="whatsapp-design-title">Not sure what you\'d like? Let\'s design it together.</h2>' +
          "<p>Before you buy, WhatsApp me your idea, name, font, colour or image you would like me to add. I can look at your ideas, create a design and send it to you for approval. We can make adjustments and I'll confirm everything with you when you're happy.</p>" +
          '<a class="whatsapp-design-button" href="https://wa.me/447448875673?text=' +
            encodeURIComponent("Hi Rogers Made, I'm interested in the " + p.name + " and would love your help designing it. Here's my idea:") +
            '" target="_blank" rel="noopener noreferrer" aria-label="WhatsApp Me Your Idea (opens WhatsApp in a new tab)">' +
            '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 2.2a9.7 9.7 0 0 0-8.3 14.7L2.3 21.8l5-1.3A9.7 9.7 0 1 0 12 2.2zm0 17.7a8 8 0 0 1-4.1-1.1l-.3-.2-3 .8.8-2.9-.2-.3A8 8 0 1 1 12 19.9zm4.4-6c-.2-.1-1.4-.7-1.7-.8-.2-.1-.4-.1-.5.1l-.8 1c-.1.2-.3.2-.5.1a6.6 6.6 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.5-.4h-.5a.9.9 0 0 0-.6.3 2.7 2.7 0 0 0-.8 2c0 1.2.9 2.3 1 2.5.1.2 1.7 2.7 4.2 3.7 1.6.7 2.2.7 3 .6.5-.1 1.4-.6 1.6-1.1.2-.6.2-1 .1-1.1l-.6-.5z"/></svg>' +
            "<span>WhatsApp Me Your Idea</span>" +
          "</a>" +
        "</div>"
      : "";

    var qrInfo = qrPlaqueHtml(p);

    var buyForm = canBuy
      ? '<form class="buy-form" data-buy-form novalidate>' +
          whatsappDesign + qrInfo +
          (p.personalisation
            ? '<div class="field">' +
                '<label for="personalisation">Personalisation</label>' +
                '<p class="field-hint" id="personalisation-hint">' + esc(p.personalisation) + "</p>" +
                '<textarea id="personalisation" name="personalisation" rows="4" maxlength="500" required aria-describedby="personalisation-hint personalisation-error" placeholder="Type your names, wording or instructions here"></textarea>' +
                '<div class="field-error" id="personalisation-error">Please add your personalisation details so I know what to make.</div>' +
              "</div>"
            : "") +
          '<div class="buy-row">' +
            '<div class="field qty-field"><label for="quantity">Quantity</label>' + qtyHtml("quantity", 1, stockOf(p)) + "</div>" +
            '<button class="button buy-button" type="submit">Add to basket</button>' +
          "</div>" +
          '<div class="buy-status" role="status" aria-live="polite" data-buy-status></div>' +
        "</form>"
      : '<div class="detail-actions">' +
          '<a class="button" href="' + enquireUrl(p) + '">Ask about a similar piece</a>' +
          '<a class="button button-outline" href="/shop">Back to shop</a>' +
        "</div>";

    root.innerHTML =
      '<div class="product-detail">' +
        '<div class="gallery">' +
          (sold ? '<span class="product-badge sold detail-sold">Sold out</span>' : "") +
          '<div class="gallery-main" data-gallery-main>' +
            (images[0]
              ? '<button type="button" class="gallery-zoom" data-gallery-open aria-label="View larger photo">' +
                  '<span data-gallery-image>' + picture(images[0], photoAlt(0), PHOTO_WIDTHS, PHOTO_SIZES, true, "high") + "</span>" +
                  '<span class="gallery-zoom-hint" aria-hidden="true">' + ZOOM + "</span>" +
                "</button>"
              : "") +
            (multi
              ? '<button type="button" class="gallery-arrow prev" data-gallery-step="-1" aria-label="Previous photo">' + CHEVRON + "</button>" +
                '<button type="button" class="gallery-arrow next" data-gallery-step="1" aria-label="Next photo">' + CHEVRON + "</button>" +
                '<span class="gallery-count" aria-live="polite" data-gallery-count>1 / ' + images.length + "</span>"
              : "") +
          "</div>" +
          (multi
            ? '<div class="gallery-thumbs">' + images.map(function (src, i) {
                return '<button type="button" data-index="' + i + '" aria-label="Show photo ' + (i + 1) + " of " + images.length + '"' +
                  (i === 0 ? ' aria-current="true"' : "") + ">" + picture(src, "", [200, 300], "(max-width: 900px) 17vw, 8vw", false, "low") + "</button>";
              }).join("") + "</div>"
            : "") +
        "</div>" +
        '<div class="detail-info">' +
          (cat ? '<div class="eyebrow">' + esc(cat.name) + "</div>" : "") +
          "<h1>" + esc(p.name) + "</h1>" +
          '<div class="detail-pricing">' +
            priceHtml(p, "detail-price") +
            '<div class="detail-price detail-delivery"><small>Delivery</small>' + deliveryText(p) +
              '<span>' + esc(p.deliveryNote || "UK delivery") + "</span></div>" +
          "</div>" +
          '<div class="detail-meta-row">' + stockHtml(p) + shareHtml() + "</div>" +
          buyForm +
          '<div class="detail-description">' + descriptionHtml(paragraphs) + "</div>" +
          (features ? '<h2 class="detail-subhead">' + esc(p.featuresTitle || "Features") + '</h2><ul class="detail-features">' + features + "</ul>" : "") +
          (details ? '<ul class="detail-list">' + details + "</ul>" : "") +
          '<p class="detail-note">Every piece is made by hand, so grain, colour and small details will vary. One delivery charge per order: if you buy more than one piece, you pay the highest delivery charge in your basket.</p>' +
        "</div>" +
      "</div>" +
      (canBuy ? buyBarHtml(p) : "");

    initGallery(root, images, photoAlt);
    initShare(root.querySelector("[data-share]"), p);
    if (canBuy) {
      var buyBar = initBuyBar(root.querySelector("[data-buy-bar]"), root.querySelector("[data-buy-form]"));
      initBuyForm(root.querySelector("[data-buy-form]"), p, buyBar);
    }

    var related = document.querySelector("[data-related]");
    if (related) {
      var others = PRODUCTS.filter(function (o) { return o.id !== p.id && o.category === p.category; });
      if (others.length < 3) {
        others = others.concat(PRODUCTS.filter(function (o) { return o.id !== p.id && o.category !== p.category; }));
      }
      others = others.slice(0, 3);
      if (others.length) {
        related.querySelector("[data-related-grid]").innerHTML = others.map(cardHtml).join("");
        observeReveals(related);
      } else {
        related.hidden = true;
      }
    }
  }

  /* ---------- QR code plaques (product page only) ---------- */
  // Shown because of the product's "QR plaque type" in the admin, never because of its name.

  var LATE_HTML = "<p>If I can't meet the latest date, I'll tell you and offer a new one. If you'd rather cancel, you'll get a full refund for whatever is late, including delivery. See <a href=\"/delivery-returns\">Delivery &amp; Returns</a>.</p>";

  function qrPlaqueHtml(p) {
    if (p.qrType !== "weekly" && p.qrType !== "personalised") return "";
    var facts = "You need a phone or tablet with internet access. Videos open on YouTube, which may show adverts or suggest other videos. ";
    var terms = 'See the <a href="/terms#video-plaques">Terms of Sale</a>';
    if (p.qrType === "weekly") {
      return '<div class="qr-info"><h2>How it works</h2>' +
        "<p>Scan the plaque with your phone's camera to watch a short motivational video. There are five, chosen by me: a different one for each weekday, Monday to Friday. Friday's plays over the weekend, then the week starts again.</p>" +
        "<p>" + facts + "I'll keep the QR code and its videos available for at least 24 months from dispatch. If YouTube removes one, I'll replace it with a similar one. " + terms + ".</p>" +
        "<h2>Production and delivery</h2><p><strong>Your weekly motivational plaque takes up to 5 working days to make, starting when your order is successfully paid.</strong> Working days are Monday to Friday, not including bank holidays in England. Once your plaque is finished, it will be dispatched using Royal Mail or Evri. Delivery is additional to production time and normally takes 2–4 working days after dispatch.</p>" +
        "<p><strong>You'll receive it no later than 30 days after your payment is successful.</strong> If you order other items at the same time, everything is sent together, once your plaque is finished. If your order also has a personalised video plaque, the 30 days for the whole order start when I approve your video.</p>" + LATE_HTML +
      "</div>";
    }
    var message = "Hi Rogers Made, here is the video for my Personalised Video QR Plaque.\nMy order reference is: RM-";
    return '<div class="qr-info"><h2>How it works</h2><ol>' +
        "<li>Order your plaque and keep your order reference (it starts with RM-).</li>" +
        "<li>Send me your video on WhatsApp within 14 days, with your order reference. If you're buying more than one plaque, send one video for each.</li>" +
        "<li>I check it, upload it to YouTube as an unlisted video and link it to your plaque's own QR code.</li>" +
        "<li>I test the code, make your plaque and send it to you.</li>" +
      "</ol>" +
      "<h2>Your video</h2><ul>" +
        "<li>It can be up to <strong>40 seconds</strong> long.</li>" +
        "<li><strong>No children</strong> (anyone under 18) can appear in it, including in the background.</li>" +
        "<li>It must be yours to use, and everyone in it must agree.</li>" +
        "<li>It can't be unlawful, hateful, sexually explicit, violent or harassing, or break YouTube's rules.</li>" +
      "</ul>" +
      "<p><strong>Unlisted isn't private.</strong> Your video won't normally appear in YouTube searches, but anyone with the link or the plaque can watch it and share it.</p>" +
      "<p>I'll ask you to confirm these points at checkout. " + facts + terms + ' and <a href="/privacy#video-plaques">how videos are used</a>.</p>' +
      "<h2>Production and delivery</h2>" +
      "<p><strong>Your personalised plaque takes up to 7 working days to make, starting once I've approved your video and received the required permissions.</strong> Once your plaque is finished, it will be dispatched using Royal Mail or Evri. Delivery is additional to production time and normally takes 2–4 working days after dispatch.</p>" +
      "<p><strong>You'll receive it no later than 30 days after I approve your video and have all the required permissions. The 30 days start from video approval, not from the day you order.</strong> This means your plaque may arrive more than 30 days after you order. I'll ask you to agree to this at checkout.</p>" + LATE_HTML +
      "<p>The 7 working days are for making your plaque. They start once all of these have happened:</p><ul>" +
        "<li>you've paid and given the permissions at checkout</li>" +
        "<li>I've received your video</li>" +
        "<li>I've checked it and told you it's approved. I do this within 2 working days of receiving it.</li>" +
      "</ul>" +
      "<p>If I can't use your video, I'll tell you why and ask for another. The 7 working days and the 30 days for delivery won't start until I've approved the replacement. If I haven't received a video I can approve within 30 days of your order, either of us can cancel and you'll get a full refund, including delivery.</p>" +
      "<p>If you order other items at the same time, I'll send everything together once your plaque is ready, so the same latest delivery date applies to all of it. If you'd like them sooner, please order them separately.</p>" +
      "<h2>Changing your video</h2><p>You can't change the video yourself, so please contact me first.</p>" +
      "<p><strong>Before dispatch.</strong> You can have one free change of video for each personalised plaque before it's dispatched. This is separate from your free change after dispatch. Sending another video because I couldn't accept one, or because I made a mistake, doesn't count. Please send the new video within 14 days of asking for the change. It must meet the same rules. The 7 working days and the 30 days for delivery start again when I approve it. If your order was already late when you asked, you keep any right you had to cancel it.</p>" +
      "<p>If the new video doesn't arrive within the 14 days, I'll remind you. If I still haven't received it 7 days after the reminder, I can finish your order using the last video I approved, as long as I still have permission to use it. I'll tell you if I do, and the 7 working days and the 30 days for delivery start again from that day.</p>" +
      "<p><strong>After dispatch.</strong> You can have one free change of video for each personalised plaque, for any reason, if you ask within 12 months of dispatch. The new video must meet the same rules, and your QR code stays the same. Fixing a fault is always free and never counts as your free change. Replacing a video that YouTube or I removed because of its content does count as your free change, unless I should have spotted the problem when I approved it.</p>" +
      "<p><strong>Further changes.</strong> Any other change, before or after dispatch, is at my discretion and I may decline it. The exception is a video that YouTube or I have removed because of its content within 24 months of dispatch, which is explained under <strong>If your video is removed or restricted</strong>. If I agree to a further change, I'll tell you any price, and any new delivery date, before you decide whether to go ahead. I won't charge you anything unless you agree.</p>" +
      "<h2>How long your video is available</h2><p>I'll keep your QR code working, and your video on YouTube, for at least 24 months from dispatch. The exceptions are if the code is switched off or deleted for a reason given in the Terms of Sale, or while a video that has been removed or restricted is being put right or replaced.</p>" +
      "<p><strong>If your video is removed or restricted.</strong> This applies if YouTube removes or restricts your video, or if I remove it because it breaks the rules for videos on this page. If your video stops working, tell me. If I find out first, I'll tell you. I'll find out what I can about why, explain the reason if I know it, and try to get it working again within a reasonable time. If YouTube's decision looks like a mistake, I'll ask YouTube to review it, or upload the video again if YouTube's rules allow.</p><ul>" +
        "<li><strong>If the cause is something in your video,</strong> such as music you didn't have permission to use, or content that breaks YouTube's rules or the rules for videos on this page, I may not be able to put the same video back. The same terms apply whether YouTube or I removed it, unless I should have spotted the problem when I approved your video, as explained in the next point. For 24 months from dispatch, you can send a suitable new video for the same QR code. If your free change after dispatch is still available, this uses it and there's nothing to pay. If you've already used it, or it has expired, I'll charge no more than £5. I'll tell you the charge first, and I won't go ahead or charge you unless you agree.</li>" +
        "<li><strong>If I should have spotted the problem when I approved your video,</strong> that's my mistake. This means something that was already visible and that I could reasonably have identified, such as a child in the background. You can send a suitable new video for the same QR code, completely free, and it won't count as your free change.</li>" +
        "<li><strong>If the cause is anything else,</strong> such as a mistake by YouTube, a problem with my channel or a mistake by me, including removing your video in error, I'll put it right at no cost to you, and it won't count as your free change.</li>" +
        "<li><strong>When I can refuse a new video.</strong> I may refuse one that breaks the rules for videos on this page, the law, copyright or YouTube's rules. I'll tell you why, and you can send a different one.</li>" +
        "<li><strong>If your plaque can't be put right within a reasonable time,</strong> you may be entitled to a price reduction or a refund, depending on the cause. If it's something I'd put right for free, I'll offer you one, in line with your legal rights. The amount will depend on what's gone wrong and, where the law allows, how long you've used the plaque.</li>" +
      "</ul>" +
      '<h2>Already ordered?</h2><p>Add your order reference to the message, attach your video, then press send.</p>' +
      '<a class="whatsapp-design-button" href="https://wa.me/447448875673?text=' + encodeURIComponent(message) +
        '" target="_blank" rel="noopener noreferrer" aria-label="Send your video on WhatsApp (opens WhatsApp in a new tab)"><span>Send Your Video on WhatsApp</span></a>' +
    "</div>";
  }

  /* ---------- Share product (product page only) ---------- */

  var SHARE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 15V3.5"/><path d="M7.5 8 12 3.5 16.5 8"/><path d="M8 11H6a1 1 0 0 0-1 1v7.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V12a1 1 0 0 0-1-1h-2"/></svg>';

  function shareHtml() {
    return '<div class="share-product" data-share>' +
      '<button type="button" class="button button-outline button-small share-button" data-share-button>' +
        SHARE_ICON + "<span>Share product</span>" +
      "</button>" +
      '<span class="share-status" role="status" aria-live="polite" data-share-status></span>' +
    "</div>";
  }

  // Phones (and browsers that support it) open the device's own share menu, so customers can
  // pick WhatsApp, Messages, Facebook or any other app. The link shows the product photo,
  // name and description as a preview, from the sharing tags already on each product page.
  // Anywhere else the button copies the product's link instead.
  function initShare(wrap, p) {
    if (!wrap) return;
    var button = wrap.querySelector("[data-share-button]");
    var status = wrap.querySelector("[data-share-status]");
    // The product's own address (without any tracking codes added to this visit)
    var url = location.origin + productUrl(p);
    var data = { title: p.name + " | Rogers Made", text: p.name + " — handmade by Rogers Made", url: url };
    var canShare = typeof navigator.share === "function" &&
      (typeof navigator.canShare !== "function" || navigator.canShare(data));
    var busy = false;
    var timer;

    function say(html) {
      clearTimeout(timer);
      status.innerHTML = html;
      if (html) timer = setTimeout(function () { status.innerHTML = ""; }, 4000);
    }

    function copied() {
      say('<span class="tick" aria-hidden="true">✓</span>Link copied');
    }

    function copyOldWay() {
      var box = document.createElement("textarea");
      box.value = url;
      box.setAttribute("readonly", "");
      box.style.position = "fixed";
      box.style.top = "0";
      box.style.opacity = "0";
      document.body.appendChild(box);
      box.select();
      box.setSelectionRange(0, url.length);
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(box);
      return ok;
    }

    function cannotCopy() {
      // Last resort: show the link ready selected, so it can be copied by hand
      clearTimeout(timer);
      status.innerHTML = '<label class="share-manual">Copy this link: <input type="text" readonly value="' + esc(url) + '"></label>';
      var input = status.querySelector("input");
      input.focus();
      input.select();
    }

    function copyLink() {
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(url).then(copied, function () {
          if (copyOldWay()) copied(); else cannotCopy();
        });
      } else if (copyOldWay()) {
        copied();
      } else {
        cannotCopy();
      }
    }

    button.setAttribute("aria-label", canShare ? "Share " + p.name : "Share " + p.name + ": copy link");
    if (!canShare) button.title = "Copy the link to this piece";

    button.addEventListener("click", function () {
      if (!canShare) { copyLink(); return; }
      if (busy) return;
      busy = true;
      say("");
      navigator.share(data).then(function () {
        busy = false;
      }, function (err) {
        busy = false;
        // Closing the share menu is not an error; anything else falls back to copying the link
        if (err && err.name === "AbortError") return;
        copyLink();
      });
    });
  }

  // Keeps a quantity box between 1 and its max, and the -/+ buttons in step
  function wireQty(wrap, onChange) {
    var input = wrap.querySelector("input");
    var minus = wrap.querySelector('[data-step="-1"]');
    var plus = wrap.querySelector('[data-step="1"]');
    function set(v, fire) {
      var max = Math.max(1, Number(input.max) || 1);
      v = Math.min(max, Math.max(1, Math.floor(Number(v)) || 1));
      input.value = v;
      minus.disabled = v <= 1;
      plus.disabled = v >= max;
      if (fire && onChange) onChange(v);
    }
    minus.addEventListener("click", function () { set(Number(input.value) - 1, true); });
    plus.addEventListener("click", function () { set(Number(input.value) + 1, true); });
    input.addEventListener("change", function () { set(input.value, true); });
    return set;
  }

  /* ---------- Price and Add to basket bar (phones and tablets) ----------
     Fixed to the bottom of the screen while the page's own Add to basket button is out of
     sight. It presses that same button, so personalisation, quantity and stock are always
     checked in one place. QR plaques have information to read before buying, so there the
     bar goes to that information instead. */

  function buyBarHtml(p) {
    return '<div class="buy-bar" data-buy-bar role="region" aria-label="Buy ' + esc(p.name) + '" hidden>' +
      '<div class="buy-bar-info">' + priceHtml(p, "buy-bar-price") + '<p class="buy-bar-added" aria-hidden="true">Added to your basket.</p></div>' +
      (p.qrType
        ? '<button type="button" class="button buy-bar-button" data-buy-bar-read>View details</button>'
        : '<button type="button" class="button buy-bar-button" data-buy-bar-add>Add to basket</button>') +
      '<a class="button buy-bar-button buy-bar-basket" href="/basket">View basket</a>' +
    "</div>";
  }

  // Returns a function that switches the bar between "Add to basket" and "View basket"
  function initBuyBar(bar, form) {
    var button = form.querySelector(".buy-button");
    var add = bar.querySelector("[data-buy-bar-add]");
    var read = bar.querySelector("[data-buy-bar-read]");
    if (add) add.addEventListener("click", function () { button.click(); });
    if (read) read.addEventListener("click", function () { form.scrollIntoView(); });
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        bar.hidden = entries[entries.length - 1].isIntersecting;
      }).observe(button);
      document.body.classList.add("has-buy-bar");
    }
    form.addEventListener("input", function () { setState(""); });
    form.addEventListener("click", function (e) {
      if (e.target.closest(".qty")) setState("");
    });

    // state: "" (can add), "added" (just added) or "full" (all stock is already in the basket)
    function setState(state) {
      if (button.disabled && state === "") state = "full";
      bar.classList.toggle("is-added", state === "added");
      bar.classList.toggle("show-basket", state !== "");
    }
    return setState;
  }

  function initBuyForm(form, p, setBar) {
    var status = form.querySelector("[data-buy-status]");
    var note = form.querySelector('[name="personalisation"]');
    var qtyInput = form.querySelector('[name="quantity"]');
    var button = form.querySelector(".buy-button");
    var setQty = wireQty(form.querySelector(".qty"));

    function refresh() {
      var room = stockOf(p) - qtyInBasket(readBasket(), p.id);
      qtyInput.max = Math.max(1, room);
      setQty(qtyInput.value);
      var full = room < 1;
      button.disabled = full;
      qtyInput.disabled = full;
      return room;
    }

    if (refresh() < 1) {
      status.innerHTML = '<p>All available stock of this piece is already in your basket. <a href="/basket">View basket</a></p>';
      setBar("full");
    }

    if (note) {
      note.addEventListener("input", function () {
        if (note.value.trim()) note.closest(".field").classList.remove("invalid");
      });
    }

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (note && !note.value.trim()) {
        note.closest(".field").classList.add("invalid");
        note.setAttribute("aria-invalid", "true");
        note.focus();
        return;
      }
      if (note) note.setAttribute("aria-invalid", "false");
      var added = addToBasket(p, Number(qtyInput.value) || 1, note ? note.value : "");
      if (!added) {
        status.innerHTML = "<p>Sorry, there's no more stock of this piece available.</p>";
        refresh();
        return;
      }
      status.innerHTML = '<p class="buy-added"><span class="tick" aria-hidden="true">✓</span>' +
        (added === 1 ? "Added to your basket." : added + " added to your basket.") +
        ' <a href="/basket">View basket &amp; checkout</a></p>';
      if (note) note.value = "";
      qtyInput.value = 1;
      refresh();
      setBar("added");
    });
  }

  /* ---------- Basket page ---------- */

  function lineHtml(l, lines, editable) {
    var p = productById(l.id);
    var max = stockOf(p) - qtyInBasket(lines, p.id, l.key);
    var image = (p.images && p.images[0]) || "";
    return '<article class="basket-item">' +
      '<a class="basket-thumb" href="' + productUrl(p) + '" tabindex="-1" aria-hidden="true">' +
        (image ? picture(image, "", [200, 400], "120px") : "") + "</a>" +
      '<div class="basket-main">' +
        '<h3><a href="' + productUrl(p) + '">' + esc(p.name) + "</a></h3>" +
        '<div class="basket-unit">' + money(p.price) + (editable ? " each" : " each × " + l.qty) + "</div>" +
        (l.note
          ? '<div class="basket-note"><small>Personalisation</small><p>' + esc(l.note) + "</p></div>"
          : "") +
        (editable ? '<button type="button" class="basket-remove" data-remove="' + esc(l.key) + '" aria-label="Remove ' + esc(p.name) + ' from basket">Remove</button>' : "") +
      "</div>" +
      (editable ? '<div class="basket-qty">' + qtyHtml("qty-" + l.key, l.qty, Math.max(1, max), p.name, l.key) + "</div>" : "") +
      '<div class="basket-line">' + money(Number(p.price) * l.qty) + "</div>" +
    "</article>";
  }

  function summaryRowsHtml(t) {
    return '<dl class="summary-rows">' +
      "<div><dt>Subtotal <span>(" + t.items + (t.items === 1 ? " item" : " items") + ")</span></dt><dd>" + money(t.subtotal) + "</dd></div>" +
      "<div><dt>Delivery</dt><dd>" + (t.delivery === 0 ? "Free" : money(t.delivery)) + "</dd></div>" +
      '<div class="summary-total"><dt>Total</dt><dd>' + money(t.total) + "</dd></div>" +
    "</dl>" +
    (t.notes.length ? t.notes.map(function (n) { return '<p class="summary-note">' + esc(n) + "</p>"; }).join("") : "");
  }

  function emptyBasketHtml() {
    return '<div class="empty-state"><h3>Your basket is empty</h3>' +
      "<p>Have a look through the shop and add something made by hand.</p>" +
      '<a class="button" href="/shop">Browse the shop</a></div>';
  }

  function initBasketPage() {
    var root = document.querySelector("[data-basket]");
    if (!root) return;

    function render(focusSel) {
      var lines = readBasket();
      saveBasket(lines);
      if (!lines.length) { root.innerHTML = emptyBasketHtml(); return; }
      var t = basketTotals(lines);
      root.innerHTML =
        '<div class="basket-layout">' +
          '<div class="basket-items">' +
            '<div class="basket-head" aria-hidden="true"><span>Product</span><span>Quantity</span><span>Total</span></div>' +
            lines.map(function (l) { return lineHtml(l, lines, true); }).join("") +
            '<a class="text-link basket-continue" href="/shop">Continue shopping</a>' +
          "</div>" +
          '<aside class="basket-summary" aria-label="Order summary">' +
            "<h2>Order summary</h2>" +
            summaryRowsHtml(t) +
            '<a class="button summary-button" href="/checkout">Continue to checkout</a>' +
            '<p class="summary-small">One delivery charge per order: the highest delivery charge of the items in your basket.</p>' +
          "</aside>" +
        "</div>";

      root.querySelectorAll(".basket-qty").forEach(function (wrap) {
        var key = wrap.querySelector("input").getAttribute("data-qty-key");
        wireQty(wrap, function (v) {
          var all = readBasket();
          all.forEach(function (l) { if (l.key === key) l.qty = v; });
          saveBasket(all);
          var step = document.activeElement && document.activeElement.getAttribute("data-step");
          render(step
            ? 'button[data-qty-key="' + key + '"][data-step="' + step + '"]'
            : 'input[data-qty-key="' + key + '"]');
        });
      });

      if (focusSel) {
        var el = root.querySelector(focusSel);
        if (el && el.disabled) el = el.parentNode.querySelector("input");
        if (el) el.focus();
      }
    }

    root.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-remove]");
      if (!btn) return;
      var key = btn.getAttribute("data-remove");
      saveBasket(readBasket().filter(function (l) { return l.key !== key; }));
      render();
      var next = root.querySelector(".basket-remove") || root.querySelector(".button");
      if (next) next.focus();
    });

    window.addEventListener("storage", function (e) { if (e.key === BASKET_KEY) render(); });
    render();
  }

  /* ---------- Back from Stripe ----------
     Asks the server, which asks Stripe, whether this order is paid. Until the answer is
     yes, the page doesn't say so and the basket is kept. At most three checks. */

  function showPaymentResult(ref, token, success, forgetCheckout) {
    var waiting = document.querySelector("[data-order-waiting]");
    // The private code is taken out of the address but kept with this page's history
    // entry, so refreshing the page can check again
    var saved = (window.history && history.state) || {};
    token = token || saved.paymentToken || "";
    var done = saved.paymentDone === true;
    function remember() {
      if (window.history && history.replaceState) history.replaceState({ paymentToken: token, paymentDone: done }, "", location.pathname + "?paid=" + encodeURIComponent(ref));
    }
    remember();

    waiting.hidden = false;
    waiting.focus({ preventScroll: true });

    function received() {
      forgetCheckout();
      // Only the first time: refreshing later must not empty a new basket
      if (!done) saveBasket([]);
      done = true;
      remember();
      waiting.hidden = true;
      success.querySelector("[data-order-ref]").textContent = ref.slice(0, 40);
      success.hidden = false;
      success.focus({ preventScroll: true });
    }

    function notReceived(eyebrow, heading, text) {
      waiting.querySelector("[data-waiting-eyebrow]").textContent = eyebrow;
      waiting.querySelector("[data-waiting-heading]").textContent = heading;
      waiting.querySelector("[data-waiting-text]").textContent = text;
      waiting.querySelector("[data-waiting-basket]").hidden = false;
    }

    function check(retries) {
      fetch("/api/checkout/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: ref, token: token }),
        keepalive: true
      }).then(function (res) {
        if (res.status === 400 || res.status === 404) return "unknown";
        return res.json().then(function (data) { return data.status; });
      }).catch(function () { return "pending"; /* couldn't ask: same as no answer yet */ }).then(function (status) {
        // "refunded" was paid first
        if (status === "paid" || status === "refunded") return received();
        if (status === "failed" || status === "expired") {
          return notReceived("Payment not completed", "Your payment didn't go through.", "No order has been placed. Your basket is saved, so you can try again whenever you're ready.");
        }
        if (status === "unknown") return unknown();
        if (retries > 0) { setTimeout(function () { check(retries - 1); }, 3000); return; }
        notReceived("Payment not confirmed yet", "We're waiting for your payment to be confirmed.", "Stripe hasn't confirmed payment for order " + ref.slice(0, 40) + " yet. If you've paid, please don't pay again: you'll get a confirmation email as soon as it goes through. You can refresh this page to check again.");
      });
    }

    function unknown() {
      notReceived("Payment not confirmed", "We couldn't check this payment.", "If you've paid, please look for your order confirmation email before trying again.");
    }

    if (token) check(2);
    else unknown();
  }

  /* ---------- Checkout page ----------
     The form sends the basket and delivery details to /api/checkout,
     which creates a Stripe-hosted Checkout page (test mode) and
     redirects there. Stripe sends the customer back with ?paid=REF
     on success or ?cancelled=1 if they go back. The order is only
     confirmed (and stock reduced) by the Stripe webhook. */

  function initCheckout() {
    var form = document.querySelector("form[data-checkout-form]");
    if (!form) return;

    var layout = document.querySelector("[data-checkout-layout]");
    var summary = document.querySelector("[data-checkout-summary]");
    var empty = document.querySelector("[data-checkout-empty]");
    var videoBlock = form.querySelector("[data-video-permissions]");
    var paymentStep = form.querySelector("[data-payment-step]");
    var success = document.querySelector("[data-order-success]");
    var status = form.querySelector("[data-form-status]");
    var submit = form.querySelector('[type="submit"]');
    var params = new URLSearchParams(location.search);

    // The customer's latest checkout (reference + private code), kept in this browser so
    // a retry can replace it instead of reserving the same items a second time
    var LAST_KEY = "rogersmade-last-checkout";
    function lastCheckout() {
      try {
        var v = JSON.parse(localStorage.getItem(LAST_KEY));
        if (v && v.ref && v.token && Date.now() - v.at < 3 * 60 * 60 * 1000) return { ref: v.ref, token: v.token };
      } catch (e) { /* storage unavailable */ }
      forgetCheckout();
      return null;
    }
    function rememberCheckout(ref, token) {
      try { localStorage.setItem(LAST_KEY, JSON.stringify({ ref: ref, token: token, at: Date.now() })); } catch (e) { /* storage unavailable */ }
    }
    function forgetCheckout() { try { localStorage.removeItem(LAST_KEY); } catch (e) { /* storage unavailable */ } }

    // Back from Stripe: say "Payment received" only once the server has confirmed it with Stripe
    if (params.get("paid")) {
      layout.hidden = true;
      showPaymentResult(params.get("paid"), params.get("t"), success, forgetCheckout);
      return;
    }
    // Show the test-card notice only while the server says payments are in Stripe test mode
    fetch("/api/payment-mode", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (m) {
      if (m && m.mode === "test") form.querySelectorAll("[data-test-payment]").forEach(function (el) { el.hidden = false; });
    }).catch(function () {});
    var cancelled = form.querySelector("[data-checkout-cancelled]");
    if (params.get("cancelled") && cancelled) cancelled.hidden = false;
    // Back from Stripe without paying: close that payment page and release the
    // reserved items straight away, so the customer can try again
    var released = Promise.resolve();
    if (params.get("cancelled") && params.get("ref") && params.get("t")) {
      released = fetch("/api/checkout/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: params.get("ref"), token: params.get("t") }),
        keepalive: true
      }).then(function () { forgetCheckout(); }).catch(function () { /* the reservation still ends when Stripe expires the session */ });
      if (window.history && history.replaceState) history.replaceState(null, "", location.pathname + "?cancelled=1");
    }

    function render() {
      var lines = readBasket();
      if (!lines.length) {
        layout.hidden = true;
        empty.hidden = false;
        empty.innerHTML = emptyBasketHtml();
        return null;
      }
      var t = basketTotals(lines);
      summary.innerHTML =
        '<div class="summary-headline"><h2>Order summary</h2><a class="text-link" href="/basket">Edit basket</a></div>' +
        '<div class="checkout-items">' + lines.map(function (l) { return lineHtml(l, lines, false); }).join("") + "</div>" +
        summaryRowsHtml(t).replace("<dt>Total</dt>", "<dt>Total payable</dt>");
      submit.textContent = "Continue to secure payment — " + money(t.total);
      // Personalised video plaques only: the confirmations (the server checks them too)
      var needsVideo = lines.some(function (l) { return productById(l.id).qrType === "personalised"; });
      videoBlock.hidden = !needsVideo;
      videoBlock.querySelectorAll("[data-must-tick]").forEach(function (box) { box.required = needsVideo; });
      paymentStep.textContent = needsVideo ? "04" : "03";
      return { lines: lines, totals: t };
    }

    function validateField(field) {
      var wrap = field.closest(".field");
      if (!wrap) return true;
      var ok = field.checkValidity() && (!field.required || field.value.trim() !== "");
      wrap.classList.toggle("invalid", !ok);
      field.setAttribute("aria-invalid", ok ? "false" : "true");
      return ok;
    }

    form.querySelectorAll("input, textarea").forEach(function (field) {
      field.addEventListener("blur", function () { if (field.value) validateField(field); });
      field.addEventListener("input", function () { if (field.closest(".field.invalid")) validateField(field); });
    });

    render();
    window.addEventListener("storage", function (e) { if (e.key === BASKET_KEY) render(); });
    // Coming back from Stripe with the browser's Back button: re-enable the button
    window.addEventListener("pageshow", function (e) { if (e.persisted) { submit.disabled = false; render(); } });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      status.className = "form-status";
      status.textContent = "";

      var firstInvalid = null;
      form.querySelectorAll("[required]").forEach(function (f) {
        if (!validateField(f) && !firstInvalid) firstInvalid = f;
      });
      if (firstInvalid) { firstInvalid.focus(); return; }

      var order = render();
      if (!order) return;

      submit.disabled = true;
      var label = submit.textContent;
      submit.textContent = "Taking you to secure payment…";

      function val(name) { var el = form.querySelector('[name="' + name + '"]'); return el ? el.value.trim() : ""; }
      var payload = {
        items: order.lines.map(function (l) { return { id: l.id, qty: l.qty, note: l.note }; }),
        customer: {
          name: val("name"), email: val("email"), phone: val("phone"),
          line1: val("address-line-1"), line2: val("address-line-2"), town: val("town"),
          county: val("county"), postcode: val("postcode"), notes: val("notes")
        },
        botField: val("bot-field")
      };
      if (!videoBlock.hidden) {
        payload.videoPermissions = { version: videoBlock.getAttribute("data-video-permissions") };
        videoBlock.querySelectorAll('input[type="checkbox"]').forEach(function (box) { payload.videoPermissions[box.name.replace("video-", "")] = box.checked; });
      }

      released.then(function () {
        var previous = lastCheckout();
        if (previous) payload.previous = previous;
        return fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (data.previousPaid) forgetCheckout();
            // Too many attempts in a short time (Netlify's rate limit sends no message of its own)
            if (res.status === 429 && !data.error) {
              throw new Error("You've tried to check out several times in a short space of time. Please wait a minute, then try again. Your basket is saved.");
            }
            if (!res.ok || !data.url) throw new Error(data.error || "");
            if (data.ref && data.token) rememberCheckout(data.ref, data.token);
            location.href = data.url;
          });
        })
        .catch(function (err) {
          status.className = "form-status error";
          status.textContent = (err && err.message) ||
            ("Sorry, payment couldn't be started just now. Your basket is saved, so please try again in a moment" +
            (SETTINGS.email ? ", or email " + SETTINGS.email + " directly." : "."));
          submit.disabled = false;
          submit.textContent = label;
        });
      });
    });
  }

  /* ---------- Enquiry form ---------- */

  function initEnquiryForm() {
    var form = document.querySelector("form[data-enquiry-form]");
    if (!form) return;

    var typeField = form.querySelector('[name="enquiry-type"]');
    var productField = form.querySelector('[name="product"]');
    var messageField = form.querySelector('[name="message"]');
    var success = document.querySelector("[data-form-success]");
    var status = form.querySelector("[data-form-status]");
    var submit = form.querySelector('[type="submit"]');

    function setType(value) {
      if (!typeField || !value) return;
      for (var i = 0; i < typeField.options.length; i++) {
        if (typeField.options[i].value === value) { typeField.value = value; return; }
      }
    }

    function prefillProduct(id) {
      var p = productById(id);
      if (!p) return;
      if (productField) productField.value = p.name;
      setType(p.category === "signs" ? "Personalised sign" : p.category === "bespoke" ? "Custom commission" : "Order a product");
      if (messageField && !messageField.value) {
        messageField.value = p.enquiryMessage || ("Hi, I'm interested in the " + p.name + ". ");
      }
    }

    function goToForm() {
      var contact = document.getElementById("contact");
      if (contact) contact.scrollIntoView({ behavior: "smooth", block: "start" });
      setTimeout(function () {
        var first = form.querySelector('[name="name"]');
        if (first && !first.value) first.focus({ preventScroll: true });
      }, 600);
    }

    // Prefill from the address bar, e.g. /?enquire=oak-house-number-plaque#contact
    var params = new URLSearchParams(location.search);
    if (params.get("enquire")) prefillProduct(params.get("enquire"));
    if (params.get("type") === "commission") setType("Custom commission");
    if (params.get("type") === "sign") setType("Personalised sign");

    // On the home page, enquiry buttons fill the form without reloading
    document.addEventListener("click", function (e) {
      var link = e.target.closest("[data-enquire], [data-enquiry-type]");
      if (!link) return;
      e.preventDefault();
      if (link.hasAttribute("data-enquire")) prefillProduct(link.getAttribute("data-enquire"));
      if (link.hasAttribute("data-enquiry-type")) setType(link.getAttribute("data-enquiry-type"));
      if (success && success.classList.contains("show")) resetForm();
      goToForm();
    });

    function validateField(field) {
      var wrap = field.closest(".field");
      if (!wrap) return true;
      var ok = field.checkValidity() && (!field.required || field.value.trim() !== "");
      wrap.classList.toggle("invalid", !ok);
      field.setAttribute("aria-invalid", ok ? "false" : "true");
      return ok;
    }

    form.querySelectorAll("input, select, textarea").forEach(function (field) {
      field.addEventListener("blur", function () { if (field.value) validateField(field); });
      field.addEventListener("input", function () {
        if (field.closest(".field.invalid")) validateField(field);
      });
    });

    function resetForm() {
      form.reset();
      form.hidden = false;
      if (success) success.classList.remove("show");
    }

    var again = document.querySelector("[data-form-again]");
    if (again) again.addEventListener("click", function () { resetForm(); goToForm(); });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      status.className = "form-status";
      status.textContent = "";

      var fields = form.querySelectorAll("[required]");
      var firstInvalid = null;
      fields.forEach(function (f) {
        if (!validateField(f) && !firstInvalid) firstInvalid = f;
      });
      if (firstInvalid) { firstInvalid.focus(); return; }

      submit.disabled = true;
      var label = submit.textContent;
      submit.textContent = "Sending…";

      fetch("/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(new FormData(form)).toString()
      })
        .then(function (res) {
          if (!res.ok) throw new Error("Request failed with status " + res.status);
          form.hidden = true;
          if (success) {
            success.classList.add("show");
            success.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        })
        .catch(function () {
          status.className = "form-status error";
          status.textContent = "Sorry, your message couldn't be sent just now. Please try again in a moment" +
            (SETTINGS.email ? ", or email " + SETTINGS.email + " directly." : ".");
        })
        .then(function () {
          submit.disabled = false;
          submit.textContent = label;
        });
    });
  }

  /* ---------- Start ---------- */

  function start() {
    initNav();
    initContactDetails();
    initFeatured();
    initCategories();
    initShop();
    initProduct();
    initBasketPage();
    initCheckout();
    updateBasketCount();
    initEnquiryForm();
    initPastProjects();
    observeReveals();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
