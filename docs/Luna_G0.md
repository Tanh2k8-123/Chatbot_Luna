# Luna G0 · Nguồn bán hàng, DeepSeek và kết nối Netlify

**Đối chiếu ngày 22/12/2026, giờ Việt Nam.** Đã đọc trang công khai và API danh mục. Chưa thay đổi site, Google Sheet hay Google Apps Script. Chưa gửi đơn hàng hay gọi FPT thật. [Kế hoạch v3](Luna_Chatbot_Plan_Architecture_Technical_v3.md) mô tả API sẽ xây ở G1–G3.

## 1. Dữ liệu xuất phát từ đâu?

```mermaid
flowchart LR
    G["Google Sheets · Sản phẩm"] --> A["Google Apps Script"]
    A -->|GET products=1| W["Website Netlify"]
    A -->|GET products=1| S["Đồng bộ và kiểm tra"]
    S --> D[("Catalog đã kiểm tra")]
    W -->|"/api/*"| N["Netlify rewrite"]
    N --> B["FastAPI trên Render"]
    B --> D
    B -->|Chỉ gửi dữ liệu cần thiết| F["FPT DeepSeek"]
```

[Trang Luna](https://denhocluna.netlify.app/) có JavaScript trực tiếp trong HTML. Trong mã công khai, SHEET_URL trỏ đến [feed sản phẩm JSON](https://script.google.com/macros/s/AKfycbyAYABPP5JZS_qljmLja4Q1glVg6mIDzr671gFgK4GVNWvzjqbwn1GNfOGWGz2a_xfmOw/exec?products=1). loadProducts() đọc bản tạm luna-products-v2 trong localStorage rồi gọi GET, setProducts() nhận mảng products. Chú thích ghi dữ liệu gốc ở trang tính “Sản phẩm”. Chưa có quyền xem Sheet và Code.gs để đối chiếu giá tính khi đặt hàng. URL POST cùng dịch vụ dùng để gửi đơn, phải tách khỏi công cụ của chatbot.

**Kết quả chuẩn hóa** · [CSV để shop rà từng lựa chọn](backend/data/review/variants.csv) · [JSON cho lập trình](backend/data/review/catalog.json) · [Ghi chú thông số và phụ kiện](backend/data/review/product_notes.review.json)

| Dữ liệu | Quy tắc dùng cho Luna |
|---|---|
| 13 sản phẩm, 42 lựa chọn | 39 option có tên và 3 bản mặc định. Phân theo biến thể gồm 34 đèn học, 2 đèn ngủ, 6 phụ kiện |
| Giá | Theo priceOf trên web. Có option thì bắt buộc khớp giá đúng option. Không lấy giá niêm yết thấp nhất làm giá mọi phiên bản |
| ID | Giữ ID sản phẩm dạng chuỗi. Mã tạm cho biến thể gồm id và nhãn chuẩn hóa, không phụ thuộc thứ tự. Đổi nhãn sẽ đổi mã. Nên thêm ID cố định cho từng option trong nguồn và trả về qua API |
| Thuộc tính | Chỉ nhận remote, đồng hồ, chiều dài và pin khi nhãn nêu rõ. Null là chưa đủ dữ liệu. Không suy từ tiêu đề, review, số đã bán hay tên sản phẩm ra phụ kiện, hiệu quả sức khỏe hoặc tồn kho |
| Phụ kiện | included_accessories=null, accessories_complete=false cho đến khi xác nhận bộ hàng từng bản. Có ghi chú sản phẩm loại trừ củ sạc ở tệp rà soát, chưa tự gán cho mọi bản |
| Tồn kho và thời gian | Tất cả unknown. retrieved_at là lúc đọc, source_updated_at=null. active nghĩa là có trong danh mục, không đồng nghĩa còn hàng |
| Liên kết | #sp/MÃ mở sản phẩm. Tên phiên bản phải hiện trên thẻ vì trang chưa tự chọn theo URL |

### Những ca cần chốt trước khi cho khách dùng

- [Đèn kẹp bàn](https://denhocluna.netlify.app/#sp/26294477380) có cả củ sạc 60.000đ và hai bản đèn 144.500đ. Tìm đèn dưới 100.000đ phải loại mẫu này. Dùng variants.category thay vì chỉ lọc products.category.
- [Đèn xoay 80°](https://denhocluna.netlify.app/#sp/43159104220) bản A1 là 75.000đ, bản Đồng hồ + Remote là 152.150đ. Có tên remote chưa đủ để cam kết toàn bộ thành phần trong hộp.
- [Đèn gắn tường](https://denhocluna.netlify.app/#sp/54206937630) có cả bản không remote và bản có remote. Có lựa chọn ghi 35 cm trong khi mô tả chung ghi 26 cm. [Mẫu khác](https://denhocluna.netlify.app/#sp/53750701064) có cả 32 cm và 42 cm. Ưu tiên nói đúng nhãn, cần xác minh kích thước vật lý.
- [Đèn ngủ](https://denhocluna.netlify.app/#sp/43259109011) lại có đoạn mô tả phụ kiện ghi “Đèn học”. Kiểm tra trước khi dùng đoạn này cho khách.

## 2. Chính sách đã tách theo nguồn

[Tệp chính sách chờ duyệt](backend/data/review/policies.review.json) chứa bốn bản nháp web. approved_documents hiện rỗng. Không để chatbot đọc toàn bộ tệp rà soát làm nguồn đã duyệt.

| Chủ đề | Điều thấy trên web | Cần xác nhận |
|---|---|---|
| Vận chuyển | Giao toàn quốc. Hàm totals tính 30.000đ cho giỏ có tiền hàng trên 0 và dưới 500.000đ, miễn phí từ 500.000đ | So sánh SHIP_FEE và FREE_SHIP với Code.gs, ngoại lệ từng khu vực và thời gian giao |
| Thanh toán | COD hoặc chuyển khoản ngân hàng. Shop cung cấp tài khoản khi gọi xác nhận | Không tự cung cấp số tài khoản |
| Kiểm hàng | Phần COD ghi kiểm tra đèn trước khi trả tiền | Kiểm hàng được mở hộp hay thử đèn đến đâu |
| Xác nhận đơn | Giao diện thành công ghi shop gọi xác nhận trước khi giao | Quy trình thực tế, không tự hẹn thời gian gọi |

[Đèn xoay](https://denhocluna.netlify.app/#sp/43159104220) nêu đổi trả 7 ngày của Shopee. [Mẫu pin 2400/6000 mAh](https://denhocluna.netlify.app/#sp/45057912094) nêu 15 ngày theo sàn. [Mẫu gấp gọn](https://denhocluna.netlify.app/#sp/58106946232) có nội dung 7 ngày do lỗi nhà sản xuất. Các dòng bảo hành có điều kiện khác nhau. Tất cả được cách ly trong excluded_product_claims. Chưa kết luận thời hạn đổi trả, hoàn tiền, hủy đơn hay bảo hành chung của web.

Khi shop duyệt, tạo bản phát hành riêng với thời gian hiệu lực, điều khoản, ngoại lệ, mã sản phẩm và biến thể áp dụng, người duyệt và phiên bản. Không sửa trực tiếp thư mục review vì lần đồng bộ tiếp theo sẽ tạo lại. Zalo để tắt. Footer xác định hotline và địa chỉ là dữ liệu mẫu.

## 3. Chạy lại và kiểm tra DeepSeek

Chạy từ thư mục dự án với Python 3.12 và Node.js.

```powershell
python -m pip install -r backend/requirements.txt
python backend/sync_luna.py --output backend/data/candidate
python backend/test_g0.py
node web-integration/test-luna-api.mjs
python backend/check_deepseek.py
```

Đồng bộ chỉ dùng GET. Lệnh trên ghi bản mới riêng ở candidate để so với review. Không truyền --output thì cập nhật review. Bộ kiểm thử cố định đối chiếu bản review ngày 22/12, cần rà lại khi danh mục đổi. Không lưu nội dung review khách mua, giỏ hàng hoặc hotline mẫu trong catalog.

Một lần đo riêng GET feed mất 4,72 giây từ máy phát triển. Đây chưa phải p95. Giới hạn tra cứu của v3 là 1,5 giây. G1 nên tải nền vào snapshot dùng chung, kiểm tra ID và giá trước khi thay bản cũ, chỉ cho dùng giá trong thời hạn shop duyệt. Khi chưa có thỏa thuận, [quy tắc khởi điểm](backend/data/freshness.json) yêu cầu xác minh trong lượt hoặc bỏ giá. Không tải HTML hay toàn bộ review trong mỗi cuộc trò chuyện. Có thể bổ sung feed gọn chỉ trả trường bán hàng, version và updated_at ở Apps Script.

**Cấu hình FPT** · [backend/.env.example](backend/.env.example) và [kiểm tra hợp đồng](backend/check_deepseek.py). Mẫu đã chỉ đúng endpoint [DeepSeek-V4.1-Flash-1214 của FPT](https://factory.fpt.ai/models/deepseek-v4.1-flash-1214), tắt thinking, dùng JSON Schema, thí điểm tối đa hai lần gọi mỗi tin nhắn. Không dùng URL console Neo làm máy chủ API.

Sao chép mẫu sang backend/.env ở máy phát triển nếu chưa có. Khi triển khai, dùng biến môi trường riêng của backend. Chỉ đặt LLM_API_KEY trên máy chủ. Điền ngân sách và hạn mức theo tài khoản trước khi vận hành. Sau khi có khóa, đặt LLM_ENABLED=true ở staging và dùng `python backend/check_deepseek.py --live` để thử một yêu cầu có thể tính phí bằng câu giả lập. Lệnh này kiểm tra hợp đồng đơn giản, không thực thi cơ chế quota của ứng dụng. Không dùng khóa trong HTML, mã JS, biến PUBLIC hay quy tắc rewrite.

## 4. Hai tài khoản Netlify, website A và chatbot B

Giữ website bán đèn ở A. Khi hai site thuộc hai team khác nhau, [Netlify không cho phép rewrite nội bộ giữa hai team](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/). Dùng trình duyệt gọi HTTPS trực tiếp từ A sang B. Sơ đồ ở §1 và cách dùng _redirects ở §5 dành cho phương án FastAPI bên ngoài.

1. **Site A** giữ HTML, giỏ hàng và luồng đặt hàng. Đặt [luna-api.mjs](web-integration/luna-api.mjs) cạnh index.html và thêm dòng sau vào head. Thay YOUR-SITE-B bằng tên site B thực tế. Không dùng _redirects để nối A với B.

```html
<meta name="luna-api" content="https://YOUR-SITE-B.netlify.app/.netlify/functions">
```

2. **Site B** triển khai các [Netlify Functions](https://docs.netlify.com/build/functions/get-started/) bằng JavaScript hoặc TypeScript. Đặt handlers ở netlify/functions/sessions.mjs và netlify/functions/chat.mjs. Dùng cùng hợp đồng JSON ở §5. Chỉ cấu hình khóa FPT ở môi trường Functions của B. Dùng DB chung giữa các lần chạy để lưu phiên và kiểm soát hạn mức.
3. **CORS tại B** đặt [netlify-cors.mjs](web-integration/netlify-cors.mjs) trong thư mục lib của B. Với từng handler POST, dùng `import {withStoreCors} from "../../lib/netlify-cors.mjs"` rồi `export default withStoreCors(handler)`. Mẫu xử lý OPTIONS và chỉ cho phép Origin của site Luna hiện tại. CORS không thay thế kiểm tra token phiên, rate limit hay ngân sách. Nếu đổi domain website, cập nhật origin cho đúng. Xem [hướng dẫn CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS).
4. **Kiểm thử** dùng phần gọi widget ở §5 bước 3. Network phải hiển thị tên miền B cho requests sessions và chat. Kiểm tra OPTIONS thành công và POST trả JSON, không đưa khóa FPT ra trình duyệt. Không đăng cả thư mục backend vào site tĩnh.

Đã có mẫu client và lớp CORS kiểm thử cục bộ. Chưa có các handler nghiệp vụ, giao diện chat hoặc site B được triển khai. Nếu cần tách cả giao diện sang B, có thể nhúng trang chat B bằng iframe và truyền ngữ cảnh sản phẩm có kiểm tra origin ở hai phía.

## 5. Phương án khác khi giữ FastAPI trên Render

**Khuyến nghị theo v3** · Giữ nguyên trang HTML trên Netlify, chạy FastAPI trên Render và PostgreSQL bên ngoài. Netlify chuyển tiếp /api/* sang dịch vụ FastAPI. Việc đặt hàng hiện tại vẫn dùng Apps Script.

1. Khi có backend G2, lấy HTTPS URL của dịch vụ. API cần POST /api/sessions trả JSON có session_token và POST /api/chat nhận Bearer token của phiên Luna. Phản hồi theo phiên đặt Cache-Control: private, no-store.
2. Trong dự án **website**, thêm quy tắc từ [mẫu _redirects](web-integration/_redirects.example) vào tệp _redirects nằm trong thư mục publish, ngang hàng index.html. Đổi YOUR-BACKEND thành tên dịch vụ thật. Đặt trước quy tắc /*. Nếu đã có /api/* cho dịch vụ khác, dành tiền tố riêng và sửa đường dẫn trong module.
3. Chép [luna-api.mjs](web-integration/luna-api.mjs) vào thư mục publish. Trong phần xử lý gửi tin của widget, dùng đoạn sau. Định danh phiên được giữ trong tab. Khi lỗi mạng cần gửi lại cùng đối tượng turn, khi 401 mở phiên mới.

```js
import {newTurn, sendTurn, rememberList} from "./luna-api.mjs";
const turn = newTurn(input.value);
const reply = await sendTurn(turn);
answerBox.textContent = reply.answer;
if (reply.products?.length) {
  await renderCards(reply.products);
  rememberList(reply);
}
```

Đoạn trên minh họa bên trong một module có input, answerBox và bước dựng thẻ. Module lấy ID từ #sp/ và lựa chọn đang nhấn trong #pdOpts, xác minh lại phía server. Nếu không có lựa chọn, server chỉ tự chọn khi có đúng một bản mặc định. Chưa có giao diện widget hoặc API chat đang chạy.

4. Kiểm tra bản preview. Trong Network phải thấy /api/sessions và /api/chat trả JSON thay vì HTML, không thấy khóa FPT. Thử F5, lỗi API, đổi biến thể và giỏ hàng. Không đăng toàn bộ thư mục chatbot lên Netlify. Nếu website tải lên bằng kéo thả, cần cập nhật bộ tệp web gốc rồi phát hành lại.

[Netlify proxy rewrites](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/) hỗ trợ mã 200 để giữ nguyên URL phía khách. Proxy có giới hạn 26 giây, lớn hơn deadline 12 giây dự kiến của Luna. Không dùng proxy công khai trỏ thẳng đến FPT.

**Nếu muốn dùng Netlify cả cho phần xử lý chat** · Có thể viết API bằng JavaScript hoặc TypeScript trong [Netlify Functions](https://docs.netlify.com/build/functions/get-started/), dùng đường dẫn /api/* và DB lưu phiên. Khi đó cần chuyển lớp FastAPI sang các hàm phù hợp, thiết lập bí mật ở runtime, hạn mức dùng chung và kiểm thử lại. Deploy thư mục Python như web tĩnh không chạy được FastAPI. DeepSeek vẫn chạy tại FPT. Không cần triển khai cả hai phương án.
