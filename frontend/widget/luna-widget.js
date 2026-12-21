import { createLunaClient, readPageContext } from "./luna-client.mjs";

const STARTER_CHIPS = [
  "Tìm đèn học dưới 150k",
  "Đèn học có remote",
  "Đèn ngủ cảm ứng",
  "Hỏi chính sách mua trên web"
];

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

  // Launcher button
  const launcher = el("button", {
    type: "button",
    className: "luna-chat-launcher",
    "aria-expanded": "false",
    "aria-controls": "luna-chat-dialog"
  });
  launcher.append(
    el("span", { className: "luna-chat-launcher-dot", "aria-hidden": "true" }),
    el("span", {}, "Tư vấn đèn Luna")
  );

  // Non-modal native <dialog> panel
  const dialog = el("dialog", {
    id: "luna-chat-dialog",
    className: "luna-chat-dialog",
    "aria-labelledby": "luna-chat-title"
  });

  // Header
  const header = el("header", { className: "luna-chat-header" });
  const brand = el("div", { className: "luna-chat-brand" });
  brand.append(
    el("h2", { id: "luna-chat-title", className: "luna-chat-title" }, "Trợ lý đèn Luna"),
    el("p", { className: "luna-chat-subtitle" }, "Tư vấn theo nhu cầu · Giá đúng phiên bản")
  );

  const headerActions = el("div", { className: "luna-chat-header-actions" });
  const publicContact = getApprovedPublicContact();

  // Independent static contact button (works even if Chat API & DB are offline — V3-02!)
  let staticContactBtn = null;
  if (publicContact) {
    staticContactBtn = el(
      "button",
      { type: "button", className: "luna-icon-btn", "aria-label": "Mở thông tin liên hệ Zalo shop" },
      "Zalo shop"
    );
    headerActions.append(staticContactBtn);
  }

  const resetBtn = el(
    "button",
    { type: "button", className: "luna-icon-btn", "aria-label": "Bắt đầu cuộc trò chuyện mới" },
    "Bắt đầu lại"
  );
  const closeBtn = el(
    "button",
    { type: "button", className: "luna-icon-btn", "aria-label": "Thu gọn hộp chat Luna" },
    "Đóng"
  );
  headerActions.append(resetBtn, closeBtn);
  header.append(brand, headerActions);

  // Active page context bar
  const contextBar = el("div", { className: "luna-context-bar", hidden: true });

  function refreshContextBar() {
    const ctx = readPageContext();
    if (ctx.product_id) {
      contextBar.hidden = false;
      contextBar.textContent = ctx.variant_label
        ? `Đang xem mã #${ctx.product_id} · Phiên bản: ${ctx.variant_label}`
        : `Đang xem sản phẩm #${ctx.product_id}`;
    } else {
      contextBar.hidden = true;
      contextBar.textContent = "";
    }
  }

  // Messages feed
  const messagesEl = el("div", {
    className: "luna-chat-messages",
    role: "log",
    "aria-label": "Nội dung hội thoại tư vấn Luna"
  });

  // Form
  const form = el("form", { className: "luna-chat-form" });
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
    placeholder: "Ví dụ: Đèn học dưới 150k, có remote càng tốt..."
  });
  const submitBtn = el("button", { type: "submit", className: "luna-chat-submit" }, "Gửi");
  form.append(inputLabel, textarea, submitBtn);

  dialog.append(header, contextBar, messagesEl, form);
  root.append(livePolite, launcher, dialog);
  document.body.append(root);

  function renderContactCard({ turnId, contactVersion, actions, isStatic }) {
    const publicCfg = getApprovedPublicContact();
    const openZaloAction = actions?.find((a) => a.type === "open_zalo") || null;
    const copyNumAction = actions?.find((a) => a.type === "copy_number") || null;
    const copyQAction = actions?.find((a) => a.type === "copy_question") || null;

    // Version sync guard (v3 §9.1 item 3):
    // If API returned a contact_version that does NOT match public approved config, ignore stale API contact actions!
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
        // Track contact_shown once per turn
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
      card.append(el("h3", { className: "luna-contact-title" }, "Sao chép câu hỏi gửi shop"));
      card.append(
        el(
          "p",
          { className: "luna-contact-note" },
          "Mình chưa có số Zalo đã xác nhận của shop. Bạn có thể chỉnh sửa và sao chép câu hỏi bên dưới (phần chỉnh sửa chỉ lưu trên thiết bị của bạn)."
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
      const copyQBtn = el(
        "button",
        { type: "button", className: "luna-btn-secondary" },
        "Sao chép câu hỏi"
      );
      copyQBtn.addEventListener("click", async () => {
        // User edits remain strictly local on device — NEVER uploaded to server!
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

  function renderMessages() {
    messagesEl.textContent = "";

    if (state.messages.length === 0) {
      const welcome = el("div", { className: "luna-msg luna-msg--assistant" });
      welcome.append(
        el(
          "div",
          { className: "luna-bubble" },
          "Xin chào! Mình là Luna. Bạn có thể hỏi chọn đèn học, đèn ngủ theo ngân sách, so sánh phiên bản hoặc kiểm tra phụ kiện."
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
        box.append(el("div", {}, item.text));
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
        // Product cards
        if (Array.isArray(reply.products) && reply.products.length > 0) {
          const cardsEl = el("div", { className: "luna-cards" });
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
              el("div", { className: "luna-card-variant" }, `Chọn bản: ${prod.variant_label}`),
              el("div", { className: "luna-card-price" }, formatVnd(prod.price_vnd))
            );
            const stockLabel =
              prod.stock_status === "in_stock"
                ? "Còn hàng"
                : prod.stock_status === "out_of_stock"
                  ? "Hết hàng"
                  : "Cần kiểm tra tồn kho";
            body.append(el("div", { className: "luna-card-meta" }, `${prod.reason} · ${stockLabel}`));

            // Link #sp/<id> navigates on same storefront if possible, else opens verified product_url
            const safeHref = isSafeUrl(prod.product_url) ? prod.product_url : `#sp/${prod.product_id}`;
            const hashOnly = `#sp/${prod.product_id}`;
            const isSameStore =
              globalThis.location?.origin === "https://denhocluna.netlify.app" ||
              Boolean(document.getElementById("pdOpts") || document.getElementById("luna-demo-store"));
            const cta = el(
              "a",
              {
                className: "luna-card-cta",
                href: isSameStore ? hashOnly : safeHref,
                target: isSameStore ? null : "_blank",
                rel: isSameStore ? null : "noopener noreferrer"
              },
              `Xem ${prod.variant_label}`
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
            });
            body.append(cta);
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

        // Partial intent retry buttons (retry_of with NEW client_message_id)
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
                ? `Nguồn catalog · ${cit.variant_id} (${cit.version})`
                : `Nguồn đã duyệt · ${cit.title || cit.document_id} (${cit.version})`;
            citBox.append(el("span", { className: "luna-citation-pill" }, text));
          }
          wrap.append(citBox);
        }

        // Feedback buttons
        if (reply.turn_id) {
          const fbRow = el("div", { className: "luna-feedback-row" });
          fbRow.append(el("span", {}, "Hữu ích?"));
          const upBtn = el(
            "button",
            {
              type: "button",
              className: "luna-fb-btn",
              "aria-pressed": item.feedback === "helpful" ? "true" : "false"
            },
            "Có"
          );
          const downBtn = el(
            "button",
            {
              type: "button",
              className: "luna-fb-btn",
              "aria-pressed": item.feedback === "not_helpful" ? "true" : "false"
            },
            "Chưa"
          );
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
          fbRow.append(upBtn, downBtn);
          wrap.append(fbRow);
        }
      }

      messagesEl.append(wrap);
    }

    if (busy) {
      const loading = el("div", { className: "luna-loading", "aria-busy": "true" });
      loading.append(el("progress", {}), el("span", {}, "Luna đang kiểm tra dữ liệu..."));
      messagesEl.append(loading);
    }

    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    submitBtn.disabled = nextBusy;
    textarea.disabled = nextBusy;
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
      persist();
      announce("Luna vừa phản hồi.");
    } catch (err) {
      const code = err?.code || err?.message || "NETWORK_ERROR";
      const isRetryable = code !== "SESSION_EXPIRED" && code !== "INVALID_REQUEST" && code !== "MESSAGE_ID_CONFLICT";
      lastFailedTurn = isRetryable ? turn : null;
      state.messages = state.messages.filter((m) => m.role !== "error");
      state.messages.push({
        role: "error",
        text:
          err?.userMessage ||
          (code === "SESSION_EXPIRED"
            ? "Phiên trước đã hết hạn. Bạn gửi lại câu hỏi để bắt đầu phiên mới nhé."
            : "Không thể kết nối máy chủ tư vấn lúc này. Bạn có thể bấm Thử lại hoặc tiếp tục xem đèn trên web."),
        canRetry: isRetryable
      });
      persist();
      announce("Có lỗi xảy ra khi gửi tin nhắn.");
    } finally {
      setBusy(false);
      textarea.focus();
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
    const turn = client.newTurn(text, retryOf);
    await executeTurn(turn);
  }

  async function retryLastFailedTurn() {
    if (!lastFailedTurn || busy) return;
    // Retry preserves the EXACT SAME client_message_id and payload!
    await executeTurn(lastFailedTurn);
  }

  function openPanel() {
    if (!dialog.open) {
      dialog.show();
    }
    state.open = true;
    launcher.setAttribute("aria-expanded", "true");
    refreshContextBar();
    renderMessages();
    persist();
    textarea.focus();
  }

  function closePanel() {
    if (dialog.open) {
      dialog.close();
    }
    state.open = false;
    launcher.setAttribute("aria-expanded", "false");
    persist();
    launcher.focus();
  }

  launcher.addEventListener("click", () => {
    if (dialog.open) closePanel();
    else openPanel();
  });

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
    state.messages = [];
    await client.revokeSession();
    renderMessages();
    announce("Đã bắt đầu cuộc trò chuyện mới.");
    textarea.focus();
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submitUserText(textarea.value);
  });

  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitUserText(textarea.value);
    }
  });

  globalThis.addEventListener("hashchange", refreshContextBar);
  document.addEventListener("click", (e) => {
    if (e.target && e.target.closest?.("#pdOpts [data-po]")) {
      globalThis.setTimeout(refreshContextBar, 0);
    }
  });

  refreshContextBar();
  renderMessages();
  if (state.open) {
    dialog.show();
    launcher.setAttribute("aria-expanded", "true");
  }

  return {
    open: openPanel,
    close: closePanel,
    client,
    unmount() {
      root.remove();
    }
  };
}

if (typeof document !== "undefined" && !globalThis.LUNA_WIDGET_MANUAL_MOUNT) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => mountLunaWidget());
  } else {
    mountLunaWidget();
  }
}
