/* FOTOhub for BigCommerce — mini admin SPA (vanilla JS, EN-first + PL). */
(function () {
  "use strict";

  var state = {
    lang: localStorage.getItem("fh_lang") || "en",
    strings: {},
    status: null,
    selected: new Set(JSON.parse(localStorage.getItem("fh_selected") || "[]")),
    page: 1,
    pagination: null,
    activeJobId: localStorage.getItem("fh_active_job") || null,
    pollTimer: null,
    estimateOk: false,
  };

  /* ---------------- helpers ---------------- */

  function $(id) { return document.getElementById(id); }

  function api(method, path, body) {
    return fetch(path, {
      method: method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || res.statusText);
          err.data = data;
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function t(key) { return state.strings[key] || key; }

  function fmt(key, values) {
    return t(key).replace(/\{(\w+)\}/g, function (m, k) {
      return values[k] !== undefined ? values[k] : m;
    });
  }

  function applyI18n() {
    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("[data-i18n-ph]").forEach(function (el) {
      el.placeholder = t(el.getAttribute("data-i18n-ph"));
    });
  }

  function loadLang(lang) {
    return api("GET", "/api/i18n/" + lang).then(function (res) {
      state.lang = lang;
      state.strings = res.strings;
      localStorage.setItem("fh_lang", lang);
      applyI18n();
      renderTones();
    });
  }

  function setStatus(el, msg, cls) {
    el.textContent = msg;
    el.className = "status" + (cls ? " " + cls : "");
  }

  /* ---------------- tabs ---------------- */

  $("tabs").addEventListener("click", function (e) {
    var btn = e.target.closest(".tab");
    if (!btn) return;
    showView(btn.getAttribute("data-view"));
  });

  function showView(name) {
    document.querySelectorAll(".tab").forEach(function (tab) {
      tab.classList.toggle("active", tab.getAttribute("data-view") === name);
    });
    document.querySelectorAll(".view").forEach(function (view) {
      view.classList.toggle("hidden", view.id !== "view-" + name);
    });
    if (name === "products") loadProducts();
    if (name === "presets") loadPresets();
    if (name === "jobs") loadJobs();
    if (name === "drafts") loadDrafts();
  }

  /* ---------------- credits meter (9) ---------------- */

  function refreshCredits() {
    api("GET", "/api/credits").then(function (res) {
      $("credits-value").textContent = Math.floor(res.available_credits);
      $("credits-meter").classList.toggle("low", !!res.low_balance);
      $("low-balance-banner").classList.toggle("hidden", !res.low_balance);
    }).catch(function () {
      $("credits-value").textContent = "—";
    });
  }

  /* ---------------- connection wizard (1, 11) ---------------- */

  $("btn-connect").addEventListener("click", function () {
    var status = $("connect-status");
    setStatus(status, t("connect_validating"));
    api("POST", "/api/connect", {
      fotohub_api_key: $("in-api-key").value || undefined,
      bc_store_hash: $("in-store-hash").value || undefined,
      bc_access_token: $("in-access-token").value || undefined,
      store_name: $("in-store-name").value || undefined,
    }).then(function () {
      setStatus(status, t("connect_success"), "ok");
      refreshStatus();
      refreshCredits();
    }).catch(function (err) {
      setStatus(status, err.status === 401 ? t("connect_error_key") : err.message, "err");
    });
  });

  $("btn-health").addEventListener("click", function () {
    var status = $("connect-status");
    var out = $("health-output");
    setStatus(status, t("common_loading"));
    api("GET", "/api/health").then(function (res) {
      var ok = res.bridge && res.bridge.ok && res.bigcommerce && res.bigcommerce.ok;
      setStatus(status, ok ? t("connect_health_ok") : t("connect_health_fail"), ok ? "ok" : "err");
      out.textContent = JSON.stringify(res, null, 2);
      out.classList.remove("hidden");
    }).catch(function (err) {
      setStatus(status, t("connect_health_fail") + ": " + err.message, "err");
    });
  });

  $("btn-disconnect").addEventListener("click", function () {
    api("POST", "/api/disconnect").then(function () {
      refreshStatus();
    });
  });

  function refreshStatus() {
    return api("GET", "/api/status").then(function (res) {
      state.status = res;
      $("btn-disconnect").classList.toggle("hidden", !res.connected);
      if (res.ui_language && res.ui_language !== state.lang && !localStorage.getItem("fh_lang")) {
        loadLang(res.ui_language);
      }
      renderModels(res.models || []);
      renderTones(res.tones || []);
    });
  }

  /* ---------------- product picker (2) ---------------- */

  function loadCategories() {
    api("GET", "/api/categories").then(function (res) {
      var select = $("f-category");
      (res.categories || []).forEach(function (cat) {
        var opt = document.createElement("option");
        opt.value = cat.id;
        opt.textContent = cat.name;
        select.appendChild(opt);
      });
    }).catch(function () { /* not connected yet */ });
  }

  function loadProducts() {
    var params = new URLSearchParams();
    if ($("f-keyword").value) params.set("keyword", $("f-keyword").value);
    if ($("f-category").value) params.set("categories", $("f-category").value);
    if ($("f-availability").value) params.set("availability", $("f-availability").value);
    if ($("f-missing-desc").checked) params.set("missing_description", "1");
    if ($("f-max-images").value) params.set("max_images", $("f-max-images").value);
    params.set("page", state.page);

    var list = $("product-list");
    list.innerHTML = "<p class='note'>" + t("common_loading") + "</p>";

    api("GET", "/api/products?" + params.toString()).then(function (res) {
      state.pagination = res.pagination;
      list.innerHTML = "";
      if (!res.products.length) {
        list.innerHTML = "<p class='note'>" + t("products_none") + "</p>";
      }
      res.products.forEach(function (p) {
        var card = document.createElement("div");
        card.className = "product-card" + (state.selected.has(p.id) ? " selected" : "");
        var img = p.thumbnail
          ? "<img src='" + escapeHtml(p.thumbnail) + "' alt='' loading='lazy' />"
          : "<div class='no-img'>—</div>";
        var badges = "<span class='badge'>" + p.image_count + " " + t("products_images") + "</span>";
        if (p.description_length < 20) {
          badges += " <span class='badge warn'>" + t("products_no_desc") + "</span>";
        }
        card.innerHTML = img + "<h4>" + escapeHtml(p.name) + "</h4>" +
          "<div class='meta'><span>" + escapeHtml(p.sku || "") + "</span>" + badges + "</div>";
        card.addEventListener("click", function () {
          if (state.selected.has(p.id)) state.selected.delete(p.id);
          else state.selected.add(p.id);
          card.classList.toggle("selected");
          persistSelection();
        });
        list.appendChild(card);
      });
      $("page-info").textContent = res.pagination.current_page + " / " + res.pagination.total_pages;
      updateSelectedCount();
    }).catch(function (err) {
      list.innerHTML = "<p class='note'>" + escapeHtml(err.message) + "</p>";
    });
  }

  function persistSelection() {
    localStorage.setItem("fh_selected", JSON.stringify(Array.from(state.selected)));
    updateSelectedCount();
  }

  function updateSelectedCount() {
    $("selected-count").textContent = state.selected.size;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  $("btn-search").addEventListener("click", function () { state.page = 1; loadProducts(); });
  $("f-keyword").addEventListener("keydown", function (e) { if (e.key === "Enter") { state.page = 1; loadProducts(); } });
  $("btn-prev").addEventListener("click", function () {
    if (state.page > 1) { state.page--; loadProducts(); }
  });
  $("btn-next").addEventListener("click", function () {
    if (state.pagination && state.page < state.pagination.total_pages) { state.page++; loadProducts(); }
  });

  /* ---------------- preset gallery (3) ---------------- */

  function loadPresets() {
    var container = $("preset-groups");
    container.innerHTML = "<p class='note'>" + t("common_loading") + "</p>";
    api("GET", "/api/presets").then(function (res) {
      container.innerHTML = "";
      var groups = {};
      res.presets.forEach(function (preset) {
        (groups[preset.category] = groups[preset.category] || []).push(preset);
      });
      var order = ["bundle"].concat(Object.keys(groups).filter(function (c) { return c !== "bundle"; }).sort());
      order.forEach(function (category) {
        if (!groups[category]) return;
        var section = document.createElement("div");
        section.className = "preset-group";
        var title = category === "bundle" ? t("presets_bundle_featured") : category;
        section.innerHTML = "<h3>" + escapeHtml(title) + "</h3>";
        var grid = document.createElement("div");
        grid.className = "preset-grid";
        groups[category].forEach(function (preset) {
          var isDefault = res.default_preset_slug === preset.slug;
          var card = document.createElement("div");
          card.className = "preset-card" + (isDefault ? " default" : "");
          var name = state.lang === "pl" && preset.name_pl ? preset.name_pl : preset.name;
          card.innerHTML =
            (preset.thumbnail_url ? "<img src='" + escapeHtml(preset.thumbnail_url) + "' alt='' loading='lazy' />" : "") +
            "<h4>" + escapeHtml(name) + (preset.is_system ? " <span class='badge'>" + t("presets_system") + "</span>" : "") + "</h4>" +
            "<p>" + escapeHtml(preset.description || "") + "</p>";
          var btn = document.createElement("button");
          btn.className = "btn";
          btn.textContent = isDefault ? t("presets_default") : t("presets_set_default");
          btn.disabled = isDefault;
          btn.addEventListener("click", function () {
            api("POST", "/api/presets/default", { slug: preset.slug }).then(loadPresets);
          });
          card.appendChild(btn);
          grid.appendChild(card);
        });
        section.appendChild(grid);
        container.appendChild(section);
      });
    }).catch(function (err) {
      container.innerHTML = "<p class='note'>" + escapeHtml(err.message) + "</p>";
    });
  }

  /* ---------------- generate (4, 5, 8) ---------------- */

  function renderModels(models) {
    var select = $("g-model");
    select.innerHTML = "";
    models.forEach(function (m) {
      var opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.label + " (" + m.creditsPerImage + " cr)";
      if (m.isDefault) opt.selected = true;
      select.appendChild(opt);
    });
  }

  function renderTones(tones) {
    var list = tones || (state.status && state.status.tones) || [];
    var select = $("g-tone");
    var current = select.value;
    select.innerHTML = "";
    list.forEach(function (tone) {
      var opt = document.createElement("option");
      opt.value = tone;
      opt.textContent = t("tone_" + tone);
      select.appendChild(opt);
    });
    if (current) select.value = current;
  }

  var IMAGE_KINDS = ["image_generate", "image_edit", "bg_remove", "bg_replace", "upscale", "recolor"];
  var TEXT_KINDS = ["description", "alt_text", "complete_listing"];

  $("g-kind").addEventListener("change", function () {
    var kind = this.value;
    var isImage = IMAGE_KINDS.indexOf(kind) !== -1 || kind === "complete_listing";
    var isText = TEXT_KINDS.indexOf(kind) !== -1;
    $("g-model-wrap").classList.toggle("hidden", !isImage);
    $("g-num-wrap").classList.toggle("hidden", !isImage);
    $("g-ar-wrap").classList.toggle("hidden", !isImage);
    $("g-tone-wrap").classList.toggle("hidden", !isText);
    $("g-lang-wrap").classList.toggle("hidden", !isText);
    $("g-fields-wrap").classList.toggle("hidden", !isText);
    invalidateEstimate();
  });

  function gatherOptions() {
    var kind = $("g-kind").value;
    var options = {};
    if (IMAGE_KINDS.indexOf(kind) !== -1 || kind === "complete_listing") {
      options.num_images = Number($("g-num").value);
      options.aspect_ratio = $("g-ar").value;
    }
    if (TEXT_KINDS.indexOf(kind) !== -1) {
      options.tone = $("g-tone").value;
      options.language = $("g-lang").value;
    }
    if ($("g-brand-rules").value.trim()) options.brand_rules = $("g-brand-rules").value.trim();
    return options;
  }

  function invalidateEstimate() {
    state.estimateOk = false;
    $("btn-submit").disabled = true;
    setStatus($("estimate-result"), "");
  }

  ["g-model", "g-num", "g-ar", "g-tone", "g-lang", "g-brand-rules"].forEach(function (id) {
    $(id).addEventListener("change", invalidateEstimate);
  });

  $("btn-estimate").addEventListener("click", function () {
    var result = $("estimate-result");
    if (state.selected.size === 0) {
      setStatus(result, t("products_none"), "err");
      return;
    }
    setStatus(result, t("common_loading"));
    var kind = $("g-kind").value;
    api("POST", "/api/estimate", {
      kind: kind,
      model: IMAGE_KINDS.indexOf(kind) !== -1 || kind === "complete_listing" ? $("g-model").value : undefined,
      num_items: state.selected.size,
      options: gatherOptions(),
    }).then(function (res) {
      var msg = fmt("generate_estimate_result", {
        items: state.selected.size,
        images: (gatherOptions().num_images || 1),
        total: res.total_credits,
        available: res.available_credits,
      });
      if (res.sufficient) {
        setStatus(result, msg, "ok");
        state.estimateOk = true;
        $("btn-submit").disabled = false;
      } else {
        setStatus(result, fmt("generate_insufficient", {
          required: res.total_credits,
          available: res.available_credits,
        }), "err");
        state.estimateOk = false;
        $("btn-submit").disabled = true;
      }
    }).catch(function (err) {
      setStatus(result, err.message, "err");
    });
  });

  $("btn-submit").addEventListener("click", function () {
    if (!state.estimateOk) return; // preflight is mandatory
    var result = $("estimate-result");
    var kind = $("g-kind").value;
    api("POST", "/api/jobs", {
      kind: kind,
      product_ids: Array.from(state.selected),
      model: IMAGE_KINDS.indexOf(kind) !== -1 || kind === "complete_listing" ? $("g-model").value : undefined,
      options: gatherOptions(),
    }).then(function (res) {
      setStatus(result, t("generate_submitted") + ": " + res.job_id, "ok");
      state.activeJobId = res.job_id;
      localStorage.setItem("fh_active_job", res.job_id);
      invalidateEstimate();
      showView("jobs");
      openJob(res.job_id);
    }).catch(function (err) {
      if (err.status === 402 && err.data) {
        setStatus(result, fmt("generate_insufficient", {
          required: err.data.required_credits,
          available: err.data.available_credits,
        }), "err");
      } else {
        setStatus(result, err.message, "err");
      }
    });
  });

  /* ---------------- jobs / progress (6) ---------------- */

  function loadJobs() {
    api("GET", "/api/jobs").then(function (res) {
      var list = $("job-list");
      list.innerHTML = "";
      if (!res.jobs.length) {
        list.innerHTML = "<p class='note'>" + t("jobs_none") + "</p>";
        return;
      }
      res.jobs.forEach(function (job) {
        var row = document.createElement("div");
        row.className = "job-row";
        row.innerHTML = "<strong>" + escapeHtml(job.kind) + "</strong>" +
          "<span class='note'>" + escapeHtml(job.jobId) + "</span>" +
          "<span class='note'>" + new Date(job.createdAt).toLocaleString() + "</span>" +
          "<span class='note'>" + job.productIds.length + " items</span>";
        row.addEventListener("click", function () { openJob(job.jobId); });
        list.appendChild(row);
      });
      if (state.activeJobId) openJob(state.activeJobId);
    });
  }

  function openJob(jobId) {
    state.activeJobId = jobId;
    localStorage.setItem("fh_active_job", jobId);
    $("job-detail").classList.remove("hidden");
    $("jd-id").textContent = jobId;
    pollJob();
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(pollJob, 4000);
  }

  function pollJob() {
    var jobId = state.activeJobId;
    if (!jobId) return;
    api("GET", "/api/jobs/" + jobId).then(function (job) {
      $("jd-status").textContent = job.status;
      $("jd-status").className = "pill " + job.status;
      $("jd-progress").textContent = job.done_items + " / " + job.total_items +
        (job.failed_items ? " (" + job.failed_items + " failed)" : "");
      $("jd-credits").textContent = job.spent_credits + " / " + job.estimated_credits + " cr";
      var terminal = ["completed", "completed_with_errors", "failed", "cancelled"].indexOf(job.status) !== -1;
      if (job.status === "awaiting_credits") {
        $("jd-progress").textContent += " — " + t("jobs_awaiting_credits");
      }
      if (terminal && state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
      refreshJobItems(jobId);
    }).catch(function () { /* transient */ });
  }

  function refreshJobItems(jobId) {
    api("GET", "/api/jobs/" + jobId + "/items").then(function (res) {
      var tbody = $("jd-items");
      tbody.innerHTML = "";
      res.items.forEach(function (item) {
        var tr = document.createElement("tr");
        tr.innerHTML = "<td>" + escapeHtml(item.external_id) + "</td>" +
          "<td>" + escapeHtml(item.sku || "") + "</td>" +
          "<td><span class='pill " + item.status + "'>" + item.status + "</span></td>" +
          "<td>" + escapeHtml(item.error_message || "") + "</td>" +
          "<td>" + (item.credits_used != null ? item.credits_used : "") + "</td>";
        tbody.appendChild(tr);
      });
    });
  }

  $("btn-retry").addEventListener("click", function () {
    if (!state.activeJobId) return;
    api("POST", "/api/jobs/" + state.activeJobId + "/retry-failed").then(function () {
      openJob(state.activeJobId);
    });
  });

  $("btn-cancel").addEventListener("click", function () {
    if (!state.activeJobId) return;
    api("POST", "/api/jobs/" + state.activeJobId + "/cancel").then(pollJob);
  });

  $("btn-collect").addEventListener("click", function () {
    if (!state.activeJobId) return;
    api("POST", "/api/jobs/" + state.activeJobId + "/collect-drafts").then(function () {
      showView("drafts");
    });
  });

  /* ---------------- drafts (7) ---------------- */

  function loadDrafts() {
    var list = $("draft-list");
    list.innerHTML = "<p class='note'>" + t("common_loading") + "</p>";
    api("GET", "/api/drafts").then(function (res) {
      list.innerHTML = "";
      if (!res.drafts.length) {
        list.innerHTML = "<p class='note'>" + t("drafts_none") + "</p>";
        return;
      }
      res.drafts.forEach(function (ref) {
        var draft = ref.draft;
        var card = document.createElement("div");
        card.className = "draft-card";

        var beforeHtml = "";
        var afterHtml = "";
        if (draft.images && draft.images.length) {
          beforeHtml += (draft.before && draft.before.image_urls ? draft.before.image_urls : [])
            .slice(0, 2).map(function (u) { return u ? "<img src='" + escapeHtml(u) + "' alt='' />" : ""; }).join("");
          afterHtml += draft.images.map(function (img) { return "<img src='" + escapeHtml(img.url) + "' alt='' />"; }).join("");
        }
        if (draft.text) {
          var beforeText = (draft.before && draft.before.description) || "";
          beforeHtml += "<div class='text-preview'>" + escapeHtml(stripHtml(beforeText)) + "</div>";
          afterHtml += "<div class='text-preview'>" + escapeHtml(textSummary(draft.text)) + "</div>";
        }

        card.innerHTML =
          "<h4>#" + draft.product_id + " <span class='pill'>" + escapeHtml(draft.kind) + "</span> <span class='pill " +
          (draft.status === "approved" ? "completed" : "queued") + "'>" + draft.status + "</span></h4>" +
          "<div class='before-after'>" +
          "<div class='ba-col'><h5>" + t("drafts_before") + "</h5>" + beforeHtml + "</div>" +
          "<div class='ba-col'><h5>" + t("drafts_after") + "</h5>" + afterHtml + "</div>" +
          "</div>";

        var row = document.createElement("div");
        row.className = "row";
        if (draft.status === "pending") {
          var approve = document.createElement("button");
          approve.className = "btn primary";
          approve.textContent = t("drafts_approve");
          approve.addEventListener("click", function () {
            api("POST", "/api/drafts/" + draft.product_id + "/" + encodeURIComponent(draft.item_id) + "/approve")
              .then(loadDrafts);
          });
          var reject = document.createElement("button");
          reject.className = "btn danger";
          reject.textContent = t("drafts_reject");
          reject.addEventListener("click", function () {
            api("POST", "/api/drafts/" + draft.product_id + "/" + encodeURIComponent(draft.item_id) + "/reject")
              .then(loadDrafts);
          });
          row.appendChild(approve);
          row.appendChild(reject);
        } else {
          var done = document.createElement("span");
          done.className = "note";
          done.textContent = t("drafts_approved");
          row.appendChild(done);
        }
        card.appendChild(row);
        list.appendChild(card);
      });
    }).catch(function (err) {
      list.innerHTML = "<p class='note'>" + escapeHtml(err.message) + "</p>";
    });
  }

  function stripHtml(html) {
    var div = document.createElement("div");
    div.innerHTML = html;
    return (div.textContent || "").slice(0, 400);
  }

  function textSummary(text) {
    var parts = [];
    if (text.title) parts.push("Title: " + text.title);
    if (text.meta_title) parts.push("Meta title: " + text.meta_title);
    if (text.meta_description) parts.push("Meta description: " + text.meta_description);
    if (text.short_description) parts.push("Short: " + stripHtmlString(text.short_description));
    if (text.description) parts.push(stripHtmlString(text.description).slice(0, 400));
    if (text.alt_text) parts.push("Alt: " + text.alt_text);
    return parts.join("\n\n");
  }

  function stripHtmlString(html) {
    var div = document.createElement("div");
    div.innerHTML = html;
    return div.textContent || "";
  }

  $("btn-approve-all").addEventListener("click", function () {
    api("GET", "/api/jobs").then(function (res) {
      var ids = [];
      res.jobs.forEach(function (job) { ids = ids.concat(job.productIds); });
      return api("POST", "/api/drafts/approve-all", { product_ids: Array.from(new Set(ids)) });
    }).then(loadDrafts);
  });

  $("btn-drafts-refresh").addEventListener("click", loadDrafts);

  /* ---------------- language switch (12) ---------------- */

  $("lang-select").value = state.lang;
  $("lang-select").addEventListener("change", function () {
    loadLang(this.value).then(function () {
      api("POST", "/api/language", { lang: state.lang }).catch(function () {});
      showView(document.querySelector(".tab.active").getAttribute("data-view"));
    });
  });

  /* ---------------- boot ---------------- */

  loadLang(state.lang).then(function () {
    refreshStatus().then(function () {
      loadCategories();
      refreshCredits();
      // If a job was in flight before reload, restore progress view.
      if (state.activeJobId) showView("jobs");
    }).catch(function () { /* not configured yet */ });
  });

  setInterval(refreshCredits, 60000);
})();
