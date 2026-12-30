# Kế hoạch CD cho Luna Chatbot

**Trạng thái** · Đề xuất ngày 30/12/2026, dựa trên `8348fa8`. Đây là kế hoạch gốc. Xem [hướng dẫn vận hành hiện hành](CD_RUNBOOK.md) và [workflow](../.github/workflows/ci.yml) để biết cấu hình áp dụng.

**Mục tiêu** · Chỉ phát hành một commit của `main` sau khi các kiểm thử bắt buộc của chính commit đó thành công. Xác nhận bản đang phục vụ khách, kiểm tra chat và có đường quay lui về bản tốt gần nhất.

## 1. Vấn đề đã xác minh

Site B [tanhchatbot](https://tanhchatbot.netlify.app) đã có CD qua liên kết Git. Khi push lên `main`, GitHub và Netlify chạy độc lập. Với [commit 8348fa8](https://github.com/Tanh2k8-123/Chatbot_Luna/commit/8348fa8f59996f4fb388b5b97afbefc3329a923f), thứ tự thực tế ngày 28/12/2026 theo giờ Việt Nam là

| Giờ | Sự kiện |
|---|---|
| 15:36:34 | Job kiểm thử GitHub Actions bắt đầu |
| 15:36:48 | Netlify [đưa bản mới lên production](https://app.netlify.com/projects/tanhchatbot/deploys/6b321f8a52bfaad6ef1318a9) |
| 15:37:30 | [Job CI thành công](https://github.com/Tanh2k8-123/Chatbot_Luna/actions/runs/52258099832) |

Khách đã có thể sử dụng bản mới **khoảng 42 giây trước khi CI kết thúc**. Nếu kiểm thử cuối thất bại, quy trình hiện tại vẫn để bản đó phục vụ khách.

Repo đang công khai, API GitHub báo `main` chưa được bảo vệ. [Workflow hiện tại](../.github/workflows/ci.yml) có một job `verify-offline`, đã kiểm tra ranh giới module, TypeScript, lint, build, đóng gói Functions, G0, Vitest, 100 ca tự động, benchmark M1/M2 và tệp công khai. [E2E desktop và mobile](../tests/e2e/run_playwright_e2e.py) hiện chạy riêng.

## 2. Phương án đề xuất

Dùng một workflow GitHub Actions điều phối CI và CD. GitHub kiểm tra, chọn commit và gọi Netlify CLI. Netlify tiếp tục phục vụ web, Functions và quản lý biến môi trường runtime. Dùng lại Site B, chưa cần thêm máy chủ hoặc database. Website bán hàng `Luna_web`, đơn hàng và migration Supabase nằm ngoài phạm vi.

```mermaid
flowchart TD
    A["Pull request hoặc push"] --> B["verify-offline"]
    A --> C["E2E Chromium với dữ liệu mẫu"]
    B --> D{"Cả hai đạt trên cùng SHA?"}
    C --> D
    D -->|Không| X["Dừng trước phát hành"]
    D -->|Có| E{"Push main, CD bật và SHA còn mới nhất?"}
    E -->|Không| Y["Kết thúc, không deploy"]
    E -->|Có| F["Ghi nhận bản đang chạy, tải bản đã kiểm tra lên Netlify"]
    F --> G["Xác nhận deploy ID và SHA trên tên miền chính"]
    G --> H["Kiểm tra phiên, chat, phát lại và catalog"]
    H --> I["Ghi kết quả hoặc báo lỗi để quay lui"]
```

**Chỉ một đường phát hành tự động.** Khi chuyển sang GitHub Actions, đặt Build status của đúng site `tanhchatbot` thành **Stopped builds**. Netlify vẫn cho phép deploy bằng CLI/API. Đổi lại, build theo Git, build hook, branch deploy và Deploy Preview tự động của site đều dừng. Giữ liên kết Git để có thể khôi phục cơ chế cũ. Xem [hướng dẫn dừng build của Netlify](https://docs.netlify.com/build/configure-builds/stop-or-activate-builds/).

Giai đoạn đầu dùng E2E hai origin trên runner cho PR. Nếu sau này cần URL preview, tách cấu hình và dữ liệu thử trước khi cho phép chạy mã PR. Không đưa khóa production vào preview.

## 3. Thiết kế workflow

| Job | Khi nào chạy | Việc cần làm |
|---|---|---|
| `verify-offline` | Giữ các trigger hiện tại | Giữ toàn bộ kiểm tra cũ. Với push `main`, lưu `public/` sau khi kiểm tra tệp, kèm SHA và manifest checksum tạo bên ngoài thư mục công khai. |
| `e2e` | Song song với `verify-offline` | Node 22, Python 3.12, `npm ci`, cài Playwright Python đã khóa phiên bản và Chromium kèm thư viện hệ thống. Chạy build và `npm run test:e2e` với fixture, PGlite trong bộ nhớ và LLM tắt. |
| `deploy-production` | Chỉ push `main` sau khi hai job trên đạt | Dùng GitHub Environment `production`. Kiểm tra SHA, tải artifact cùng lần chạy, deploy, xác nhận và chạy smoke test trong cùng một khóa phát hành. |

Khung điều kiện dưới đây dùng để thảo luận khi triển khai. Các bước thực thi sẽ được thêm vào [ci.yml](../.github/workflows/ci.yml).

```yaml
deploy-production:
  needs: [verify-offline, e2e]
  if: >-
    github.event_name == 'push' &&
    github.ref == 'refs/heads/main' &&
    github.repository == 'Tanh2k8-123/Chatbot_Luna' &&
    vars.CD_ENABLED == 'true'
  environment: production
  permissions:
    contents: read
  concurrency:
    group: luna-site-b-production
    cancel-in-progress: false
  timeout-minutes: 15
  # steps được mô tả bên dưới
```

Đặt `CD_ENABLED` ở cấp **repository** để điều kiện job đọc được trước khi vào environment. Dùng [needs và concurrency](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) ở cấp job. Không dùng `always()` để mở bước phát hành. Không hủy job đang upload vì có push mới.

### Trình tự trong job production

1. Checkout chính xác `github.sha`, tắt lưu thông tin đăng nhập Git. Cài dependency theo lockfile, gồm Netlify CLI khóa phiên bản. Kiểm tra `git rev-parse HEAD`, manifest và checksum của artifact đúng SHA từ **cùng workflow run**. Cấm lấy artifact mới nhất theo tên nhánh.
2. Đọc site bằng API. Đối chiếu ID, tên và URL với Site B. Xác nhận build theo Git đã dừng, site không bị khóa, ghi ID bản đang phục vụ và bản tốt gần nhất. Nếu SHA đã chạy đúng và không có thay đổi cấu hình chủ đích, chỉ chạy kiểm tra sức khỏe khi chạy lại.
3. Ngay trước upload, đọc lại HEAD của `main` trên GitHub. Nếu đã có SHA mới, bỏ qua bản cũ và ghi lý do. Nếu không xác minh được, dừng. Job đến sau phải kiểm tra lại sau khi lấy khóa. Nếu SHA mới xuất hiện giữa lúc upload, hoàn tất xác minh bản đang chạy, sau đó để bản mới đi qua CI.
4. Chạy lệnh dưới đây từ gốc repo bằng CLI đã cài. Đưa SHA đầy đủ và mã run vào thông điệp phát hành. Chỉ chuyển các trường cần thiết từ JSON sang báo cáo.

   ```bash
   npx --no-install netlify deploy --no-build --prod-if-unlocked \
     --site "$NETLIFY_SITE_ID" --dir public --functions netlify/functions \
     --message "Luna $GITHUB_SHA run $GITHUB_RUN_ID" --json
   ```

5. Kiểm tra deploy ID trả về thuộc đúng site, có trạng thái `ready`, context production và trùng `published_deploy.id`. Giới hạn chờ đề xuất 3 phút. [CLI Netlify](https://cli.netlify.com/commands/deploy/) có thể tạo bản nháp khi site bị khóa. CLI trả mã 0 chưa đủ để báo phát hành thành công. Nếu timeout, đối chiếu trạng thái trước khi thử lại để tránh deploy trùng.
6. Thêm `public/version.json` lúc build CI, chỉ chứa SHA công khai. Đọc từ tên miền chính với truy vấn tránh cache và kiểm tra đúng SHA. So sánh thêm `commit_ref` nếu API có trả về. Ghi SHA, run, deploy ID mới, deploy ID trước, kết quả kiểm tra và liên kết logs vào Job Summary. Chỉ đánh dấu bản tốt sau khi kiểm tra bắt buộc đạt.

**Giới hạn cần biết** · [test:bundles](../tests/function_bundles.py) tạo ZIP trong thư mục tạm rồi xóa. Phương án này dùng lại nội dung tĩnh đã kiểm tra và đóng gói Functions từ đúng SHA với [netlify.toml](../netlify.toml). Các ZIP do CLI tạo có thể khác ZIP dùng lúc test. Cần xác minh tám Functions và dữ liệu `included_files` trên bản thử nghiệm trước khi bật tự động.

## 4. Quyền và cấu hình

| Vị trí | Cấu hình đề xuất |
|---|---|
| GitHub repository variables | `CD_ENABLED=false` lúc chuẩn bị. Đổi thành `true` sau diễn tập. |
| GitHub Environment `production` | Chỉ cho nhánh `main`, không cho tag. `NETLIFY_SITE_ID` là variable. `NETLIFY_AUTH_TOKEN` là environment secret chỉ truyền vào bước cần Netlify. Dùng danh tính triển khai có quyền tối thiểu khả dụng. |
| Netlify Functions | Giữ `DATABASE_URL`, `PAYLOAD_HMAC_KEY`, `LLM_API_KEY`, cấu hình CORS và M1/M2 tại Netlify. Kiểm tra chúng có hiệu lực trong context production sau khi đổi đường deploy. |
| GitHub ruleset cho `main` | Đề xuất yêu cầu PR với hai check CI và E2E, chặn force-push. Chỉ bật sau khi hai check đã xuất hiện trên PR. Không bắt buộc người duyệt thứ hai nếu dự án chỉ có một người. Không đặt job deploy làm check bắt buộc trên PR. |

Giữ `GITHUB_TOKEN` ở mức đọc, ghim action bên thứ ba theo SHA đã kiểm tra, rà soát thay đổi workflow trước khi merge. PR và fork chỉ chạy test, không dùng `pull_request_target` để chạy mã PR có secret. Không in token, nội dung chat, số điện thoại, chuỗi DB, phản hồi API thô hoặc file cấu hình CLI. Xem [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) và [bảo vệ nhánh](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).

## 5. Kiểm tra sau phát hành

Viết `scripts/smoke-production.mjs` dùng URL cố định của Site B và origin `https://denhocluna.netlify.app`. Chỉ tạo phiên thử riêng, đặt timeout cho từng request, không gửi thông tin khách hàng.

| Mức | Kiểm tra | Điều kiện đạt |
|---|---|---|
| Bắt buộc | `/version.json`, `/health/live`, `/health/ready` | Đúng SHA, HTTP 200, `status=ready`, DB `ok`, chat bật |
| Bắt buộc | Preflight `OPTIONS`, tạo phiên, gửi “Xin chào” | CORS đúng origin, tạo phiên 201, chat 200 và có trả lời |
| Bắt buộc | Gửi lại nguyên payload với cùng `client_message_id` | Giữ nguyên `turn_id` và câu trả lời, nhận tuyến `replay` |
| Bắt buộc | Thu hồi phiên trong `finally` kể cả khi chat lỗi | `DELETE /.netlify/functions/sessions-current` thành công, `revoked=true` |
| Theo dõi riêng | Hỏi “Tìm đèn học dưới 100k” | Nếu trả thẻ thì giá đã xác minh phải dưới trần. Chấp nhận không có mẫu phù hợp. Sai giá là lỗi bắt buộc. |

Nếu gặp `503 CATALOG_UNAVAILABLE`, thử lại tối đa hai lần, cách nhau vài giây. Ghi cảnh báo kể cả khi phục hồi. Nếu cả ba lần đều lỗi, báo suy giảm dịch vụ, kiểm tra nguồn và so với bản trước, không tự rollback chỉ vì lỗi catalog. Lần phát hành trước đã có một lỗi như vậy rồi hai lần thành công. Giữ nguyên quy tắc không dùng giá cũ khi chưa xác minh. Không đưa gọi FPT thật, gửi Zalo hay tạo đơn vào smoke test mặc định.

## 6. Chuyển đổi và quay lui

| Bước | Công việc | Điều kiện chuyển tiếp |
|---|---|---|
| 1 · Chuẩn bị | Tạo nhánh tính năng, thêm E2E, script smoke, phiên bản, workflow với CD tắt. Kiểm thử các nhánh sai bằng API giả lập. | PR đạt, không có secret production. Chưa merge trong lúc Netlify vẫn tự phát hành từ `main`. |
| 2 · Chuyển quyền phát hành | Ghi lại cấu hình, deploy tốt và SHA thực tế ngay trước chuyển đổi. Tạm ngừng merge, chờ build cũ hoàn tất. Tạo environment, dừng Netlify Builds rồi merge PR với CD tắt. | Bản cũ vẫn phục vụ khách. Push `main` chạy CI mà không sinh production deploy. |
| 3 · Diễn tập | Chạy thử trên SHA đã qua CI bằng bản nháp từ nhánh tin cậy với cấu hình thử cô lập. Nếu chưa có DB thử, chỉ kiểm tra bundle, phiên bản và tài nguyên tĩnh trên draft, không dùng DB thật cho preview. | Xác nhận đúng site, dữ liệu đóng gói, đường dẫn API, cách đọc deploy ID và cách khôi phục. |
| 4 · Bật CD | Bật biến repo, merge một thay đổi nhỏ qua PR, theo dõi GitHub và Netlify. | Có đúng một production deploy cho SHA mới sau CI. Smoke test đạt, ghi nhận bản tốt. |

**Nếu bản mới gặp lỗi nghiêm trọng** · Đặt `CD_ENABLED=false`, kiểm tra các job đang chạy và đang chờ vì đổi biến không dừng job đã bắt đầu. Khóa phát hành, xác nhận deploy lỗi vẫn đang phục vụ rồi dùng [Publish Deploy của Netlify](https://docs.netlify.com/deploy/manage-deploys/manage-deploys-overview/) để đưa bản tốt gần nhất trở lại. Kiểm tra lại ID, health, phiên, chat và replay. Bản trước khi thêm `version.json` được xác minh bằng ID và SHA đã ghi. Không tự động hoàn nguyên Supabase. Sửa hoặc revert mã qua PR trước khi mở lại CD.

**Nếu cần bỏ cơ chế CD mới** · Tắt job deploy, chờ hết upload, xác nhận HEAD của `main` an toàn, rồi mới kích hoạt lại Netlify Builds. Giữ một đường phát hành duy nhất. Giai đoạn đầu quay lui thủ công để tránh ghi đè một bản tốt mới hơn.

## 7. Tiêu chí nghiệm thu

- [ ] PR, fork, nhánh tính năng và CI thất bại không tạo production deploy.
- [ ] Hai push liên tiếp không khiến bản cũ ghi đè bản mới. Chạy lại cùng SHA không upload trùng.
- [ ] Thiếu token, sai site, site bị khóa, sai checksum hoặc sai SHA đều dừng và báo rõ nguyên nhân.
- [ ] Đúng tám Functions, đúng tệp dữ liệu, đúng origin của widget. Không lộ dữ liệu nhạy cảm trong log hoặc artifact.
- [ ] Có bằng chứng thứ tự CI đạt → phát hành → smoke test đạt trên cùng SHA.
- [ ] Đã diễn tập quay lui, kiểm tra phiên cũ và ghi lại thời gian phục hồi. Mục tiêu ban đầu dưới 5 phút, chưa phải kết quả đo.
