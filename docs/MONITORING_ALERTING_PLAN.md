# Kế hoạch Monitoring và Alerting cho Luna

**Đề xuất ngày 30/12/2026** · Mốc khảo sát `98198ce` · Phạm vi chính là backend Site B. Với Site A, chỉ kiểm tra trang công khai và khả năng kết nối đến chatbot.

**Tình trạng triển khai** · Đã chuẩn bị mã, Terraform, [dashboard nhập thủ công](../ops/monitoring/dashboard.import.json) và [hướng dẫn vận hành](../ops/monitoring/README.md). Các dịch vụ ngoài, probe định kỳ và email đều tắt mặc định. Các phần tiếp theo mô tả kế hoạch gốc, ngưỡng đề xuất và tiêu chí cần xác nhận thêm khi có stack thật.

## 1. Mục tiêu và thứ tự ưu tiên

Người vận hành cần biết khách có mở được chat, gửi được tin nhắn và nhận được giá đã xác minh hay không. Khi có sự cố, cảnh báo phải chỉ ra thành phần cần kiểm tra, thời gian bắt đầu, mức ảnh hưởng và bước xử lý đầu tiên.

**Ưu tiên đầu tiên là phát hiện gián đoạn giữa hai lần deploy và đo lỗi catalog.** Dùng Grafana Cloud Synthetic Monitoring để kiểm tra từ bên ngoài, Loki để nhận số liệu đã lọc, Grafana Alerting để gửi email cho chủ dự án. Đây là lựa chọn đề xuất cho MVP. Chưa cần máy chủ giám sát riêng, bảng Supabase mới hay quyền đọc DB cho Grafana.

