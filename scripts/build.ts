import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const ROOT = process.cwd();
const PUBLIC_DIR = path.join(ROOT, "public");
const PUBLIC_WIDGET_DIR = path.join(PUBLIC_DIR, "widget");
const SITE_A_BUNDLE_DIR = path.join(ROOT, "dist", "site-a-embed");
const SITE_B_PLACEHOLDER =
  (process.env.PUBLIC_SITE_B_ORIGIN || "https://YOUR-LUNA-CHATBOT-SITE-B.netlify.app").replace(
    /\/+$/,
    ""
  );

async function build(): Promise<void> {
  rmSync(PUBLIC_DIR, { recursive: true, force: true });
  rmSync(SITE_A_BUNDLE_DIR, { recursive: true, force: true });
  mkdirSync(PUBLIC_WIDGET_DIR, { recursive: true });
  mkdirSync(SITE_A_BUNDLE_DIR, { recursive: true });

  // 1. Copy Site B static status console into public/ (strictly safe static assets only)
  copyFileSync(path.join(ROOT, "frontend/site-b/index.html"), path.join(PUBLIC_DIR, "index.html"));
  copyFileSync(path.join(ROOT, "frontend/site-b/site-b.css"), path.join(PUBLIC_DIR, "site-b.css"));
  copyFileSync(path.join(ROOT, "frontend/site-b/site-b.js"), path.join(PUBLIC_DIR, "site-b.js"));

  // 2. Bundle Widget ESM + CSS with esbuild for Site B public/widget and Site A dist/site-a-embed
  await esbuild.build({
    entryPoints: [path.join(ROOT, "frontend/widget/luna-widget.js")],
    bundle: true,
    format: "esm",
    target: ["es2022"],
    minify: true,
    sourcemap: false,
    outfile: path.join(PUBLIC_WIDGET_DIR, "luna-widget.js")
  });

  await esbuild.build({
    entryPoints: [path.join(ROOT, "frontend/widget/luna-widget.css")],
    bundle: true,
    minify: true,
    outfile: path.join(PUBLIC_WIDGET_DIR, "luna-widget.css")
  });

  copyFileSync(
    path.join(ROOT, "frontend/widget/luna-client.mjs"),
    path.join(PUBLIC_WIDGET_DIR, "luna-client.mjs")
  );

  // 3. Produce Site A ready-to-embed static bundle + exact HTML snippet
  copyFileSync(
    path.join(PUBLIC_WIDGET_DIR, "luna-widget.js"),
    path.join(SITE_A_BUNDLE_DIR, "luna-widget.js")
  );
  copyFileSync(
    path.join(PUBLIC_WIDGET_DIR, "luna-widget.css"),
    path.join(SITE_A_BUNDLE_DIR, "luna-widget.css")
  );
  copyFileSync(
    path.join(PUBLIC_WIDGET_DIR, "luna-client.mjs"),
    path.join(SITE_A_BUNDLE_DIR, "luna-client.mjs")
  );

  const siteBLineNote = SITE_B_PLACEHOLDER.includes("YOUR-LUNA-CHATBOT-SITE-B")
    ? "  2. Thay YOUR-LUNA-CHATBOT-SITE-B bằng tên miền Site B thực tế sau khi deploy."
    : `  2. Đã cấu hình sẵn trỏ về Site B: ${SITE_B_PLACEHOLDER}`;

  const snippet = `<!-- =========================================================================
  Luna Chatbot Widget — Đoạn nhúng cho index.html của Site A (https://denhocluna.netlify.app)
  1. Chép 2 tệp luna-widget.css và luna-widget.js vào thư mục publish của Site A (ví dụ /luna/).
${siteBLineNote}
  3. KHÔNG dùng _redirects proxy 200 từ Site A sang Site B (hai team Netlify khác nhau).
  4. KHÔNG sửa giỏ hàng, thanh toán hay Apps Script POST đơn hàng của Site A.
  5. Để tắt khẩn cấp widget, đổi luna-chat-enabled thành "false".
========================================================================= -->

<!-- Đặt trong <head> của Site A -->
<meta name="luna-api" content="${SITE_B_PLACEHOLDER}/.netlify/functions">
<meta name="luna-chat-enabled" content="true">
<link rel="stylesheet" href="/luna/luna-widget.css">

<!-- Đặt ngay trước </body> của Site A -->
<script type="module" src="/luna/luna-widget.js"></script>
`;
  writeFileSync(path.join(SITE_A_BUNDLE_DIR, "EMBED_SNIPPET.html"), snippet, "utf8");

  // 4. Verify all Netlify Functions bundle cleanly with esbuild (no missing imports)
  const functionNames = [
    "sessions",
    "sessions-current",
    "chat",
    "events",
    "feedback",
    "health-live",
    "health-ready",
    "contact-config"
  ];
  await esbuild.build({
    entryPoints: functionNames.map((n) => path.join(ROOT, `netlify/functions/${n}.ts`)),
    bundle: true,
    platform: "node",
    format: "esm",
    target: ["node20"],
    external: ["@electric-sql/pglite", "pg-native"],
    outdir: path.join(ROOT, "dist", "functions-check"),
    write: false
  });

  console.log("Build thành công: public/ (Site B) + dist/site-a-embed/ (gói nhúng Site A).");
}

build().catch((err) => {
  console.error("Lỗi build:", err);
  process.exit(1);
});
