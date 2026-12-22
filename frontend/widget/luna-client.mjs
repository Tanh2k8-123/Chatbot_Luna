// Luna Site A -> Site B direct HTTPS API client.
// Reads endpoint strictly from <meta name="luna-api"> set at deploy time, never URL params.

const NETLIFY_OR_LOCAL_RE =
  /^(?:\/api|https:\/\/[a-z0-9-]+\.netlify\.app\/(?:\.netlify\/functions|api)|http:\/\/(?:127\.0\.0\.1|localhost):\d+\/(?:\.netlify\/functions|api))$/i;

export function resolveApiBase(doc = globalThis.document) {
  const raw =
    doc?.head?.querySelector('meta[name="luna-api"]')?.getAttribute("content")?.trim().replace(/\/+$/, "") ||
    "/api";
  if (!NETLIFY_OR_LOCAL_RE.test(raw)) {
    throw new Error("INVALID_LUNA_API");
  }
  return raw;
}

export function slugifyOptionLabel(label) {
  if (!label) return "";
  return String(label)
    .toLowerCase()
    .replaceAll("đ", "d")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function readPageContext(loc = globalThis.location, doc = globalThis.document) {
  const hash = loc?.hash || "";
  const match = /^#sp\/(\d+)$/.exec(hash);
  const id = match?.[1] ?? null;
  const label = id
    ? doc?.querySelector('#pdOpts [data-po][aria-pressed="true"]')?.dataset?.po || null
    : null;
  const slug = slugifyOptionLabel(label);
  return {
    product_id: id,
    variant_id: id && slug ? `${id}:${slug}` : null,
    variant_label: label
  };
}

export function createLunaClient(customApiBase) {
  const apiBase = (customApiBase || resolveApiBase()).replace(/\/+$/, "");
  if (!NETLIFY_OR_LOCAL_RE.test(apiBase)) {
    throw new Error("INVALID_LUNA_API");
  }
  const sessionKey = "luna-chat-v3:" + apiBase;
  const listKey = "luna-chat-v3-list:" + apiBase;
  const uiKey = "luna-chat-v3-ui:" + apiBase;
  let startingPromise = null;

  function storage() {
    return globalThis.sessionStorage;
  }

  function clearSessionStorage(clearUi = false) {
    storage().removeItem(sessionKey);
    storage().removeItem(listKey);
    if (clearUi) storage().removeItem(uiKey);
  }

  async function requestJson(path, method, body, token) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    const response = await fetch(`${apiBase}/${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
      credentials: "omit",
      redirect: "error"
    });
    if (response.status === 401) {
      clearSessionStorage(false);
    }
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      throw Object.assign(new Error("API_PROXY_OR_RESPONSE_INVALID"), {
        status: response.status,
        retryable: true
      });
    }
    const data = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(data.code || "API_ERROR"), {
        status: response.status,
        code: data.code || "API_ERROR",
        userMessage: data.message || "Không thể kết nối trợ lý lúc này.",
        retryable: Boolean(data.retryable),
        retryAfterSeconds: data.retry_after_seconds
      });
    }
    return data;
  }

  async function ensureSession() {
    const existing = storage().getItem(sessionKey);
    if (existing) return existing;
    if (!startingPromise) {
      startingPromise = requestJson("sessions", "POST", {})
        .then((res) => {
          if (!res.session_token) throw new Error("MISSING_SESSION_TOKEN");
          storage().removeItem(listKey);
          storage().setItem(sessionKey, res.session_token);
          return res.session_token;
        })
        .finally(() => {
          startingPromise = null;
        });
    }
    return startingPromise;
  }

  return {
    apiBase,
    storageKeys: { sessionKey, listKey, uiKey },

    getSessionToken() {
      return storage().getItem(sessionKey);
    },

    newTurn(message, retryOf = null) {
      const ctx = readPageContext();
      return {
        client_message_id: crypto.randomUUID(),
        message,
        last_list_turn_id: storage().getItem(listKey),
        retry_of: retryOf,
        page_context: {
          product_id: ctx.product_id,
          variant_id: ctx.variant_id
        }
      };
    },

    rememberList(reply) {
      if (reply?.turn_id && Array.isArray(reply.products) && reply.products.length > 0) {
        storage().setItem(listKey, reply.turn_id);
      }
    },

    async sendTurn(turn) {
      const hadToken = Boolean(storage().getItem(sessionKey));
      const token = await ensureSession();
      if (!hadToken && turn.last_list_turn_id) {
        throw Object.assign(new Error("SESSION_EXPIRED"), {
          status: 401,
          code: "SESSION_EXPIRED",
          userMessage: "Phiên trước đã hết hạn, ngữ cảnh danh sách cũ không tiếp tục.",
          retryable: false
        });
      }
      return requestJson("chat", "POST", turn, token);
    },

    async sendFeedback(turnId, rating, comment = null) {
      const token = storage().getItem(sessionKey);
      if (!token) return null;
      return requestJson("feedback", "POST", { turn_id: turnId, rating, comment }, token);
    },

    async sendEvent({ turn_id, event_type, action_id = null, config_version = null }) {
      const token = storage().getItem(sessionKey);
      if (!token || !turn_id) return null;
      return requestJson(
        "events",
        "POST",
        {
          event_id: crypto.randomUUID(),
          turn_id,
          event_type,
          action_id,
          config_version
        },
        token
      );
    },

    async revokeSession() {
      const token = storage().getItem(sessionKey);
      clearSessionStorage(true);
      if (!token) return;
      try {
        await requestJson("sessions-current", "DELETE", undefined, token);
      } catch {
        // Fallback for /api/sessions/current or offline reset
        await requestJson("sessions", "DELETE", undefined, token).catch(() => undefined);
      }
    },

    loadUiSnapshot() {
      try {
        const raw = storage().getItem(uiKey);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },

    saveUiSnapshot(snapshot) {
      try {
        storage().setItem(uiKey, JSON.stringify(snapshot));
      } catch {
        // Ignore storage quota issues
      }
    }
  };
}
