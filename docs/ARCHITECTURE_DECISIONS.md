# Quyết định kiến trúc triển khai Luna Chatbot MVP

Tài liệu ghi nhận các quyết định điều chỉnh so với bản kế hoạch v3 (§5, §10) để phù hợp với phương án **hai tài khoản Netlify độc lập** đã chốt tại G0 (`docs/Luna_G0.md` §4) và nhiệm vụ bàn giao MVP.

## 1. Tóm tắt thay đổi so với v3 bản gốc

| Hạng mục | Bản v3 gốc | Quyết định triển khai MVP hiện tại | Lý do |
|---|---|---|---|
| Runtime backend (Site B) | Python FastAPI trên Render | **TypeScript + Node.js + Netlify Functions v2** trên tài khoản Netlify B | Không yêu cầu chạy thêm Render hay FastAPI để vận hành MVP; gom API + trang kiểm thử Site B trên một dự án Netlify độc lập |
| Kết nối Site A → Site B | Netlify `_redirects` proxy `200 /api/*` | **Trình duyệt gọi HTTPS trực tiếp** từ `https://denhocluna.netlify.app` sang `https://<site-b>.netlify.app/.netlify/functions/*` | Hai site thuộc hai team Netlify khác nhau; Netlify không hỗ trợ rewrite nội bộ chéo team |
| CORS | FastAPI CORSMiddleware | `src/server/http/cors.ts` chỉ cho phép chính xác `https://denhocluna.netlify.app` ở production; tách riêng `DEV_ALLOWED_ORIGINS` (tắt hoàn toàn khi `APP_ENV=production`) | Chặn origin lạ, hỗ trợ `OPTIONS`, `Authorization`, `Content-Type`, gắn `Cache-Control: private, no-store` kể cả khi trả lỗi |
| Lưu trữ dùng chung | PostgreSQL (Render/Supabase) | **PostgreSQL trên Supabase** qua `pg.Pool` (`DATABASE_URL`), migration phiên bản tại `supabase/migrations/001_luna_mvp.sql` + bật RLS khóa truy cập anon | Serverless Functions không giữ trạng thái trong RAM giữa các lượt; dùng chung DB cho phiên, chống trùng, quota và snapshot |
| Môi trường test PostgreSQL | Yêu cầu dựng Postgres ngoài | Dùng **`@electric-sql/pglite`** (PostgreSQL thật chạy trên WASM) cho unit/eval/local demo khi chưa có `DATABASE_URL`; **chặn hoàn toàn ở production** | Cho phép chạy kiểm thử SQL thật (`FOR UPDATE`, `UNIQUE`, `JSONB`, migration) ngay từ bản clone sạch không cần bí mật |
| Script Python G0 | G0 scripts | **Giữ nguyên** `backend/sync_luna.py`, `backend/check_deepseek.py`, `backend/test_g0.py` + bổ sung `scripts/sync-catalog.ts` | Bảo toàn 100% kiểm thử G0 hiện có và tương thích chéo quy tắc tạo `variant_id` giữa Python, TypeScript và widget |
| Trang thử Site A | Sửa trực tiếp site A | Tạo riêng `demo-site-a/` tái hiện đúng `#sp/<id>`, `#pdOpts [data-po][aria-pressed="true"]` và thanh mua hàng mobile | Không sửa website đang bán, không sao chép toàn bộ website để phát hành |
| Phạm vi ngoài MVP | §14 v3 | **Giữ nguyên ngoài phạm vi MVP** | Không làm live chat nhân viên, API Zalo, tra cứu/tạo đơn, thanh toán, hoàn tiền, đa kênh hay tư vấn từ ảnh |

## 2. Quy tắc bất biến đã thực thi trong mã nguồn

