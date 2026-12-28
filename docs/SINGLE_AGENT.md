# Luna · Chạy thử và đánh giá Single Agent

Bản nâng cấp ngày 24/12/2026 dựa trên commit `784b33d`. Cấu trúc JSON, cơ chế xác thực theo phiên và schema PostgreSQL được giữ nguyên. Không cần migration mới.

Riêng Netlify site `tanhchatbot` với `APP_ENV=staging` hoặc `production`, máy chủ chọn M2 khi đã bật FPT, có khóa và dùng đúng endpoint mặc định cùng model `DeepSeek-V4.1-Flash-1214`. [Netlify cung cấp SITE_NAME cho Functions](https://docs.netlify.com/build/functions/environment-variables/). Cờ `SINGLE_AGENT_ENABLED` đặt tường minh ở server luôn được ưu tiên. Đặt `false` và triển khai lại để tắt M2. Với local và site khác, mặc định vẫn là M1.

Đọc `Server-Timing` trên phản hồi HTTP của chat để phân biệt `m2` (Agent xử lý), `fallback` (quay về M1), `m1` và `replay`. Mỗi lần gọi mô hình có tên bước, kết quả và thời gian tính bằng ms. `ok-deepseek-confirmed` cho biết phản hồi hợp lệ có trường model trùng tên DeepSeek yêu cầu. `ok-deepseek-requested` cho biết yêu cầu gửi tới FPT chỉ định model đó, nhưng phản hồi không xác nhận đúng tên. Không đưa câu hỏi, mã phiên hay khóa vào thông tin đo này.

## Chọn chế độ

| Chế độ | Cấu hình phía máy chủ | Hành vi |
|---|---|---|
| M0 | Mã trước khi nâng cấp tại `784b33d` | Mốc lịch sử để tái hiện lỗi. Không cần đưa mã cũ lên lại. |
| M1 | `SINGLE_AGENT_ENABLED=false` | Luồng trực tiếp đã sửa nghiệp vụ. Khi `LLM_ENABLED=true`, M1 vẫn có thể dùng phân tích AI cho câu tự do. |
| M2 | `SINGLE_AGENT_ENABLED=true` và `LLM_ENABLED=true` | Luồng trực tiếp cho câu rõ, Agent cho câu khó. Chạy thật cần cấu hình FPT hợp lệ ở server. |
| Thử ngoại tuyến | `npm run benchmark:m1-m2` | Script tự dựng cả M1 và M2 với mô hình giả lập và PGlite trong bộ nhớ. Không cần khóa hay dịch vụ thật. |

Không cho widget quyết định bật Agent. Giữ `LLM_SYNTHESIS_ENABLED=false`. Nếu bật cờ tổng hợp cũ để kiểm thử, văn bản tổng hợp chỉ được kiểm tra rồi loại khỏi nội dung gửi khách. Việc bật cờ này có thể tốn thêm một lần gọi FPT.

## Kiểm tra tại máy phát triển

Dùng Node.js từ 20, Python 3.12 và Chromium của Playwright. Tại thư mục gốc repo chatbot, nếu máy mới thì chạy `npm ci`, `python -m pip install -r backend/requirements.txt` và cài Playwright cùng Chromium nếu chưa có. Trong PowerShell riêng cho kiểm thử, chạy các lệnh sau.

```powershell
$env:APP_ENV = 'test'
$env:CATALOG_MODE = 'fixture'
$env:PGLITE_DATA_DIR = ':memory:'
$env:DATABASE_URL = ''
$env:LLM_API_KEY = ''
$env:LLM_ENABLED = 'false'
$env:SINGLE_AGENT_ENABLED = 'false'
$env:CONTACT_CONFIG_SOURCE = ''
$env:PYTHONUTF8 = '1'
npm run verify
npm run benchmark:m1-m2
npm run test:e2e
npm run test:bundles
```

- `verify` chạy kiểm tra ranh giới module, TypeScript, lint, build, G0 Python/Node, Vitest và 100 ca ngoại tuyến. Kết quả ở `evals/latest-eval-report.json`.
- `benchmark:m1-m2` tạo `evals/latest-m1-m2-benchmark.json`. Script báo lỗi nếu có ca xấu đi, lỗi nghiêm trọng hoặc khác mốc từng lượt trong `evals/modular-baseline.json`. Mỗi bên dùng DB riêng. Mỗi ca dùng phiên mới, cùng mốc thời gian, bản dữ liệu và nội dung hội thoại. M1 và M2 đều được phép gọi mô hình giả lập theo schema tương ứng.
- `test:e2e` chạy demo M1 tại hai origin `127.0.0.1:4175` và `127.0.0.1:8890`, tự dừng máy chủ khi xong. Các bài thử bao gồm chọn biến thể, so sánh, hỏi phụ kiện, tải lại trang, phát lại yêu cầu sau lỗi, thu hồi phiên, giỏ hàng demo và phản hồi trên mobile.
- Muốn mở demo M1 thủ công, giữ cấu hình cô lập ở trên, đặt `$env:APP_ENV='local'`, chạy `npm run dev:local` và mở `http://127.0.0.1:4173`. Dùng Ctrl+C để dừng. Các biến đặt ở cửa sổ PowerShell này chỉ áp dụng cho phiên đó.

## Những thay đổi cần giữ khi quay lui

| Ca đã thấy ở M0 | Quy tắc đã triển khai ở M1 và M2 |
|---|---|
| A · So hai mẫu nhưng trả ba bản của mẫu đầu | Lưu ID từ thẻ thật sự hiển thị. Tra lại danh sách thuộc đúng phiên, giữ thứ tự, xác minh giá mới và hỏi rõ khi ID mất, trùng hoặc vượt phạm vi. |
| B · Tóm tắt bịa tồn kho và bảo hành | Backend dựng dữ kiện bằng code. Dẫn chứng giá không được dùng để khẳng định tồn kho. |
| C · Ưu tiên 95k làm mất trần dưới 100k | Tách điều kiện bắt buộc khỏi mức dùng để xếp hạng. Khách phải chủ động thay đổi trần. |
| D · Bỏ sót “bắt buộc còn hàng” | Tách chưa rõ, hết hàng, không khớp và lỗi nguồn. Chỉ nhận hàng đã xác minh nếu khách bắt buộc. |
| E · Gợi ý chung chứa cam kết | Dùng mẫu tư vấn có sẵn. Không hiển thị trực tiếp `general_tip` do model gửi về. |

**Hai lỗi phát hiện khi tiếp tục bản làm dở.** “Có remote” vừa là nhãn một lựa chọn, vừa là bộ lọc. Khi khách yêu cầu tìm đèn dưới 100k có remote, M1 trả hai mẫu 85.000đ và 95.000đ trên G0. M2 từ chối yêu cầu tra chi tiết một mã 238.000đ không liên quan, kể cả khi mã đó tồn tại. Khi khách hỏi “Đồng hồ + Remote giá bao nhiêu và có kèm củ sạc không?”, Luna giữ đúng một biến thể, trả giá 152.150đ và nêu phụ kiện chưa xác minh. Các giá này chỉ dùng để kiểm thử.

## Theo dõi một lượt

1. `chatEngine.ts` nhận lượt theo phiên và chống trùng. `nlu.ts` phân tích yêu cầu. `referenceResolver.ts` kiểm tra tham chiếu, `stateMerger.ts` xử lý thay đổi điều kiện. `router.ts` chọn luồng.
2. `singleAgent.ts` chỉ chấp nhận hành động có cấu trúc. `tools.ts` cung cấp `search_products`, `get_product_details` và `search_knowledge`. Khi kết quả đầu đủ dùng, dừng sớm. Nếu cần, lần model tiếp theo có thể chọn hỏi rõ, dừng hoặc tra thêm một đợt cuối.
3. `turnContext.ts` dùng chung thời gian, bộ đếm và snapshot trong một lượt. Tối đa 2 lần gọi model kể cả thử lại, 4 lần tra cứu, 2 đồng thời. Trần dự kiến 12 giây gồm 1 giây hoàn tất. Timeout model tối đa 5 giây, công cụ 1,5 giây, giảm theo thời gian còn lại. Giới hạn đầu vào dùng ước lượng token, cần đối soát bằng usage thật.
4. `grounding.ts` quản lý bằng chứng. Khi kế hoạch sai, M1 có thể tiếp tục trong cùng lượt, cùng hạn mức. Chỉ lưu một kết quả cuối. Tra log theo `request_id`, xem `route`, `route_reason`, `stop_reason`, `agent_fallback_reason`, `model_calls`, `tool_calls`, `source_reads`, `peak_parallel_tools` và `latency_ms`. Không sao chép nội dung riêng của khách, khóa hoặc mã phiên vào báo cáo.

## Đọc kết quả đối chứng

Mốc M0 đã qua 18 bài Vitest và 100 kiểm tra tự động nhưng vẫn tái hiện được A–E. Nhóm kiểm thử mới nằm ở `tests/regression-a-to-e.test.ts`, `tests/tools-and-boundaries.test.ts` và `tests/single-agent-m2.test.ts`. M0 chưa chạy bộ 16 ca mới nên không có điểm M0 tương ứng.

| Chỉ số trên bộ 16 ca, 20 lượt mỗi chế độ | M1 | M2 |
|---|---:|---:|
| Nhiệm vụ đạt điều kiện tự động | 15/16 | 16/16 |
| Ca nghiêm trọng trượt | 0 | 0 |
| Lần gọi model giả lập | 1 | 13 |

BM-11 là ca cải thiện. Khi bàn nhỏ và có nhiều kiểu lắp, M1 liệt kê ngay các lựa chọn. M2 hỏi kiểu lắp, rồi lọc theo câu trả lời “Kẹp bàn”. 15 ca còn lại cùng đạt. Các quyết định của model do kịch bản cung cấp nên kết quả này chỉ kiểm tra bộ điều phối và phản hồi. Chênh lệch 12 lần gọi giả lập cho thấy cần đo chi phí trước khi mở rộng. Số đo tốc độ local không đại diện cho Netlify hoặc FPT.

## Điều kiện thử thật và quay lui

1. Dùng staging riêng sau khi chủ dự án duyệt phạm vi, tải, hạn mức chi phí và quyền dùng FPT. Xác nhận DB thử, secret phía server, health-live, health-ready và cấu hình liên hệ. Thử tạo phiên, gửi tin, nhận thẻ, kiểm tra nguồn và thu hồi phiên. Không dùng dữ liệu khách thật cho bài thử.
2. Chốt cùng một tập hội thoại chưa dùng để tinh chỉnh, cùng nguồn và cấu hình. Chấm độc lập 15 ca nghiệm thu. So M1 và M2 trên từng nhóm. Đo số ý đúng, bỏ sót, hỏi lặp, lỗi hạ tầng, lượt phải quay về M1, p50/p95, token và chi phí trên nhiệm vụ hoàn thành đúng. Tách yêu cầu thiếu usage khỏi chi phí đã đối soát.
3. Mục tiêu đề xuất gồm 0 lỗi nghiêm trọng trong bộ thử, ≥90% câu hỗn hợp đúng, ≥95% tham chiếu đúng, bỏ sót ≤10% ý đủ dữ kiện. p95 API trực tiếp ≤800 ms, phân tích ≤6 giây, tất cả lượt thành công ≤8 giây. Lỗi hạ tầng ngoài dự kiến <2%. Chưa đo các ngưỡng này trên hệ thống thật.
4. Chỉ mở thử khi lợi ích ở ca khó đạt mức đã thống nhất và còn trong ngân sách. Khi sai giá, sai phiên, bịa cam kết, ghi trùng hoặc vượt chi phí, đặt `SINGLE_AGENT_ENABLED=false` ở đúng môi trường server, phát hành lại Functions nếu nền tảng yêu cầu. Kiểm tra phiên đang mở, giá, yêu cầu gặp người và gửi lại cùng mã tin. Nếu cần tắt cả phân tích AI của M1, đặt thêm `LLM_ENABLED=false`.
5. Shop cần xác nhận theo biến thể các trường kiểu lắp, diện tích chân đế, độ dày mép bàn kẹp được, phụ kiện, nguồn tồn kho và độ mới. Tài liệu web cần điều khoản, kênh, phạm vi, ngày hiệu lực, thu hồi, người duyệt và phiên bản. Giữ bản nháp trong `backend/data/review/` tách biệt khỏi `data/approved/`. Xác nhận cấu hình liên hệ ở đúng môi trường. Khách tự mở và gửi Zalo.
