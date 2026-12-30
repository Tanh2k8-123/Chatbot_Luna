# Luna Chatbot MVP

[CI/CD và quy trình quay lui Site B](docs/CD_RUNBOOK.md) · [Kế hoạch triển khai](docs/CD_PLAN.md)

**Backend Modular Monolith** · [Sơ đồ, trách nhiệm từng module và kế hoạch chuyển đổi](docs/MODULAR_MONOLITH_PLAN.md) · [Quy tắc sửa mã và kiểm tra](docs/ARCHITECTURE_DECISIONS.md#3-modular-monolith)

**Bản nâng cấp Single Agent** · [Hướng dẫn chạy thử, đối chứng M1/M2 và quay lui](docs/SINGLE_AGENT.md). Site Netlify `tanhchatbot` ưu tiên M2 khi đã bật DeepSeek qua FPT. Đặt `SINGLE_AGENT_ENABLED=false` để dùng M1. Chạy `npm run benchmark:m1-m2` để thử cả hai chế độ ngoại tuyến.

Trợ lý tư vấn đèn học, đèn ngủ và phụ kiện cho website bán hàng **Luna** (`https://denhocluna.netlify.app`), triển khai theo mô hình **hai tài khoản Netlify độc lập**:

- **Site A (Tài khoản Netlify A — website hiện hữu)**: giữ nguyên HTML, giỏ hàng và luồng đặt hàng Google Apps Script. Chỉ nhúng gói widget tĩnh gọn (`luna-widget.css`, `luna-widget.js`) và thẻ `<meta name="luna-api">` trỏ HTTPS trực tiếp sang Site B. **Không** dùng `_redirects` rewrite 200 từ A sang B.
- **Site B (Tài khoản Netlify B — repo này)**: chạy **TypeScript + Node.js + Netlify Functions v2**, kết nối **PostgreSQL (Supabase)** cho phiên, trạng thái, chống trùng, phản hồi, sự kiện và hạn mức dùng chung; gọi **DeepSeek-V4.1-Flash-1214** qua **FPT AI** hoàn toàn phía server.

---

## 1. Sơ đồ kiến trúc triển khai (2 tài khoản Netlify)

```mermaid
flowchart LR
    U["Khách hàng (Desktop / Mobile)"] <--> A["Site A · https://denhocluna.netlify.app\n(Widget tĩnh + #sp/ID + #pdOpts)"]
    A -->|"HTTPS trực tiếp + CORS chặt\n(Bearer session_token)"| B["Site B · https://<site-b>.netlify.app\n(/.netlify/functions/*)"]
    B <--> DB[("Supabase PostgreSQL\nPhiên, lượt, chống trùng,\nquota, snapshot catalog")]
    B -->|"GET ?products=1\n(Chỉ đọc, không gọi POST đơn)"| GAS["Google Apps Script\nFeed sản phẩm dùng chung"]
    B -->|"POST /v1/chat/completions\nDeepSeek-V4.1-Flash-1214\n(đã lọc PII, thinking=false)"| FPT["FPT AI Token Factory"]
    B --> K["data/approved/knowledge.json\n(Chỉ tài liệu web đã duyệt)"]
    U -.->|"Tự mở & tự gửi\n(khi Zalo được duyệt bật)"| Z["Zalo của shop\n(Tùy cấu hình từng môi trường)"]
```

Xem thêm các quyết định điều chỉnh so với kế hoạch v3 gốc tại [docs/ARCHITECTURE_DECISIONS.md](docs/ARCHITECTURE_DECISIONS.md), báo cáo đối chiếu G0 tại [docs/Luna_G0.md](docs/Luna_G0.md) và đặc tả nghiệp vụ tại [docs/Luna_Chatbot_Plan_Architecture_Technical_v3.md](docs/Luna_Chatbot_Plan_Architecture_Technical_v3.md).

---

## 2. Cấu trúc dự án

| Thư mục / Tệp | Vai trò |
|---|---|
| `netlify/functions/` | 8 Netlify Functions v2 của Site B: `sessions`, `sessions-current`, `chat`, `events`, `feedback`, `health-live`, `health-ready`, `contact-config` |
| `src/server/` | `runtime.ts` nối các module. `http/` xử lý CORS, request, response và từng endpoint. |
| `src/contracts/` | JSON API, trạng thái hội thoại và cấu trúc sản phẩm dùng chung |
| `src/modules/chat/` | `handleTurn.ts` điều phối lượt. `understanding/` phân tích câu hỏi, `direct/` xử lý M1, `agent/` điều phối M2, `response/` kiểm chứng và dựng nội dung. |
| `src/modules/conversation/` | Phiên, lượt, chống trùng, phát lại và thống kê thiếu dữ kiện trong giao dịch hoàn thành lượt |
| `src/modules/interactions/` | Phản hồi, sự kiện và kiểm tra quyền hành động theo lượt |
| `src/modules/catalog/` | Đọc feed, chuẩn hóa, xác minh độ mới, tìm kiếm và lưu snapshot |
| `src/modules/knowledge/`, `src/modules/contact/` | Tài liệu đã duyệt và hành động liên hệ theo cấu hình |
| `src/platform/` | Cấu hình, PostgreSQL, lọc dữ liệu riêng tư, FPT và hạn mức, giới hạn tần suất |
| `frontend/widget/` | Mã nguồn widget tiếng Việt đồng bộ phong cách Luna (`luna-client.mjs`, `luna-widget.js`, `luna-widget.css`) |
| `frontend/site-b/` | Trang kiểm tra sức khỏe tĩnh build vào `public/` của Site B |
| `demo-site-a/` | Trang demo Site A riêng (không publish lên Site B) tái hiện `#sp/<id>`, `#pdOpts` và thanh mua hàng mobile để test 2 origin |
| `supabase/migrations/` | Migration SQL có phiên bản (`001_luna_mvp.sql`) kèm bật RLS khóa truy cập công khai |
| `data/approved/` | Kho tài liệu web đã duyệt (`knowledge.json` khởi đầu rỗng) và mẫu cấu hình Zalo đang tắt (`contact.disabled.json`) |
| `backend/` | Giữ nguyên các script Python G0 (`sync_luna.py`, `check_deepseek.py`, `test_g0.py`), `freshness.json` và thư mục chờ duyệt `data/review/` |
| `web-integration/` | Giữ nguyên mẫu kết nối & test G0 (`luna-api.mjs`, `netlify-cors.mjs`, `test-luna-api.mjs`) |
| `evals/` | Đủ **100 ca đánh giá**: 24 ca OD (`Luna_Eval_Outside_Docs_v3.json`), 16 ca tích hợp (`Luna_Eval_Zalo_DeepSeek_v3.json`), 45 ca hồi quy (`cases_dev_45.json`) và **15 ca nghiệm thu tách riêng** (`cases_acceptance_15.json`) |
| `tests/` | Unit/integration test Vitest (PostgreSQL PGlite, CORS, quota, mock FPT, widget) và E2E trình duyệt thật Playwright (`tests/e2e/run_playwright_e2e.py`) |

---

## 3. Chạy mới từ bản clone sạch

Yêu cầu môi trường: **Node.js >= 20** (đã kiểm thử trên Node 24), **Python 3.12** (cho script G0 & Playwright E2E).

```powershell
# 1. Cài đặt phụ thuộc theo lockfile
npm ci
python -m pip install -r backend/requirements.txt

# 2. Tạo tệp .env local từ mẫu (tùy chọn — chạy demo offline không cần khóa thật)
Copy-Item .env.example .env

# 3. Kiểm tra kiểu, lint và build gói public/ (Site B) + dist/site-a-embed/ (Site A)
npm run typecheck
npm run lint
npm run build

# 4. Chạy toàn bộ kiểm thử (G0 Python + G0 Node + Vitest PostgreSQL/CORS/FPT Mock + 100 ca Eval)
npm test

# 5. Chạy kiểm thử trình duyệt thật Desktop (1280x800) & Mobile (390x844) giữa 2 origin
npm run test:e2e
```

### Khởi chạy demo 2 origin ở local

```powershell
npm run build
npm run dev:local
```

Sau khi chạy lệnh trên:
- **Site A (Demo Storefront)**: mở `http://127.0.0.1:4173` (thử chọn mẫu `#sp/43159104220` → biến thể `Đồng hồ + Remote`, mở nút **Tư vấn đèn Luna**).
- **Site B (Chatbot API & Health Console)**: mở `http://127.0.0.1:8888`.
- Mặc định `dev:local` dùng `CATALOG_MODE=fixture` (snapshot G0) và PostgreSQL cục bộ PGlite để chạy ngay không cần kết nối ngoài. Để thử gọi feed Google Apps Script thật ở local: `$env:CATALOG_MODE="live"; npm run dev:local`.

---

## 4. Cấu hình PostgreSQL (Supabase) & Migration

1. Tạo dự án trên **Supabase** và lấy chuỗi kết nối PostgreSQL (`DATABASE_URL`, khuyến nghị dùng **Transaction Pooler** cổng `6543` hoặc Direct URL với SSL cho Netlify Functions).
2. Đặt `DATABASE_URL` trong biến môi trường máy chủ (tuyệt đối **không** đưa vào frontend hoặc commit lên Git).
3. Chạy migration một lần theo phiên bản trước khi mở lưu lượng:

```powershell
$env:DATABASE_URL="postgresql://USER:PASSWORD@HOST:6543/postgres?sslmode=require"
npm run db:migrate
```

Hoặc dán trực tiếp nội dung tệp [supabase/migrations/001_luna_mvp.sql](supabase/migrations/001_luna_mvp.sql) vào **Supabase SQL Editor** để chạy.

Migration tự động tạo đủ 9 bảng (`conversations`, `turns`, `feedback`, `events`, `knowledge_gaps_daily`, `usage_daily`, `rate_limit_windows`, `llm_quota_leases`, `catalog_snapshots`) cùng `schema_migrations`, và **bật Row Level Security (RLS)** không tạo policy công khai để chặn truy cập trực tiếp qua Supabase `anon` key.

---

## 5. Biến môi trường

Xem đầy đủ giá trị công khai/placeholder tại [.env.example](.env.example).

| Nhóm | Biến | Yêu cầu bảo mật & lưu ý |
|---|---|---|
| Môi trường | `APP_ENV`, `CHAT_ENABLED` | Production đặt `APP_ENV=production`. Khi `APP_ENV=production`, `DEV_ALLOWED_ORIGINS` và `CATALOG_MODE=fixture` tự động bị vô hiệu hóa |
| Cơ sở dữ liệu | `DATABASE_URL` | **Bí mật server**. Bắt buộc khi `APP_ENV=production` |
| Ký & bảo vệ phiên | `PAYLOAD_HMAC_KEY` | **Bí mật server** (>= 32 byte ngẫu nhiên) để băm `session_token` và tính fingerprint chống trùng |
| CORS | `ALLOWED_ORIGINS`, `DEV_ALLOWED_ORIGINS` | Production chỉ đặt `https://denhocluna.netlify.app` |
| Catalog | `CATALOG_SOURCE`, `CATALOG_MODE`, `SOURCE_FRESHNESS_CONFIG` | Chỉ gọi `GET ?products=1`. Mặc định đọc `backend/data/freshness.json` |
| Tri thức & Zalo | `APPROVED_KNOWLEDGE_PATH`, `CONTACT_CONFIG_SOURCE`, `GENERAL_GUIDANCE_ENABLED` | Để trống `CONTACT_CONFIG_SOURCE` khi Zalo đang tắt |
| DeepSeek FPT | `LLM_ENABLED`, `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_OUTPUT_MODE`, `LLM_THINKING`, `LLM_SYNTHESIS_ENABLED` | `LLM_API_KEY` là **bí mật server**, tắt `LLM_ENABLED=false` cho tới khi kiểm tra staging xong |
| Single Agent | `SINGLE_AGENT_ENABLED=false` | Bật M2 cần thêm `LLM_ENABLED=true` và cấu hình FPT phía máy chủ. Trình duyệt không có quyền bật cờ. |
| Ngân sách & giới hạn | `LLM_RPM_BUDGET`, `LLM_TPM_BUDGET`, `DAILY_REQUEST_LIMIT`, `DAILY_BUDGET`, `MAX_MODEL_CALLS_PER_TURN=2`, `MAX_TOOL_CALLS_PER_TURN=4`, `MAX_PARALLEL_TOOLS=2`, `TURN_DEADLINE_SECONDS=12`, `MODEL_TIMEOUT_SECONDS=5`, `TOOL_TIMEOUT_MS=1500` | Không tự nâng trần quá cấu hình pilot |

---

## 6. Đồng bộ Catalog, Duyệt Chính sách & Cấu hình Zalo

### Đồng bộ catalog (chỉ đọc `GET ?products=1`)

```powershell
# Kiểm tra và xuất bản ứng viên bằng Python G0 (không ghi đè thư mục review)
python backend/sync_luna.py --output backend/data/candidate

# Hoặc đồng bộ & xác thực bằng TypeScript (thêm --save-db để lưu snapshot nguyên tử vào PostgreSQL)
npm run catalog:sync
```

- Khi chủ shop chưa duyệt thời hạn cache giá, `backend/data/freshness.json` giữ `"price_vnd": {"mode": "refresh_per_turn", "if_refresh_fails": null}`. Nếu nguồn lỗi hoặc timeout, API trả `503 CATALOG_UNAVAILABLE` (fail-closed), không lấy giá cũ hoặc giá từ tệp thử nghiệm.
- Khi chủ shop duyệt TTL dùng lại giá từ snapshot đã đồng bộ nền, cập nhật `mode: "ttl_cache"` và `max_age_seconds` trong `freshness.json` rồi chạy định kỳ `npm run catalog:sync -- --save-db`.

### Duyệt chính sách website

- Các tệp trong `backend/data/review/` (như `policies.review.json`) và cam kết sàn Shopee **bị cách ly hoàn toàn**, hệ thống không bao giờ đọc làm chính sách web.
- Khi chủ shop xác nhận chính sách chính thức cho website (phí ship, thanh toán, kiểm hàng, đổi trả, bảo hành, hướng dẫn sử dụng theo biến thể, thông báo an toàn điện), bổ sung tài liệu có đủ `document_id`, `sales_channel: "web"`, `approved_at`, `effective_from`, `effective_to`, `version`, `applicable_product_ids/variant_ids` vào `data/approved/knowledge.json`, chạy lại `npm test` rồi mới phát hành.

### Bật / thu hồi liên hệ Zalo

- Liên hệ tắt mặc định khi `CONTACT_CONFIG_SOURCE` trống. Repo có `data/approved/contact.approved.json`. Kiểm tra phiên bản và trạng thái thực tế theo từng môi trường.
- Khi chủ shop cung cấp số Zalo thật (và liên kết đã thử trên mobile/desktop), tạo tệp cấu hình công khai có `version`, `approved: true`, `phone`, `url` (hoặc `null` nếu chỉ dùng số), `valid_until`, xuất cùng phiên bản cho Site B (`CONTACT_CONFIG_SOURCE`) và Site A (`window.LUNA_CONTACT_CONFIG`).
- Để thu hồi số cũ: xóa/cập nhật tệp cấu hình, đặt `revoked_at` hoặc để trống `CONTACT_CONFIG_SOURCE`, xóa cache phát hành của cả Site A và Site B.

---

## 7. Nhúng vào Site A & Triển khai Site B (Netlify)

### Nhúng gói widget vào Site A (`https://denhocluna.netlify.app`)

1. Chạy `npm run build` để sinh thư mục `dist/site-a-embed/` gồm `luna-widget.css`, `luna-widget.js` và hướng dẫn `EMBED_SNIPPET.html`.
2. Sao chép `luna-widget.css` và `luna-widget.js` vào thư mục tĩnh của Site A (ví dụ `/luna/`).
3. Thêm đúng đoạn nhúng trong `dist/site-a-embed/EMBED_SNIPPET.html` vào `index.html` của Site A, thay `YOUR-LUNA-CHATBOT-SITE-B` bằng tên miền Site B thật:

```html
<!-- Trong <head> của Site A -->
<meta name="luna-api" content="https://YOUR-LUNA-CHATBOT-SITE-B.netlify.app/.netlify/functions">
<meta name="luna-chat-enabled" content="true">
<link rel="stylesheet" href="/luna/luna-widget.css">

<!-- Trước </body> của Site A -->
<script type="module" src="/luna/luna-widget.js"></script>
```

4. **Không** thêm quy tắc proxy `200` trong `_redirects` của Site A để gọi Site B. Không chỉnh sửa giỏ hàng hay nút đặt hàng của Site A.

### Triển khai Site B trên tài khoản Netlify B

1. Tạo site mới trên **tài khoản Netlify B**, kết nối repo `Chatbot_Luna` (sau khi PR được chủ sở hữu duyệt merge).
2. Cấu hình build lấy tự động từ [netlify.toml](netlify.toml):
   - Build command: `npm run build`
   - Publish directory: `public` (chỉ chứa trang trạng thái và asset đã build — tuyệt đối không publish `src/`, `backend/`, `data/review/`, `.env`)
   - Functions directory: `netlify/functions`
3. Khai báo đầy đủ biến môi trường phía server trên Netlify B (`APP_ENV=production`, `DATABASE_URL`, `PAYLOAD_HMAC_KEY`, `ALLOWED_ORIGINS=https://denhocluna.netlify.app`, `LLM_ENABLED=false` ban đầu).
4. Xác minh sau deploy:
   - `GET https://<site-b>.netlify.app/.netlify/functions/health-live` → `200 {"status":"ok"}`
   - `GET https://<site-b>.netlify.app/.netlify/functions/health-ready` → `200 {"status":"ready",...}`
   - Kiểm tra Network trên Site A thấy `OPTIONS` (204) và `POST` trả JSON kèm `Access-Control-Allow-Origin: https://denhocluna.netlify.app`, `Cache-Control: private, no-store`, không có `LLM_API_KEY` ở trình duyệt.

---

## 8. Quy trình Rollback & Xử lý sự cố

| Sự cố | Thao tác nhanh |
|---|---|
| Lỗi FPT / vượt hạn mức AI | Đặt `LLM_ENABLED=false` trên Netlify B → luồng tra cứu trực tiếp 0-LLM và thẻ liên hệ (nếu bật) vẫn hoạt động bình thường |
| Sai giá hoặc lỗi nguồn catalog | Đặt `CHAT_ENABLED=false` trên Netlify B hoặc cô lập nguồn; `freshness.json` fail-closed sẵn sẽ tự ngừng báo giá lỗi |
| Cần tắt widget trên Site A ngay | Đổi `<meta name="luna-chat-enabled" content="false">` trên Site A (không ảnh hưởng giỏ hàng/checkout) |
| Rollback code Site B | Dùng tính năng **Publish previous deploy** trên Netlify B |
| Rollback DB | Không xóa cột tương thích ngược trong migration; dùng Point-in-Time Recovery / Backup của Supabase khi cần khôi phục dữ liệu |

---

## 9. Cách thử DeepSeek thật ở môi trường Staging

**Không bật gọi thật ở máy dev khi chưa có khóa và hạn mức được duyệt.** Khi đã có khóa FPT staging:

1. Đặt biến môi trường phía server (hoặc `backend/.env` cục bộ đã được `.gitignore`):
   - `LLM_ENABLED=true`
   - `LLM_PROVIDER=fpt`
   - `LLM_BASE_URL=https://token-api.fpt.ai/v1`
   - `LLM_MODEL=DeepSeek-V4.1-Flash-1214`
   - `LLM_API_KEY=<server-key>`
   - `LLM_RPM_BUDGET`, `LLM_TPM_BUDGET`, `DAILY_REQUEST_LIMIT`, `DAILY_BUDGET` theo hạn mức tài khoản.
2. Kiểm tra hợp đồng 1 lượt tối giản bằng câu giả lập:
   ```powershell
   python backend/check_deepseek.py --live
   ```
3. Kiểm tra đầu cuối trên staging bằng bộ câu đại diện (phủ định, nhiều ý, so sánh), đối chiếu log `latency_ms`, `input_tokens`, `output_tokens`, `usage_daily` và xác nhận không ghi dữ liệu cá nhân hay `reasoning`.

---

## 10. Trạng thái kiểm chứng (Phân tách rõ Đã đo · Mô phỏng · Chưa kiểm chứng)

- **Đã đo và kiểm chứng thực tế trên máy cục bộ**:
  - Đối chiếu nguồn Google Apps Script `GET ?products=1` thật (`200 OK`, 13 sản phẩm, 42 biến thể khớp mốc G0).
  - Bộ kiểm thử G0 gốc (`python backend/test_g0.py`, `python backend/check_deepseek.py`, `node web-integration/test-luna-api.mjs`).
  - `tsc --noEmit`, `eslint`, `npm run build` (xác nhận không rò rỉ tệp nội bộ vào `public/`).
  - Unit & integration test trên **PostgreSQL thật (PGlite)** chạy đúng migration `001_luna_mvp.sql` (phiên, chống trùng, cách ly phiên, CORS production/dev, rate limit, quota lease, atomic catalog snapshot).
  - Kiểm thử trình duyệt thật **Playwright Chromium** trên Desktop (`1280×800`) và Mobile (`390×844`) giữa 2 origin độc lập (`127.0.0.1:4175` → `127.0.0.1:8890`): chọn biến thể `#sp/43159104220`, giữ ngữ cảnh qua F5, tab độc lập cách ly, thử lại giữ nguyên `client_message_id`, thu hồi phiên, Zalo tắt, nút mua hàng mobile không bị che.
- **Chạy bằng Mô phỏng (Mock / Fixture)**:
  - Toàn bộ 100 ca đánh giá (`24 OD + 16 V3 + 45 Dev + 15 Acceptance holdout`) chạy bằng dữ liệu fixture cố định / snapshot G0 và **mock HTTP FPT** (mô phỏng `429 Retry-After`, timeout, JSON sai schema, tool lạ, retry 503). **Không** xem kết quả mock này là bằng chứng model DeepSeek thật đạt chất lượng hội thoại.
- **Chưa kiểm chứng (cần tài khoản / phê duyệt ngoài phạm vi tự động)**:
  - Gọi **FPT DeepSeek-V4.1-Flash-1214 thật** (cần cấu hình và ngân sách được duyệt cho đợt kiểm thử).
  - Kết nối tới instance **Supabase PostgreSQL thật** và deploy thực tế lên **tài khoản Netlify B** cho phiên bản nâng cấp này.
  - Kiểm tra bản nâng cấp với website production **Site A** (`https://denhocluna.netlify.app`).
  - Chấm điểm ngữ nghĩa/diễn đạt bởi **người đánh giá độc lập** cho 15 ca nghiệm thu tách riêng (`evals/cases_acceptance_15.json`).
  - Duyệt nội dung chính sách web, xác nhận cấu hình liên hệ ở môi trường đích và thời hạn cache giá từ chủ shop.
