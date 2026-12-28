# Kế hoạch chuyển Luna Chatbot sang Modular Monolith

**Đã hoàn tất chuyển đổi mã nguồn** · 28/12/2026 · Mốc mã nguồn `e3299df` · Phạm vi Site B (`Chatbot_Luna_repo`)

Các bước kỹ thuật trong lộ trình bên dưới được thực hiện trên cùng cây làm việc. Các số PR là cách chia việc dự kiến. Xem [cách kiểm tra mã hiện tại](ARCHITECTURE_DECISIONS.md#3-modular-monolith).

### Kết quả xác minh sau chuyển đổi

| Hạng mục | Kiểm tra local ngày 28/12/2026 |
|---|---|
| Cấu trúc | 6 module, không còn repository tổng. `check:boundaries` đạt trên 77 tệp TypeScript thuộc mã nguồn, Functions và script. |
| Kiểm thử | TypeScript, ESLint, build, G0, 43/43 Vitest và 100/100 ca tự động đạt. |
| Hành vi | 40/40 lượt mô phỏng khớp mốc trước chuyển đổi, gồm phản hồi, trạng thái và các chỉ số đã lưu. M1 15/16, M2 16/16. |
| Phiên cũ và quay lui | Tạo phiên bằng mã từ `git archive e3299df`, dùng mã mới để phát lại, hỏi giá mẫu thứ hai theo danh sách cũ, đánh giá và ghi sự kiện. Đổi chiều và thử lại. Cả hai chiều đạt trên PGlite dùng chung. Đây là thử nghiệm một lần ngoài CI. |
| Tích hợp | E2E M1 đạt trên desktop và mobile. 8/8 gói Functions tạo được bằng thư viện Netlify ở local, mỗi gói có 4 tệp dữ liệu đã đối chiếu. |

Kết quả trong bảng chỉ áp dụng cho local, chưa bao gồm hai kết nối PostgreSQL riêng, Netlify Preview, production hoặc FPT thật. 15 ca nghiệm thu vẫn cần người độc lập đánh giá.

## 1. Mục tiêu và quyết định chính

Giữ một ứng dụng backend được phát hành cùng phiên bản trên một site Netlify. Tám Functions vẫn là tám điểm vào có thể chạy ở các tiến trình khác nhau. Trong mỗi yêu cầu, các module gọi nhau bằng hàm TypeScript. PostgreSQL tiếp tục giữ trạng thái dùng chung giữa các lần chạy.

Sau chuyển đổi, người sửa cách đồng bộ giá chỉ cần làm việc trong `catalog` và kiểm tra hợp đồng dữ liệu trả về. Người thêm loại phản hồi làm việc trong `interactions`, không cần sửa bộ điều phối chat hay truy vấn bảng hội thoại.

**Giữ nguyên** Site A (`Luna_web`), widget, đường dẫn và JSON API, CORS, xác thực, Supabase, RLS, cấu hình Netlify, nguồn sản phẩm chỉ đọc, mô hình AI, prompt, giới hạn và cờ M1/M2. Không cần migration SQL, dịch vụ mới hay hàng đợi. Phần Python G0 tiếp tục là công cụ kiểm tra. Bản thử nghiệm và thư mục lab ngoài repo nằm ngoài phạm vi.

**Thứ tự đề xuất** là khóa hành vi bằng test, tách một module ít phụ thuộc, chia quyền truy cập dữ liệu rồi mới tách luồng chat. Mỗi bước phải chạy được với widget và các phiên tạo từ bản trước.

## 2. Những chỗ cần xử lý trước khi di chuyển mã

| Vị trí ở mốc ban đầu | Phụ thuộc trước chuyển đổi | Quyết định |
|---|---|---|
| [runtime.ts](../src/server/runtime.ts) và [`handlers.ts` → `server/http/index.ts`](../src/server/http/index.ts) | Một `AppRuntime` truyền cả DB, repository và các service cho handler. Một số handler gọi thẳng repository. | Dùng runtime để khởi tạo và nối các module. Mỗi handler chỉ nhận các hàm cần dùng. |
| [`repository.ts` → `modules/conversation/repository.ts`](../src/modules/conversation/repository.ts) | Một lớp quản lý phiên, lượt, phản hồi, sự kiện, hạn mức và snapshot. | Chuyển từng nhóm SQL về chủ sở hữu. Giữ lớp cũ làm cầu nối tạm thời cho nơi chưa chuyển. |
| [`chatEngine.ts` → `modules/chat/handleTurn.ts`](../src/modules/chat/handleTurn.ts) | `handleTurn` thực hiện từ nhận lượt đến điều phối M1/M2 và lưu kết quả. | Tách vòng đời lượt và phần tạo câu trả lời. Dùng chung một `TurnContext` cho cả lượt. |
| [`referenceResolver.ts` → `modules/chat/understanding/referenceResolver.ts`](../src/modules/chat/understanding/referenceResolver.ts), [`catalog.ts` → `modules/catalog/service.ts`](../src/modules/catalog/service.ts), [`fptClient.ts` → `platform/llm/client.ts`](../src/platform/llm/client.ts) | Đều nhận `LunaRepository` dù mỗi nơi dùng rất ít phương thức. | Thu hẹp kiểu phụ thuộc trước, sau đó thay đối tượng được truyền vào. |
| [`types.ts` → `contracts/index.ts`](../src/contracts/index.ts) | Trộn kiểu sản phẩm, tài liệu, trạng thái phiên và hợp đồng HTTP. | Chuyển kiểu riêng về module sở hữu. Giữ phần dữ liệu trao đổi ổn định ở `contracts/`. |

## 3. Kiến trúc đích

```mermaid
flowchart TD
    A["Widget Site A"] -->|HTTPS| F["8 Netlify Functions"]
    F --> H["HTTP handlers"]
    H --> C["chat · điều phối M1/M2"]
    H --> S["conversation · phiên và lượt"]
    H --> I["interactions · phản hồi và sự kiện"]
    H --> T["contact · thông tin liên hệ"]
    H --> R["rate-limit"]
    I -->|Đọc dữ liệu lượt đã cấp quyền| S
    C --> S
    C --> P["catalog"]
    C --> K["knowledge"]
    C --> T
    C --> L["llm · FPT và hạn mức"]
    P -->|GET| G["Feed sản phẩm"]
    L --> D["DeepSeek qua FPT"]
    S --> DB[("Supabase PostgreSQL")]
    I --> DB
    P --> DB
    L --> DB
    R --> DB
```

Sơ đồ thể hiện chiều gọi chính. Mũi tên tới DB chỉ quyền truy cập các bảng được phân công bên dưới. Kiểm tra kết nối của `health-ready` dùng riêng một hàm `ping`.

### Sáu module nghiệp vụ và hai thành phần hạ tầng có dữ liệu

Tên API dưới đây là đề xuất nội bộ. Các endpoint công khai giữ nguyên.

| Chủ sở hữu | API tối thiểu hoặc trách nhiệm | Bảng hoặc nguồn sở hữu |
|---|---|---|
| `modules/conversation` | Tạo, xác minh, thu hồi phiên. Nhận, đọc theo phiên, hoàn thành và đánh dấu lỗi lượt. Tổng hợp thiếu dữ kiện. | `conversations`, `turns`, `knowledge_gaps_daily` |
| `modules/chat` | `handleTurn`, hiểu câu hỏi, tham chiếu danh sách, gộp điều kiện, chọn M1/M2, kiểm tra dẫn chứng, dựng câu trả lời. | Không có SQL. Gửi kết quả cho `conversation` để ghi. |
| `modules/catalog` | Tải và kiểm tra độ mới, chuẩn hóa biến thể, tìm kiếm, tra chi tiết, đồng bộ snapshot. | `catalog_snapshots`, feed GET, `backend/data/freshness.json` |
| `modules/knowledge` | Tra cứu điều khoản đúng kênh, phiên bản, thời hạn và trạng thái duyệt. | `data/approved/knowledge.json` |
| `modules/contact` | Kiểm tra cấu hình liên hệ, tạo tóm tắt và hành động được phép. | Nguồn cấu hình đã duyệt, mặc định tắt |
| `modules/interactions` | `saveFeedback`, `recordEvent`. Kiểm tra lượt, hành động và phiên bản liên hệ trước khi ghi. | `feedback`, `events` |
| `platform/llm` | Gọi FPT, kiểm tra schema, giới hạn yêu cầu, giữ chỗ và đối soát mức dùng. | `usage_daily`, `llm_quota_leases` |
| `platform/rate-limit` | Đếm theo cửa sổ IP hoặc phiên, dọn dữ liệu giới hạn cũ. | `rate_limit_windows` |

Hạ tầng DB quản lý `schema_migrations`, kết nối và giao dịch. Một DB chung vẫn cho phép giới hạn nơi được viết SQL. Giữ khóa ngoại và hành vi xóa liên quan theo [migration hiện tại](../supabase/migrations/001_luna_mvp.sql).

**Vì sao gộp một số phần?** Phiên và lượt cần cùng khóa và phiên bản. Thống kê thiếu dữ kiện cũng được ghi trong giao dịch hoàn tất lượt. M1 và M2 cùng tạo một loại kết quả và dùng chung ngân sách, nên Agent là một phần bên trong `chat`. Phản hồi và sự kiện cùng cần xác minh lượt thuộc đúng phiên, nên có thể cùng nằm trong `interactions`.

### Cấu trúc thư mục đề xuất

```text
netlify/functions/              Giữ nguyên 8 tên file
src/
  server/
    runtime.ts                  Khởi tạo và nối các API
    http/                       CORS, xác thực đầu vào, handlers theo endpoint
  contracts/                    JSON API, trạng thái lưu trữ và kiểu trao đổi tối thiểu
  modules/
    conversation/               index.ts, repository.ts
    interactions/               index.ts, repository.ts
    catalog/                    index.ts, service.ts, repository.ts, normalize.ts, search.ts
    knowledge/                  index.ts, service.ts
    contact/                    index.ts, service.ts
    chat/
      index.ts
      handleTurn.ts             Vòng đời lượt và điều phối
      context/                  Ngân sách, thời gian, snapshot của lượt
      understanding/            NLU, tham chiếu, điều kiện, router
      direct/                   Các nhóm xử lý M1
      agent/                    Single Agent M2
      tools/                    Các công cụ chỉ đọc
      response/                 Dẫn chứng, thẻ sản phẩm, kết quả
  platform/
    db/  config/  privacy/  llm/  rate-limit/
```

### Quy tắc phụ thuộc có thể kiểm tra tự động

1. Module khác chỉ import qua `index.ts` công khai, kể cả `import type`. Chỉ export hàm khởi tạo, kiểu và thao tác cần thiết. Repository, SQL và client cụ thể nằm bên trong. Nội bộ module có thể dùng đường dẫn tương đối.
2. `chat` được gọi `conversation`, `catalog`, `knowledge`, `contact`. `interactions` chỉ gọi `conversation`. Bốn module còn lại không gọi module nghiệp vụ khác. Chỉ `chat` dùng API gọi LLM. Cấm vòng phụ thuộc và cấm import từ module lên `server`.
3. `contracts` không import từ module, server hay hạ tầng. Chỉ chia sẻ dữ liệu thực sự đi qua ranh giới, ví dụ `ChatResponseBody`, `ConversationState`, `TurnAction`. `platform` không phụ thuộc nghiệp vụ. Đặt logic chọn công cụ và diễn giải kết quả AI trong `chat`.
4. `server/runtime.ts` cấp kết nối cho các hàm khởi tạo cần DB. Handler chỉ nhận API ứng dụng. Script bảo trì dùng API công khai hoặc hàm khởi tạo riêng. Chỉ script migration và bài test DB được truy cập trực tiếp DB ngoài các nơi đã phân công.
5. Dùng TypeScript trong `scripts/check-boundaries.ts`. Phân giải import, re-export và import động bằng chuỗi, kể cả đường dẫn `.js` trỏ đến `.ts`. Kiểm tra đồ thị phụ thuộc, đường dẫn nội bộ và nơi được import DB. Chạy qua lệnh `npm run check:boundaries` trong `verify` và [CI](../.github/workflows/ci.yml) vì CI hiện chạy từng bước riêng.
6. Trong lúc chuyển, liệt kê rõ các cạnh phụ thuộc cũ được phép tạm thời và PR sẽ xóa chúng. CI từ chối cạnh mới ngoài quy tắc. Kiểm tra import không phát hiện mọi câu SQL sai bảng, nên mỗi PR đổi SQL phải đối chiếu bảng sở hữu và có test tích hợp.

## 4. Hai luồng cần bảo toàn

### Một lượt chat

1. Handler kiểm tra CORS, giới hạn đầu vào, token và tần suất như hiện tại. Giữ mốc thời gian bắt đầu yêu cầu.
2. `chat` lọc dữ liệu cá nhân, tạo fingerprint và gọi `conversation.claimTurn`. Trong giao dịch ngắn thứ nhất, khóa hội thoại và xử lý trùng, yêu cầu đang chạy, phiên hết hạn hoặc lượt cũ. Phát lại câu trả lời đã lưu phải kết thúc tại đây, không gọi model lần nữa.
3. Sau khi nhả khóa, thực hiện tra cứu và gọi AI. Khi M2 quay về M1, dùng lại cùng `TurnContext`, snapshot, số lần thử và thời gian còn lại. Không gọi đệ quy `handleTurn`. Giữ trần hiện tại 12 giây, 2 lần gọi model, 4 lần tra cứu, tối đa 2 tra cứu đồng thời.
4. `chat` dựng kết quả và kiểm tra dẫn chứng. Trong giao dịch ngắn thứ hai, `conversation.completeTurn` khóa theo thứ tự hội thoại rồi lượt, kiểm tra `state_version`, `attempt_id` và trạng thái `pending`. Ghi kết quả, cập nhật trạng thái và tăng thống kê thiếu dữ kiện cùng nhau. Nếu một thao tác lỗi, hủy cả giao dịch.
5. Giữ nhánh `failTurn`, các mã lỗi và quy tắc thử lại hiện có. Không để tác vụ đã hết quyền ghi đè kết quả mới. Không giữ giao dịch phiên trong khi gọi mạng.

### Phản hồi và sự kiện

Handler xác thực phiên qua `conversation`. `interactions` nhận một hàm đọc theo cặp `conversationId` và `turnId`. Hàm trả về đúng dữ liệu cần kiểm tra như trạng thái, hành động đã cấp, ID hành động sản phẩm và phiên bản liên hệ. Không trả toàn bộ lịch sử hay token.

- Với feedback, giữ kiểm tra lượt thuộc phiên và cập nhật cùng bản ghi khi khách đổi đánh giá.
- Với event, yêu cầu lượt đã hoàn thành, giữ kiểm tra hành động và phiên bản theo từng loại, hỗ trợ dữ liệu cũ lấy hành động từ phản hồi nếu cần. Gửi trùng `event_id` chỉ ghi một lần.

## 5. Lộ trình thực hiện

Ước tính **10–16 ngày công** cho một người đã quen repo, bao gồm viết test và kiểm tra tích hợp. Đây là ước tính lập kế hoạch, chưa gồm thời gian chờ duyệt hay xử lý lỗi nghiệp vụ ngoài phạm vi. Đánh giá lại sau PR 2. Có thể chia nhỏ PR theo các bước con bên dưới.

| Giai đoạn | Công việc theo thứ tự | Điều kiện kết thúc | Ngày công |
|---|---|---|---|
| PR 1 · Khóa hành vi | Bổ sung các ca còn thiếu ở mục 6. Lưu dữ liệu mẫu đã ẩn danh hoặc tự tạo, kết quả kỳ vọng từng ca và số lần gọi. Thêm kiểm tra phụ thuộc vào CI. | Bộ test chạy trên mã cũ. Một import trái phép trong fixture kiểm thử làm bộ kiểm tra báo lỗi đúng. | 1–2 |
| PR 2 · Tách thử `knowledge` | Chuyển kiểu tài liệu, bộ đọc và tìm kiếm. Tạo `index.ts`, nối tại runtime, đổi nơi gọi ở tools và engine. Sau đó áp dụng cùng cách cho `contact`. | Cả hai module chạy độc lập bằng fixture. Tài liệu chưa duyệt, hết hạn, sai kênh và liên hệ bị tắt cho kết quả cũ. | 1 |
| PR 3 · Tách `catalog` | Tạo interface chỉ gồm đọc và lưu snapshot, ban đầu dùng lớp cũ. Chuyển SQL, chuẩn hóa và tra cứu vào module. Đổi cả `scripts/sync-catalog.ts`. | Khớp 42 ID biến thể G0, giữ quy tắc độ mới và thay snapshot nguyên tử. Bốn lần tra trong cùng lượt vẫn gộp thành một GET khi dùng chung nguồn. | 1–2 |
| PR 4 · Cô lập hạ tầng | Tách `checkRateLimit` và dọn cửa sổ cũ. Tách cặp `reserveLlmQuota` và `reconcileLlmQuota` cùng client FPT. Đưa xử lý dữ liệu riêng tư dùng chung vào `platform/privacy`. | Thử lại, 429, thiếu usage, hạn mức ngày và lọc dữ liệu đều đúng. LLM không cần repository hội thoại. | 1–2 |
| PR 5 · Tách `conversation` | Chuyển nguyên khối SQL phiên và lượt, kể cả thống kê thiếu dữ kiện. Tạo API đọc lượt theo phiên cho `referenceResolver` và tương tác. Handler phiên dùng API mới. | Phát lại, tranh chấp, hết hạn, thu hồi, ghi muộn và lỗi giữa giao dịch đều có test. Phiên cũ tiếp tục được. | 2 |
| PR 6 · Tách `interactions` và HTTP | Chuyển kiểm tra quyền hành động và ghi nhận phản hồi, sự kiện. Chia handler theo endpoint. Đổi `scripts/dev-local.ts`, các script eval, benchmark và các test còn dùng `runtime.repo`. | Tám Functions giữ hợp đồng. Handler không còn SQL hoặc repository tổng. Sự kiện sai phiên, sai hành động và trùng ID được xử lý đúng. | 1–2 |
| PR 7 · Tách `chat` | Thực hiện lần lượt ba bước bên dưới, so sánh riêng sau từng bước. | M1/M2 giữ kết quả từng ca, số lần gọi, route, quyền hành động, dẫn chứng và trạng thái sau lượt. | 2–4 |
| PR 8 · Hoàn tất | Xóa lớp chuyển tiếp, import cũ và ngoại lệ tạm. Cập nhật README, tài liệu kiến trúc và đường dẫn. Kiểm tra đóng gói, E2E, bản xem trước và quy trình quay lui. | Đạt danh sách nghiệm thu ở mục 7. | 1 |

**Chi tiết PR 7, phần có rủi ro cao nhất**

1. Tách các hàm dựng thẻ, định dạng chính sách, tính trạng thái và ghép kết quả. Giữ thứ tự hiển thị, ID hành động và liên hệ giữa thẻ với dẫn chứng. Dùng chung các hàm này cho M1 và M2.
2. Tách từng nhóm M1 theo luồng có sẵn, gồm làm rõ và tham chiếu, tìm kiếm và so sánh, phụ kiện, chính sách và liên hệ. Giữ thứ tự ưu tiên và trường hợp một tin nhắn có nhiều ý. Mỗi nhóm trả về kết quả cho bộ điều phối, không tự ghi DB.
3. Nối router, M2, nhánh quay về M1 và xử lý lỗi vào `handleTurn`. Chỉ bộ điều phối được kết thúc lượt. Dùng test đếm số lần gọi để phát hiện việc nhận lại lượt, ghi hai lần hoặc đặt lại ngân sách.

**Cách chuyển từng nhóm SQL** · Mở một interface hẹp, truyền đối tượng cũ vào để chạy test, sau đó di chuyển phần cài đặt. Trong thời gian chuyển tiếp, phương thức cũ gọi sang chủ sở hữu mới qua API nội bộ đã công bố. Mỗi thao tác luôn có đúng một nơi ghi. Tách `cleanupExpiredDetailRecords` thành hai thao tác của `conversation` và `rate-limit`, để hàm bảo trì gọi cả hai, giữ nguyên thời hạn và giá trị trả về. Xóa cầu nối khi đã chuyển xong cả mã chạy, script và test.

## 6. Mốc kiểm thử và tiêu chí so sánh

Đã chạy ngày 28/12/2026 trên bản sao sạch từ `git archive e3299df`, Node 24.15.0, Python 3.12.10, dùng dependency đã cài tại máy. Xem [cấu hình ngoại tuyến và cách chạy](SINGLE_AGENT.md). Chạy lại trên commit bắt đầu nếu nhánh chính đã thay đổi.

| Lệnh | Kết quả trước chuyển đổi | Yêu cầu sau mỗi thay đổi liên quan |
|---|---|---|
| `npm run verify` | TypeScript, lint, build, G0 đạt. Vitest 40/40, eval tự động 100/100. | Giữ toàn bộ ca cũ và chạy đạt các bài mới. Không nới điều kiện test để vượt qua lỗi. |
| `npm run benchmark:m1-m2` | M1 đạt 15/16, M2 đạt 16/16. Không có lỗi nghiêm trọng. | So theo từng mã ca trong từng chế độ với bản gốc. M1 chỉ đang trượt BM-11 vì thiếu câu hỏi làm rõ kiểu lắp. |
| Cùng benchmark, 20 lượt mỗi chế độ | M1 gọi model giả lập 1 lần, M2 gọi 13 lần. Số lần gọi công cụ lần lượt là 17 và 18. Cả hai đọc nguồn 20 lần. | Giữ nguyên số lần gọi trên cùng fixture. Tìm nguyên nhân của chênh lệch trước khi gộp. |
| `npm run test:e2e` | Playwright M1 đạt ở desktop 1280×800 và mobile 390×844 với hai origin local. | Chạy khi đổi HTTP, runtime, phiên hoặc chat và trước phát hành. |

Đây là kết quả với dữ liệu mẫu, PGlite và FPT giả lập. 15 ca nghiệm thu trong 100 ca chưa được người độc lập chấm. Chưa đo độ trễ, chi phí hay chất lượng FPT thật. Lỗi BM-11 nên được xử lý bằng một thay đổi nghiệp vụ riêng.

**Kiểm tra trong quá trình chuyển đổi**

- [x] Lưu mẫu request và response cho `sessions`, `sessions-current`, `chat`, `feedback`, `events`, `contact-config`, `health-live`, `health-ready`. Kiểm tra status, JSON, CORS, cache và route trong `Server-Timing` khi có. Chuẩn hóa UUID và thời điểm nhưng vẫn kiểm tra quan hệ giữa các ID.
- [x] Tạo phiên và lượt bằng mã cũ trên DB test. Kiểm tra bản mới đọc được danh sách trước, hiểu “mẫu thứ hai”, phát lại đúng yêu cầu và nhận feedback. Kiểm tra chiều ngược lại để có thể quay lui.
- [x] Bổ sung ca lỗi khi tăng `knowledge_gaps_daily` sau hai lệnh cập nhật. Xác nhận thay đổi của `turns` và `conversations` cùng bị hủy. Thử hai yêu cầu đồng thời, hết hạn quyền xử lý và ghi muộn trên PGlite.
- [x] Đối chiếu sự kiện hợp lệ, giả mạo, sai phiên bản, gửi lại cùng ID và feedback cập nhật. Kiểm tra truy vấn không tiết lộ lượt của phiên khác.
- [x] Thử M2 lỗi sau khi đã dùng một phần ngân sách. Đếm `claimTurn`, lần gọi model, lần đọc nguồn và lần kết thúc lượt. Giữ đúng nhánh báo lỗi khi không đủ dữ kiện cho M1.
- [x] Thêm so sánh trước và sau theo `case_id`, chế độ và lượt. Đã bổ sung mốc so sánh giữa hai phiên bản bên cạnh phép so sánh M1 với M2 trong cùng một bản. Chỉ lưu số liệu và dữ liệu mẫu an toàn trong repo.

## 7. Phát hành và quay lui

**Quy trình đề xuất trước khi gộp mỗi PR** chạy `npm run verify`, `npm run benchmark:m1-m2`, kiểm tra ranh giới và các test bổ sung liên quan. Đối chiếu [hành vi đã chốt](ARCHITECTURE_DECISIONS.md) và [ca hồi quy A–E](SINGLE_AGENT.md). Nếu đã tách thành nhiều PR, quay lui theo thứ tự ngược.

**Trước khi phát hành Site B**

- [x] Tất cả module có API rõ ràng. Không còn import xuyên thư mục nội bộ, chu trình, `LunaRepository` tổng, `runtime.repo` hoặc ngoại lệ chuyển đổi. SQL khớp bảng sở hữu.
- [x] Kiểm tra riêng việc đóng gói cả tám Functions và đường dẫn dữ liệu `included_files` trong [netlify.toml](../netlify.toml). [Build hiện tại](../scripts/build.ts) chỉ dựng trang tĩnh và gói widget. Dùng `npm run test:bundles`.
- [ ] Kiểm tra bản xem trước trên Netlify với dữ liệu thử cô lập, giữ nguyên CORS production.
- [x] Đã xác nhận phiên tương thích hai chiều với `e3299df` trên PGlite bằng dữ liệu mẫu.
- [ ] Trước khi phát hành, ghi lại commit, cấu hình và bản phát hành ổn định gần nhất. Chưa có bước sửa schema hay đổi Site A.

**Sau phát hành** kiểm tra `health-live`, `health-ready`, tạo phiên, chat, gửi lại cùng yêu cầu và phản hồi. Theo dõi lỗi 401/409/429/503/504 theo nguyên nhân, route M1/M2/fallback/replay, số lần gọi model, thời gian và mức dùng chưa đối soát. Phân biệt lỗi nguồn catalog với lỗi do bản mới. Chỉ ghi số liệu đã lọc dữ liệu cá nhân.

**Khi phát hiện lỗi** như đọc chéo phiên, ghi trùng, sai giá, vượt hạn mức hoặc widget mất tương thích, ngừng phát hành tiếp và khôi phục bản Site B ổn định trước đó. Kiểm tra lại phiên cũ, phát lại và trạng thái quota. Không xóa dữ liệu để quay lui. Cờ `SINGLE_AGENT_ENABLED=false` chỉ chuyển tuyến về M1, không khôi phục code của các module khác.
