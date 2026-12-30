# Vận hành giám sát Luna

**Mặc định tắt.** Mã nguồn tự nó không tạo stack, không gửi email và không xuất log. Ba probe và các cảnh báo chỉ chạy sau khi cấu hình, xét duyệt và áp dụng Terraform. Không có thông tin liên hệ hay khóa thật trong Git.

[Workflow kiểm tra cấu hình](../../.github/workflows/monitoring.yml) chạy khi PR thay đổi các tệp giám sát được liệt kê trong workflow. Job này dùng Terraform với provider giả, promtool và Loki chạy trên loopback của runner. Không có bước apply, secret hoặc gửi email. Đây là kiểm tra bổ sung, chưa phải check bắt buộc của nhánh main.

## Các thành phần

| Tệp | Vai trò |
|---|---|
| [main.tf](main.tf) | Ba HTTP check một vị trí, chu kỳ 5 phút, timeout 10 giây. Địa chỉ email chỉ được lấy từ biến riêng. |
| [dashboard.tf](dashboard.tf) và [dashboard.import.json](dashboard.import.json) | Dashboard 21 panel. Chọn Terraform hoặc import JSON thủ công và chọn Loki cùng Prometheus, tránh tạo hai bản cùng UID. |
| [queries.tf](queries.tf) và [alerting.tf](alerting.tf) | 6 quy tắc Prometheus cho uptime và mất mẫu, 14 quy tắc Loki cho backend, quota, log và release. |
| [observe.ts](../../src/server/http/observe.ts) | Bọc 8 Functions. Nhận kết quả một lần cho từng request, cả lỗi sớm và ngoại lệ. |
| [observability](../../src/platform/observability/index.ts) | Phân tách request bằng AsyncLocalStorage, chỉ tạo sự kiện từ trường được phép. |
| [notify-release.ts](../../scripts/notify-release.ts) | Báo kết quả push main từ workflow. Không cấp token Netlify cho job này. |

### Kiểm tra tại máy trước khi kết nối

Từ gốc repo đã cài dependency bằng `npm ci`. Dùng Terraform 1.12.2 hoặc phiên bản tương thích. `init` cần tải provider đã khóa. Các test Terraform sử dụng provider giả, không cần khóa Grafana.

```powershell
terraform -chdir=ops/monitoring init -backend=false
terraform -chdir=ops/monitoring fmt -check -recursive
terraform -chdir=ops/monitoring validate
terraform -chdir=ops/monitoring test
python ops/monitoring/export_dashboard.py --check
npm run test:unit -- tests/observability.test.ts
node --import tsx ops/monitoring/benchmark.mjs
```

- Nếu Terraform không có trong PATH, đặt `TF_BIN` là đường dẫn tuyệt đối tới tệp thực thi cho các script Python. Chạy `python ops/monitoring/export_dashboard.py` sau khi sửa panel hoặc biểu thức.
- Với promtool trong PATH hoặc biến `PROMTOOL`, chạy `python ops/monitoring/check_probes.py` để mô phỏng probe mất mẫu, lỗi và phục hồi. Các biểu thức so khớp nội dung cũng được thử trên dữ liệu mẫu.
- Dùng [cấu hình Loki thử nghiệm](tests/loki.yaml) từ thư mục tạm ngoài repo để lắng nghe trên loopback tại cổng 13201. Từ gốc repo, chạy `python ops/monitoring/check_local.py`. Script ghi dữ liệu tổng hợp mang tên dịch vụ ngẫu nhiên và chạy truy vấn thật. Không dùng trên kho log chia sẻ.
- Benchmark so 100 request mỗi chế độ sau 20 lượt khởi động, dùng PGlite trong bộ nhớ, catalog mẫu, tắt LLM và giả lập HTTP của Loki. Không dùng kết quả để suy ra latency production.

## Bật theo từng bước khi có Grafana Cloud