| Hiện trạng đã kiểm tra | Khoảng trống và hành động |
|---|---|
| [Smoke test](../scripts/smoke-production.mjs) chạy khi phát hành. [Lần chạy 52669868211](https://github.com/Tanh2k8-123/Chatbot_Luna/actions/runs/52669868211/job/162998649346) báo `CATALOG_UNAVAILABLE` lần 1 rồi đạt. | Chưa có lịch theo dõi liên tục trong repo. Đo tỷ lệ trên lượt thật và ghi riêng từng lần thử của smoke. Một lỗi đã phục hồi chưa đủ kết luận dịch vụ hỏng. |
| [Health live](../netlify/functions/health-live.ts) kiểm tra Function. [Health ready](../src/server/http/health.ts) kiểm tra DB và khóa HMAC. | Ready có thể trả HTTP 200 khi `chat_enabled=false`. Phải kiểm tra nội dung JSON. Hai endpoint đều chưa xác minh catalog hoặc FPT. |
| [Chat handler](../src/server/http/chat.ts) ghi `chat_turn` sau khi engine trả về. | Một số lỗi 401, 413, 422, 429 và 503 thoát trước đó. Lỗi tạo runtime, lỗi CORS và ngoại lệ chưa được đếm đầy đủ. Ghi một kết quả cho mỗi request ở lớp ngoài cùng. |
| [Catalog](../src/modules/catalog/service.ts) đọc Google Apps Script. [Cấu hình](../backend/data/freshness.json) yêu cầu làm mới giá mỗi lượt. | [TurnContext](../src/modules/chat/context/turnContext.ts) giới hạn thời gian tra cứu theo ngân sách còn lại và trần 1.500 ms. Cần phân biệt chậm nguồn, lỗi HTTP, dữ liệu sai và hết thời gian của lượt. Giữ nguyên chính sách không dùng giá cũ. |
| [Sổ hạn mức](../src/platform/llm/repository.ts) có số liệu ngày UTC. [Client FPT](../src/platform/llm/client.ts) tính chi phí từ token và đơn giá cấu hình. | Cần cảnh báo gần hết quota, tách khoản giữ chỗ và usage thiếu dữ liệu. Số USD tính trong ứng dụng chưa phải hóa đơn FPT. |

## 2. Luồng đề xuất

```mermaid
flowchart LR
    P["Điểm kiểm tra ngoài Netlify"] --> A["Site A · trang bán hàng"]
    P --> H["Site B · live và ready"]
    P --> M["Kết quả kiểm tra HTTP"]
    W["Widget Site A"] --> F["8 Netlify Functions"]
    F --> C["Chat · M1 và M2"]
    C --> G["Catalog · Google Apps Script"]
    C --> L["LLM · FPT"]
    L --> Q["Sổ quota Supabase"]
    F --> T["Lọc trường, gửi nền"]
    H --> T
    G --> T
    L --> T
    T --> K["Grafana Cloud Logs · Loki"]
    K --> D["Dashboard và quy tắc cảnh báo"]
    M --> D
    D --> E["Email sự cố và phục hồi"]
```

### Kiểm tra độc lập với backend

Bắt đầu với một vị trí gần Việt Nam, ưu tiên Singapore nếu tài khoản hỗ trợ. Timeout 10 giây, chạy mỗi 5 phút. Dùng [HTTP checks và điều kiện khớp nội dung](https://grafana.com/docs/grafana-cloud/observe-and-act/testing/synthetic-monitoring/create-checks/checks/http/). Tắt theo dõi chuyển hướng ngoài ý muốn và kiểm tra TLS.

| Đích | Điều kiện đạt | Giúp xác định |
|---|---|---|
| [Site A](https://denhocluna.netlify.app/) | HTTP 200, HTML có cấu hình `luna-api` đúng host và tham chiếu widget | Trang bán hàng và khai báo kết nối. Chưa chứng minh JS thực thi. |
| [Site B live](https://tanhchatbot.netlify.app/health/live) | HTTP 200, `status=ok` | DNS, TLS, Netlify và đường dẫn Function |
| [Site B ready](https://tanhchatbot.netlify.app/health/ready) | HTTP 200, `status=ready`, `database=ok`, `chat_enabled=true` | Backend sẵn sàng nhận chat. Ghi rõ khả năng chủ động tắt chat khi chẩn đoán. |

Đặt ba điều kiện riêng cho JSON ready để không phụ thuộc thứ tự trường hay khoảng trắng. Khi ready hỏng nhưng live vẫn tốt, ưu tiên kiểm tra DB, cấu hình và cờ bật chat. Khi live hỏng, gộp cảnh báo ready liên quan vào cùng sự cố. Không thêm gọi catalog, FPT hoặc tạo phiên vào health.

**Tải dự kiến trong 30 ngày** với mỗi lần chạy dưới một phút, không tính thử lại

- Ba kiểm tra × 288 lần/ngày × 30 ngày = **25.920 lượt HTTP**. Trong đó Site B nhận 17.280 lần gọi Function và khoảng 8.640 lần ping DB nếu runtime sẵn sàng. Không có lượt gọi AI từ ba kiểm tra này.
- [Grafana công bố hạn mức gói Free](https://grafana.com/products/cloud/synthetic-monitoring/) là 100.000 lượt kiểm tra API/tháng tại thời điểm lập kế hoạch. Kiểm tra lại [cách tính](https://grafana.com/docs/grafana-cloud/platform/pricing-and-usage/synthetic-monitoring/) cùng hạn mức log, Netlify và Supabase trước khi bật. Không cam kết chi phí tổng bằng 0.
- Nếu cần giảm tải, tăng chu kỳ lên 10 phút, còn 12.960 lượt. Đổi lại, hai lần lỗi liên tiếp có thể mất gần 20 phút mới được phát hiện. Chạy thử 7 ngày rồi chọn tần suất chính thức.

### Theo dõi lưu lượng thật trong ứng dụng

1. Tạo `src/platform/observability/` với API công khai `index.ts`, kiểu sự kiện, hàm lọc và bộ gửi Loki. Khởi tạo ở lớp server. Mỗi request có bộ đếm riêng. Không lưu số liệu toàn hệ thống trong biến của một Function.
2. Tạo `src/server/http/observe.ts` bọc điểm vào Functions, bao gồm bước `getDefaultRuntime()`. Chốt đúng một sự kiện `http_request` trong `finally`, giữ nguyên response và hành vi ngoại lệ. Đếm riêng `OPTIONS`, request sai định dạng, rate limit và replay. Không đọc lại body để lấy mã lỗi. Truyền mã đã chuẩn hóa từ handler, `jsonError` hoặc kết quả engine.
3. Bổ sung dữ kiện qua `TurnContext` và client tương ứng. Ghi `catalog_fetch` một lần cho mỗi GET thật tại `refreshLiveSnapshot`, kể cả khi nhiều người gọi dùng chung promise. Ghi thêm `catalog_needed` và `catalog_result` theo lượt để tính ảnh hưởng tới người dùng. Một lượt trả HTTP 200 một phần vẫn có thể mất dữ liệu catalog.
4. Ghi `llm_attempt` từng lần thử, đánh dấu có gửi tới FPT hay bị chặn nội bộ. Đặt `agent_started` khi thực sự vào M2 và `agent_fallback` tại điểm chuyển M2 → M1. Không suy luận chỉ từ trạng thái cuối của câu trả lời.
5. Chỉ module `platform/llm` truy vấn `usage_daily` qua hàm đọc tổng hợp mới. Sau lượt có hoạt động LLM, lấy snapshot ngày UTC ở tác vụ nền, tối đa một lần mỗi lượt. Trả về tổng và ngưỡng đang cấu hình, không trả từng lease. Không cho module giám sát truy vấn trực tiếp bảng nghiệp vụ. Giữ [quy tắc ranh giới](../scripts/boundaries.ts).
6. Gửi một lô nhỏ qua [Loki HTTP API](https://grafana.com/docs/loki/latest/reference/loki-http-api/) bằng [Netlify `context.waitUntil`](https://docs.netlify.com/build/functions/api/#waituntil). Không chờ bên trong giao dịch hoặc trước khi trả lời khách. Đề xuất tối đa 8 KiB mỗi lô, timeout tổng 1 giây, không retry trên đường chat. Khi lỗi, chỉ ghi mã lỗi bộ gửi tại Netlify. Không gửi lại lỗi đó qua chính bộ gửi.
7. Giữ log Netlify để đối chiếu. Dùng sự kiện `http_request` của ready làm tín hiệu định kỳ xác nhận đường gửi log. Nếu Function bị dừng đột ngột, dữ liệu có thể mất. Đối chiếu với kiểm tra độc lập và log nền tảng. Các biểu đồ phản ánh mẫu nhận được.

## 3. Dữ liệu và cách tính

Chỉ cho phép nhãn Loki có ít giá trị như `service=luna-chatbot`, `env=production`, `event`, `endpoint`. Các số đo, mã phiên bản và mã lỗi nằm trong nội dung JSON có danh sách giá trị cho phép. Không đưa ID riêng lẻ hoặc giá trị thời gian vào nhãn.

| Chỉ số | Tử số, mẫu số hoặc quy ước |
|---|---|
| Tỷ lệ lỗi dịch vụ chat | Số POST chat 5xx và ngoại lệ chưa trả response, mỗi request tính một lần, chia tổng POST chat. Tách riêng 4xx, preflight và lưu lượng thử. |
| Độ trễ | p50 và p95 của `duration_ms` từ đầu Function đến khi có response. Phân nhóm M1, M2, fallback và replay. Đây là độ trễ backend. |
| Lỗi catalog ảnh hưởng khách | Lượt không lấy được catalog chia số lượt cần catalog. Tách timeout, HTTP, dữ liệu sai và hết ngân sách lượt. So với tỷ lệ lỗi GET thực tế để phát hiện lỗi gộp request. |
| Tỷ lệ M2 fallback | Số lượt đã vào M2 rồi quay về M1 chia số lượt thực sự vào M2. Theo dõi riêng fallback thành công và fallback kết thúc bằng lỗi. |
| FPT | Lỗi HTTP, timeout, schema sai chia số lần gọi đã gửi. Phân biệt FPT 429, giới hạn API của Luna và `quota_denied` trước khi gửi. |
| Hạn mức | Dùng snapshot mới nhất trong ngày. `reserved_requests / dailyRequestLimit` và `reserved_cost_usd / dailyBudgetUsd` khi mẫu số dương. Đối chiếu riêng `actual_requests`, token, `actual_cost_usd` và `unreconciled_count`. |

**Không cộng `actual_cost_usd` với `reserved_cost_usd`.** Khi đối soát, mã hiện tại đã cập nhật phần dự trù theo chênh lệch thực tế. Không cộng các snapshot tích lũy giữa các lượt. Ngày quota đổi lúc 00:00 UTC, tức 07:00 ở Việt Nam. Nếu thiếu usage hoặc đơn giá chưa được xác minh, hiển thị “chưa đối soát”. Nếu ngân sách bằng 0, hiển thị “không áp trần USD”. Thử riêng trường hợp giữ chỗ trước và đối soát sau mốc đổi ngày.

### Bảo vệ dữ liệu

- Không chuyển nguyên log `chat_turn` hay `session_created` sang dịch vụ ngoài. Cấm nội dung chat, prompt, phản hồi model, bình luận, IP, email, số điện thoại, token, mã phiên, mã request, URL có query, stack trace và `error_summary`. Lý do fallback tùy ý phải ánh xạ về nhóm cố định hoặc `other`.
- Đề xuất biến `OBS_ENABLED=false` mặc định, `LOKI_PUSH_URL`, `LOKI_USER_ID`, `LOKI_WRITE_TOKEN` chỉ ở Netlify Functions production. Dùng [token chỉ có `logs:write`](https://grafana.com/docs/grafana-cloud/platform/security-and-account-management/security-and-access/authentication-and-permissions/access-policies/) cho đúng stack. Từ chối redirect, giới hạn hostname đích, không xuất cấu hình vào widget, PR, artifact hay báo cáo CI.
- Phân loại `synthetic` cho kiểm tra do hệ thống tạo. Nếu cần nhận diện smoke CD, dùng dấu hiệu chỉ backend có thể xác thực, thời hạn ngắn và chỉ phục vụ thống kê. Không miễn xác thực, quota hay rate limit. Không tin cờ tùy ý do trình duyệt gửi. Khi chưa tách được, đánh dấu cửa sổ deploy thay vì tự nhận đó là 100% khách thật.
- Giới hạn người xem dashboard và người nhận email. Kiểm tra retention thực tế, lượng dữ liệu và quyền truy cập trước khi bật. Mục tiêu ban đầu giữ số liệu chi tiết tối đa 14 ngày nếu gói hỗ trợ. Không gửi dữ liệu lịch sử của khách để tạo dashboard mẫu.

## 4. Quy tắc cảnh báo ban đầu

P1 cần xử lý ngay. P2 cần điều tra trong ngày. Đây là ngưỡng thử nghiệm, chưa phải cam kết SLA. Hiển thị số mẫu cạnh mọi tỷ lệ. Với lưu lượng thấp, luôn giữ kiểm tra chủ động ở mục 2.

| Cảnh báo | Điều kiện mở | Hành động đầu tiên |
|---|---|---|
| P1 · Site A hoặc Site B không truy cập được | Cùng đích thất bại 2 lần kiểm tra liên tiếp | Xác minh từ mạng khác, kiểm tra DNS, TLS và bản phát hành của đúng site |
| P1 · Chat không sẵn sàng | Live tốt nhưng ready lỗi hoặc chat bị tắt 2 lần liên tiếp ngoài lịch bảo trì | Kiểm tra `chat_enabled`, kết nối Supabase, cấu hình HMAC và lỗi khởi tạo runtime |
| P1 · Chat trả lỗi hàng loạt | 5xx ≥ 20% với ít nhất 20 POST trong 10 phút, hoặc 5 POST khách gần nhất đều lỗi trong 15 phút | Phân nhóm mã lỗi, so với phiên bản trước, kiểm tra tạo phiên và DB |
| P2 · Catalog chập chờn | ≥ 3 lượt lỗi và ≥ 20% trong 15 phút, tối thiểu 10 lượt cần catalog | Kiểm tra thời gian GET, mã HTTP, định dạng feed và thời gian còn lại của lượt |
| P1 · Không tra được sản phẩm | 5 lượt liên tiếp cần catalog đều thất bại trong 15 phút | Thử truy vấn chỉ đọc, đối chiếu nguồn. Không mở lại giá chưa xác minh |
| P2 · Phản hồi chậm | p95 > 8 giây trong 15 phút, ≥ 20 lượt không replay, duy trì 5 phút | Tách thời gian DB, catalog và FPT theo tuyến |
| P2 · M2 fallback nhiều | ≥ 30% trong 30 phút, ≥ 10 lượt M2 và ≥ 3 fallback | Kiểm tra nhóm nguyên nhân, retry, schema và tỷ lệ trả lời thành công sau fallback |
| P2 · FPT lỗi | ≥ 3 timeout, 429, 5xx hoặc schema sai và ≥ 20% trên ≥ 10 lần gửi trong 15 phút. Riêng 401/403 từ FPT báo ngay lần đầu | Kiểm tra khóa, model, giới hạn hoặc tình trạng nhà cung cấp. Không nhầm với lỗi phiên khách |
| P2 · Quota hoặc usage | Báo một lần ở 80% và 95% mỗi hạn mức ngày. Báo riêng nếu `unreconciled_count` tăng ≥ 3 trong 30 phút | Xem token, retry và usage thiếu. Không tự tăng ngân sách |
| P2 · Mất giám sát | Không có mẫu probe trong 15 phút hoặc ready ngoài hệ thống vẫn đạt nhưng không nhận log ready trong 20 phút | Kiểm tra probe, đường gửi Loki, hạn mức lưu trữ và quyền ghi |

**Cách đánh giá.** Dùng chuỗi thời gian của probe cho uptime và LogQL cho các tỷ lệ theo cửa sổ. Đánh giá mỗi phút. Hai lần kiểm tra thất bại phải là hai mẫu mới, không tính hai lần đọc cùng một kết quả. Với quy tắc “5 lượt liên tiếp”, thử nghiệm truy vấn có thể xác định đúng thứ tự trước khi bật. Nếu chưa làm được, dùng điều kiện bảo thủ “ít nhất 5 lượt trong 15 phút và 100% lỗi” và ghi đúng tên quy tắc đó. Chạy ca thử ở mức ngay dưới, bằng và trên từng ngưỡng.

**Chống spam và báo phục hồi**

- Nhóm theo site, môi trường và loại sự cố. Khi có P1, gộp P2 cùng nguyên nhân. Chỉ gửi lúc mở, tăng mức nghiêm trọng và phục hồi. Nhắc lại P1 sau 30 phút, P2 sau 4 giờ nếu vẫn lỗi. Quota chỉ gửi lại khi vượt mốc tiếp theo hoặc sang ngày UTC mới.
- Uptime phục hồi sau 2 mẫu mới liên tiếp đạt. Với tỷ lệ, yêu cầu đủ mẫu và dưới ngưỡng liên tục 10 phút. Không có khách thì hiển thị “thiếu mẫu”, tránh gửi thông báo phục hồi giả. Đặt [No Data và Error](https://grafana.com/docs/grafana/latest/alerting/fundamentals/alert-rule-evaluation/nodata-and-error-states/) riêng cho từng nhóm. Lỗi truy vấn giám sát cần thông báo riêng.
- Dùng [email Grafana Cloud](https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/configure-email/) làm kênh đầu tiên. Chọn địa chỉ và kiểm tra quyền nhận trước khi gửi thử. Chỉ thêm Telegram hoặc kênh khác khi cần. Không tạo GitHub Issue công khai chứa thông tin vận hành.
- Mọi khoảng tắt thông báo bảo trì phải có thời điểm kết thúc. Vẫn ghi nhận số liệu trong khoảng đó. Nếu cả Grafana gặp sự cố, cảnh báo nội bộ cũng có thể gián đoạn. Chỉ cân nhắc kênh kiểm tra độc lập thứ hai khi nhu cầu vận hành tăng.

Ví dụ thông báo giả lập

> **[P2] Luna production · Tra cứu sản phẩm bị gián đoạn**
>
> 4/12 lượt cần catalog thất bại trong 15 phút, trong đó 3 lượt hết thời gian. Kiểm tra live và ready vẫn đạt.
>
> Mở dashboard Catalog để xem độ trễ và đối chiếu bản phát hành gần nhất. Giữ nguyên quy tắc xác minh giá.

## 5. Dashboard và xử lý sự cố

Một dashboard, mặc định 24 giờ, có thêm góc nhìn 15 phút và 7 ngày. Dùng múi giờ Việt Nam, ghi rõ ngày UTC trên biểu đồ hạn mức. Mỗi hàng có liên kết đến hướng dẫn xử lý tương ứng.

| Hàng | Câu hỏi cần trả lời | Biểu đồ |
|---|---|---|
| Tổng quan | Khách vào được trang và chat được không? | Ba probe gần nhất, độ mới của dữ liệu, POST chat, 5xx, 429, p50/p95 |
| Catalog | Bao nhiêu khách bị ảnh hưởng bởi lỗi nguồn? | Lượt cần catalog, GET thực tế, độ trễ, lỗi theo nguyên nhân, kết quả một phần |
| AI | Chậm ở đâu, M2 có phải quay về M1 không? | Lượt vào M2, tỷ lệ fallback và kết quả sau fallback, số lần gọi, retry, FPT 429/5xx |
| Chi phí | Còn bao nhiêu quota? | Số lượt và USD tính vào hạn mức, ước tính theo token có usage, số chưa đối soát, giờ cập nhật gần nhất |
| Phát hành | Lỗi bắt đầu trước hay sau deploy? | Đánh dấu thay đổi SHA từ [version.json](https://tanhchatbot.netlify.app/version.json), liên kết [Actions](https://github.com/Tanh2k8-123/Chatbot_Luna/actions/workflows/ci.yml) và [Netlify](https://app.netlify.com/projects/tanhchatbot/deploys) |

**Theo dõi phát hành.** Thêm job thông báo riêng vào [ci.yml](../.github/workflows/ci.yml), chỉ cho push `main` trong repo gốc. Sau khi các job kết thúc, gửi sự kiện gồm SHA, run ID, trạng thái CI và kết quả đã lọc từ [deploy.mjs](../scripts/cd/deploy.mjs). Phân biệt `verified`, `degraded`, `superseded`, `skipped` và `failed`. Không đánh dấu job bỏ qua là deploy thành công. Dùng sự kiện `verified` hoặc `degraded` cho chú thích phiên bản sau khi kiểm tra domain. Nếu smoke lỗi sau upload, kiểm tra SHA thực tế trước khi kết luận bản nào đang chạy.

Dùng token ghi log riêng trong environment `monitoring` chỉ cho `main`, không dùng lại token deploy. Không chạy job này với secret trên PR. Nếu không gửi được, ghi cảnh báo ở Job Summary. Dùng thông báo Actions của chủ repo làm dự phòng. Không chuyển trạng thái triển khai thành thất bại chỉ vì kênh thông báo lỗi.

**Khi nhận cảnh báo** kiểm tra timestamp, mức độ và số mẫu. So sánh probe ngoài hệ thống với kết quả trên request thật, kiểm tra SHA và dịch vụ phụ thuộc. Nếu lỗi gắn với bản phát hành, làm theo [quy trình quay lui](CD_RUNBOOK.md). Không tự rollback, tự đổi tuyến AI hoặc tự tăng timeout trong dự án giám sát. Sau khi khắc phục, xác minh bằng một request thử rồi ghi thời gian phát hiện, phục hồi và nguyên nhân.

## 6. Lộ trình triển khai và nghiệm thu

Ước tính **4–6 ngày công** cho một người quen repo, cộng 7 ngày quan sát để hiệu chỉnh. Có thể hoàn thành PR 1 trước khi sửa backend. Mọi thay đổi code tiếp tục qua hai check bắt buộc trên `main`.

| Đợt | Phạm vi thay đổi | Nghiệm thu |
|---|---|---|
| PR 1 · Uptime và email, 0,5–1 ngày | Thêm `ops/monitoring/` lưu cấu hình mẫu đã bỏ secret, tài liệu bật ba probe, quy tắc P1, người nhận và hướng dẫn xử lý. Tạo probe và kênh email sau khi có tài khoản, hạn mức và người nhận. | Dùng endpoint thử mô phỏng 503, ready 200 nhưng chat tắt, phục hồi và mất mẫu. Nhận đúng một cảnh báo mở và một thông báo phục hồi. Không tắt dịch vụ thật để thử. |
| PR 2 · Đo request, 1–1,5 ngày | Thêm `src/platform/observability/`, wrapper HTTP và các điểm đo catalog, M2, FPT. Thêm kiểm tra môi trường và test dữ liệu được phép. Để bộ gửi ngoài tắt mặc định. | Cả tám điểm vào có số liệu. Kiểm tra 401, 422, 429, 503 sớm, replay, lỗi runtime, catalog dùng chung và M2 quay về M1. Không ghi trùng. |
| PR 3 · Loki và quota, 1–1,5 ngày | Thêm bộ gửi nền, snapshot quota qua `platform/llm` và thông báo CD. Bật thử với dữ liệu giả trước, xác minh tải rồi mới bật production. | Loki lỗi, trả 429 hoặc timeout không làm đổi HTTP, dữ liệu chat hoặc số lần gọi AI. Kiểm tra token giả không xuất hiện trong payload. DB không thêm truy vấn trên lượt không gọi LLM. |
| PR 4 · Dashboard và cảnh báo, 1,5–2 ngày | Lưu dashboard JSON, truy vấn, quy tắc, bộ dữ liệu mô phỏng và runbook trong repo. Liên kết từ README. | Mọi cảnh báo có người nhận, hành động và cách phục hồi. Thử các tình huống tại mục 4. Chạy toàn bộ CI, E2E và xác minh dữ liệu sau deploy. |
| Sau 7 ngày | Xem số mẫu, tần suất báo sai, chi phí và các khoảng mất dữ liệu. | Điều chỉnh ngưỡng dựa trên số liệu. Nếu ít khách, kéo dài quan sát và giữ điều kiện số mẫu tối thiểu. |

**Điều kiện trước khi bật production**

- [ ] Xác nhận stack, hạn mức, địa chỉ nhận email và chính sách lưu trữ. Chỉ cấp quyền tối thiểu, không ghi secret vào repo.
- [ ] Fixture mô phỏng lỗi DB, catalog chậm, FPT 429, M2 fallback, API 401, nhiều lần replay và lỗi gửi log. Qua kiểm tra cấu trúc, Vitest, E2E, 100 ca eval và benchmark đang có. Không thay mốc benchmark chỉ để vượt CI.
- [ ] So sánh bật và tắt bộ gửi trên cùng dữ liệu mẫu. Mục tiêu ban đầu tăng p95 dưới 50 ms với ít nhất 100 request sau khởi động, không thêm lượt gọi AI, không đưa chờ Loki vào đường trả lời.
- [ ] Thử phát hiện lỗi bằng đích thử riêng, kiểm tra chống gửi trùng, thông báo phục hồi và trường hợp mất giám sát. Đo thời gian thực tế. Với chu kỳ 5 phút, mục tiêu phát hiện P1 do mất dịch vụ trong khoảng 10–12 phút, chưa bao gồm độ trễ email.
- [ ] Xác nhận đường tắt khẩn cấp. Tắt bộ gửi bằng `OBS_ENABLED=false`, áp dụng cấu hình theo quy trình release và kiểm tra thực tế. Nếu cần, dùng PR sửa đổi tạo SHA mới vì workflow hiện bỏ qua upload khi SHA đã chạy. Giữ probe ngoài hệ thống nếu chỉ bộ gửi lỗi. Không ảnh hưởng database và phiên đang hoạt động.

**Mở rộng sau MVP** · Ba probe ban đầu chưa mô phỏng cả hành trình mua hàng và có thể bỏ sót lỗi catalog khi không có khách. Nếu số lượt thật quá ít, thêm một kịch bản mỗi giờ tạo phiên, chào hỏi, tìm sản phẩm và thu hồi phiên trong `finally`. Chỉ bật sau khi kiểm chứng không gọi model, phân loại riêng lưu lượng thử, không ghi đơn hoặc feedback và có giới hạn chi phí. Sau đó mới cân nhắc đo độ trễ trực tiếp trên widget, thêm địa điểm probe hoặc kênh thông báo thứ hai.
