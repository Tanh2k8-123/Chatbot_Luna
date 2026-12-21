// Import in the existing Netlify store. Only the Luna session token belongs in this tab.
// Set the API in the store's HTML head at deploy time, never from a URL parameter.
const apiBase = globalThis.document?.head?.querySelector('meta[name="luna-api"]')
  ?.content.trim().replace(/\/+$/, "") || "/api";
if (apiBase !== "/api" && !/^https:\/\/[a-z0-9-]+\.netlify\.app\/(?:\.netlify\/functions|api)$/i.test(apiBase)) {
  throw Error("INVALID_LUNA_API");
}
const sessionKey = "luna-chat-v3:" + apiBase;
const listKey = "luna-chat-v3-list:" + apiBase;
let starting;

export function pageContext() {
  const m = /^#sp\/(\d+)$/.exec(location.hash);
  const id = m?.[1] ?? null;
  const label = id && document.querySelector('#pdOpts [data-po][aria-pressed="true"]')?.dataset.po;
  const slug = label?.toLowerCase().replaceAll("đ", "d").normalize("NFD")
    .replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return { product_id: id, variant_id: slug ? id + ":" + slug : null };
}

export function newTurn(message) {
  return {
    client_message_id: crypto.randomUUID(),
    message,
    last_list_turn_id: sessionStorage.getItem(listKey),
    page_context: pageContext()
  };
}

// Call only after successfully displaying the returned list of recommendations.
export function rememberList(reply) {
  if (reply.turn_id && reply.products?.length) sessionStorage.setItem(listKey, reply.turn_id);
}

async function post(path, body, token) {
  const headers = {"Content-Type": "application/json"};
  if (token) headers.Authorization = "Bearer " + token;
  const r = await fetch(apiBase + "/" + path, {
    method: "POST", headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000), cache: "no-store", credentials: "omit", redirect: "error"
  });
  if (r.status === 401) {
    sessionStorage.removeItem(sessionKey);
    sessionStorage.removeItem(listKey);
  }
  if (!r.headers.get("content-type")?.includes("application/json")) throw Error("API_PROXY_OR_RESPONSE_INVALID");
  const data = await r.json();
  if (!r.ok) throw Object.assign(Error(data.code || "API_ERROR"), {status:r.status, retryable:data.retryable});
  return data;
}

async function start() {
  const {session_token} = await post("sessions", {});
  if (!session_token) throw Error("MISSING_SESSION_TOKEN");
  sessionStorage.removeItem(listKey);
  sessionStorage.setItem(sessionKey, session_token);
  return session_token;
}

// On network retry pass the original turn unchanged. After 401 start a new conversation.
export async function sendTurn(turn) {
  let token = sessionStorage.getItem(sessionKey);
  if (!token) {
    starting ??= start().finally(() => { starting = undefined; });
    token = await starting;
    if (turn.last_list_turn_id) throw Error("SESSION_EXPIRED");
  }
  return post("chat", turn, token);
}