1. **Dữ liệu bán hàng**: Chỉ đọc `GET ?products=1`, không gọi `POST` đơn hàng. Lọc theo cấp biến thể (`variants.category`), đảm bảo `26294477380:cu-sac` là phụ kiện và không lọt vào tìm kiếm đèn học dưới 100k; `43159104220:dong-ho-remote` lấy đúng `152.150đ`.
2. **Độ mới (Freshness)**: Đọc `backend/data/freshness.json`. Ở chế độ `refresh_per_turn` với `if_refresh_fails: null`, nếu nguồn lỗi/timeout thì fail-closed (`503 CATALOG_UNAVAILABLE`), không dùng giá chưa xác minh để kết luận.
3. **Tài liệu đã duyệt**: `data/approved/knowledge.json` khởi đầu rỗng. `backend/data/review/policies.review.json` và các cam kết Shopee/sàn tuyệt đối không được tự động phê duyệt.
4. **Zalo tắt mặc định**: `CONTACT_CONFIG_SOURCE` để trống. Khi khách xin gặp người hoặc tra đơn, trả `unknown / no_contact` kèm tóm tắt câu hỏi trung lập đã lọc PII, không lấy hotline mẫu.
5. **DeepSeek qua FPT**: Endpoint `https://token-api.fpt.ai/v1/chat/completions`, model `DeepSeek-V4.1-Flash-1214`, `stream=false`, `chat_template_kwargs.thinking=false`, `json_schema`, trần 2 lần gọi/tin nhắn, 12 giây toàn lượt, lọc PII trước khi gửi và khóa chỉ nằm phía server.

## 3. Modular Monolith

Mã nguồn Site B dùng sáu module trong [src/modules](../src/modules). [Runtime](../src/server/runtime.ts) khởi tạo các module cho mỗi tiến trình. Dùng PostgreSQL cho trạng thái cần chia sẻ giữa các Functions. Không có lời gọi HTTP giữa các module.

- Để sửa một tính năng, bắt đầu từ `index.ts` của module sở hữu. Ví dụ, [interactions](../src/modules/interactions/index.ts) nhận `GrantReader` do [conversation](../src/modules/conversation/index.ts) cung cấp. Dữ liệu kiểm tra hành động được giới hạn theo phiên và lượt. SQL ghi feedback và events nằm trong interactions.
- [Điều phối lượt](../src/modules/chat/handleTurn.ts) nhận quyền xử lý, tạo một `TurnContext`, xử lý ý định ưu tiên, giải quyết tham chiếu rồi chọn tuyến. Khi M2 chuyển về M1, cả hai dùng chung ngân sách. Chỉ bộ điều phối gọi thao tác hoàn tất lượt. Giữ các lệnh cập nhật lượt, trạng thái và thống kê thiếu dữ kiện trong cùng giao dịch.
- [Quy tắc phụ thuộc](../scripts/boundaries.ts) kiểm tra import, re-export, kiểu, đường dẫn động, chu trình và tên bảng trong các câu SQL tĩnh phổ biến. Xem [bảng sở hữu](MODULAR_MONOLITH_PLAN.md#3-kiến-trúc-đích) khi thêm bảng. Bộ kiểm tra tĩnh không phân tích mọi câu SQL sinh động. Các test đơn vị có thể kiểm tra trực tiếp thành phần nội bộ.
- Giữ dữ liệu trao đổi trong `src/contracts`. Kiểu tài liệu, cấu hình độ mới và cấu hình liên hệ thuộc về module cung cấp chúng. Khi thêm API, chỉ xuất các thao tác cần dùng qua `index.ts`.

### Kiểm tra thay đổi

Chạy với [môi trường ngoại tuyến](SINGLE_AGENT.md#kiểm-tra-tại-máy-phát-triển). Bước kiểm tra đóng gói dùng Python 3.12 và thư viện Netlify đã khóa phiên bản, không cần token triển khai.

| Lệnh | Mục đích |
|---|---|
| `npm run check:boundaries` | Kiểm tra nhanh ranh giới trước khi chạy bộ test |
| `npm run verify` | Ranh giới, TypeScript, ESLint, build, G0, Vitest và 100 ca đánh giá tự động |
| `npm run benchmark:m1-m2` | So sánh M1 với M2 và từng lượt với [mốc e3299df](../evals/modular-baseline.json) |
| `npm run test:e2e` | Widget demo trên hai origin local, desktop và mobile |
| `npm run test:bundles` | Tạo tám gói Netlify từ cấu hình trong repo, đối chiếu tệp dữ liệu và kiểm tra tệp nhạy cảm trong gói |

Mốc benchmark gồm 40 lượt mô phỏng, đánh số theo ca, chế độ và lượt. Mỗi lượt lưu các chỉ số và mã băm của phản hồi cùng trạng thái. Script chuẩn hóa ID ngẫu nhiên của phiên và lượt, bỏ thời gian chạy khỏi phép so sánh. Khi cố ý đổi nghiệp vụ, đối chiếu nội dung và lý do thay đổi trước khi sửa riêng các dòng mốc bị ảnh hưởng. M1 ở BM-11 vốn thiếu câu hỏi làm rõ kiểu lắp.
