import { createLunaClient, readPageContext } from "./luna-client.mjs";

const STARTER_CHIPS = [
  "Tìm đèn học dưới 150k",
  "Góc học chật gọn nhẹ",
  "Đèn học có remote",
  "Hỏi chính sách mua trên web"
];

const PROACTIVE_DISMISSED_KEY = "luna-chat-proactive-dismissed";

const SVG_NS = "http://www.w3.org/2000/svg";

function makeSvg(viewBox, drawFn) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  drawFn(svg);
  return svg;
}

function svgPath(d, attrs = {}) {
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", d);
  for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, String(v));
  return p;
}

function svgCircle(cx, cy, r, attrs = {}) {
  const c = document.createElementNS(SVG_NS, "circle");
  c.setAttribute("cx", String(cx));
  c.setAttribute("cy", String(cy));
  c.setAttribute("r", String(r));
  for (const [k, v] of Object.entries(attrs)) c.setAttribute(k, String(v));
  return c;
}

/* Custom Luna desk-lamp + crescent sparkle emblem (Concept 3 Golden on Espresso) */
function createLunaEmblemSvg(strokeColor = "#E8C67C") {
  return makeSvg("0 0 28 28", (svg) => {
    svg.append(
      svgPath("M6.5 9.2L15.8 5.2L21.5 10.6L11.6 13.4Z", {
        stroke: strokeColor,
        "stroke-width": "2",
        "stroke-linejoin": "round",
        fill: strokeColor,
        "fill-opacity": "0.16"
      }),
      svgPath("M10.2 13L7.6 17.5L12.8 22", {
        stroke: strokeColor,
        "stroke-width": "2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      }),
      svgPath("M6.5 22.4H18.8", {
        stroke: strokeColor,
        "stroke-width": "2.1",
        "stroke-linecap": "round"
      }),
      svgPath("M19.2 13.8C21.1 14.5 22.1 16.2 21.7 18.1C21.3 19.6 19.9 20.6 18.3 20.4C19.6 19.5 20.2 17.8 19.8 16.2C19.6 15.3 19.4 14.5 19.2 13.8Z", {
        fill: strokeColor
      })
    );
  });
}

function createResetSvg() {
  return makeSvg("0 0 24 24", (svg) => {
    svg.append(
      svgPath("M3 12a9 9 0 1 0 3-6.7L3 8", {
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      }),
      svgPath("M3 3v5h5", {
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  });
}

function createCloseSvg() {
  return makeSvg("0 0 24 24", (svg) => {
    svg.append(
      svgPath("M6 6l12 12M18 6L6 18", {
        stroke: "currentColor",
        "stroke-width": "1.9",
        "stroke-linecap": "round"
      })
    );
  });
}

function createSendSvg() {
  return makeSvg("0 0 24 24", (svg) => {
    svg.append(
      svgPath("M12 19V5M5 12l7-7 7 7", {
        stroke: "currentColor",
        "stroke-width": "2.1",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  });
}

function createBusyStopSvg() {
  return makeSvg("0 0 24 24", (svg) => {
    svg.append(
      svgCircle(12, 12, 4.5, {
        fill: "currentColor"
      })
    );
  });
}

function createCopySvg() {
  return makeSvg("0 0 24 24", (svg) => {
    svg.append(
      svgPath("M9 9h10v11H9z", {
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linejoin": "round"
      }),
      svgPath("M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1", {
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round"
      })
    );
  });
}

function createThumbSvg(up) {
  return makeSvg("0 0 24 24", (svg) => {
    const d = up
      ? "M7 11v9H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3zm0 0 3.7-6.6a1.5 1.5 0 0 1 2.8.8L12.7 9h6.1a2 2 0 0 1 2 2.4l-1.2 6.8A2 2 0 0 1 17.6 20H7"
      : "M17 13V4h3a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-3zm0 0-3.7 6.6a1.5 1.5 0 0 1-2.8-.8l.8-3.8H5.2a2 2 0 0 1-2-2.4l1.2-6.8A2 2 0 0 1 6.4 4H17";
    svg.append(
      svgPath(d, {
        stroke: "currentColor",
        "stroke-width": "1.7",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  });
}

function createWarnSvg() {
  return makeSvg("0 0 24 24", (svg) => {
    svg.append(
      svgPath("M12 3L2.5 19.5h19L12 3z", {
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linejoin": "round"
      }),
      svgPath("M12 9.5v4.5M12 17h.01", {
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round"
      })
    );
  });
}

function isSafeUrl(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  if (/^#sp\/\d+$/.test(url.trim())) return true;
  try {
    const parsed = new URL(url, globalThis.location?.origin || "https://denhocluna.netlify.app");
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function formatVnd(amount) {
  if (typeof amount !== "number") return "Chưa xác nhận giá";
  return amount.toLocaleString("vi-VN") + "đ";
}

function el(tag, attrs = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "className") node.className = String(v);
    else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function getApprovedPublicContact() {
  const cfg = globalThis.LUNA_CONTACT_CONFIG;
  if (!cfg || cfg.approved !== true || !cfg.version || !cfg.phone) return null;
  if (cfg.revoked_at && Date.parse(cfg.revoked_at) <= Date.now()) return null;
  if (cfg.valid_until && Date.parse(cfg.valid_until) <= Date.now()) return null;
  const safeUrl = cfg.url && isSafeUrl(cfg.url) && cfg.url.startsWith("https:") ? cfg.url : null;
  return {
    version: String(cfg.version),
    phone: String(cfg.phone),
    url: safeUrl,
    hours: cfg.hours ? String(cfg.hours) : null
  };
}

async function copyTextStrict(text, textareaFallback) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Clipboard denied or unavailable -> manual selection fallback (V3-06)
  }
  if (textareaFallback) {
    textareaFallback.focus();
    textareaFallback.select();
  }
  return false;
}

function readProductPreviewFromDom(productId) {
  if (!productId || typeof document === "undefined") return { title: null, thumb: null };
  const h1 =
    document.querySelector("#pdp h1")?.textContent?.trim() ||
    document.querySelector("#pdTitle")?.textContent?.trim() ||
    null;
  const imgSrc =
    document.querySelector("#gTrack img")?.getAttribute("src") ||
    document.querySelector(`article[data-id="${productId}"] img`)?.getAttribute("src") ||
    null;
  return {
    title: h1,
    thumb: imgSrc && isSafeUrl(imgSrc) ? imgSrc : null
  };
}

function formatFeatureTag(key) {
  const map = {
    remote: "Remote",
    clock: "Đồng hồ",
    timer: "Hẹn giờ",
    clamp: "Kẹp bàn",
    wall_mount: "Gắn tường",
    foldable: "Gấp gọn"
  };
  return map[key] || null;
}

export function mountLunaWidget(options = {}) {
  if (typeof document === "undefined") return null;

  const metaEnabled = document.head
    ?.querySelector('meta[name="luna-chat-enabled"]')
    ?.getAttribute("content");
  if (globalThis.LUNA_CHAT_ENABLED === false || metaEnabled === "false") {
    return null;
  }

  if (document.getElementById("luna-chat-root")) {
    return null;
  }

  const client = createLunaClient(options.apiBase);
  let busy = false;
  let lastFailedTurn = null;
  let unreadCount = 0;
  let loadingStageTimer = null;
  let loadingStageText = "Luna đang tìm mẫu và kiểm tra giá...";

  const persisted = client.loadUiSnapshot() || { open: false, messages: [] };
  const state = {
    open: Boolean(persisted.open),
    messages: Array.isArray(persisted.messages) ? persisted.messages : []
  };

  function persist() {
    client.saveUiSnapshot({
      open: state.open,
      messages: state.messages.slice(-40)
    });
  }

  // Root container
  const root = el("div", { id: "luna-chat-root", className: "luna-chat-root", lang: "vi" });

  // Centralized polite announcer for screen readers
  const livePolite = el("div", {
    className: "luna-visually-hidden",
    "aria-live": "polite",
    "aria-atomic": "true"
  });
  function announce(msg) {
    livePolite.textContent = "";
    globalThis.setTimeout(() => {
      livePolite.textContent = msg;
    }, 30);
  }

  // Mobile backdrop scrim
  const backdrop = el("div", { className: "luna-chat-backdrop", "aria-hidden": "true" });

  // Floating launcher wrapper + one-time proactive tooltip (desktop)
  const launcherWrap = el("div", { className: "luna-chat-launcher-wrap" });
  const proactiveDismissed = (() => {
    try {
      return sessionStorage.getItem(PROACTIVE_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  })();

  const proactiveTip = el("div", {
    className: "luna-chat-proactive",
    hidden: proactiveDismissed || state.open || state.messages.length > 0
  });
  const proactiveAskBtn = el(
    "button",
    { type: "button", className: "luna-chat-proactive-btn" },
    "Cần chọn đèn phù hợp bàn học?"
  );
  const proactiveCloseBtn = el(
    "button",
    {
      type: "button",
      className: "luna-chat-proactive-close",
      "aria-label": "Ẩn gợi ý tư vấn"
    },
    "×"
  );
  proactiveTip.append(proactiveAskBtn, proactiveCloseBtn);

  function dismissProactive() {
    proactiveTip.hidden = true;
    try {
      sessionStorage.setItem(PROACTIVE_DISMISSED_KEY, "1");
    } catch {
      // ignore storage errors
    }
  }

  // Compact circular floating icon button (morphs to "Hỏi Luna" pill on desktop hover)
  const launcher = el("button", {
    type: "button",
    className: "luna-chat-launcher",
    "aria-expanded": "false",
    "aria-controls": "luna-chat-dialog",
    "aria-label": "Mở trợ lý tư vấn đèn Luna"
  });
  const launcherIcon = el("span", { className: "luna-chat-launcher-icon" });
  launcherIcon.append(createLunaEmblemSvg("#E6C278"));
  const launcherLabel = el("span", { className: "luna-chat-launcher-label" }, "Hỏi Luna");
  const launcherBadge = el("span", { className: "luna-launcher-badge", hidden: true }, "");
  launcher.append(launcherIcon, launcherLabel, launcherBadge);
  launcherWrap.append(proactiveTip, launcher);

  function syncLauncherIndicators() {
    const hasSession = state.messages.length > 0 && !state.open;
    launcher.classList.toggle("is-active", hasSession);
    if (unreadCount > 0 && !state.open) {
      launcherBadge.hidden = false;
      launcherBadge.textContent = String(Math.min(unreadCount, 9));
    } else {
      launcherBadge.hidden = true;
      launcherBadge.textContent = "";
    }
  }

  // Non-modal native <dialog> panel
  const dialog = el("dialog", {
    id: "luna-chat-dialog",
    className: "luna-chat-dialog",
    "aria-labelledby": "luna-chat-title"
  });

  const sheetHandle = el("div", { className: "luna-sheet-handle", "aria-hidden": "true" });

  // Header
  const header = el("header", { className: "luna-chat-header" });
  const brandWrap = el("div", { className: "luna-chat-brand-wrap" });
  const avatar = el("span", { className: "luna-chat-avatar" });
  avatar.append(createLunaEmblemSvg("#E6C278"));

  const brand = el("div", { className: "luna-chat-brand" });
  const titleEl = el("h2", { id: "luna-chat-title", className: "luna-chat-title" }, "Trợ lý đèn Luna");
  const subtitleEl = el("p", { className: "luna-chat-subtitle" });
  subtitleEl.append(el("span", { className: "luna-status-dot", "aria-hidden": "true" }), "Trực tuyến");
  brand.append(titleEl, subtitleEl);
  brandWrap.append(avatar, brand);

  const headerActions = el("div", { className: "luna-chat-header-actions" });
  const publicContact = getApprovedPublicContact();

  // Independent static contact button (works even if Chat API & DB are offline — V3-02!)
  let staticContactBtn = null;
  if (publicContact) {
    staticContactBtn = el(
      "button",
      {
        type: "button",
        className: "luna-icon-btn luna-icon-btn--pill",
        "aria-label": "Mở thông tin liên hệ Zalo shop"
      },
      "Zalo shop"
    );
    headerActions.append(staticContactBtn);
  }

  const resetBtn = el("button", {
    type: "button",
    className: "luna-icon-btn",
    title: "Bắt đầu lại",
    "aria-label": "Bắt đầu cuộc trò chuyện mới"
  });
  resetBtn.append(createResetSvg(), el("span", { className: "luna-visually-hidden" }, "Bắt đầu lại"));

  const closeBtn = el("button", {
    type: "button",
    className: "luna-icon-btn",
    title: "Thu gọn",
    "aria-label": "Thu gọn hộp chat Luna"
  });
  closeBtn.append(createCloseSvg(), el("span", { className: "luna-visually-hidden" }, "Đóng"));

  headerActions.append(resetBtn, closeBtn);
  header.append(brandWrap, headerActions);

  // Active page context strip (thumbnail + label + 1-tap "Hỏi giá")
  const contextBar = el("div", { className: "luna-context-bar", hidden: true });

  function refreshContextBar() {
    const ctx = readPageContext();
    contextBar.textContent = "";
    if (!ctx.product_id) {
      contextBar.hidden = true;
      return;
    }
    const preview = readProductPreviewFromDom(ctx.product_id);
    contextBar.hidden = false;

    const info = el("div", { className: "luna-context-info" });
    if (preview.thumb) {
      info.append(
        el("img", {
          className: "luna-context-thumb",
          src: preview.thumb,
          alt: ""
        })
      );
    }
    const txt = el("div", { className: "luna-context-text" });
    txt.append(el("span", { className: "luna-context-kicker" }, "Đang xem"));
    const displayName = preview.title ? preview.title : `Sản phẩm #${ctx.product_id}`;
    const labelStr = ctx.variant_label ? `${displayName} · ${ctx.variant_label}` : displayName;
    txt.append(el("span", { className: "luna-context-label" }, labelStr));
    info.append(txt);

    const askPriceBtn = el("button", { type: "button", className: "luna-context-ask" }, "Hỏi giá");
    askPriceBtn.addEventListener("click", () => {
      submitUserText("Bản này giá bao nhiêu?");
    });

    contextBar.append(info, askPriceBtn);
  }

  // Messages feed
  const messagesEl = el("div", {
    className: "luna-chat-messages",
    role: "log",
    "aria-label": "Nội dung hội thoại tư vấn Luna"
  });

  // Pill composer form
  const form = el("form", { className: "luna-chat-form" });
  const composerShell = el("div", { className: "luna-composer-shell" });
  const inputLabel = el(
    "label",
    { for: "luna-chat-input", className: "luna-visually-hidden" },
    "Nhập câu hỏi tư vấn đèn Luna"
  );
  const textarea = el("textarea", {
    id: "luna-chat-input",
    className: "luna-chat-input",
    rows: "1",
    maxlength: "2000",
    placeholder: "Nhập câu hỏi về đèn Luna..."
  });
  const submitBtn = el("button", {
    type: "submit",
    className: "luna-chat-submit",
    "aria-label": "Gửi câu hỏi"
  });
  submitBtn.append(createSendSvg(), el("span", { className: "luna-visually-hidden" }, "Gửi"));
  composerShell.append(inputLabel, textarea, submitBtn);
  form.append(composerShell);

  dialog.append(sheetHandle, header, contextBar, messagesEl, form);
  root.append(livePolite, backdrop, launcherWrap, dialog);
  document.body.append(root);

  function syncComposerState() {
    submitBtn.disabled = busy;
    textarea.disabled = busy;
    textarea.placeholder = busy ? "Đang phản hồi..." : "Nhập câu hỏi về đèn Luna...";
    submitBtn.textContent = "";
    submitBtn.append(
      busy ? createBusyStopSvg() : createSendSvg(),
      el("span", { className: "luna-visually-hidden" }, busy ? "Đang gửi" : "Gửi")
    );
  }

  function renderContactCard({ turnId, contactVersion, actions, isStatic }) {
    const publicCfg = getApprovedPublicContact();
    const openZaloAction = actions?.find((a) => a.type === "open_zalo") || null;
    const copyNumAction = actions?.find((a) => a.type === "copy_number") || null;
    const copyQAction = actions?.find((a) => a.type === "copy_question") || null;

    // Version sync guard (v3 §9.1 item 3)
    const apiContactMatchesPublic =
      !isStatic &&
      Boolean(contactVersion) &&
      Boolean(publicCfg) &&
      publicCfg.version === contactVersion;

    const effectiveContact = isStatic
      ? publicCfg
      : apiContactMatchesPublic
        ? {
            version: publicCfg.version,
            phone: copyNumAction?.phone || publicCfg.phone,
            url: openZaloAction?.url && publicCfg.url ? publicCfg.url : null,
            hours: copyNumAction?.hours ?? publicCfg.hours
          }
        : null;

    if (!effectiveContact && !copyQAction) return null;

    const card = el("section", { className: "luna-contact-card" });

    if (effectiveContact) {
      card.append(el("h3", { className: "luna-contact-title" }, "Trao đổi với shop qua Zalo"));
      card.append(
        el("div", { className: "luna-contact-phone" }, `Zalo của shop · ${effectiveContact.phone}`)
      );
      if (effectiveContact.hours) {
        card.append(el("p", { className: "luna-contact-note" }, `Giờ hỗ trợ: ${effectiveContact.hours}`));
      }
      card.append(
        el(
          "p",
          { className: "luna-contact-note" },
          "Bạn có thể sao chép câu hỏi rồi mở Zalo, dán và bấm Gửi để shop nhận được tin."
        )
      );
      if (!isStatic && turnId && apiContactMatchesPublic) {
        const shownKey = `luna-shown:${turnId}`;
        if (!sessionStorage.getItem(shownKey)) {
          sessionStorage.setItem(shownKey, "1");
          client
            .sendEvent({
              turn_id: turnId,
              event_type: "contact_shown",
              action_id: null,
              config_version: effectiveContact.version
            })
            .catch(() => undefined);
        }
      }
    } else {
      card.append(el("h3", { className: "luna-contact-title" }, "Tóm tắt câu hỏi gửi shop"));
      card.append(
        el(
          "p",
          { className: "luna-contact-note" },
          "Mình chưa có số Zalo đã xác nhận của shop. Bạn có thể chỉnh sửa và sao chép câu hỏi bên dưới (chỉ lưu trên thiết bị của bạn)."
        )
      );
    }

    let draftInput = null;
    if (copyQAction?.text) {
      const draftId = `luna-draft-${Math.random().toString(36).slice(2, 8)}`;
      card.append(
        el("label", { for: draftId, className: "luna-visually-hidden" }, "Nội dung câu hỏi để sao chép")
      );
      draftInput = el("textarea", { id: draftId, className: "luna-contact-draft" });
      draftInput.value = copyQAction.text;
      card.append(draftInput);
    }

    const feedbackNote = el("p", { className: "luna-contact-note", hidden: true });
    const btnRow = el("div", { className: "luna-contact-actions" });

    if (effectiveContact?.url) {
      const openLink = el(
        "a",
        {
          href: effectiveContact.url,
          target: "_blank",
          rel: "noopener noreferrer",
          className: "luna-btn-primary"
        },
        "Mở Zalo"
      );
      openLink.addEventListener("click", () => {
        feedbackNote.hidden = false;
        feedbackNote.textContent = "Bạn nhớ bấm Gửi trong Zalo để shop nhận được tin nhé.";
        announce(feedbackNote.textContent);
        if (!isStatic && turnId && openZaloAction?.id && apiContactMatchesPublic) {
          client
            .sendEvent({
              turn_id: turnId,
              event_type: "zalo_open_clicked",
              action_id: openZaloAction.id,
              config_version: effectiveContact.version
            })
            .catch(() => undefined);
        }
      });
      btnRow.append(openLink);
    }

    if (effectiveContact?.phone) {
      const copyNumBtn = el("button", { type: "button", className: "luna-btn-secondary" }, "Sao chép số");
      copyNumBtn.addEventListener("click", async () => {
        const ok = await copyTextStrict(effectiveContact.phone, null);
        feedbackNote.hidden = false;
        if (ok) {
          feedbackNote.textContent = "Đã sao chép số Zalo. Bạn nhớ bấm Gửi trong Zalo để shop nhận được tin nhé.";
          if (!isStatic && turnId && copyNumAction?.id && apiContactMatchesPublic) {
            client
              .sendEvent({
                turn_id: turnId,
                event_type: "number_copied",
                action_id: copyNumAction.id,
                config_version: effectiveContact.version
              })
              .catch(() => undefined);
          }
        } else {
          feedbackNote.textContent =
            "Trình duyệt chưa cho sao chép tự động. Bạn bôi đen số ở trên để sao chép thủ công nhé.";
        }
        announce(feedbackNote.textContent);
      });
      btnRow.append(copyNumBtn);
    }

    if (copyQAction && draftInput) {
      const copyQBtn = el("button", {
        type: "button",
        className: effectiveContact ? "luna-btn-secondary" : "luna-btn-primary"
      });
      copyQBtn.append(createCopySvg(), "Sao chép câu hỏi gửi shop");
      copyQBtn.addEventListener("click", async () => {
        const ok = await copyTextStrict(draftInput.value, draftInput);
        feedbackNote.hidden = false;
        if (ok) {
          feedbackNote.textContent = "Đã sao chép câu hỏi.";
          if (!isStatic && turnId && copyQAction.id) {
            client
              .sendEvent({
                turn_id: turnId,
                event_type: "question_copied",
                action_id: copyQAction.id,
                config_version: apiContactMatchesPublic ? effectiveContact?.version ?? null : null
              })
              .catch(() => undefined);
          }
        } else {
          feedbackNote.textContent =
            "Không thể sao chép tự động. Nội dung đã được chọn sẵn để bạn nhấn Ctrl+C hoặc sao chép thủ công.";
        }
        announce(feedbackNote.textContent);
      });
      btnRow.append(copyQBtn);
    }

    card.append(btnRow, feedbackNote);
    return card;
  }

  function renderLoadingBlock() {
    const wrap = el("div", { className: "luna-loading", "aria-busy": "true" });

    const row = el("div", { className: "luna-thinking-row" });
    const orb = el("span", { className: "luna-thinking-orb" });
    orb.append(createLunaEmblemSvg("#FFFFFF"));

    const pill = el("div", { className: "luna-thinking-pill" });
    const dots = el("span", { className: "luna-dots", "aria-hidden": "true" });
    dots.append(el("i"), el("i"), el("i"));
    const statusLabel = el("span", { className: "luna-thinking-text" }, loadingStageText);
    pill.append(dots, statusLabel);
    row.append(orb, pill);

    const sk = el("div", { className: "luna-skeleton-card", "aria-hidden": "true" });
    const skThumb = el("div", { className: "luna-sk-thumb" });
    const skLines = el("div", { className: "luna-sk-lines" });
    skLines.append(
      el("div", { className: "luna-sk-line luna-sk-line--lg" }),
      el("div", { className: "luna-sk-line luna-sk-line--md" }),
      el("div", { className: "luna-sk-line luna-sk-line--sm" })
    );
    sk.append(skThumb, skLines);

    wrap.append(row, sk);
    return wrap;
  }

  function renderMessages() {
    messagesEl.textContent = "";

    if (state.messages.length === 0 && !busy) {
      const welcome = el("div", { className: "luna-msg luna-msg--assistant" });
      welcome.append(
        el(
          "div",
          { className: "luna-bubble" },
          "Chào bạn, mình giúp bạn chọn đèn học, đèn ngủ và báo giá đúng phiên bản."
        )
      );
      const chips = el("div", { className: "luna-quick-chips" });
      for (const label of STARTER_CHIPS) {
        const chip = el("button", { type: "button", className: "luna-chip" }, label);
        chip.addEventListener("click", () => submitUserText(label));
        chips.append(chip);
      }
      welcome.append(chips);
      messagesEl.append(welcome);
      return;
    }

    for (const item of state.messages) {
      if (item.role === "static_contact") {
        const staticCard = renderContactCard({
          turnId: null,
          contactVersion: null,
          actions: [],
          isStatic: true
        });
        if (staticCard) messagesEl.append(staticCard);
        continue;
      }

      if (item.role === "error") {
        const box = el("div", { className: "luna-error-box", role: "alert" });
        const errText = el("div", { className: "luna-error-text" });
        errText.append(createWarnSvg(), el("span", {}, item.text));
        box.append(errText);
        if (item.canRetry && lastFailedTurn) {
          const retryBtn = el("button", { type: "button", className: "luna-btn-secondary" }, "Thử lại");
          retryBtn.addEventListener("click", () => retryLastFailedTurn());
          box.append(retryBtn);
        }
        messagesEl.append(box);
        continue;
      }

      const wrap = el("div", { className: `luna-msg luna-msg--${item.role}` });

      if (item.reply?.general_guidance_label) {
        wrap.append(el("span", { className: "luna-badge" }, item.reply.general_guidance_label));
      }

      wrap.append(el("div", { className: "luna-bubble" }, item.text));

      const reply = item.reply;
      if (reply) {
        // Retail product cards
        if (Array.isArray(reply.products) && reply.products.length > 0) {
          const cardsCls =
            reply.products.length > 1 ? "luna-cards luna-cards--carousel" : "luna-cards";
          const cardsEl = el("div", { className: cardsCls });
          for (const prod of reply.products) {
            const card = el("article", { className: "luna-card" });
            if (prod.image_url && isSafeUrl(prod.image_url)) {
              card.append(
                el("img", {
                  className: "luna-card-img",
                  src: prod.image_url,
                  alt: `${prod.name} - ${prod.variant_label}`,
                  loading: "lazy"
                })
              );
            }
            const body = el("div", { className: "luna-card-body" });
            body.append(
              el("div", { className: "luna-card-name" }, prod.name),
              el("div", { className: "luna-card-variant" }, prod.variant_label)
            );

            const bottom = el("div", { className: "luna-card-bottom" });
            bottom.append(el("div", { className: "luna-card-price" }, formatVnd(prod.price_vnd)));

            const safeHref = isSafeUrl(prod.product_url) ? prod.product_url : `#sp/${prod.product_id}`;
            const hashOnly = `#sp/${prod.product_id}`;
            const isSameStore =
              globalThis.location?.origin === "https://denhocluna.netlify.app" ||
              Boolean(
                document.getElementById("pdOpts") ||
                  document.getElementById("luna-demo-store") ||
                  document.getElementById("pdp") ||
                  document.getElementById("san-pham")
              );
            const cta = el(
              "a",
              {
                className: "luna-card-cta",
                href: isSameStore ? hashOnly : safeHref,
                target: isSameStore ? null : "_blank",
                rel: isSameStore ? null : "noopener noreferrer"
              },
              "Xem mẫu →"
            );
            cta.addEventListener("click", () => {
              if (reply.turn_id && prod.action_id) {
                client
                  .sendEvent({
                    turn_id: reply.turn_id,
                    event_type: "product_clicked",
                    action_id: prod.action_id,
                    config_version: null
                  })
                  .catch(() => undefined);
              }
              if (isSameStore && globalThis.innerWidth <= 640) {
                closePanel();
              }
            });
            bottom.append(cta);
            body.append(bottom);

            const featureTags = Array.isArray(prod.matched_features)
              ? prod.matched_features.map(formatFeatureTag).filter(Boolean)
              : [];
            if (featureTags.length > 0) {
              const tagsRow = el("div", { className: "luna-card-tags" });
              for (const t of featureTags.slice(0, 3)) {
                tagsRow.append(el("span", { className: "luna-card-tag" }, t));
              }
              body.append(tagsRow);
            }

            const stockLabel =
              prod.stock_status === "in_stock"
                ? "Còn hàng"
                : prod.stock_status === "out_of_stock"
                  ? "Hết hàng"
                  : "Cần kiểm tra tồn kho";
            body.append(el("div", { className: "luna-card-meta" }, stockLabel));

            card.append(body);
            cardsEl.append(card);
          }
          wrap.append(cardsEl);
        }

        // Follow-up options
        if (reply.follow_up?.options?.length) {
          const chips = el("div", { className: "luna-quick-chips" });
          for (const opt of reply.follow_up.options) {
            const btn = el("button", { type: "button", className: "luna-chip" }, opt);
            btn.addEventListener("click", () => submitUserText(opt));
            chips.append(btn);
          }
          wrap.append(chips);
        }

        // Partial intent retry buttons
        const retryActions = (reply.actions || []).filter((a) => a.type === "retry");
        if (retryActions.length > 0 && reply.turn_id) {
          const row = el("div", { className: "luna-quick-chips" });
          for (const act of retryActions) {
            const btn = el(
              "button",
              { type: "button", className: "luna-btn-secondary" },
              "Thử tra cứu lại phần bị lỗi"
            );
            btn.addEventListener("click", () =>
              submitUserText("Thử lại phần chưa tra cứu được", {
                turn_id: reply.turn_id,
                action_id: act.id
              })
            );
            row.append(btn);
          }
          wrap.append(row);
        }

        // Contact / copy_question card
        const contactCard = renderContactCard({
          turnId: reply.turn_id,
          contactVersion: reply.contact_version,
          actions: reply.actions,
          isStatic: false
        });
        if (contactCard) wrap.append(contactCard);

        // Citations
        if (Array.isArray(reply.citations) && reply.citations.length > 0) {
          const citBox = el("div", { className: "luna-citations" });
          for (const cit of reply.citations) {
            const text =
              cit.kind === "catalog"
                ? `Giá live · ${cit.variant_id}`
                : `Chính sách đã duyệt · ${cit.title || cit.document_id}`;
            citBox.append(el("span", { className: "luna-citation-pill" }, text));
          }
          wrap.append(citBox);
        }

        // Minimal icon feedback row (preserves screen-reader & test text "Có" / "Chưa")
        if (reply.turn_id) {
          const fbRow = el("div", { className: "luna-feedback-row" });
          fbRow.append(el("span", {}, "Câu trả lời có hữu ích?"));
          const fbBtns = el("div", { className: "luna-feedback-btns" });

          const upBtn = el("button", {
            type: "button",
            className: "luna-fb-btn",
            title: "Hữu ích",
            "aria-pressed": item.feedback === "helpful" ? "true" : "false"
          });
          upBtn.append(createThumbSvg(true), el("span", { className: "luna-visually-hidden" }, "Có"));

          const downBtn = el("button", {
            type: "button",
            className: "luna-fb-btn",
            title: "Chưa hữu ích",
            "aria-pressed": item.feedback === "not_helpful" ? "true" : "false"
          });
          downBtn.append(createThumbSvg(false), el("span", { className: "luna-visually-hidden" }, "Chưa"));

          upBtn.addEventListener("click", async () => {
            item.feedback = "helpful";
            persist();
            renderMessages();
            await client.sendFeedback(reply.turn_id, "helpful").catch(() => undefined);
            announce("Cảm ơn bạn đã đánh giá câu trả lời hữu ích.");
          });
          downBtn.addEventListener("click", async () => {
            item.feedback = "not_helpful";
            persist();
            renderMessages();
            await client.sendFeedback(reply.turn_id, "not_helpful").catch(() => undefined);
            announce("Cảm ơn bạn đã góp ý.");
          });
          fbBtns.append(upBtn, downBtn);
          fbRow.append(fbBtns);
          wrap.append(fbRow);
        }
      }

      messagesEl.append(wrap);
    }

    if (busy) {
      messagesEl.append(renderLoadingBlock());
    }

    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function clearLoadingTimer() {
    if (loadingStageTimer) {
      globalThis.clearTimeout(loadingStageTimer);
      loadingStageTimer = null;
    }
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    clearLoadingTimer();
    if (nextBusy) {
      loadingStageText = "Luna đang tìm mẫu và kiểm tra giá...";
      loadingStageTimer = globalThis.setTimeout(() => {
        if (!busy) return;
        loadingStageText = "Đang đối chiếu dữ liệu mới nhất...";
        const txtNode = messagesEl.querySelector(".luna-thinking-text");
        if (txtNode) txtNode.textContent = loadingStageText;
      }, 2100);
    }
    syncComposerState();
    renderMessages();
  }

  async function executeTurn(turn) {
    setBusy(true);
    try {
      const reply = await client.sendTurn(turn);
      lastFailedTurn = null;
      if (reply.products?.length) {
        client.rememberList(reply);
      }
      state.messages = state.messages.filter((m) => m.role !== "error");
      state.messages.push({
        role: "assistant",
        text: reply.answer,
        reply,
        feedback: null
      });
      if (!state.open) {
        unreadCount += 1;
      }
      persist();
      syncLauncherIndicators();
      announce("Luna vừa phản hồi.");
    } catch (err) {
      const code = err?.code || err?.message || "NETWORK_ERROR";
      const isRetryable =
        code !== "SESSION_EXPIRED" &&
        code !== "INVALID_REQUEST" &&
        code !== "MESSAGE_ID_CONFLICT";
      lastFailedTurn = isRetryable ? turn : null;
      state.messages = state.messages.filter((m) => m.role !== "error");
      state.messages.push({
        role: "error",
        text:
          err?.userMessage ||
          (code === "SESSION_EXPIRED"
            ? "Phiên trước đã hết hạn. Bạn gửi lại câu hỏi để bắt đầu phiên mới nhé."
            : "Kết nối tạm gián đoạn. Bạn có thể bấm Thử lại hoặc tiếp tục xem đèn trên web."),
        canRetry: isRetryable
      });
      persist();
      announce("Có lỗi xảy ra khi gửi tin nhắn.");
    } finally {
      setBusy(false);
      if (state.open) {
        textarea.focus();
      }
    }
  }

  async function submitUserText(rawText, retryOf = null) {
    const text = String(rawText || "").trim();
    if (!text || busy) return;
    if (text.length > 2000) {
      state.messages.push({
        role: "error",
        text: "Tin nhắn tối đa 2.000 ký tự. Bạn rút gọn giúp mình nhé.",
        canRetry: false
      });
      renderMessages();
      return;
    }

    state.messages = state.messages.filter((m) => m.role !== "error");
    state.messages.push({ role: "user", text });
    persist();
    textarea.value = "";
    textarea.style.height = "";
    const turn = client.newTurn(text, retryOf);
    await executeTurn(turn);
  }

  async function retryLastFailedTurn() {
    if (!lastFailedTurn || busy) return;
    await executeTurn(lastFailedTurn);
  }

  function openPanel() {
    dismissProactive();
    unreadCount = 0;
    if (!dialog.open) {
      dialog.show();
    }
    state.open = true;
    backdrop.classList.add("is-open");
    launcher.setAttribute("aria-expanded", "true");
    refreshContextBar();
    renderMessages();
    persist();
    syncLauncherIndicators();
    textarea.focus();
  }

  function closePanel() {
    if (dialog.open) {
      dialog.close();
    }
    state.open = false;
    backdrop.classList.remove("is-open");
    launcher.setAttribute("aria-expanded", "false");
    persist();
    syncLauncherIndicators();
    launcher.focus();
  }

  launcher.addEventListener("click", () => {
    if (dialog.open) closePanel();
    else openPanel();
  });

  proactiveAskBtn.addEventListener("click", () => openPanel());
  proactiveCloseBtn.addEventListener("click", () => dismissProactive());
  backdrop.addEventListener("click", () => closePanel());
  closeBtn.addEventListener("click", () => closePanel());

  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closePanel();
    }
  });

  if (staticContactBtn) {
    staticContactBtn.addEventListener("click", () => {
      state.messages.push({ role: "static_contact" });
      renderMessages();
    });
  }

  resetBtn.addEventListener("click", async () => {
    if (busy) return;
    lastFailedTurn = null;
    unreadCount = 0;
    state.messages = [];
    await client.revokeSession();
    renderMessages();
    syncLauncherIndicators();
    announce("Đã bắt đầu cuộc trò chuyện mới.");
    textarea.focus();
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submitUserText(textarea.value);
  });

  textarea.addEventListener("input", () => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 96)}px`;
  });

  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitUserText(textarea.value);
    }
  });

  globalThis.addEventListener("hashchange", refreshContextBar);
  globalThis.addEventListener("popstate", refreshContextBar);
  document.addEventListener("click", (e) => {
    if (e.target && (e.target.closest?.("#pdOpts [data-po]") || e.target.closest?.("[data-open]"))) {
      globalThis.setTimeout(refreshContextBar, 40);
    }
  });

  refreshContextBar();
  syncComposerState();
  renderMessages();
  if (state.open) {
    dialog.show();
    backdrop.classList.add("is-open");
    launcher.setAttribute("aria-expanded", "true");
  }
  syncLauncherIndicators();

  const api = {
    open: openPanel,
    close: closePanel,
    ask(question) {
      openPanel();
      if (question) submitUserText(question);
    },
    client,
    unmount() {
      clearLoadingTimer();
      root.remove();
    }
  };
  globalThis.LUNA_WIDGET = api;
  return api;
}

if (typeof document !== "undefined" && !globalThis.LUNA_WIDGET_MANUAL_MOUNT) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => mountLunaWidget());
  } else {
    mountLunaWidget();
  }
}
