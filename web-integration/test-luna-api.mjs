import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newTurn, sendTurn, pageContext } from "./luna-api.mjs";

const snapshot = JSON.parse(readFileSync(new URL("../backend/data/review/catalog.json", import.meta.url)));
const store = new Map();
globalThis.sessionStorage = {
  getItem: k => store.get(k) ?? null,
  setItem: (k,v) => store.set(k,v),
  removeItem: k => store.delete(k),
};
for (const v of snapshot.variants) {
  globalThis.location = {hash:"#sp/"+v.product_id};
  globalThis.document = {querySelector: () => v.source_option ? {dataset:{po:v.source_option}} : null};
  assert.deepEqual(pageContext(), {product_id:v.product_id, variant_id:v.source_option ? v.variant_id : null});
}
globalThis.location.hash = "";
const turn = newTurn("Mình cần đèn học.");
const urls = [];
globalThis.fetch = async (url, init) => {
  urls.push(url);
  if (url === "/api/sessions") return Response.json({session_token:"demo"});
  assert.equal(init.headers.Authorization,"Bearer demo");
  assert.equal(JSON.parse(init.body).client_message_id,turn.client_message_id);
  return Response.json({status:"answered"});
};
await sendTurn(turn);
await sendTurn(turn);
assert.deepEqual(urls,["/api/sessions","/api/chat","/api/chat"]);
console.log("OK: 42 page contexts, session and duplicate request mock");

const base = "https://luna-test-b.netlify.app/.netlify/functions";
globalThis.document.head = {querySelector: () => ({content:base+"/"})};
const remote = await import("./luna-api.mjs?test-b");
const {withStoreCors} = await import("./netlify-cors.mjs");
const origin = "https://denhocluna.netlify.app";
const called = [];
const handler = withStoreCors(async req => {
  called.push(req.url);
  if (req.url.endsWith("/sessions")) return Response.json({session_token:"demo-b"});
  assert.equal(req.headers.get("Authorization"), "Bearer demo-b");
  return Response.json({status:"answered"});
});
const preflight = await handler(new Request(base+"/chat",{method:"OPTIONS",headers:{origin}}));
assert.equal(preflight.status,204);
assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /Authorization/);
assert.equal((await handler(new Request(base+"/chat",{method:"POST",headers:{origin:"https://other.invalid"}}))).status,403);
globalThis.fetch = async (url,init) => {
  const result = await handler(new Request(url,{...init,headers:{...init.headers,origin}}));
  assert.equal(result.headers.get("Access-Control-Allow-Origin"),origin);
  return result;
};
assert.equal((await remote.sendTurn(remote.newTurn("Xin chào"))).status,"answered");
assert.deepEqual(called,[base+"/sessions",base+"/chat"]);
console.log("OK: separate Netlify site, session isolation and CORS mock");