1. Xác minh hạn mức, quyền truy cập stack, retention và vị trí probe khả dụng. [Tạo quyền cho Synthetic Monitoring](https://grafana.com/docs/grafana-cloud/observe-and-act/testing/synthetic-monitoring/set-up/provision-synthetic-monitoring-resources/). Trong terminal quản trị đặt `GRAFANA_URL`, `GRAFANA_AUTH` (service account riêng có quyền quản lý folder, dashboard, receiver và alert rules), `GRAFANA_SM_URL` đúng vùng và `GRAFANA_SM_ACCESS_TOKEN`. Không dùng những khóa quản trị này trong Functions hoặc Actions.
2. Trong thư mục này, tạo `stack.tfvars` theo [mẫu](stack.example), dùng UID thực của hai data source. Tệp riêng `recipient.tfvars` chứa một dòng `email = "ops@example.invalid"` với địa chỉ nhận đã xác nhận tại máy. Hai tệp đều được Git bỏ qua. Không đưa địa chỉ vào workflow hay lịch sử lệnh. State và plan cũng có thể chứa địa chỉ, cần bảo vệ và sao lưu riêng.
3. Xem kế hoạch từ gốc repo bằng lệnh bên dưới. Giữ ba cờ tắt. Kiểm tra đúng tổ chức, stack, UID, danh sách tài nguyên và liên hệ trước khi áp dụng. Không áp dụng nếu kế hoạch xóa hoặc thay thế tài nguyên đang dùng.

```powershell
terraform -chdir=ops/monitoring plan -var-file=stack.tfvars -var-file=recipient.tfvars -out=monitoring.tfplan
# Chỉ thực hiện bước này sau khi đã kiểm tra và được phép thay đổi stack.
terraform -chdir=ops/monitoring apply monitoring.tfplan
```

4. Chỉ sau khi cho phép gửi email thật, kiểm tra contact point bằng thông báo thử. Bật `enable_checks`, xem kết quả ít nhất ba chu kỳ và kiểm tra nhãn `job` trong Prometheus. Sau đó mới bật `enable_alerts`. Mỗi lần đổi biến cần tạo và xét duyệt lại plan. Không dùng tài khoản production cho bài thử sự cố.
5. Đặt biến môi trường ở Netlify Functions, context production. Scope ứng dụng chỉ gồm Site B `tanhchatbot`. Kiểm tra `APP_ENV=production` và `SITE_NAME=tanhchatbot`. Bộ đo dùng [metadata của Netlify Functions](https://docs.netlify.com/build/functions/api/) để chỉ chạy trên bản production đã phát hành (`context.deploy.context` và `context.deploy.published`). Chọn `OBS_ENABLED=local` để thử các log đã lọc trên Netlify trước khi gửi ngoài. Kiểm tra lại một lần phát hành bằng SHA mới vì [CD](../../docs/CD_RUNBOOK.md) bỏ qua việc upload lại cùng SHA.
6. Tạo [token chỉ ghi log](https://grafana.com/docs/grafana-cloud/platform/security-and-account-management/security-and-access/authentication-and-permissions/access-policies/) của đúng stack. Đặt `LOKI_PUSH_URL` đúng URL HTTPS dạng `https://logs-<vùng>.grafana.net/loki/api/v1/push`, `LOKI_USER_ID` dạng số và secret `LOKI_WRITE_TOKEN`. Đặt cùng một `OBS_PROBE_KEY` ngẫu nhiên từ 32 ký tự ở Netlify Functions và GitHub Environment `production` để phân biệt smoke test. Smoke test chỉ gửi chữ ký HMAC gắn với thời điểm, phương thức và tên Function. Chấp nhận sai lệch tối đa 60 giây. Chữ ký chỉ gắn nhãn, không cấp quyền hay miễn quota. Nếu thiếu, các request smoke được tính vào lưu lượng chung.
7. Khi đã xác minh quyền gửi, đặt `OBS_ENABLED=true` ở Netlify và phát hành. Thử truy vấn `{service="luna-chatbot",env="production",event="http_request",endpoint="health-ready"}` trong Explore. Kiểm tra cả sự kiện chat, catalog và quota khi có lưu lượng thích hợp. Mỗi lô tối đa 8 KiB, HTTP timeout 1 giây, không retry. Snapshot có ngân sách chờ 250 ms, một lần sau lượt đã gửi FPT. Hết thời gian chờ không hủy câu SQL đang chạy.
8. Riêng báo cáo CD, tạo GitHub Environment `monitoring` chỉ cho nhánh `main`, đặt variables `LOKI_PUSH_URL`, `LOKI_USER_ID` và secret `LOKI_WRITE_TOKEN` riêng. Bật biến **repository** `OBS_RELEASE_ENABLED=true`. Job chạy sau hai check và deploy, có thể báo `failed`, `degraded`, `verified`, `skipped` hoặc `superseded`. Nếu workflow bị hủy toàn bộ hoặc chưa khởi động được, có thể không có sự kiện. Giữ thông báo GitHub làm dự phòng.
9. Sau khi thấy đủ dữ liệu và nhận được log ready đều đặn trên 20 phút, bật `enable_log_alerts`. Kiểm tra hạn mức và tỷ lệ báo sai sau 7 ngày. Không bật quota USD nếu đơn giá cấu hình chưa được đối chiếu. Đọc [kế hoạch gốc](../../docs/MONITORING_ALERTING_PLAN.md) để xem giả định tải và diễn giải số liệu.

## Khi có cảnh báo

| Nhóm | Kiểm tra và xử lý |
|---|---|
| Site A, live hoặc ready mất kết nối | Kiểm tra từ mạng khác, DNS, TLS và [bản đang chạy](https://tanhchatbot.netlify.app/version.json). Nếu live đạt và ready lỗi, kiểm tra DB, khóa phiên, `chat_enabled` và lịch bảo trì. |
| Nhiều lỗi chat | Phân nhóm 5xx, kiểm tra phiên và xem thời điểm thay đổi SHA. Nếu lỗi xuất hiện sau phát hành, dùng [runbook quay lui](../../docs/CD_RUNBOOK.md). |
| Catalog | So lượt cần nguồn với GET thực tế, độ trễ và loại lỗi. Kiểm tra feed chỉ đọc và trần 1.500 ms. Không tự tăng timeout hay dùng lại giá cũ. |
| FPT, fallback, p95 | Phân biệt lỗi nhà cung cấp với giới hạn của Luna, so tuyến M1/M2 và kết quả sau fallback. Kiểm tra model hoặc khóa FPT khi có 401/403. |
| Quota | Xem ngày UTC, thời gian snapshot và số chưa đối soát. Không cộng hai cột USD. Không tự tăng hạn mức. |
| Mất mẫu, mất log | Kiểm tra probe, quyền ghi, hạn mức và các mã `luna_observation_failed` hoặc `luna_observation_configuration_invalid` trong Netlify. Nếu không có khách, thiếu số liệu chat là bình thường. |
| Release | Xem SHA, run ID và Job Summary trên GitHub. Mở URL phiên bản thật trước khi quyết định rollback. |

**Cách đọc ngưỡng** · Với chu kỳ 5 phút, cần ít nhất hai mẫu cùng lỗi trong cửa sổ 10 phút để báo P1. Khi có một mẫu tốt xen kẽ, quy tắc giữ trạng thái trước. Hai mẫu cùng đạt mới xác nhận phục hồi. Nhóm tỷ lệ có thời gian chờ phục hồi 10 phút. Khi lưu lượng ít, nhóm lỗi hàng loạt dùng điều kiện 100% lỗi với ít nhất 5 lượt trong 15 phút. Thiếu mẫu giữ trạng thái trước, cần kiểm tra thủ công nếu không có thêm lưu lượng. Dùng cảnh báo riêng cho probe không phát mẫu 15 phút và ready mất log 20 phút. Alert được gom theo dịch vụ, môi trường và mức độ. Chưa cài cơ chế tự triệt tiêu mọi cảnh báo P2 khi có P1.

**Dừng an toàn** · Để dừng gửi log, đặt `OBS_ENABLED=false` ở Netlify, `OBS_RELEASE_ENABLED=false` tại GitHub, áp dụng cấu hình và kiểm tra thực tế. Khi nghi lộ thông tin đăng nhập, thu hồi token ghi ngay. Để tạm dừng email, đặt hai cờ alert về false và áp dụng Terraform. Tắt riêng `enable_checks` nếu cần dừng cả probe. Không xóa stack hoặc thay đổi DB của khách hàng.
