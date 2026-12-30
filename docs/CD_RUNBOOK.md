# Phát hành Luna Chatbot trên Netlify

Quy trình áp dụng cho Site B [tanhchatbot](https://app.netlify.com/projects/tanhchatbot/deploys). Site A, dữ liệu đơn hàng và migration Supabase nằm ngoài workflow này. Xem [kế hoạch và lý do thay đổi](CD_PLAN.md).

## Luồng phát hành

1. Tạo PR vào `main`. Hai check bắt buộc là **Luna offline checks** và **Luna browser checks**. Kiểm tra kỹ thay đổi trong workflow, lockfile, mã deploy và Functions trước khi merge. Repo công khai, không đưa thông tin đăng nhập vào PR, artifact hoặc log.
2. Sau khi merge, [workflow](../.github/workflows/ci.yml) kiểm tra lại SHA của push. Khi cả hai check thành công và biến repo `CD_ENABLED=true`, job **Luna production** nhận khóa phát hành. Các job PR và nhánh tính năng không có token Netlify.
3. Job tải artifact theo ID của chính lần chạy CI, kiểm tra manifest và từng tệp trong `public/`. CLI được khóa phiên bản riêng trong [thư mục công cụ](../.github/netlify/package.json). CLI đóng gói lại Functions từ cùng SHA. ZIP kiểm thử là bản tạm, không được dùng làm đầu vào deploy.
4. [Script phát hành](../scripts/cd/deploy.mjs) đối chiếu site, khóa, trạng thái build và HEAD. SHA cũ được bỏ qua. Nếu SHA đã phục vụ khách, chỉ chạy lại kiểm tra. Khi upload, script dùng `--prod-if-unlocked`, xác nhận ID thực tế và [phiên bản trên domain chính](https://tanhchatbot.netlify.app/version.json).
5. [Smoke test](../scripts/smoke-production.mjs) dùng phiên mới, kiểm tra health, CORS, gửi lời chào hai lần, đối chiếu replay, kiểm tra giá dưới 100k và thu hồi phiên. Cảnh báo catalog xuất hiện trong log. Nếu cả ba lần tra đều trả `CATALOG_UNAVAILABLE`, xem trạng thái suy giảm trong Summary, không lấy bản này làm mốc tốt mới. Không tự rollback khi nguồn sản phẩm chậm.

Xem [Actions](https://github.com/Tanh2k8-123/Chatbot_Luna/actions/workflows/ci.yml) để tìm Summary. Dòng **Known good deploy** xác định mốc phục hồi đã qua smoke. **Previous deployment** chỉ ghi nhận bản ngay trước lần chạy. Nếu job bị bỏ qua vì SHA cũ, kiểm tra lần chạy mới hơn.

## Cấu hình vận hành

- GitHub Environment `production` chỉ cho nhánh `main`. Biến `NETLIFY_SITE_ID` trỏ tới Site B. Secret `NETLIFY_AUTH_TOKEN` chỉ cấp cho bước phát hành. Khi thay token, cập nhật tại Environment rồi xác minh trên một bản phát hành có kiểm soát. Không ghi giá trị vào lệnh hoặc nhật ký. Token có quyền cấp tài khoản nên ưu tiên tách danh tính triển khai khi có thể.
- Để Netlify ở **Stopped builds** khi dùng GitHub CD. Cấu hình này cũng ngừng Deploy Preview và build hook tự động. Nếu bật lại Git builds, phải dừng GitHub CD và xác minh HEAD trước. Không chạy hai đường phát hành đồng thời.
- Biến runtime của Functions vẫn ở Netlify. Không đưa khóa FPT, chuỗi kết nối, khóa HMAC hoặc phiên khách vào GitHub Actions.
- Thêm tài nguyên tĩnh mới cần cập nhật danh sách cho phép và test của [manifest](../scripts/cd/artifact.mjs). Dùng `npm run test:cd` cho các ca lỗi giả lập. Dùng `npm run test:e2e` sau khi build và cài Python Playwright 1.60.0 cùng Chromium.
- Khi muốn chạy lại, chọn lần push mới nhất của `main`, xác minh SHA. Artifact hết hạn sau 7 ngày thì chạy lại tất cả job. Khi CLI timeout, kiểm tra deploy trên dashboard trước để tránh upload trùng.

## Nếu phát hành lỗi

1. Đặt biến repo `CD_ENABLED=false`. Kiểm tra job đang chạy và đang chờ. Không giả định việc đổi biến dừng được một job đang upload. Khóa phát hành trên Netlify nếu cần. Giữ nguyên Stopped builds.
2. Nếu lỗi trước upload, xác nhận deploy cũ vẫn đang phục vụ. Nếu lỗi sau upload, đối chiếu deploy ID đang phục vụ với ID có vấn đề. Dừng quy trình quay lui nếu một bản mới hơn đã thay thế.
3. Kiểm tra [health-ready](https://tanhchatbot.netlify.app/health/ready), trạng thái DB và lỗi nguồn sản phẩm. Nếu lỗi làm mất khả năng chat, sai giá hay sai phiên do bản mới, tìm bản tốt đã ghi nhận trong Actions. Dùng **Publish Deploy** trên Netlify cho đúng ID. Không xóa phiên, hoàn nguyên database hay thay cấu hình AI để thay thế bước này.
4. Xác nhận lại ID và chạy `node scripts/smoke-production.mjs <SHA-40-ký-tự>` trên bản có version.json. Với bản cũ chưa có version.json, xác nhận ID và commit trên Netlify, kiểm tra health và phiên thủ công. Ghi lại thời gian phục hồi, kết quả và lý do.
5. Sửa hoặc revert bằng PR. Sau khi đã xác minh, mở khóa và bật CD trước push sửa lỗi lên `main`. Nếu thay đổi đã merge khi CD tắt, kiểm tra lại nhánh và chạy lại toàn bộ workflow push của SHA hiện tại. Chỉ bật lại khi đã loại trừ deploy nháp hoặc job chờ không mong muốn.
