import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadConfig } from "../src/platform/config/index.js";
import { createAppRuntime, type AppRuntime } from "../src/server/runtime.js";
import {
  createChatHandler,
  createContactConfigHandler,
  createEventsHandler,
  createFeedbackHandler,
  createHealthLiveHandler,
  createHealthReadyHandler,
  createSessionsCurrentHandler,
  createSessionsHandler
} from "../src/server/http/index.js";

const ROOT = process.cwd();
const PORT_A = Number.parseInt(process.env.PORT_A || "4173", 10);
const PORT_B = Number.parseInt(process.env.PORT_B || "8888", 10);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function serveStaticFile(res: http.ServerResponse, filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(readFileSync(filePath));
  return true;
}

async function toWebRequest(req: http.IncomingMessage, port: number): Promise<Request> {
  const url = `http://127.0.0.1:${port}${req.url || "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) headers.set(k, v.join(", "));
    else if (typeof v === "string") headers.set(k, v);
  }

  let body: ArrayBuffer | undefined;
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buf = Buffer.concat(chunks);
    body = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }

  return new Request(url, {
    method: req.method || "GET",
    headers,
    body
  });
}

async function writeWebResponse(res: http.ServerResponse, webRes: Response): Promise<void> {
  const outHeaders: Record<string, string> = {};
  webRes.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  res.writeHead(webRes.status, outHeaders);
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

export async function startDualOriginServers(options: {
  portA?: number;
  portB?: number;
  runtime?: AppRuntime;
} = {}) {
  const portA = options.portA ?? PORT_A;
  const portB = options.portB ?? PORT_B;

  const config = loadConfig({
    ...process.env,
    APP_ENV: process.env.APP_ENV || "local",
    CATALOG_MODE: process.env.CATALOG_MODE || "fixture",
    DEV_ALLOWED_ORIGINS: `http://127.0.0.1:${portA},http://localhost:${portA},http://127.0.0.1:${portB},http://localhost:${portB}`
  });

  const runtime = options.runtime ?? (await createAppRuntime({ config }));

  const routes: Record<string, (req: Request) => Promise<Response>> = {
    "/.netlify/functions/sessions": createSessionsHandler(runtime),
    "/api/sessions": createSessionsHandler(runtime),
    "/.netlify/functions/sessions-current": createSessionsCurrentHandler(runtime),
    "/api/sessions/current": createSessionsCurrentHandler(runtime),
    "/.netlify/functions/chat": createChatHandler(runtime),
    "/api/chat": createChatHandler(runtime),
    "/.netlify/functions/events": createEventsHandler(runtime),
    "/api/events": createEventsHandler(runtime),
    "/.netlify/functions/feedback": createFeedbackHandler(runtime),
    "/api/feedback": createFeedbackHandler(runtime),
    "/.netlify/functions/health-live": createHealthLiveHandler(runtime),
    "/health/live": createHealthLiveHandler(runtime),
    "/.netlify/functions/health-ready": createHealthReadyHandler(runtime),
    "/health/ready": createHealthReadyHandler(runtime),
    "/.netlify/functions/contact-config": createContactConfigHandler(runtime)
  };

  // Site B server (Chatbot API + static status page)
  const serverB = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", `http://127.0.0.1:${portB}`).pathname;
    const handler = routes[pathname];
    if (handler) {
      const webReq = await toWebRequest(req, portB);
      const webRes = await handler(webReq);
      await writeWebResponse(res, webRes);
      return;
    }
    const cleanRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = path.resolve(ROOT, "public", cleanRel);
    if (target.startsWith(path.resolve(ROOT, "public")) && serveStaticFile(res, target)) {
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ code: "NOT_FOUND" }));
  });

  // Site A demo storefront server (distinct origin!)
  const serverA = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", `http://127.0.0.1:${portA}`).pathname;
    if (pathname === "/" || pathname === "/index.html") {
      let html = readFileSync(path.join(ROOT, "demo-site-a/index.html"), "utf8");
      html = html.replace(
        "http://127.0.0.1:8888/.netlify/functions",
        `http://127.0.0.1:${portB}/.netlify/functions`
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }
    if (pathname === "/demo-catalog.json") {
      serveStaticFile(res, path.join(ROOT, "backend/data/review/catalog.json"));
      return;
    }
    if (pathname.startsWith("/widget/")) {
      const rel = pathname.replace(/^\/widget\//, "");
      const builtPath = path.resolve(ROOT, "public/widget", rel);
      const srcPath = path.resolve(ROOT, "frontend/widget", rel);
      if (serveStaticFile(res, builtPath) || serveStaticFile(res, srcPath)) return;
    }
    const cleanRel = pathname.replace(/^\/+/, "");
    const demoPath = path.resolve(ROOT, "demo-site-a", cleanRel);
    if (demoPath.startsWith(path.resolve(ROOT, "demo-site-a")) && serveStaticFile(res, demoPath)) {
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  await Promise.all([
    new Promise<void>((resolve) => serverB.listen(portB, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => serverA.listen(portA, "127.0.0.1", resolve))
  ]);

  return {
    serverA,
    serverB,
    runtime,
    urlA: `http://127.0.0.1:${portA}`,
    urlB: `http://127.0.0.1:${portB}`,
    async close() {
      await Promise.all([
        new Promise<void>((resolve) => serverA.close(() => resolve())),
        new Promise<void>((resolve) => serverB.close(() => resolve()))
      ]);
      await runtime.close();
    }
  };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith("dev-local.ts");
if (isCli) {
  startDualOriginServers()
    .then(({ urlA, urlB, runtime }) => {
      console.log(`Site A (Demo Storefront): ${urlA}`);
      console.log(`Site B (Chatbot API):     ${urlB}`);
      console.log(`DB engine: ${runtime.databaseKind} | Catalog mode: ${runtime.config.catalogMode} | LLM enabled: ${runtime.config.llmEnabled}`);
    })
    .catch((err) => {
      console.error("Không thể khởi chạy máy chủ local:", err);
      process.exit(1);
    });
}
