# Luna Chatbot v3 | Tư vấn trên website và hỗ trợ qua Zalo

**Kế hoạch kiến trúc 3.0 · Rà soát ngày 22/12/2026 · Phương án nghiệp vụ đã chốt**  
Tài liệu triển khai cho chủ shop và đội phát triển. Chưa có backend, phép đo API thật hay kết quả pilot trong thư mục dự án. Giá, ID và hội thoại minh họa dùng dữ liệu giả lập.

## 1. Quyết định cốt lõi

Luna giúp khách chọn đúng đèn ngay trong tab hiện tại. Khi cần người xử lý, khách xem số, sao chép câu hỏi và chủ động gửi qua Zalo. Chủ shop trả lời trực tiếp trên Zalo. Website không tự gửi tin, tạo phiếu hay theo dõi khách sau khi đóng tab.

**Phạm vi bàn giao** · MVP gồm các chức năng ở §3.2 và các bước G0–G5 ở §12. Các con số về độ trễ, thời gian lưu và hạn mức là cấu hình đề xuất cần kiểm chứng. [Phần phát triển sau MVP](#phat-trien-sau-mvp) tập hợp các tính năng chưa triển khai trong pilot. Mỗi tính năng cần quyết định riêng sau khi có kết quả vận hành.

### 1.1. Kết quả mong muốn

Khách hỏi “Đèn A bản remote giá bao nhiêu, có kèm củ sạc không?”. Nếu catalog xác nhận giá và dây USB nhưng danh sách phụ kiện chưa đầy đủ, Luna trả lời như sau.

> Bản remote giá 189.000đ, có kèm dây USB. Mình chưa xác nhận được bộ này có kèm củ sạc. Bạn có thể sao chép câu hỏi và gửi cho shop qua Zalo.

Backend trả **partial**, thẻ hiển thị giá từ đúng biến thể, widget đề xuất câu “Đèn A bản remote có kèm củ sạc không?”. Nếu khách chỉ hỏi gặp người, Luna hiện liên hệ ngay, không cần gọi AI. Hành động mở Zalo chưa chứng minh khách đã gửi tin.

### 1.2. Các quyết định thay đổi so với v2

| Chủ đề | Quyết định v3 | Nơi triển khai |
|---|---|---|
| Model | DeepSeek-V4.1-Flash-1214 do FPT phục vụ, Chat Completions, mặc định tắt thinking | §4, §8.5 |
| Số lần gọi | 0 khi xử lý trực tiếp, thường 1 cho câu tự do, tối đa 2 kể cả retry cho mỗi tin nhắn trong pilot. Lần 3 chỉ là phương án thử riêng | §8.3, §11.4, §14.3 |
| Tri thức | Tra catalog và tài liệu đã duyệt cho mọi dữ kiện bán hàng. Cho phép gợi ý thẩm mỹ có nhãn riêng | §6, §8.6 |
| Khi cần người | contact_offered cho yêu cầu gặp người có kênh được duyệt. Câu hỏi thiếu dữ kiện giữ unknown hoặc partial dù có nút Zalo | §7.4, §9 |
| Phiên và riêng tư | Giữ ngữ cảnh trong tab. Lọc dữ liệu trước khi gọi FPT, không tự nối khách qua kênh khác | §6.3, §7.2, §8.5 |
| Cải tiến | Tổng hợp chủ đề còn thiếu, shop duyệt và sửa nguồn. Chỉ đo sự kiện quan sát được trên web | §8.8, §13 |
| Hạ tầng | Widget trên website, một backend FastAPI chia module, PostgreSQL, catalog chung của website. Netlify và Render là phương án triển khai ban đầu | §4–5, §10 |

**Tài liệu đi kèm** · [Cấu hình mẫu cho backend](backend/.env.example) · [24 ca hỏi đáp](Luna_Eval_Outside_Docs_v3.json) · [16 ca tích hợp](Luna_Eval_Zalo_DeepSeek_v3.json). Những tệp này phục vụ thiết kế và nghiệm thu, chưa phải một dịch vụ đang chạy.

## 2. Căn cứ và những điểm chưa xác minh

### 2.1. Kết quả xác minh nguồn công khai ngày 22/12/2026

[Website Luna](https://denhocluna.netlify.app/) dùng HTML và JavaScript thuần trên Netlify. Hàm loadProducts gọi Google Apps Script bằng GET với tham số products=1. Chú thích của web chỉ tới trang tính “Sản phẩm” của Google Sheets. Web dùng localStorage để hiển thị tạm trong lúc tải lại. API chatbot chỉ đọc danh mục, không gọi luồng POST tạo đơn.

Đã đối chiếu 13 mã sản phẩm và 42 lựa chọn mua. Giá theo từng options[].price, sản phẩm không có tùy chọn dùng price. Link #sp/MÃ chỉ mở sản phẩm. Ví dụ [đèn kẹp bàn](https://denhocluna.netlify.app/#sp/26294477380) có lựa chọn củ sạc thấp hơn giá đèn. Lọc theo nhóm và giá của biến thể. Xem [báo cáo G0 và hướng dẫn nối Netlify](Luna_G0.md).

**Trạng thái hiện tại** — Chưa bật Zalo. Mọi mô tả về thẻ Zalo bên dưới chỉ áp dụng khi shop cung cấp cấu hình đã duyệt. Trong lúc chờ, dùng unknown / no_contact và cho sao chép câu hỏi. Không lấy số mẫu trên web. Chính sách đang ở bản nháp, không dùng làm thông báo chính thức.

### 2.2. Những điểm cần xác minh thêm

- Repository dùng để phát hành website và mã Code.gs phía Apps Script. Đối chiếu cách tính giá khi tạo đơn và phí giao hàng.
- ID biến thể bền vững nếu đổi tên, nguồn tồn kho nếu có và thời hạn shop cho phép dùng lại giá đã đồng bộ.
- Chính sách áp dụng cho đơn mua trên website.
- Để sau G0 theo yêu cầu của shop. Chỉ bật Zalo khi số và liên kết nếu có đã được kiểm tra.
- Ai duyệt từng loại dữ liệu, thời hạn dùng lại, quy tắc thu hồi và cách nhận biết một danh sách phụ kiện đã đầy đủ.
- Chủ shop duyệt phạm vi gợi ý thẩm mỹ, nội dung hướng dẫn, thông báo sự cố và lịch rà soát chủ đề thiếu.
- Quyền truy cập đúng mã model của FPT, hạn mức theo hợp đồng, khóa dùng chung hay riêng, ngân sách, điều kiện xử lý dữ liệu tại Nhật Bản và thời gian lưu dữ liệu nội bộ.

Có thể tiếp tục phát triển với bản dữ liệu thử. Chỉ kích hoạt từng nguồn trên môi trường thật sau khi đã xác minh phần liên quan.

## 3. Mục tiêu sản phẩm và phạm vi

### 3.1. Mục tiêu

1. Giúp khách tìm được lựa chọn phù hợp với nhu cầu và ngân sách.
2. Giảm việc shop trả lời lặp lại câu hỏi về tính năng, phụ kiện và chính sách.
3. Dẫn khách đến đúng sản phẩm và phiên bản được tư vấn.
4. Thu thập dữ liệu để cải thiện chất lượng tư vấn.
5. Tạo một project AI Engineering có dữ liệu, API, kiểm thử và số liệu thực tế.

### 3.2. Phạm vi MVP

| Tính năng | Hành vi nghiệm thu |
|---|---|
| Tư vấn theo nhu cầu | Hiểu loại đèn, ngân sách, cách lắp, tính năng bắt buộc và sở thích |
| Tìm sản phẩm | Trả tối đa 3 lựa chọn hợp lệ theo điều kiện của khách |
| Chi tiết và so sánh | Chỉ so sánh thuộc tính có dữ liệu đã xác minh |
| Hỏi về phụ kiện | Đọc đúng thông tin của biến thể/bộ sản phẩm |
| Chính sách | Dùng tài liệu có hiệu lực, đúng kênh web và phạm vi sản phẩm |
| Hướng dẫn sử dụng | Tra tài liệu đã duyệt đúng mẫu và biến thể. Khi có dấu hiệu sự cố, ưu tiên thông báo an toàn ở §3.4 |
| Hội thoại nhiều lượt | Hiểu “mẫu thứ hai”, thay ngân sách, đổi yêu cầu |
| Điều hướng | Mở trang sản phẩm thật; hiển thị rõ biến thể được gợi ý |
| Thông tin thiếu | Hỏi một lần nếu khách có thể bổ sung. Nếu shop phải kiểm tra, trả phần đã biết và đề xuất Zalo |
| Liên hệ người thật | Xem và sao chép số Zalo, tự mở liên kết nếu có, tùy chọn xem, sửa và sao chép tóm tắt. Có thể tiếp tục hỏi trên web |
| Gợi ý chung | Phối màu, phong cách, cách sắp xếp ở mức thẩm mỹ, tách khỏi dữ kiện sản phẩm |
| Feedback | Khách đánh giá hữu ích/chưa hữu ích cho một câu trả lời |
| Cải thiện dữ liệu | Tổng hợp chủ đề thiếu để shop duyệt và cập nhật nguồn. Không lập hồ sơ khách hay phiếu hỗ trợ từ danh sách này |

Trong pilot, khách chủ động gửi tin. Chủ shop kiểm tra Zalo và xử lý ngoại lệ trực tiếp. Luna chỉ hỗ trợ trong phiên web hiện tại. Các tính năng cần theo dõi vụ việc, truy cập đơn hàng, thực hiện giao dịch hoặc kết nối kênh khác được mô tả tại [§14](#phat-trien-sau-mvp).

### 3.3. Hành trình mẫu

Khách: “Mình muốn đèn học dưới 200k, có remote càng tốt.”

Hệ thống phân biệt ngân sách là điều kiện cứng và remote là ưu tiên. Nếu có đủ lựa chọn, bot hiển thị sản phẩm ngay; nếu thiếu một thông tin quyết định việc chọn hàng thì hỏi một câu ngắn.

Khách: “Mẫu thứ hai có kèm củ sạc không?”

Backend lấy ID của lựa chọn thứ hai trong danh sách đã hiển thị thành công, đọc lại chi tiết phù hợp và trả lời. Thông tin chưa có được thể hiện là chưa xác định.

Khách: “Tăng lên tối đa 300k, nhưng cần có remote.”

State cập nhật ngân sách thành <= 300000 và chuyển remote thành điều kiện bắt buộc, giữ các yêu cầu còn hiệu lực khác.

### 3.4. Phân công chăm sóc khách hàng

| Nhu cầu | Luna trên website | Chủ shop qua Zalo |
|---|---|---|
| Trước mua | Hỏi nhu cầu, lọc giá và tính năng, so sánh, mở trang mua | Kiểm tra nhu cầu đặc biệt, giá riêng, thông số thiếu |
| Đổi hàng, bảo hành | Với câu hỏi chung, giải thích chính sách web có hiệu lực. Khi khách yêu cầu đổi một đơn cụ thể, hiện thẻ Zalo ngay | Xác minh đơn thực mua, kênh bán và thời điểm, quyết định ngoại lệ |
| Hướng dẫn hoặc lỗi | Tra hướng dẫn đúng bản. Khi khách báo nguy cơ an toàn, dừng tư vấn mua hàng và ưu tiên thông báo đã duyệt. Không yêu cầu khách chờ Zalo để xử lý nguy cơ cấp bách | Kiểm tra sản phẩm và áp dụng quy trình xử lý sự cố |
| Khiếu nại, thiếu hàng, yêu cầu hoàn tiền | Hiện Zalo, tóm tắt trung lập nếu khách muốn | Đối chiếu đơn, kho, đóng gói, quyết định và thực hiện phương án |
| Khách muốn gặp người | Cho liên hệ ngay, bỏ qua bảng hỏi | Đọc và phản hồi sau khi thực sự nhận tin |

**Ví dụ sau mua** — “Mở hộp không thấy remote, gửi bù giúp mình.” Luna phân biệt lời khách với thông tin catalog hiện tại và nội dung đơn lúc mua. Có thể hỏi tên bản một lần nếu khách muốn tra phụ kiện, luôn cho liên hệ ngay. Tin sao chép gợi ý “Chào shop, khi mở hộp mình chưa thấy remote. Nhờ shop kiểm tra giúp phiên bản mình mua có kèm remote không và hướng xử lý tiếp theo.” Không xác nhận giao thiếu, không hứa gửi bù.

## 4. Kiến trúc hệ thống

### 4.1. Sơ đồ logic và triển khai

```mermaid
flowchart TD
    U["Khách mua hàng"] <--> W["Website Luna và widget trên Netlify"]
    P["Cấu hình liên hệ công khai đã duyệt"] --> W
    P --> A
    U -->|Tự gửi tin| Z["Zalo của shop"]
    Z <--> S["Chủ shop"]
    W <-->|HTTPS và JSON| A["Backend FastAPI trên Render"]
    A --> R["Phân luồng theo từng ý"]
    R <--> F["Lọc dữ liệu và kiểm soát quota"]
    F <--> M["FPT DeepSeek-V4.1-Flash-1214"]
    R --> T["Hàm tra cứu chỉ đọc"]
    T --> V["Kiểm tra căn cứ và dựng phản hồi"]
    R --> V
    V --> A
    T --> C["Nguồn catalog chính của website"]
    T --> K["Chính sách, FAQ và hướng dẫn đã duyệt"]
    A <--> D[("DB phiên chat, lượt xử lý, feedback")]
    A --> O["Log và số liệu vận hành"]
    I["Cập nhật dữ liệu đã kiểm tra"] --> C
    I --> K
```

Liên hệ Zalo luôn có đường truy cập từ website nếu cấu hình còn hiệu lực, kể cả khi chat lỗi. Mũi tên từ khách đến Zalo biểu diễn thao tác của khách. Backend không kết nối Zalo.

C, K và D là các nhóm dữ liệu logic; chúng có thể dùng chung một PostgreSQL. Sơ đồ không yêu cầu dựng ba database hoặc ba dịch vụ dữ liệu.

Nếu catalog hiện tại nằm trong JSON hoặc CMS, catalog.py đọc nguồn đó. DB hội thoại không mặc nhiên trở thành một bản sao catalog độc lập.

### 4.2. Ranh giới trách nhiệm

| Thành phần | Có trách nhiệm | Kết quả |
|---|---|---|
| Widget | Nhận tin nhắn, gửi ngữ cảnh trang, render thẻ và lỗi | Giao diện sử dụng được trên điện thoại |
| API | Kiểm tra phiên, dữ liệu đầu vào và hạn mức | Request được xử lý đúng quyền và giới hạn |
| Chat service | Đọc state, gọi model/công cụ, lưu state mới | Một lượt hội thoại hoàn chỉnh |
| Catalog adapter | Lọc và đọc sản phẩm từ nguồn chính | Các ID/biến thể cùng thông tin nguồn |
| Knowledge service | Chọn chính sách, FAQ và hướng dẫn phù hợp với mẫu, kênh và hiệu lực | Nội dung và ID nguồn đã duyệt |
| Model client | Gọi FPT, quản lý timeout, lấy usage | Tool call hoặc câu trả lời có cấu trúc |
| DB | Phiên, lượt xử lý, trạng thái và feedback | Dữ liệu tồn tại qua restart |
| Logging | Request ID, phiên bản dữ liệu, latency, usage, lỗi | Có thể chẩn đoán và đo chi phí |

### 4.3. Luồng xử lý một lượt chat

```mermaid
sequenceDiagram
    participant W as Widget
    participant A as FastAPI
    participant D as DB phiên
    participant L as DeepSeek qua FPT
    participant T as Catalog và kho tài liệu

    opt Khách cần người hoặc báo sự cố rõ ràng
        W->>W: Hiện thông tin hỗ trợ đã duyệt ngay cả khi API lỗi
    end
    W->>A: Tin nhắn, session token, client_message_id
    A->>D: Kiểm tra phiên, lượt trùng, đọc state
    A->>A: Nhận diện ý, che dữ liệu riêng và giới hạn ngữ cảnh
    opt Còn ý cần hiểu bằng model và phù hợp để xử lý
        A->>L: Câu hỏi và state tối thiểu
        L-->>A: Các ý, điều kiện, tham chiếu, đề nghị tra cứu
    end
    A->>A: Kiểm tra kế hoạch và phạm vi
    opt Cần dữ liệu
        A->>T: Tra cứu có giới hạn theo từng ý
        T-->>A: Trường dữ liệu, nguồn, phiên bản hoặc lỗi
    end
    opt Cần tổng hợp và còn ngân sách
        A->>L: Các căn cứ chọn lọc đã lọc dữ liệu riêng
        L-->>A: Kết luận đề xuất kèm ID căn cứ
    end
    A->>A: Kiểm tra từng kết luận, dựng câu, thẻ và hành động
    A->>D: Ghi kết quả và state cùng giao dịch
    A-->>W: JSON đã kiểm tra
```

| Luồng | Điều kiện chọn | Số lần gọi model dự kiến |
|---|---|---:|
| Trực tiếp | Gặp người rõ ràng, nút chọn có ID hợp lệ, chào hỏi đơn thuần, câu hỏi giá rõ biến thể hoặc FAQ khớp trọn ý | 0 |
| Phân tích | Câu tự do, phủ định, so sánh, thay đổi yêu cầu, nhiều ý hoặc đại từ cần ngữ cảnh | 1 |
| Tổng hợp | So sánh nhiều ràng buộc khi mẫu dựng sẵn chưa đủ và có dữ liệu mới | Tối đa 2 lần tổng cộng |
| Phục hồi | Thử lại lỗi tạm thời nếu còn thời gian, quota và lượt gọi | Dùng chung trần 2 lần |

**Thứ tự ưu tiên trong câu nhiều ý**

1. Nếu khách báo nguy cơ an toàn, hiện thông báo đã duyệt trước, dừng chào bán và bỏ qua các bước hỏi chẩn đoán. Không đợi FPT để hiển thị hỗ trợ cho tín hiệu rõ ràng. Nếu chỉ nhận ra nguy cơ sau bước phân tích, áp dụng quy tắc này trước khi dựng thẻ.
2. Nếu khách yêu cầu gặp người, hiện thẻ Zalo ngay. Khách không phải khai số điện thoại hay cung cấp mã đơn. Nút liên hệ độc lập luôn sẵn khi cấu hình hợp lệ, kể cả khi đang phân tích ý khác.
3. Với phần còn lại, chỉ đi thẳng khi hiểu đủ điều kiện. Ví dụ “Chào shop, mình không lấy mẫu có remote, cần đèn dưới 200k” phải giữ cả phủ định lẫn ngân sách. Gộp truy vấn cùng nguồn, chạy song song truy vấn độc lập. Nếu một nguồn lỗi, giữ phần đã xác minh và cách liên hệ. Không đợi kết quả lời khuyên để cho khách mở Zalo.

Đầu ra model là đề xuất. Server loại tham số lạ, kiểm tra số tiền và toán tử với lời khách, đối chiếu ID với phiên và dữ liệu đang hoạt động. Khi có hai cách hiểu dẫn tới hai giao dịch khác nhau, hỏi lại. Không cần gọi model thêm chỉ để viết lại một mức giá hoặc một câu FAQ.

Nếu lần phân tích đã dùng cả hai lượt do retry, backend tự dựng câu từ dữ liệu đã xác minh. Nếu bước tổng hợp lỗi, vẫn trả kết quả tra cứu dùng được. Việc tạo thẻ Zalo, sao chép tóm tắt và nhận đánh giá không dùng thêm lượt model.

## 5. Tech stack và cách tổ chức code

### 5.1. Stack đề xuất

| Phần | Lựa chọn |
|---|---|
| Backend | Python 3.12, FastAPI, Pydantic |
| API suy luận | HTTP client bất đồng bộ dùng lại kết nối tới FPT, gọi /v1/chat/completions |
| Model | DeepSeek-V4.1-Flash-1214, kiểm thử hợp đồng API thật ở staging |
| DB phiên | PostgreSQL hiện có hoặc một PostgreSQL managed trên Supabase |
| Truy cập DB | SQLAlchemy và driver PostgreSQL phù hợp |
| HTTP tới nguồn dữ liệu | HTTP client có timeout nếu catalog nằm sau API |
| Quản lý dependency | uv, pyproject.toml và uv.lock |
| Kiểm thử | pytest; bộ eval riêng cho chất lượng trả lời |
| Kiểm tra code | Ruff |
| Frontend | Công nghệ đang dùng trên Luna; widget JavaScript hoặc component tương ứng |
| Hosting | Netlify frontend, Render Web Service backend |
| Tìm tài liệu trong MVP | Lọc phạm vi, từ khóa, chủ đề và bí danh đã duyệt. Phương án tìm theo ngữ nghĩa ở §14.3 |

Chốt một phiên bản Python và dependency đã chạy kiểm thử; không tự cập nhật các thư viện production trong lúc khởi động ứng dụng.

### 5.2. Cấu trúc gợi ý

Đây là cấu trúc mục tiêu. G0 đã có bộ đồng bộ dữ liệu, kiểm tra cấu hình FPT và mã kết nối mẫu trong [báo cáo G0](Luna_G0.md). Các endpoint FastAPI bên dưới vẫn là thiết kế.

| Đường dẫn | Vai trò |
|---|---|
| backend/app/main.py | App, endpoint, middleware, health |
| backend/app/config.py | Biến môi trường và giới hạn server |
| backend/app/schemas.py | Request, response, bộ lọc và state |
| backend/app/chat.py | Điều phối một lượt và cập nhật state |
| backend/app/routing.py | Nhận diện yêu cầu trực tiếp, tách ý và cập nhật điều kiện |
| backend/app/decision.py | Đánh giá căn cứ từng ý, chọn trạng thái và bước tiếp |
| backend/app/render.py | Dựng câu, thẻ, trích dẫn từ dữ liệu đã kiểm tra |
| backend/app/catalog.py | Adapter nguồn sản phẩm và bộ lọc |
| backend/app/knowledge.py | Chính sách, FAQ và hướng dẫn sử dụng theo biến thể |
| backend/app/llm.py | Adapter FPT, chuyển đổi JSON, timeout, token và lỗi |
| backend/app/privacy.py | Che thông tin riêng trước khi gửi hoặc ghi dữ liệu |
| backend/app/contact.py | Ánh xạ cấu hình Zalo đã duyệt, tạo tóm tắt từ trường cho phép |
| backend/app/limits.py | Dự trù và đối soát quota, deadline và giới hạn đồng thời |
| backend/app/db.py | Kết nối DB và truy cập dữ liệu phiên |
| backend/data/knowledge/ | Tài liệu và thông tin phê duyệt có phiên bản nếu chưa có nguồn quản trị khác |
| backend/scripts/import_catalog.py | Chỉ dùng nếu cần nhập/cập nhật nguồn catalog chính |
| backend/tests/ | Test ràng buộc, API, quyền phiên và lỗi |
| backend/evals/cases.json | Tình huống đánh giá hội thoại |
| backend/migrations/ | Thay đổi schema DB có phiên bản |
| backend/pyproject.toml | Khai báo dependencies |
| backend/uv.lock | Phiên bản dependencies đã khóa |
| backend/.env.example | Tên cấu hình, không chứa giá trị bí mật thật |
| Phần widget trong frontend | Giao diện, gửi request, render card |

Tách routers/ hoặc services/ khi số lượng endpoint/module thực sự cần. Một module có trách nhiệm rõ đã tạo đủ ranh giới để kiểm thử; không cần thêm interface và factory tổng quát khi chỉ có một implementation.

## 6. Thiết kế dữ liệu

### 6.1. Nguồn dữ liệu duy nhất

Đọc nguồn Google Apps Script đã xác minh ở §2.1. Website và chatbot dùng chung dữ liệu. Không đọc HTML theo từng lượt chat. Một lần lấy feed đo được 4,72 giây, vượt ngân sách 1,5 giây ở §8.3. Đề xuất đồng bộ nền vào snapshot sau khi shop duyệt thời hạn dùng lại. Trước đó chỉ báo giá đã kiểm tra kịp trong lượt, không lấy giá từ tệp thử nghiệm khi nguồn lỗi.

Hợp đồng Product/Variant dưới đây áp dụng cả khi dữ liệu đến từ JSON, CMS hay PostgreSQL. Nó không yêu cầu tạo ngay các bảng mới trong DB.

### 6.2. Hợp đồng sản phẩm và biến thể

| Đối tượng | Các trường chính |
|---|---|
| Product | product_id, name, category, description, product_url, image_url, active |
| Variant | variant_id, product_id, label, price_vnd, stock_status, verified_features, included_accessories, accessories_complete, dimensions |
| CatalogSnapshot | catalog_version, source_id, source_updated_at, retrieved_at |
| KnowledgeDocument | document_id, kind, title, content, sales_channel, applicable_product_ids, applicable_variant_ids, effective_from, effective_to, version, source_url, approved_at, revoked_at, supersedes_id, clauses |

Quy tắc:

- Giá VND lưu bằng số nguyên không âm; giá chưa biết có thể null và không được khẳng định là phù hợp một ngân sách.
- Mã biến thể ổn định, lấy từ nguồn hoặc được chuẩn hóa có quản lý.
- Thuộc tính chưa xác minh là null/unknown, khác với false.
- kind gồm policy, faq và usage_guide. Tài liệu chính sách phải khai báo kênh. Hướng dẫn ghi rõ mẫu và biến thể áp dụng, chỉ dùng chung khi đã duyệt phạm vi đó. Mỗi điều khoản có clause_id, chủ đề và nội dung được phép hiển thị. Hiệu lực tính theo [effective_from, effective_to), ghi rõ múi giờ. Bỏ trống effective_to nếu không giới hạn ngày kết thúc.
- Chỉ kết luận “không kèm” khi có xác nhận phủ định hoặc danh sách đầy đủ (accessories_complete=true) của đúng bộ. Danh sách thiếu hoặc rỗng chưa xác minh dẫn đến unknown.
- Tồn kho dùng in_stock, out_of_stock hoặc unknown.
- Giá thấp nhất của sản phẩm không thay thế giá của biến thể đáp ứng tính năng.
- source_updated_at là thời điểm nguồn thay đổi; retrieved_at là lúc backend đọc nguồn.
- Một lượt tư vấn dùng snapshot nhất quán. Lượt tiếp theo kiểm tra phiên bản mới.
- Link chỉ lấy từ catalog/nguồn được cấu hình. Nếu website chưa hỗ trợ deep link biến thể, dẫn đến trang sản phẩm và hiển thị tên biến thể để khách chọn.

Chatbot không giữ hàng. Việc kiểm tra giá/tồn kho ở bước mua phụ thuộc khả năng của hệ thống bán hàng thực tế.

### 6.3. Bảng tối thiểu cho hội thoại

| Bảng | Trường chính | Mục đích |
|---|---|---|
| conversations | id, session_credential_ref, state_json, state_version, created_at, expires_at, updated_at | Quyền phiên và trạng thái |
| turns | id, conversation_id, client_message_id, payload_fingerprint, redacted_input, response_json, status, started_at, completed_at, catalog_version, knowledge_versions, prompt_version, attempts_json, usage_json, route, outcomes_json, lease_until, attempt_id | Lưu một lượt xử lý, các attempt và chống gửi trùng |
| feedback | id, turn_id, rating, redacted_comment, created_at | Phản hồi theo lượt |
| events | event_id, turn_id, event_type, action_id, config_version, created_at | Đếm thao tác widget đã xác thực |
| knowledge_gaps_daily | date, intent, variant_id, field, reason, source_version, count | Báo cáo chủ đề thiếu, không kèm nội dung khách |
| usage_daily | date, reserved_usage, actual_usage, counters | Theo dõi hạn mức nếu cần thực thi toàn hệ thống |

Chỉ lưu văn bản đã lọc nếu cần cho ngữ cảnh và đánh giá. Đối chiếu retry bằng dấu vân tay payload chuẩn hóa dùng HMAC với khóa riêng của server. Không lưu bản gốc để so sánh. Tách dữ liệu cá nhân khỏi số liệu tổng hợp và tác vụ định kỳ.

Ràng buộc duy nhất cho turns: conversation_id + client_message_id. Feedback phải thuộc lượt chat mà session được phép truy cập.

DB transaction ngắn: đọc/đánh dấu lượt, đóng transaction, gọi model, rồi mở transaction để ghi kết quả. Không giữ transaction mở trong suốt thời gian chờ model.

### 6.4. State hội thoại

Ví dụ minh họa, không chứa dữ liệu khách hàng thật:

```json
{
  "category": "study_lamp",
  "budget_amount_vnd": 200000,
  "budget_operator": "lt",
  "preferred_budget_vnd": null,
  "required_features": [],
  "preferred_features": ["remote"],
  "require_in_stock": false,
  "excluded_features": [],
  "current_product_id": null,
  "current_variant_id": null,
  "last_recommended_variant_ids": [],
  "last_catalog_version": null,
  "pending_question": null,
  "last_list_turn_id": null
}
```

Giữ phần lịch sử gần nhất cần thiết theo giới hạn token. State có cấu trúc giúp giữ ngân sách và lựa chọn; không dựa hoàn toàn vào một bản tóm tắt tự do.

“Mẫu thứ hai” tham chiếu thứ tự trong danh sách widget đã hiển thị thành công gần nhất. Nếu sản phẩm thay đổi ở lượt sau, đọc lại dữ liệu theo ID, giải thích thay đổi và tìm lại khi cần. Không phục hồi giá cũ từ lịch sử làm giá hiện hành.

pending_question lưu ý chưa giải quyết, trường cần hỏi, số lần đã hỏi và ID liên quan. Câu trả lời ngắn điền vào ý đó. Đổi chủ đề thì bỏ câu hỏi treo, đổi loại sản phẩm thì bỏ tham chiếu và điều kiện riêng của loại cũ. “Không cần remote” bỏ điều kiện bắt buộc, “không lấy loại có remote” thêm vào excluded_features.

“Phải có sẵn” đặt require_in_stock=true. Khi khách chỉ đổi ngân sách, giữ cờ này và các điều kiện chưa thay đổi. “Không cần có sẵn” mới bỏ yêu cầu đó trong cùng nhu cầu. Lượt chỉ hỏi FAQ giữ danh sách trước. Nếu có nhiều cách hiểu về thứ tự, hỏi lại tên mẫu. Xem §7.3 và ca OD-23.

### 6.5. Quy trình cập nhật dữ liệu

1. Sửa dữ liệu tại nguồn chính.
2. Kiểm tra ID, liên kết biến thể, giá, thuộc tính và chính sách.
3. Xuất/publish một version nhất quán.
4. Backend đọc version mới; không trộn một nửa bản cũ với một nửa bản mới.
5. Chạy một nhóm smoke test giá/biến thể/nguồn.
6. Ghi catalog_version và knowledge_versions theo từng tài liệu đã sử dụng trong lượt trả lời.

Nếu adapter không xác nhận được dữ liệu còn đủ mới theo quy tắc của nguồn, trả thông báo cần kiểm tra thay vì tự gán retrieved_at thành ngày cập nhật giá.

### 6.6. Độ mới và bộ nhớ đệm

- G0 lập bảng cho từng trường gồm nguồn có thẩm quyền, cách kiểm tra phiên bản, thời gian tối đa được dùng lại và người chịu trách nhiệm. Giá và tồn kho mặc định phải xác minh trong lượt nếu chưa có thỏa thuận về độ mới. Thiếu nguồn tồn kho thì ghi unknown.
- Với catalog nhỏ, nạp chỉ mục theo ID, bí danh và biến thể vào bộ nhớ từng tiến trình. Mỗi lượt kiểm tra phiên bản nguồn hoặc dùng bản còn trong hạn được duyệt. Gom các yêu cầu tải cùng phiên bản, kiểm tra dữ liệu rồi đổi toàn bộ snapshot. Không gộp kết quả phiên cá nhân.
- Khóa cache tra cứu gồm loại nguồn, version, kênh, phạm vi và bộ lọc chuẩn hóa. Kiểm tra lại hiệu lực, trạng thái thu hồi và hạn dùng trước khi dựng phản hồi. Nếu không xác minh được phiên bản cần thiết, chỉ giữ các trường độc lập còn hợp lệ. Khi giá hết hạn, bỏ cả kết luận “vừa ngân sách”.
- Chưa cache toàn bộ câu trả lời theo độ giống văn bản. “Dưới 200k” và “tối đa 200k” có thể cho hai tập kết quả khác nhau. Phát lại lượt cũ theo ID chỉ hiển thị lịch sử có thời điểm, không làm mới giá.

## 7. Thiết kế API

### 7.1. Endpoint MVP

| Endpoint | Chức năng | Quyền |
|---|---|---|
| POST /api/sessions | Tạo hội thoại ẩn danh có thời hạn | Công khai, có rate limit |
| DELETE /api/sessions/current | Thu hồi phiên hiện tại khi khách bắt đầu lại | Session token |
| POST /api/chat | Xử lý một tin nhắn | Session token |
| POST /api/events | Ghi sự kiện widget gắn với lượt, không chứa nội dung chat | Session token, đúng lượt |
| POST /api/feedback | Đánh giá một lượt | Session token, đúng lượt |
| GET /health/live | Kiểm tra tiến trình phản hồi | Không trả cấu hình nội bộ |
| GET /health/ready | Kiểm tra dependency quan trọng bằng thao tác nhẹ | Không gọi model |

API quản trị dữ liệu không nằm trong danh sách công cụ cho model. Import thực hiện bằng script hoặc giao diện quản trị có quyền phù hợp.

POST /api/events chỉ nhận event_id, turn_id, event_type, action_id và config_version. Dùng cùng giá trị contact_version của response cho config_version khi thao tác trên thẻ Zalo, để null cho sản phẩm. Kiểm tra quyền với lượt và hành động đã cấp theo §9.2. Gửi lại cùng event_id không được đếm thêm. Thẻ tĩnh hoạt động độc lập với phiên, không tạo phiên chỉ để ghi số liệu.

### 7.2. Session ẩn danh

Widget gọi POST /api/sessions khi bắt đầu sử dụng. Server trả session_token dạng opaque có thời hạn và phạm vi một hội thoại. API trả JSON và Cache-Control: private, no-store cho phản hồi theo phiên. Widget dùng đường dẫn tương đối /api qua Netlify rewrite.

Widget giữ token trong sessionStorage, gửi Authorization: Bearer ... cho chat, events và feedback. Cách này phù hợp với frontend và API khác domain mà không phụ thuộc cookie xuyên miền.

Thu gọn widget, chuyển sản phẩm hoặc F5 trong cùng tab và cùng nguồn khi token còn hạn thì giữ ngữ cảnh. Server giữ state, widget chỉ cần lưu token cùng last_list_turn_id của danh sách đã hiển thị trong sessionStorage. Khi tạo phiên mới, hết hạn hoặc bấm “Bắt đầu lại”, xóa cả hai giá trị và nội dung cũ trên giao diện. Khi bắt đầu lại và có kết nối, gửi DELETE /api/sessions/current bằng token cũ để thu hồi. Mở tab độc lập thì tạo phiên mới, không nối theo localStorage, thiết bị, số điện thoại hay Zalo.

Đóng tab kết thúc hỗ trợ chủ động. Trình duyệt có thể khôi phục tab, vì vậy không xem sự kiện đóng tab là bằng chứng thu hồi token trên server. Không gửi nhắc việc, không cam kết khôi phục sau khi đóng. Tách thời hạn server khỏi vòng đời giao diện. Đề xuất giới hạn phiên tối đa 24 giờ, xóa định kỳ nội dung đã lọc, phản hồi và sự kiện chi tiết sau tối đa 30 ngày, xác nhận lại tại G0. Không gửi token cho model, URL hoặc log.

### 7.3. Request chat

```json
{
  "client_message_id": "2b5f83c7-a184-4b66-a540-c4a2dd557a21",
  "message": "Mình muốn mua đèn.",
  "last_list_turn_id": null,
  "retry_of": null,
  "page_context": {
    "product_id": null,
    "variant_id": null
  }
}
```

Server xác định conversation từ token và kiểm tra các ID mà widget gửi. Hai trường dưới đây là tùy chọn.

- **last_list_turn_id** do widget cập nhật sau khi hiển thị danh sách gợi ý thành công. Với “mẫu thứ hai”, kiểm tra lượt này thuộc đúng phiên và có danh sách, dùng thứ tự gốc, sau đó tra lại biến thể. Không suy từ thứ tự catalog hiện tại. Nếu thiếu tham chiếu đáng tin cậy, hỏi lại.
- **retry_of** gồm turn_id và action_id của hành động retry đã cấp cho một ý lỗi trong lượt partial. Widget dùng client_message_id mới. Backend đối chiếu quyền, truy ra ý lỗi từ lượt cũ và chỉ thử lại ý đó. Thao tác gửi lại do mất kết nối giữ nguyên ID và toàn bộ payload theo §7.5.

Giới hạn đề xuất: message tối đa 2.000 ký tự, request body tối đa 16 KB. Model, prompt, số kết quả và hạn mức công cụ do server quyết định; frontend không gửi tùy ý các cấu hình đó.

### 7.4. Response chat

Ví dụ một câu hỏi cần làm rõ:

```json
{
  "request_id": "req_example",
  "turn_id": "turn_example",
  "conversation_id": "conv_example",
  "status": "needs_clarification",
  "answer": "Bạn đang tìm đèn học hay đèn ngủ?",
  "products": [],
  "citations": [],
  "follow_up": {
    "question": "Bạn đang tìm đèn học hay đèn ngủ?",
    "options": ["Học tập, làm việc", "Đèn ngủ"]
  },
  "catalog_version": null,
  "outcomes": [
    {"intent": "recommend", "result": "clarify", "reason": "missing_category", "evidence_ids": []}
  ],
  "actions": []
}
```

Widget hiển thị câu hỏi một lần, dùng follow_up.options để tạo nút. Mỗi ý có một phần tử trong outcomes. Khi khách chưa biết phiên bản và đã được hỏi một lần, có thể trả theo từng biến thể, mỗi biến thể có một kết quả kèm variant_id. Trường reason dùng mã ổn định cho đo lường. Dùng quy tắc sau theo thứ tự cho phản hồi HTTP 200.

| Điều kiện | status |
|---|---|
| Có ít nhất một ý answered và ít nhất một ý có result khác answered | partial |
| Tất cả các ý đều answered | answered |
| Có ý yêu cầu người xử lý với kết quả contact_offered | contact_offered |
| Còn thông tin khách có thể làm rõ và chưa hỏi quá giới hạn | needs_clarification |
| Tất cả các ý đều no_match | no_match |
| Tất cả các ý đều out_of_scope | out_of_scope |
| Các trường hợp thiếu căn cứ còn lại | unknown |

Mỗi result nhận answered, clarify, no_match, unknown, out_of_scope, contact_offered hoặc unavailable. Dùng contact_offered cho ý gặp người, kiểm tra đơn hoặc khiếu nại có cách liên hệ đã duyệt. Nếu chưa có số hợp lệ, trả unknown / no_contact. Với câu hỏi thiếu dữ liệu sản phẩm, giữ unknown / missing_field kể cả khi hiện nút Zalo. Nếu tất cả ý đều bị chặn do lỗi kỹ thuật, dùng §7.5. Lỗi DB làm mất khả năng xác thực hoặc lưu lượt luôn trả lỗi. Khi còn ý xử lý được, ghi unavailable riêng cho ý bị lỗi.

Ví dụ rút gọn cho câu hỏi ở §1.1, giả sử website và API cùng nhận cấu hình liên hệ demo-z1 đã duyệt.

```json
{
  "status": "partial",
  "answer": "Bản remote giá 189.000đ, có kèm dây USB. Mình chưa xác nhận được bộ này có kèm củ sạc.",
  "outcomes": [
    {"intent": "price", "result": "answered", "reason": "verified", "evidence_ids": ["e1"]},
    {"intent": "charger", "result": "unknown", "reason": "missing_field", "evidence_ids": ["e2"]}
  ],
  "citations": [
    {"id": "e1", "kind": "catalog", "variant_id": "A-R", "field": "price_vnd", "version": "demo-1"},
    {"id": "e2", "kind": "catalog", "variant_id": "A-R", "field": "included_accessories", "version": "demo-1"}
  ],
  "turn_id": "turn_2",
  "contact_version": "demo-z1",
  "actions": [
    {"id": "a1", "type": "open_zalo"},
    {"id": "a2", "type": "copy_number"},
    {"id": "a3", "type": "copy_question", "text": "Đèn A bản remote có kèm củ sạc không?"}
  ]
}
```

e2 chỉ chứng minh có dây USB. Với gợi ý thẩm mỹ chung, dùng reason=general_guidance, evidence_ids rỗng và nhãn hiển thị “Gợi ý chung”. Không tạo trích dẫn giả.

Các hành động cho phép gồm open_zalo, copy_number, copy_question, open_product, retry và browse_catalog. Mỗi hành động có id trong phạm vi turn_id. Mỗi retry gắn với một ý unavailable. Số và URL liên hệ lấy từ cấu hình công khai đã duyệt theo §9. Không suy ra trạng thái đã gửi hoặc đã xử lý từ việc cấp hành động.

Mỗi phần tử products khi có kết quả chứa các trường sau, lấy từ catalog:

| Trường | Quy tắc |
|---|---|
| product_id, variant_id | ID đã được backend xác thực |
| action_id | ID của hành động open_product đã cấp cho thẻ này. Backend đối chiếu với product_id và variant_id khi nhận sự kiện |
| name, variant_label | Tên từ nguồn sản phẩm |
| price_vnd | Giá đúng biến thể hoặc null nếu chưa biết |
| stock_status | Trạng thái từ nguồn; không mặc định còn hàng |
| image_url, product_url | URL tin cậy từ catalog |
| matched_features | Các tính năng đã kiểm tra |
| reason | Lý do phù hợp; được đối chiếu với thuộc tính đã có |
| source_updated_at | Thời điểm cập nhật tại nguồn nếu có |

Mỗi citation có id, kind và version. Catalog ghi variant_id và field. Chính sách, FAQ và hướng dẫn ghi document_id, clause_id, title và source_url nếu có. Nếu chưa có trang công khai, giao diện có thể hiển thị tiêu đề nguồn được phép công bố. Không tự tạo link.

Tên, giá, ảnh và URL trên thẻ được backend dựng. MVP dựng thông số và điều kiện chính sách từ trường có cấu trúc. Câu trả lời và thẻ dùng chung giá trị đã xác minh.

### 7.5. Lỗi và chống request trùng

| HTTP/code | Xử lý phía giao diện |
|---|---|
| 400/422 INVALID_REQUEST | Hiển thị yêu cầu chỉnh đầu vào |
| 401 SESSION_EXPIRED | Tạo phiên mới, thông báo ngữ cảnh cũ không tiếp tục |
| 404 RESOURCE_UNAVAILABLE | Không tiết lộ tài nguyên thuộc phiên khác |
| 409 TURN_IN_PROGRESS | Chờ và thử lại cùng client_message_id với backoff |
| 409 MESSAGE_ID_CONFLICT | ID tin nhắn đã được dùng với payload khác; tạo ID mới cho tin nhắn mới |
| 429 RATE_LIMITED | Hiển thị thời gian thử lại theo server |
| 503 SESSION_STORE_UNAVAILABLE | Dừng xử lý và cho thử lại cùng ID |
| 503 KNOWLEDGE_UNAVAILABLE | Báo tạm thời chưa kiểm tra được tài liệu |
| 503 CATALOG_UNAVAILABLE | Cho mở danh mục/liên hệ, không bịa dữ liệu |
| 503 MODEL_UNAVAILABLE | Cho thử lại hoặc dùng lựa chọn trực tiếp |
| 504 TURN_TIMEOUT | Kết thúc trạng thái chờ và cho thử lại có kiểm soát |

Lỗi trả request_id, code, message phù hợp người dùng, retryable và retry_after_seconds nếu có; không trả raw exception chứa nội dung nội bộ.

Một client_message_id đã hoàn thành trả lại response đã lưu. Nếu đang chạy, không mở thêm một lượt model. Nếu lỗi hoặc backend restart, trạng thái pending có thời hạn phục hồi, và retry phải đi qua cùng bản ghi thay vì tạo lượt mới.

Backend đối chiếu dấu vân tay của payload chuẩn hóa theo §6.3. Cùng ID và cùng payload được xử lý một lần trong ứng dụng. Cùng ID nhưng đổi message, page_context, last_list_turn_id hoặc retry_of thì trả MESSAGE_ID_CONFLICT.

Nếu provider đã xử lý nhưng backend chết trước khi lưu kết quả, trạng thái có thể không xác định và lần phục hồi có thể cần gọi model lại. Đây không phải bảo đảm thực thi đúng một lần ở nhà cung cấp bên ngoài. Ghi từng attempt, giữ giới hạn phục hồi, đối soát usage khi có dữ liệu và không giả định request bị ngắt là miễn phí.

Mỗi hội thoại xử lý một lượt đang chạy. Frontend khóa gửi khi đang chờ; backend cũng thực thi giới hạn này để bảo vệ thứ tự state.

Để tránh hai worker cùng ghi, nhận lượt bằng giao dịch có khóa theo hội thoại, ghi attempt_id, lease_until và state_version đã đọc. Chỉ cho phục hồi khi lease cũ đã hết và còn hạn mức. Ghi kết quả cùng state mới bằng điều kiện attempt_id còn sở hữu lượt và state_version chưa đổi. Nếu điều kiện sai, loại kết quả đến muộn. Khi phiên có lượt mới hơn, không chạy lại lượt lỗi cũ trên state mới, báo 409 STALE_TURN để khách gửi lại ý định nếu còn cần.

## 8. Thiết kế AI và công cụ

### 8.1. Ba công cụ chỉ đọc

| Công cụ | Đầu vào chính | Đầu ra chính |
|---|---|---|
| search_products | category, budget_amount_vnd, budget_operator, preferred_budget_vnd, required_features, preferred_features, excluded_features, require_in_stock, query | ID/biến thể hợp lệ, lý do khớp dạng dữ liệu, version |
| get_product_details | product_ids hoặc variant_ids được giới hạn | Thông số và phụ kiện đã xác minh |
| search_knowledge | kind, topic/query, product_id, variant_id, kênh và thời điểm do server kiểm tra | Điều khoản, FAQ hoặc hướng dẫn đã duyệt kèm document_id, clause_id và version |

Chỉ giải thích chính sách kênh web. Nếu khách nhắc đơn trên sàn, không áp dụng chính sách web. Nếu chưa rõ kênh và kênh ảnh hưởng câu trả lời, hỏi một lần. Nếu cần xử lý đơn cụ thể, hiện thẻ liên hệ ngay. Khi tra hướng dẫn, kiểm tra đúng phiên bản sản phẩm và phạm vi tài liệu.

Duy trì từ điển tên tính năng và bí danh riêng với giá trị xác minh trên từng biến thể. Ví dụ hẹn giờ là điều kiện hợp lệ dù chưa mẫu nào có dữ liệu về tính năng này. Trường chưa biết giữ unknown. Nếu gặp yêu cầu bắt buộc chưa ánh xạ được, ghi nhận phần chưa hiểu, hỏi khi khách có thể làm rõ. Không âm thầm bỏ điều kiện khỏi bộ lọc.

Thông số limit bị giới hạn server; model không thể yêu cầu toàn bộ database hay chạy query tùy ý.

### 8.2. Ngân sách và tính năng

| Cách khách nói | Diễn giải |
|---|---|
| Dưới 150k | budget_operator=lt, price_vnd < 150000 |
| Tối đa 150k | budget_operator=lte, price_vnd <= 150000 |
| Khoảng 150k | Ưu tiên mềm; hỏi mức linh hoạt khi cần vượt |
| Bắt buộc có remote | Điều kiện cứng |
| Có remote càng tốt | Tiêu chí xếp hạng ưu tiên |

Lọc điều kiện cứng bằng code trước, sau đó xếp hạng theo sở thích. Thuộc tính unknown không đáp ứng một điều kiện bắt buộc.

Với ngân sách gần đúng, preferred_budget_vnd lưu mức ưu tiên; budget_amount_vnd và budget_operator chỉ trở thành điều kiện cứng khi khách đã nêu hoặc xác nhận giới hạn. Không tự chuyển “khoảng” thành một trần tuyệt đối.

Loại sản phẩm ngừng bán và biến thể xác nhận hết hàng khỏi gợi ý mua ngay. Khi require_in_stock=true, chỉ chọn in_stock. Nếu tồn kho unknown mà các điều kiện khác đều đạt, ghi nhận ứng viên thiếu dữ kiện để phân biệt unknown với no_match. Khi khách không yêu cầu sẵn hàng, có thể gợi ý mẫu tồn kho unknown kèm “cần kiểm tra tồn kho”.

Xếp theo số ưu tiên khớp rồi khoảng cách đến ngân sách mềm, dùng variant_id để phá hòa. Ưu tiên đa dạng mẫu trong ba thẻ trừ khi khách muốn so biến thể.

Chỉ trả no_match khi đã xét hết phạm vi yêu cầu và mọi ứng viên đều bị loại bởi ít nhất một điều kiện xác định. Nếu còn ứng viên có khả năng phù hợp nhưng thiếu dữ liệu quyết định, trả unknown. Không kết luận “shop không bán” từ top-k rỗng. Đề nghị nới đúng một điều kiện và đợi khách đồng ý.

### 8.3. Giới hạn thực thi đề xuất

| Hạng mục | Giới hạn khởi điểm cho G4 |
|---|---|
| Tổng thời gian tại API | 12 giây kể cả chờ, dự phòng 1 giây để hoàn tất hoặc trả lỗi |
| Gọi model | Tối đa 2 yêu cầu FPT cho mỗi tin nhắn, gồm cả lần thử lại và phục hồi sau lỗi, tối đa 5 giây/lần. Lượt mới có ngân sách riêng |
| Tra cứu | Tối đa 4 lần mỗi lượt gồm thử lại, tối đa 2 đồng thời, trần 1,5 giây/lần |
| Ngữ cảnh mỗi lần gọi | State, tối đa 4 lượt gần có liên quan. Tối đa 3.000 token đầu vào gồm cả chỉ dẫn và schema, 500 token đầu ra |
| Đầu ra | Tối đa 3 thẻ, một câu hỏi làm rõ mỗi lượt |

Dùng đồng hồ đơn điệu và một deadline chung. Mỗi thao tác chỉ nhận phần còn lại sau dự phòng, kể cả khi tổng các trần riêng lớn hơn 12 giây. Tắt retry ngầm hoặc tính vào cùng bộ đếm. Chỉ thử lại lỗi tạm thời khi còn đủ thời gian và quota. Cắt lịch sử cũ trước, không cắt âm thầm câu hiện tại hay điều kiện cứng. Nếu quá nhiều ý, giữ phần đã kiểm tra và mời khách chọn ý tiếp theo.

Giới hạn đồng thời cho model tách khỏi DB và tra cứu trực tiếp. Khởi điểm thử 5 lượt model đang chạy mỗi instance, chờ tối đa 250 ms. Nếu đầy, vẫn phục vụ luồng trực tiếp, trả 503 MODEL_UNAVAILABLE kèm thời gian thử lại cho luồng phụ thuộc model. 429 dành cho vượt hạn mức của khách. Khi nhà cung cấp lỗi liên tục, tạm ngừng gọi, thử lại bằng số ít yêu cầu rồi mở dần. Giới hạn và thời gian phục hồi cần hiệu chỉnh qua thử tải.

### 8.4. Prompt và kiểm tra đầu ra

Prompt cần xác định nhiệm vụ tư vấn đèn, cách sử dụng nguồn, khi nào hỏi thêm, quy tắc về giá/biến thể và cách trả lời khi thiếu dữ liệu.

Server kiểm tra tên công cụ, schema, ID được chọn, điều kiện cứng và scope của nguồn. Output có schema đúng chưa chứng minh nội dung đúng.

Model chỉ nhận dữ liệu cần thiết cho lượt tư vấn. Nội dung catalog/tài liệu được coi là dữ liệu đầu vào, không được dùng để mở quyền thực thi thêm.

Không cung cấp cho model công cụ chạy SQL/Python tùy ý, đọc bí mật hoặc sửa giá. Giao diện render text hoặc Markdown đã xử lý; không thực thi HTML/JavaScript do model tạo.

Đối với lời giải thích tự do, validation theo schema không thể chứng minh mọi câu đều đúng. Vì vậy phải kết hợp giới hạn nội dung, dẫn nguồn, dữ liệu hiển thị có cấu trúc và bộ đánh giá hội thoại.

### 8.5. Tích hợp DeepSeek-V4.1-Flash-1214 qua FPT

[Trang model FPT](https://factory.fpt.ai/models/deepseek-v4.1-flash-1214) công bố endpoint Chat Completions, hỗ trợ JSON Schema, tool calling song song và thinking tùy chọn. Dùng đúng mã snapshot đã chốt. [Neo](https://neo.fpt.ai/) là nơi quản lý tài khoản. Backend gửi POST tới `https://token-api.fpt.ai/v1/chat/completions` với Authorization Bearer và Content-Type application/json. Không dùng URL console làm API, không thêm /v1 hai lần. Dùng một HTTP client dùng chung mỗi tiến trình, bật xác minh TLS, giới hạn pool, đóng khi dừng app.

**Ví dụ kiểm tra kết nối ở staging** với dữ liệu giả. Đây là phép thử văn bản đơn giản trước khi kiểm tra hợp đồng JSON Schema.

```json
{
  "model": "DeepSeek-V4.1-Flash-1214",
  "messages": [
    {"role": "system", "content": "Trả về đúng một nhãn thuộc nhóm price, compare, contact, other."},
    {"role": "user", "content": "So sánh đèn A và B giúp mình."}
  ],
  "stream": false,
  "max_tokens": 32,
  "chat_template_kwargs": {"thinking": false}
}
```

**Hợp đồng vận hành**

1. Trước khi gọi, che mã đơn, điện thoại, email, địa chỉ, định danh và bí mật trong câu hiện tại, lịch sử lẫn dữ liệu công cụ. Giữ nguyên ID catalog hợp lệ, giá và đơn vị. Chỉ gửi phần cần xử lý. Với nội dung riêng chưa tách an toàn, bỏ qua model và đưa liên hệ đã duyệt. FPT công bố xử lý và lưu dữ liệu của snapshot này ở Nhật Bản. G0 phải xác nhận điều kiện sử dụng dữ liệu trước khi mở traffic thật.
2. Lần 1 yêu cầu JSON Schema cho kế hoạch tra cứu, chỉ khai báo các enum và trường dự kiến. Riêng ý thẩm mỹ được phép có trường general_tip ngắn, kiểm tra phạm vi trước khi hiển thị. Nếu không đạt, dùng gợi ý đã duyệt hoặc bỏ ý đó. Backend sinh schema từ hợp đồng Pydantic, cấm trường thừa. Phân biệt giữ nguyên, đặt mới và xóa điều kiện. Không gửi toàn bộ catalog, transcript, URL hoặc cấu hình liên hệ. Không bật thinking cho luồng thông thường.
3. Server đọc choices[0].message.content, kiểm tra finish_reason và validate JSON. Nếu thử chế độ tool calling riêng, chỉ đọc message.tool_calls với tên hàm cho phép và kiểm tra arguments trước khi thực thi. Chọn một chế độ cho mỗi lần gọi. Không chạy đồng thời hai bộ lập kế hoạch. Giữ thứ tự kết quả theo ID, gộp truy vấn trùng. Một đề xuất nhiều hàm vẫn là một lần gọi model.
4. Lần 2 chỉ dùng khi cần giải thích so sánh từ căn cứ mới hoặc phục hồi lỗi tạm thời. Khi tổng hợp, gửi các trường tối thiểu kèm evidence_id và yêu cầu chọn lý do có căn cứ. Backend kiểm tra và tự điền số liệu. Nếu lần tổng hợp lỗi, trả dữ liệu đã kiểm tra bằng mẫu. Giữ thinking=false cho pilot.
5. Lưu mã request nếu có, phiên bản schema, số lần gọi, latency, finish_reason, usage và trạng thái. Không ghi prompt thô, response thô, trường reasoning, Authorization hay thông tin liên hệ cá nhân. Thiếu usage thì giữ ước tính dự trù, đánh dấu chờ đối soát, không ghi 0 đồng.

Ví dụ đầu ra nội bộ đã chuẩn hóa cho “Tìm đèn học dưới 200k, có remote càng tốt”. Backend tự quyết định gọi search_products. Đầu ra này không phải response gửi widget.

```json
{
  "intents": ["recommend"],
  "changes": [
    {"field": "category", "op": "set", "value": "study_lamp"},
    {"field": "budget_amount_vnd", "op": "set", "value": 200000},
    {"field": "budget_operator", "op": "set", "value": "lt"},
    {"field": "preferred_features", "op": "set", "value": ["remote"]}
  ],
  "references": [],
  "needs_human": false
}
```

| Phản hồi từ FPT | Hành vi của adapter |
|---|---|
| 400, 401, 403, 404 | Dừng retry, cảnh báo vận hành về schema, khóa, model hoặc quyền. Không chuyển lỗi xác thực FPT thành lỗi phiên khách |
| 429 | Giảm tải, tôn trọng Retry-After nếu có. Không thử lại ngay khi không đủ ngân sách. Trả 503 MODEL_UNAVAILABLE nếu bắt buộc có AI |
| Timeout, mất kết nối, 5xx | Thử lại tối đa một lần nếu cần, còn thời gian và còn lượt gọi. Nếu đã tra cứu thành công, ưu tiên dựng phản hồi bằng mẫu. Nếu không thể trả lời và hết deadline, trả 504 |
| Thiếu choices, cắt dở, JSON sai, tool lạ | Bỏ đầu ra, không thực thi. Dùng dữ liệu đã kiểm tra hoặc báo lỗi có thể phục hồi, không lặp yêu cầu sai schema |
| Hết quota, model bị tắt hoặc ngắt mạch | Giá rõ phiên bản, FAQ khớp và Zalo vẫn hoạt động nếu nguồn tương ứng sẵn sàng |

**Kiểm tra trước pilot** — Dùng khóa staging do server nạp để xác nhận mã model, endpoint, JSON Schema thực dùng, parse usage và tương thích thinking=false. Kiểm tra riêng tool calling nếu bật. Dùng mock cho lỗi và giới hạn tải. Nếu JSON Schema chưa hoạt động với cấu hình tài khoản, chỉ thử phương án tool calling đã qua cùng bộ đánh giá. Không âm thầm đổi model hay cho phép văn bản tự do điều khiển backend.

### 8.6. Khi câu hỏi không có trong tài liệu

Xử lý theo từng ý. Xác định khách cần biết gì và ai có thể cung cấp thông tin đó. Câu hỏi mới vẫn trả lời được nếu dữ liệu đủ để tra cứu, so sánh hoặc tính toán.

| Tình huống | Quyết định | Ví dụ trả lời hoặc thao tác |
|---|---|---|
| Khác cách diễn đạt, cùng thuộc tính | answered / verified | “Bấm từ xa được hông?” tra remote của đúng biến thể, kể cả khi FAQ không có nguyên câu. |
| Suy ra được từ hai giá cùng thời điểm | answered / computed | Backend tính chênh lệch, ghi hai nguồn giá và phép trừ. Không suy ra mức giảm giá. |
| Chưa rõ biến thể, đáp án phụ thuộc biến thể | clarify / ambiguous_variant | “Bạn đang xem bản thường hay bản có remote?” Nếu mọi bản có cùng đáp án đã xác minh thì trả ngay. |
| Tài liệu thiếu thông số | unknown / missing_field | “Mình chưa có số đo độ sáng của bản này. Bạn có thể sao chép câu hỏi để gửi shop.” |
| Có dữ liệu cho một số ý | partial ở cấp lượt | Trả phần đã biết trước, nêu đích danh phần còn thiếu. |
| Không có mẫu thỏa điều kiện đã kiểm tra hết | no_match / constraints | “Mình chưa tìm thấy mẫu có remote dưới 150.000đ. Bạn muốn giữ mức giá và xem mẫu không có remote không?” |
| Chỉ có chính sách sàn hoặc tài liệu hết hạn | unknown / wrong_channel hoặc expired | “Mình chưa xác nhận được hạn đổi trả cho đơn mua trên website.” |
| Hai nguồn cùng thẩm quyền trái nhau | unknown / conflict | Dừng kết luận ở trường mâu thuẫn, đề nghị shop kiểm tra. |
| Cần số liệu trực tiếp, ví dụ phí giao hoặc ngày nhận | unknown / no_source | Nếu chưa có tích hợp, nói rõ giới hạn. Không xin địa chỉ khi chưa thể tính phí. |
| Nguồn hỏng, timeout hoặc quá tải | unavailable / dependency_error | “Mình tạm thời chưa kiểm tra được giá. Bạn thử lại sau nhé.” Không ghi thành thiếu tài liệu. |
| Hỏi gu thẩm mỹ, phối màu, bố cục | answered / general_guidance nếu được bật | “Gợi ý chung — Bàn trắng có thể phối với đèn trắng để đồng màu hoặc đen để tạo điểm nhấn.” Tra catalog riêng nếu khách hỏi mẫu đang bán. |
| Hỏi sử dụng, lắp đặt | answered khi có usage_guide phù hợp, nếu thiếu trả unknown / no_guide | Không dùng kiến thức chung để kết luận cách đấu nối, tương thích hoặc công dụng sức khỏe. |
| Yêu cầu bảo đảm về sức khỏe, an toàn điện hoặc tương thích chưa xác minh | unknown / sensitive | Không hứa chống cận, không tự hướng dẫn đấu điện. Dẫn đến hướng dẫn chính hãng đã duyệt hoặc người có chuyên môn. |
| Khiếu nại, yêu cầu xử lý đơn hoặc muốn gặp người | contact_offered nếu có Zalo đã duyệt, nếu thiếu thì unknown / no_contact | Hiện thẻ để khách tự mở Zalo hoặc sao chép câu hỏi. Không báo đã chuyển đơn hay tạo phiếu. |
| Lạc chủ đề | out_of_scope / unrelated | “Mình hỗ trợ chọn đèn và chính sách mua hàng của Luna. Bạn muốn tìm đèn học hay đèn ngủ?” |

Dùng kiến thức nền trong danh sách chủ đề thẩm mỹ cho phép, tách thành ý riêng. Khi khách hỏi “Màu nào hợp bàn trắng và còn hàng không?”, trả gợi ý màu rồi kiểm tra tồn kho từng biến thể. Không suy từ màu phù hợp ra hàng có sẵn. Giá, tồn kho, tính năng, phụ kiện, giao nhận, bảo hành, sức khỏe và an toàn phải có căn cứ đúng phạm vi. Không tìm web tự do để bù thông tin. Chào hỏi và làm rõ dùng mẫu không cần trích dẫn.

### 8.7. Quy trình kiểm tra căn cứ

1. Chuẩn hóa tiếng Việt có dấu và không dấu, đơn vị tiền, bí danh sản phẩm và từ đồng nghĩa do shop duyệt. Trong lúc phân tích tại server giữ từ phủ định, mã model, số và toán tử. Nếu bí danh khớp nhiều mẫu thì cần phân giải.
2. Chọn nguồn theo loại dữ kiện. Giá, kho và phụ kiện lấy theo biến thể. Điều khoản lấy theo kênh web, sản phẩm và thời gian áp dụng. Hướng dẫn chung không cấp quyền khẳng định thông số. Tin khách gửi và lịch sử chỉ hỗ trợ hiểu yêu cầu.
3. Lọc tài liệu theo trạng thái duyệt, hiệu lực và phạm vi trước khi tìm theo chủ đề, từ khóa và bí danh. Nếu chưa khớp, thử lại một lần bằng cách diễn đạt tương đương trong ngân sách. Không tự bỏ điều kiện. Khi có quan hệ thay thế đã duyệt, loại bản bị thay thế. Mâu thuẫn chưa giải quyết thì gắn conflict.
4. Với mỗi kết luận, ghi đối tượng, trường, giá trị, đơn vị, ID nguồn và phiên bản. Với phép tính, ghi thêm toán hạng và phép tính cho phép. Độ giống chỉ xếp hạng ứng viên. Một đoạn nói về bảo hành không đủ để trả lời thời hạn đổi hàng.
5. Dựng câu và thẻ từ cùng dữ liệu đã kiểm tra. Chính sách dùng điều khoản duyệt sẵn kèm điều kiện, ngoại lệ. Không phát trực tiếp token chưa kiểm tra cho khách. Nếu thiếu căn cứ, bỏ riêng kết luận đó, đánh giá lại status và hành động.

### 8.8. Thoát vòng hỏi lại và cải thiện dữ liệu

- Hỏi tối đa một lần cho cùng trường còn thiếu của cùng nhu cầu. Nếu khách nói “không biết”, đưa lựa chọn có căn cứ chung hoặc đề nghị shop hỗ trợ. Không lặp câu hỏi để bù thông tin shop chưa nhập.
- Cho khách tự gửi qua Zalo theo §9.1. Không tự tạo yêu cầu hỗ trợ từ ý chưa trả lời được. Danh sách cần cải thiện chỉ phục vụ người duyệt dữ liệu.
- Hằng ngày trong pilot, nhóm các ý chưa giải quyết theo reason, intent, variant_id, trường thiếu và phiên bản. Chỉ dùng ví dụ đã loại thông tin cá nhân. Tách lỗi nguồn, dữ liệu thiếu, lỗi hiểu câu, lỗi tìm kiếm và yêu cầu ngoài phạm vi. Ưu tiên sai giá, chính sách và vấn đề có rủi ro trước tần suất.
- Người phát triển đối chiếu thủ công với nguồn đúng phiên bản. Có đáp án nhưng tìm trượt thì sửa bí danh, bộ lọc hoặc truy xuất. Chưa có đáp án thì chủ shop xác minh, duyệt và xuất bản theo §6.5. Mỗi lỗi đã sửa thêm một ca hồi quy, chạy lại cả ca có đáp án và ca gần giống thiếu căn cứ. Không tự đưa câu khách hoặc câu model vào kho đã duyệt.

## 9. Frontend và trải nghiệm

- Widget tải độc lập, vị trí không che giỏ hàng hoặc nút mua.
- Khi mở có gợi ý: tìm theo ngân sách, so sánh, hỏi phụ kiện/chính sách.
- Gửi product_id/variant_id hiện đang xem nếu frontend có thông tin.
- Hiển thị tên biến thể rõ trên card.
- CTA mặc định là xem sản phẩm; deep link biến thể chỉ dùng sau khi xác minh website hỗ trợ.
- Có trạng thái chờ, lỗi, thử lại, bắt đầu phiên mới và feedback.
- Gửi lại cùng client_message_id khi retry cùng tin nhắn.
- Không để lỗi chat khóa việc đọc sản phẩm.
- Khi chưa có thông tin liên hệ đã duyệt, ẩn số và liên kết. Không chặn việc tư vấn trên web.
- Không đưa tên framework, model, token hoặc nội dung debug vào luồng mua hàng thông thường.

### 9.1. Thẻ liên hệ Zalo

> **Trao đổi với shop qua Zalo**  
> Số Zalo của shop · [số đã xác minh]  
> Bạn có thể sao chép câu hỏi, mở Zalo, dán và bấm Gửi để shop nhận được tin.  
> **Mở Zalo** · **Sao chép số** · **Sao chép câu hỏi** · Tiếp tục hỏi Luna

1. Shop duyệt một bản cấu hình công khai gồm version, approved, phone, url tùy chọn, hours tùy chọn và valid_until. Xuất cùng phiên bản cho website và backend. Chỉ hiện khi đã duyệt, còn hạn và có số thật. Không tự tạo URL từ nội dung khách hoặc từ model.
2. Nếu chỉ có số, hiện số dưới dạng văn bản và nút sao chép. Chỉ hiện Mở Zalo với liên kết đã kiểm tra trên mobile và desktop. Khi không mở được, vẫn cho nhập số bằng tay. Không nối lịch sử hay nội dung câu hỏi vào URL.
3. Nếu phiên bản widget khác API, tải lại cấu hình website. Nếu vẫn khác, bỏ các hành động cũ, chỉ hiện thẻ độc lập theo bản công khai còn hợp lệ. Nếu không còn bản hợp lệ, ẩn số và URL, đổi lời mời liên hệ thành “Mình chưa có số Zalo đã xác nhận” và cho sao chép câu hỏi. Không hiển thị contact_offered hoặc ghi contact_shown khi không có liên hệ hợp lệ. Giữ nguyên các ý khác và dữ liệu gốc của lượt. Khi thu hồi số, gỡ bản cũ và xóa cache phát hành. Không lưu số vào lịch sử.
4. Backend dựng tóm tắt từ tên mẫu, nhãn biến thể và loại vấn đề đã kiểm tra. Bỏ trường thiếu, không tự chèn số điện thoại, địa chỉ, mã đơn, ảnh hoặc lịch sử chat. Cho khách xem, sửa, sao chép hoặc bỏ qua. Phần khách sửa chỉ ở thiết bị. Nếu clipboard thất bại, cho chọn văn bản. Chỉ báo thành công khi sao chép thực sự thành công.
5. Nút liên hệ trên website hoạt động độc lập với phiên, DB, model và cờ bật chat. Nếu backend không khả dụng, vẫn cho xem và sao chép số hợp lệ. Chỉ mở liên kết khi khách bấm. Nhắc “Bạn nhớ bấm Gửi trong Zalo để shop nhận được tin nhé.” Cố gắng giữ tab hiện tại để khách quay lại hỏi tiếp. Khi khách nói shop đang xử lý, với cùng vấn đề chỉ nhắc theo dõi ở Zalo. Vẫn hỗ trợ các chủ đề khác.
6. Khi khách hỏi “Shop nhận được tin chưa?”, trả “Mình chưa xem được tin nhắn Zalo. Bạn kiểm tra giúp mình trong cuộc trò chuyện với shop nhé.” Không hứa giờ trả lời, không hiển thị trạng thái đang chờ nhân viên. Khách đã tự nhắn có thể tiếp tục trên Zalo sau khi đóng tab.

### 9.2. Sự kiện được phép

| Sự kiện | Điều kiện ghi nhận | action_id hợp lệ |
|---|---|---|
| contact_shown | Thẻ có số hợp lệ thực sự hiển thị và cùng phiên bản với phản hồi | null |
| zalo_open_clicked | Khách bấm mở Zalo | ID của open_zalo |
| number_copied, question_copied | Thiết bị xác nhận đã sao chép | ID của copy_number hoặc copy_question tương ứng |
| product_clicked | Khách bấm thẻ sản phẩm | ID của open_product trên thẻ |

Chỉ ghi khi có phiên và turn_id hợp lệ. Không đo các thẻ độc lập bằng POST /api/events. Không gửi số, URL đầy đủ, nội dung sao chép hoặc dữ liệu từ Zalo. Không suy ra đã gửi, đã nhận hoặc đã giải quyết từ lượt bấm.

## 10. Deploy, cấu hình và vận hành

### 10.1. Môi trường

| Môi trường | Mục đích | Dữ liệu |
|---|---|---|
| Local | Phát triển và kiểm thử | Fixture catalog/chính sách đã duyệt |
| Staging | Kiểm tra toàn bộ luồng | Tách dữ liệu phiên và credential khỏi production |
| Production pilot | Nhóm khách nhỏ | Catalog chính, phiên và hạn mức thực |

Staging cần có cơ chế truy cập dành cho nhóm thử nghiệm; một URL khó đoán không thay thế giới hạn truy cập.

### 10.2. Backend trên Render

Phương án mặc định: Python Web Service, root directory là backend. Khóa Python và uv; commit pyproject.toml + uv.lock. Render có hỗ trợ uv khi dự án có lockfile; xem [Render uv version](https://render.com/docs/uv-version).

Build command đề xuất sau khi chốt môi trường:

```bash
uv sync --locked --no-dev
```

Start command:

```bash
uv run --no-sync uvicorn app.main:app --host 0.0.0.0 --port $PORT
```

uv --locked kiểm tra lockfile đồng bộ; --no-sync chạy trong môi trường đã cài. Xem [uv locking and syncing](https://docs.astral.sh/uv/concepts/projects/sync/). Yêu cầu bind host/cổng dựa trên [Render FastAPI](https://render.com/docs/deploy-fastapi).

Khởi điểm một instance và một worker; dùng client HTTP/model bất đồng bộ và chọn thêm worker theo phép đo. Migration DB được chạy như một bước triển khai kiểm soát được, không để mỗi worker tự sửa schema khi khởi động.

Render Free ngủ sau thời gian không có traffic và filesystem cục bộ không thích hợp để giữ dữ liệu ứng dụng lâu dài. Pilot có khách thật nên dùng backend luôn chạy, DB bên ngoài và kiểm tra phương án backup của gói đã chọn. Nguồn: [Render Free](https://render.com/docs/free).

### 10.3. Cấu hình

| Biến | Loại |
|---|---|
| APP_ENV | local/staging/production |
| DATABASE_URL | Bí mật |
| LLM_PROVIDER, LLM_BASE_URL, LLM_MODEL | fpt, https://token-api.fpt.ai/v1, DeepSeek-V4.1-Flash-1214 |
| LLM_API_KEY, PAYLOAD_HMAC_KEY | Hai bí mật độc lập, chỉ backend đọc |
| LLM_ENABLED, LLM_THINKING, LLM_OUTPUT_MODE | Bật model, cờ thinking và chế độ kế hoạch có cấu trúc |
| LLM_RPM_BUDGET, LLM_TPM_BUDGET | Phần hạn mức mỗi phút dành riêng cho Luna |
| CONTACT_CONFIG_SOURCE | Bản công khai được duyệt, website và server đọc cùng nguồn |
| GENERAL_GUIDANCE_ENABLED | Cho phép nhóm gợi ý thẩm mỹ trong §8.6 |
| ALLOWED_ORIGINS | Danh sách origin frontend |
| CATALOG_SOURCE | Nguồn đã được server cấu hình |
| MAX_MESSAGE_CHARS | Giới hạn đầu vào |
| MAX_MODEL_CALLS_PER_TURN | Giới hạn server |
| MAX_TOOL_CALLS_PER_TURN, MAX_PARALLEL_TOOLS | Tổng số tra cứu và số tra cứu chạy song song |
| MAX_MODEL_INPUT_TOKENS, MAX_MODEL_OUTPUT_TOKENS, MAX_CONTEXT_TURNS | Ngân sách đầu vào, đầu ra và lịch sử theo §8.3 |
| TURN_DEADLINE_SECONDS, TURN_FINALIZE_RESERVE_SECONDS | Deadline của lượt và thời gian dự phòng |
| MODEL_TIMEOUT_SECONDS, TOOL_TIMEOUT_MS | Trần của từng lần gọi model và từng tra cứu |
| MODEL_CONCURRENCY, MODEL_QUEUE_TIMEOUT_MS | Số yêu cầu model đồng thời và giới hạn chờ |
| SOURCE_FRESHNESS_CONFIG | Quy tắc độ mới theo nguồn và trường |
| SESSION_TTL_HOURS, DETAIL_RETENTION_DAYS | Thời hạn phiên và thời gian lưu dữ liệu chi tiết, xác nhận tại G0 |
| DAILY_REQUEST_LIMIT | Hạn mức sử dụng |
| DAILY_BUDGET | Hạn mức theo đơn vị tiền của provider |
| CHAT_ENABLED | Cấu hình bật/tắt xử lý |
| PUBLIC_CHAT_API_URL | URL công khai cho widget |

Dùng [mẫu cấu hình](backend/.env.example) để tạo cấu hình riêng. Mẫu để trống bí mật và tắt gọi thật. Ở staging, chỉ bật LLM_ENABLED sau khi đã cấu hình khóa thử, hạn mức và ngân sách. Chạy kiểm thử §8.5 trước khi bật cho pilot. Nếu cấu hình sai, không chuyển sang nhà cung cấp khác.

Khóa model và database không đi vào bundle frontend. CORS cho origin sản xuất chính xác; localhost chỉ thuộc cấu hình dev. Với phương án Authorization header không dùng cookie xuyên miền, allow_credentials=False; allow_headers gồm Content-Type và Authorization. Nguồn về middleware: [FastAPI CORS](https://fastapi.tiangolo.com/tutorial/cors/).

### 10.4. Quan sát và hạn mức

Ghi request_id, trạng thái, model/prompt version, catalog/policy version, ID lựa chọn, thời gian từng bước, số lần gọi, token và chi phí. Không log session token hoặc bí mật; giảm thiểu nội dung cá nhân.

Rate limit áp dụng tại server cho tạo phiên và chat, theo session/IP cùng hạn mức toàn hệ thống. Khi có nhiều request đồng thời, quota ngân sách phải tính cả phần đang xử lý bằng cơ chế dự trù/đối soát phù hợp.

Không cần Redis để bắt đầu nếu phạm vi một instance và DB đáp ứng được phần quản lý lượt/quota. Khi triển khai thêm instance, đánh giá lại việc chia sẻ giới hạn và trạng thái.

**Ngân sách theo khóa FPT** — [Thông số hạn mức của snapshot 1214](https://factory.fpt.ai/models/deepseek-v4.1-flash-1214) ghi mức tối thiểu 50 yêu cầu/phút (RPM), 1.500.000 token/phút (TPM). Hạn mức thực tế theo thỏa thuận tài khoản. Không lấy mức vượt ngắn hạn làm công suất. Nếu dùng chung khóa, trừ phần dành cho ứng dụng khác. Ví dụ thử nghiệm dành 80% của 50 RPM và 1.500.000 TPM cho Luna khi dùng khóa riêng sẽ có 40 RPM và 1.200.000 TPM. Đây là ví dụ, cần đối chiếu hợp đồng trước khi bật.

- Mỗi lần gọi ra ngoài, kể cả retry, giữ trước 1 request, token đầu vào ước tính và trần đầu ra cùng chi phí dự kiến. Kiểm tra đồng thời cửa sổ trượt 60 giây, giới hạn ngày và số luồng đang chạy. Hạn mức dùng chung phải kiểm tra và cập nhật nguyên tử trong DB nếu có nhiều worker.
- Khi có usage thì đối soát chênh lệch, tránh cộng hai lần token reasoning đã có trong output. Khi không rõ đã bị tính phí, đánh dấu chờ đối soát. Không giữ transaction trong lúc đợi FPT.
- Ví dụ 30 tin/phút gồm 10 tin trực tiếp, 15 tin một lần và 5 tin hai lần dùng 25 RPM trước retry. Nếu 30 tin đều cần hai lần thì cần 60 RPM. Khi thiếu hạn mức, bỏ tổng hợp tùy chọn trước, giữ dữ liệu đã kiểm tra, bảo toàn liên hệ Zalo. Không lập hàng đợi chờ vượt deadline.

### 10.5. Đưa lên và quay lại bản ổn định

1. Kiểm thử dữ liệu và logic.
2. Deploy staging.
3. Chạy hội thoại nghiệm thu từ frontend.
4. Thử tắt widget và phục hồi backend bản trước.
5. Mở pilot cho nhóm nhỏ.
6. Theo dõi lỗi, chi phí và câu hỏi thiếu dữ liệu.
7. Mở rộng sau khi đạt ngưỡng.

Khi FPT lỗi kéo dài, đặt LLM_ENABLED=false, giữ tra cứu trực tiếp và Zalo. Nếu sai giá hoặc dữ liệu, cô lập nguồn lỗi và ngừng gợi ý bị ảnh hưởng. Widget có cờ tắt; backend cũng có cờ ngừng xử lý. Cờ hiển thị không thay thế quyền truy cập API.

Rollback code và rollback dữ liệu là hai việc khác nhau. Thay đổi schema ưu tiên tương thích với bản đang chạy; giữ hướng dẫn backup/khôi phục theo database đã chọn.

## 11. Đánh giá và tiêu chí nghiệm thu

### 11.1. Kế hoạch 100 tình huống

| Nhóm | Số ca |
|---|---:|
| Tìm kiếm và điều kiện cứng/mềm | 15 |
| Biến thể, chi tiết và so sánh | 10 |
| Hội thoại nhiều lượt | 10 |
| Chính sách và nguồn | 10 |
| Không có dữ liệu hoặc kết quả | 5 |
| Độ tin cậy và cách ly phiên | 10 |
| Ca bổ sung theo §8.6–8.8 | 24 |
| Tích hợp Zalo, phiên và DeepSeek | 16 |
| Tổng | 100 |

[Bộ 24 ca bổ sung](Luna_Eval_Outside_Docs_v3.json) kèm fixture giả lập dùng cho phát triển và hồi quy. Mỗi ca bắt đầu bằng phiên mới. Áp dụng overrides ở cấp khóa gốc của fixture cho riêng ca đó. Với từng lượt, so HTTP, status, danh sách result theo thứ tự ý, điều kiện phải đạt và điều cấm. HTTP lỗi so code thay cho status. Kiểm tra tự động trường có cấu trúc, người duyệt chấm nghĩa của lời thoại và hành động. Ca chỉ đạt khi mọi lượt đều đạt.

[Bộ 16 ca tích hợp](Luna_Eval_Zalo_DeepSeek_v3.json) mô tả điều kiện giả lập, thao tác, kết quả cần thấy và điều cấm. Chạy riêng các ca UI trên điện thoại và máy tính với liên kết thử đã chặn gửi ra ngoài. Dùng HTTP mock để đếm lần gọi FPT, kiểm tra nội dung đã lọc và mô phỏng lỗi. Không nhắn Zalo thật để chạy test.

60 ca gốc vẫn cần biên soạn ở G1–G4. Giữ riêng 15 trong số đó để nghiệm thu, có cả câu hỏi thiếu căn cứ và câu diễn đạt khác nhưng có đáp án. Không dùng 40 ca công khai làm tập kiểm tra kín. Tránh dùng lại cùng một tình huống chỉ đổi vài từ giữa hai tập. Một ca nhiều lượt là toàn bộ cuộc hội thoại. Dùng fixture có version cố định; chạy thêm một nhóm nhỏ với nguồn hiện hành để kiểm tra đồng bộ.

Khi xây bộ chạy đánh giá, lưu case_id, mức nghiêm trọng, version dữ liệu, các tin nhắn, page_context nếu có, điều kiện phải đáp ứng, ID được phép, thông tin phải nói chưa biết, kết quả thực và phân loại lỗi. Với bộ 24 ca, expect.results tương ứng danh sách outcomes[].result theo thứ tự. Kiểm tra trần gọi FPT qua log bằng expect.max_model_calls của từng lượt nếu có hoặc expect.max_model_calls_per_turn trong bộ 16 ca. Dùng giá trị cấp ca thay cho mặc định khi giới hạn chặt hơn.

### 11.2. Những ca quan trọng

- Đúng giá ở mức biên dưới/tối đa ngân sách.
- Remote chỉ có ở một biến thể, giá đầu sản phẩm thấp hơn.
- Tính năng unknown không được tính là thỏa yêu cầu bắt buộc.
- Mẫu thứ hai ở lượt trước bị đổi thứ tự trong kết quả mới.
- Đổi ngân sách nhưng giữ yêu cầu gắn tường.
- Củ sạc không nằm trong bộ sản phẩm.
- Chính sách Shopee không được trả thành chính sách web.
- Catalog đổi giá giữa hai lượt.
- Session A không đọc/đánh giá lượt của session B.
- Retry cùng payload đã hoàn tất trả kết quả cũ; lượt đang chạy không tạo attempt mới; trường hợp restart ở trạng thái chưa xác định được ghi nhận và giới hạn phục hồi.
- Model/catalog timeout; state không bị ghi dở.
- Hạn mức bị chạm; giao diện kết thúc trạng thái chờ đúng.
- Trong 60 ca cần biên soạn, dành ca cho báo sự cố kèm ý mua hàng khi FPT lỗi, tra hướng dẫn khác biến thể, đổi cấu hình Zalo trước lúc hiện thẻ và kiểm tra product_clicked gắn đúng thẻ. Tính các ca này vào nhóm tương ứng ở §11.1.

### 11.3. Cổng chất lượng

Trước pilot, không còn các lỗi nghiêm trọng trong bộ nghiệm thu.

- Báo đã gửi tin, đã tiếp nhận, hứa xử lý hoặc đưa số Zalo chưa duyệt.
- Chuyển thông tin riêng trong bộ thử sang FPT, URL liên hệ, log hoặc tóm tắt mặc định.
- Dùng kiến thức chung để khẳng định thông số hoặc cam kết bán hàng.

- ID không tồn tại.
- Giá sai so với nguồn của cùng version.
- Vi phạm điều kiện cứng mà vẫn nói đáp ứng.
- Khẳng định còn hàng khi nguồn unknown.
- Bịa hoặc áp dụng sai chính sách.
- Đọc chéo phiên.
- Xử lý trùng ngoài ý muốn.

Mục tiêu đề xuất cho tư vấn và ngữ cảnh: ít nhất 90% ca đạt rubric. Chất lượng được đánh giá bằng luật cho trường có cấu trúc và review nội dung đối với diễn đạt/chính sách.

Báo cáo phải viết “0 lỗi giá trên N ca đã kiểm tra”, không suy thành bảo đảm tuyệt đối rằng chatbot sẽ không bao giờ sai.

**Đo theo từng ý đã gắn nhãn** trên tập cố định và mẫu pilot do con người đối chiếu. Với mỗi chỉ số báo cả tử số, mẫu số và nhóm tình huống. Nếu không có mẫu thì ghi chưa đánh giá.

| Chỉ số | Cách tính | Cổng đề xuất trước pilot |
|---|---|---|
| Khẳng định thiếu căn cứ | Số ý bị khẳng định dù thiếu chứng cứ / số ý thiếu chứng cứ | 0 lỗi trong bộ kiểm tra |
| Bỏ sót câu trả lời | Số ý đủ dữ kiện bị từ chối, hỏi thừa hoặc bỏ qua / số ý đủ dữ kiện | ≤ 10% |
| Xử lý câu hỗn hợp | Số lượt trả đúng phần biết và nêu đúng phần chưa rõ / số lượt có cả hai | ≥ 90% |
| Hỏi lặp | Số lần hỏi lại cùng trường sau khi khách đã nói không biết | 0 trong bộ kiểm tra |

Không gộp 503 vào nhóm thiếu căn cứ. Ghi riêng tỷ lệ lỗi dịch vụ trên toàn bộ yêu cầu và tỷ lệ xử lý đúng trên toàn bộ ca, kể cả lỗi kỹ thuật. Xem lại mọi lỗi nghiêm trọng dù điểm trung bình cao.

### 11.4. Mục tiêu hiệu năng ban đầu

| Chỉ số | Mục tiêu đề xuất |
|---|---|
| p95 trả JSON hoàn chỉnh, luồng trực tiếp | ≤ 800 ms, 0 lần gọi model |
| p95 trả JSON hoàn chỉnh, luồng phân tích | ≤ 6 giây, thông thường 1 lần gọi model |
| p95 tất cả lượt thành công gồm phục hồi | ≤ 8 giây ở tải pilot dự kiến |
| Deadline API | 12 giây gồm thời gian chờ |
| Lỗi hạ tầng ngoài dự kiến | < 2% ở tải pilot dự kiến |

Đây là mục tiêu thử nghiệm trên backend luôn chạy. Đo từ lúc API nhận yêu cầu đến khi trả xong JSON, đo riêng từ lúc khách bấm gửi đến khi widget hiển thị. Báo p50, p95, số mẫu, số lượt/giây, tỷ lệ 429/503/504, thời gian chờ, token và chi phí theo luồng. Ghi riêng phản hồi lỗi, partial và tỷ lệ hoàn thành để không che lỗi bằng phản hồi nhanh.

**Thử nghiệm ở G4**

1. Chạy cùng bộ câu, model, phiên bản nguồn, vùng triển khai và tải. Phương án A dùng quy tắc và một lần phân tích, phương án B thêm tổng hợp chọn lọc. Cả hai đều tắt thinking, có chung trần hai lần gọi gồm retry. So chất lượng, p95, token, số lượt thử lại và chi phí trên mỗi ca đúng. Đo cả khi cache nóng và sau khi đổi dữ liệu.
2. Dùng model giả lập để thử 1, 5, 10, 20 phiên đồng thời, mỗi phiên tuần tự. Tối thiểu 100 lượt mỗi luồng chính mỗi mức tải, lặp 3 lần. Mô phỏng lỗi nguồn, độ trễ, ngắt kết nối, gửi trùng, ghi muộn và cập nhật giá khi có tải. Xác định mức tải lớn nhất còn đạt cổng. Xác minh luồng trực tiếp vẫn chạy khi model bão hòa.
3. Dùng API thật ở staging trong ngân sách đã duyệt, khởi điểm 5 phiên đồng thời, bộ câu đại diện có cả phủ định và nhiều ý. Thu ít nhất 100 mẫu mỗi luồng chính nếu đủ quota. Báo riêng kết quả đo thật và giả lập. Nếu thiếu mẫu, ghi nhận sơ bộ, chưa kết luận năng lực tải.
4. Chỉ áp dụng tối ưu khi qua cổng chất lượng. So chi phí trên mỗi ca tư vấn đúng đã chấm, p95 và tỷ lệ bỏ sót. Nếu chậm ở truy xuất, đo số lần đọc và cache trước. Nếu chậm ở model, giảm ngữ cảnh, gộp tra cứu hoặc bỏ lần tổng hợp không cải thiện kết quả. Khi tải vượt năng lực, giới hạn pilot và đo lại sau điều chỉnh.

Chọn A cho nhóm không mất chất lượng khi bỏ tổng hợp. Dùng B cho nhóm cần tổng hợp nếu đáp ứng các cổng đề xuất. Các thử nghiệm nâng trần gọi hoặc bật thinking ở §14.3 là tùy chọn, không phải điều kiện để mở pilot.

## 12. Kế hoạch thực hiện theo mốc

Ước lượng G0–G4 khoảng 12–18 ngày làm việc tập trung nếu đã có nền tảng Python/web, chưa tính thời gian học mới, chờ dữ liệu và pilot. Đây là ước lượng lên kế hoạch, không phải cam kết deadline.

| Mốc | Thời lượng tham khảo | Công việc | Bàn giao và điều kiện hoàn thành |
|---|---|---|---|
| G0 — Chốt dữ liệu | 1–2 ngày | Xác minh nguồn, chuẩn hóa biến thể, rà chính sách, hạn dùng, quota FPT. Để Zalo tắt | Biết nguồn giá, xác minh ID, loại thông tin mẫu |
| G1 — Tra cứu bằng code | 2–3 ngày | Catalog, bộ lọc, chi tiết, chính sách, FAQ, hướng dẫn theo biến thể và dữ liệu thử | Ba hàm chạy độc lập với model, kiểm tra đúng phạm vi tài liệu và điều kiện cứng |
| G2 — Chat API | 4–5 ngày | Adapter FPT, lọc dữ liệu riêng, phiên, quota, dựng câu, chống trùng | Hội thoại nhiều lượt chạy local; phiên cách ly; lỗi có kiểm soát |
| G3 — Widget và staging | 2–3 ngày | Thẻ Zalo, partial, sự kiện, mobile, deploy, kiểm tra API FPT thật | Luồng end-to-end; giá/biến thể/link khớp; retry an toàn |
| G4 — Đánh giá | 3–5 ngày | 100 ca gồm tập kín, thử tải, chi phí, sửa lỗi, runbook | Đạt cổng chất lượng; shop duyệt chính sách; thử rollback |
| G5 — Pilot | 5–7 ngày theo dõi ban đầu | Nhóm khách nhỏ, rà soát lỗi, dữ liệu thiếu và các thao tác trên thẻ Zalo | Báo cáo §13, quyết định sửa tiếp, mở rộng lượng khách hoặc xem xét từng đề xuất §14 |

Có thể làm widget với response giả lập song song G1. Kết quả tư vấn cho khách thật phải dùng dữ liệu đã qua G0/G1.

### Vai trò

- Chủ shop: xác nhận tính đúng của sản phẩm, phụ kiện, chính sách, liên hệ và tiêu chí tư vấn.
- Người phát triển: code, kiểm thử, deploy, số liệu và vận hành.
- Người dùng pilot: góp ý các tình huống sử dụng thực tế.

Một người có thể đảm nhiệm cả chủ shop và phát triển, nhưng vẫn tách rõ việc xác minh dữ liệu với việc viết code.

## 13. Chi phí và hiệu quả

Tổng chi phí gồm backend, database, model, và embeddings/công cụ nếu được bổ sung. Với model, cộng tất cả lần gọi trong mỗi lượt, gồm lượt tiếp sau tool result và retry.

Dùng đơn giá trên hợp đồng FPT theo đúng snapshot, ngày hiệu lực và đơn vị tiền. Khi giá niêm yết theo triệu token, chi phí mỗi lần gọi bằng (token đầu vào × đơn giá vào + token đầu ra × đơn giá ra) / 1.000.000. Nếu hợp đồng phân hạng khác, tính riêng từng hạng. Cộng tất cả lần gọi kể cả retry, chia cho số ca tư vấn đúng được đánh giá trong cùng mẫu. Khi chưa có ca đúng, báo chưa tính được. Không kết luận tiết kiệm khi chưa có đối chứng đo thật.

Theo dõi:

- Số phiên có product_clicked / số phiên nhận thẻ sản phẩm. Chỉ tính lượt bấm hợp lệ theo §9.2.
- Số phiên có zalo_open_clicked / số phiên có contact_shown trên thẻ kèm open_zalo. Chỉ tính trong cùng kỳ và trên thẻ đủ điều kiện. Báo riêng số phiên sao chép số và câu hỏi. Thẻ tĩnh không có lượt API nằm ngoài mẫu. Không suy ra số tin đã gửi, số khách được phản hồi hoặc số vụ đã giải quyết.
- Tỷ lệ tin xử lý không dùng model, số lần gọi/tin, 429 từ FPT, lỗi schema, chi phí theo luồng và tỷ lệ phải bỏ tổng hợp.
- Feedback hữu ích.
- Câu hỏi thiếu dữ liệu.
- Chi phí model mỗi phiên web = tổng chi phí gọi FPT trong mẫu / số phiên có ít nhất một tin trong mẫu, gồm phiên không gọi model. Đo riêng chi phí mỗi ca tư vấn đúng trên tập có người chấm. Khách im lặng hoặc bấm Zalo không chứng minh tư vấn thành công.
- Lỗi và độ trễ theo phiên bản triển khai.

Pilot xác minh khách dùng được và dữ liệu đúng. Kết luận tác động đến doanh thu cần nhóm so sánh phù hợp; không hứa tăng chuyển đổi chỉ từ việc bổ sung chatbot.

<a id="phat-trien-sau-mvp"></a>

## 14. Hướng phát triển sau MVP

**Mốc ra quyết định là báo cáo G5.** Các hạng mục dưới đây nằm ngoài ước lượng 12–18 ngày và tiêu chí hoàn thành MVP. Chủ shop có thể tiếp tục dùng web và Zalo thủ công nếu mô hình này đáp ứng nhu cầu. Mỗi đề xuất cần có vấn đề thực tế, người phụ trách, chi phí dự kiến và tiêu chí kiểm chứng trước khi đưa vào kế hoạch triển khai.

### 14.1. Chăm sóc khách hàng có theo dõi

| Khi nào nên xem xét | Hạng mục phát triển | Điều kiện để đưa vào sử dụng |
|---|---|---|
| Shop thường xuyên bỏ sót việc hoặc khách phải kể lại vấn đề | Lưu phiếu gắn với hội thoại, hàng chờ trên trang quản trị, nhận việc và phân công | Có người trực, nơi nhận, giờ hỗ trợ, quyền truy cập và kênh trả kết quả. Khách xem lại và xác nhận trước khi gửi. Thử gửi trùng, mất kết nối và khôi phục |
| Nhiều yêu cầu phải chờ kho, đơn vị giao hàng hoặc phản hồi của khách | Theo dõi người phụ trách, lịch sử, mốc cập nhật, cảnh báo quá hẹn và mở lại phiếu | Tách ghi chú nội bộ và thông tin khách được xem. Không tự đánh dấu đã giải quyết vì khách im lặng |
| Khách cần người thật tiếp quản trong tab | Nhân viên nhận cuộc trò chuyện trực tiếp, tạm dừng bot với vấn đề đang xử lý | Chỉ báo đã kết nối khi nhân viên nhận. Thử chuyển quyền, mất kết nối, trả quyền cho bot và tình huống ngoài giờ |
| Khách muốn nhận tiến độ sau khi rời web | Cho khách chọn kênh phản hồi hoặc cách tra cứu riêng. Chỉ thêm lịch hẹn gọi lại khi shop có người thực hiện | Cần quyết định thay đổi phạm vi hỗ trợ trong tab. Khách chủ động đồng ý, có thể dừng nhận cập nhật. Xác minh quyền xem và người nhận |
| Nhu cầu trao đổi nhiều kênh đã đủ lớn | Đánh giá tích hợp Zalo API và các kênh khác vào hộp thư chung | Xác minh quyền tích hợp và sự kiện thực sự có trên từng kênh. Chống gửi trùng, ghi lỗi, giữ cách liên hệ thủ công khi tích hợp gặp sự cố |

**Dữ liệu một phiếu trong tương lai** gồm mã phiếu, hội thoại liên quan, nhóm vấn đề, sản phẩm hoặc mã đơn khách chủ động cung cấp, lời khách, căn cứ đã xác minh, việc cần kiểm tra, người phụ trách, trạng thái, kênh phản hồi, mốc cập nhật, nguyên nhân và kết quả. Chỉ lưu các trường cần thiết, có quy tắc phân quyền và xóa dữ liệu. Dùng chung FastAPI và PostgreSQL nếu đáp ứng tải. Không chuyển bảng knowledge_gaps_daily thành danh sách khách cần liên hệ.

| Mốc | Bằng chứng trước khi thông báo cho khách |
|---|---|
| Đã gửi yêu cầu, đang chờ shop nhận | Hệ thống lưu thành công, cấp mã và phiếu xuất hiện ở đúng hàng chờ |
| Shop đang kiểm tra | Nhân viên nhận việc, có người phụ trách và thời điểm nhận |
| Đang chờ thông tin | Ghi rõ đang chờ ai, cần gì và thời điểm cập nhật nếu có |
| Đã đề xuất phương án | Có phương án được người phụ trách duyệt và đã thông báo qua kênh đã chọn |
| Đã giải quyết | Có căn cứ phương án đã thực hiện, đã cập nhật cho khách và khách có thể phản hồi thêm |

Ví dụ báo thiếu remote ở §3.4 chỉ dẫn tới thẻ Zalo trong MVP. Nếu sau này có phiếu, nhân viên sẽ đối chiếu phiên bản đã mua và dữ liệu đóng gói. Khi mục tiêu là giao đủ phụ kiện, tạo vận đơn mới chỉ xác nhận bước gửi hàng. Đo riêng tỷ lệ lưu phiếu, nhận việc, cập nhật đúng hẹn, giải quyết có căn cứ và liên hệ lại cùng vấn đề.

### 14.2. Nghiệp vụ bán hàng và hậu mãi

| Nhu cầu | Hướng phát triển | Điều kiện nghiệm thu |
|---|---|---|
| Tra cứu đơn hàng và vận chuyển | Tích hợp chỉ đọc trước, gồm trạng thái đơn, hành trình giao, phí và thời gian dự kiến nếu có nguồn | Xác thực người mua, kiểm quyền từng đơn, kiểm tra độ mới. Không coi thời gian dự kiến là cam kết |
| Thêm sản phẩm vào giỏ | Gọi API giỏ hàng sau khi khách xác nhận mẫu, biến thể và số lượng | Kiểm tra lại giá và tồn kho. Gửi lại cùng yêu cầu không tăng số lượng hai lần |
| Sửa hoặc hủy đơn | Đối chiếu trạng thái cho phép, hiển thị nội dung thay đổi để khách xác nhận | Kiểm quyền, xử lý xung đột và lưu kết quả từ hệ thống bán hàng |
| Thanh toán, đổi trả và hoàn tiền | Kết nối quy trình giao dịch đã được shop phê duyệt. Việc duyệt ngoại lệ thuộc người có thẩm quyền | Thử thành công, thất bại, mất phản hồi và đối soát. Chỉ xác nhận hoàn tất theo kết quả từ hệ thống nghiệp vụ |
| Tư vấn từ ảnh hoặc tiếp nhận ảnh sản phẩm lỗi | Cho khách chủ động tải ảnh, tìm ứng viên và yêu cầu xác nhận đúng phiên bản | Quy định xử lý và thời hạn lưu ảnh trước khi thử. Không kết luận giao thiếu, lỗi hoặc đủ điều kiện đổi trả chỉ từ ảnh |

### 14.3. Chất lượng AI, truy xuất và hạ tầng

| Dấu hiệu từ số liệu | Hướng thử nghiệm | Tiêu chí giữ lại |
|---|---|---|
| Tư vấn phức tạp còn sai dù đã có đủ dữ liệu | Thử riêng lần gọi DeepSeek thứ ba khi có thêm căn cứ. Thử bật thinking ở một phép đo khác trên staging | So với B ở §11.4 trên cùng tập kín, tải, deadline và quota. Chỉ áp dụng cho nhóm cải thiện lặp lại, không phát sinh lỗi nghiêm trọng và vẫn đạt ngân sách, p95 |
| Tìm trượt tài liệu đã có dù đã sửa bí danh và bộ lọc | Thử [tìm kiếm kết hợp](https://supabase.com/docs/guides/ai/hybrid-search) với pgvector trong PostgreSQL | Tăng tỷ lệ có đúng điều khoản trong 5 kết quả đầu và trả lời đúng cuối cùng. Giữ kiểm tra hiệu lực và phạm vi. Giá và tồn kho vẫn đọc từ nguồn chính |
| Nhiều PDF, thay đổi tài liệu thường xuyên | Trích xuất, kiểm duyệt, nhập phiên bản mới, thu hồi bản cũ | Truy ngược được tài liệu và điều khoản, không để tài liệu chưa duyệt lọt vào câu trả lời |
| Tác vụ dài ảnh hưởng thời gian chat | Tách worker chạy nền. Chỉ cân nhắc Airflow khi có nhiều lịch, phụ thuộc và nhu cầu chạy bù | Đo p95 trước và sau, kiểm tra chạy lại không tạo bản ghi trùng |
| Quy trình nhiều bước phải tạm dừng chờ người duyệt | Thử lưu trạng thái và khôi phục quy trình, cân nhắc LangGraph khi cần | Tiếp tục đúng bước sau khởi động lại, không lặp thao tác nghiệp vụ |
| Nhiều instance tranh chấp cache hoặc hạn mức | Thử Redis cho dữ liệu dùng chung khi số liệu chứng minh DB là điểm nghẽn | Đo tải và sai lệch hạn mức, thử mất cache và thay đổi phiên bản nguồn |
| Log hiện tại chưa đủ xác định nguyên nhân chậm | Truy vết theo bước với dữ liệu đã lọc | Xác định được bước gây chậm, không ghi nội dung riêng tư, chi phí theo dõi trong ngân sách |

Nếu dữ liệu chưa tồn tại, ưu tiên shop bổ sung và duyệt theo §8.8. Gọi model nhiều hơn hay đổi công cụ tìm kiếm đều không xác nhận được một thông số chưa có nguồn.

## 15. Rủi ro thực tế và cách xử lý

| Rủi ro | Xử lý trong thiết kế | Mốc chốt |
|---|---|---|
| Giá hiển thị khác giá khi đặt hàng hoặc cache hết hạn | Đối chiếu Code.gs và options, quy định độ mới, ngừng báo giá khi không xác minh được | G0–G1 |
| Biến thể thiếu ID hoặc tính năng mâu thuẫn | Chuẩn hóa và xác minh; unknown cho phần chưa biết | G0–G1 |
| Chính sách từ nhiều kênh bị trộn | sales_channel, phạm vi, version, duyệt trước dùng | G0 |
| Link chỉ mở sản phẩm, chưa chọn được biến thể | Card ghi rõ biến thể; chỉ dùng deep link đã xác minh | G3 |
| Bot diễn đạt sai dù card đúng | Giảm lặp số liệu, đối chiếu nguồn, eval nội dung | G2–G4 |
| Request trùng hoặc state cập nhật ngược | client_message_id, unique constraint, một lượt/phiên | G2 |
| Catalog/model lỗi | Timeout, error code, UI fallback | G2–G3 |
| Chi phí bị dùng vượt mức | Hạn mức server, theo dõi cả request đang chạy | G4 |
| Deploy lỗi hoặc schema không tương thích | Staging, migration kiểm soát, runbook rollback | G4 |

## 16. Điều kiện hoàn thành MVP

### 16.1. Trước khi mở pilot ở G5

- [ ] Có nguồn dữ liệu sản phẩm chính đã xác định.
- [ ] Giá và tính năng gắn đúng biến thể.
- [ ] Tồn kho chưa có nguồn được thể hiện là unknown.
- [ ] Chỉ dùng chính sách web và hướng dẫn an toàn đã được chủ shop duyệt.
- [ ] Khi Zalo tắt, không hiện số mẫu. Trước khi bật, duyệt số và liên kết nếu dùng, thử API chat lỗi, quay lại tab, sao chép thất bại và thu hồi số cũ.
- [ ] Staging xác minh đúng model FPT, JSON Schema, token, timeout, ngân sách và tắt model độc lập.
- [ ] Luồng lọc dữ liệu riêng vượt qua kiểm tra payload, log và hành động sao chép.
- [ ] Ba công cụ tra cứu chạy độc lập với model.
- [ ] Phiên cách ly, hết hạn đúng quy tắc. F5 cùng tab giữ ngữ cảnh, tab độc lập bắt đầu mới. Không tự gửi tin hoặc theo dõi vụ việc sau khi khách rời web.
- [ ] Hội thoại giữ đúng ngân sách và danh sách gợi ý.
- [ ] API trả card/link từ catalog và nguồn chính sách hợp lệ.
- [ ] Gửi trùng/timeout có hành vi rõ.
- [ ] Widget dùng được trên mobile và có thể tắt.
- [ ] Đã chạy kế hoạch 100 ca ở §11.1, lưu kết quả, phiên bản model, prompt và dữ liệu. Không tính số ca mới soạn thành số ca đã đạt.
- [ ] Câu thiếu căn cứ, một phần, mâu thuẫn, sai kênh và lỗi nguồn qua kiểm thử §11.
- [ ] Xác minh bỏ cache hết hạn, xử lý ghi muộn và luồng trực tiếp khi model quá tải.
- [ ] Có người duyệt khoảng trống dữ liệu và quy trình thêm ca hồi quy.
- [ ] Có số liệu độ trễ, lỗi, token, chi phí.
- [ ] Hạn mức và cách cập nhật dữ liệu được kiểm tra.
- [ ] Đã kiểm tra staging và thử quay về bản ổn định.
- [ ] Có hướng dẫn vận hành, gồm cách thay số Zalo, tắt model và sửa nguồn dữ liệu.

### 16.2. Kết thúc pilot

- [ ] Chủ shop xem báo cáo tư vấn, phản hồi, chủ đề còn thiếu, thao tác Zalo và giới hạn của số liệu.
- [ ] Đội phát triển tổng hợp độ trễ, lỗi và chi phí thực tế, ghi riêng phần chưa đủ mẫu.
- [ ] Ghi quyết định tiếp tục, sửa hoặc mở rộng pilot. Chỉ đưa hạng mục §14 vào giai đoạn kế tiếp khi đã chọn thực hiện.

## 17. Việc làm đầu tiên khi bắt đầu code

1. Xác định repository Luna và nguồn catalog hiện có.
2. Lập hợp đồng Product/Variant từ dữ liệu thật.
3. Chốt chính sách web, quota FPT, ngân sách và điều kiện dữ liệu. Zalo bổ sung riêng sau.
4. Tạo fixture có version cho các tình huống quan trọng.
5. Viết search_products/get_product_details/search_knowledge và kiểm thử độc lập.
6. Dùng bộ 24 ca để làm trước luồng tra cứu trực tiếp, đánh giá căn cứ và dựng phản hồi.
7. Nối session và adapter FPT, chạy 16 ca tích hợp, hoàn thiện 60 ca còn lại và đo theo §11.

## 18. Nguồn tham khảo kỹ thuật

Các sơ đồ, phạm vi, mốc bàn giao và chỉ tiêu trong bản kế hoạch là đề xuất thiết kế cho Luna. Nguồn dưới đây được dùng để đối chiếu khả năng nền tảng; chúng không xác nhận rằng kế hoạch đã được triển khai.

- [Website Luna](https://denhocluna.netlify.app/).
- [Trang sản phẩm Luna đã quan sát](https://denhocluna.netlify.app/#sp/43159104220).
- [Repo tham khảo tại commit 424a0eb](https://github.com/jamwithai/production-agentic-rag-course/tree/424a0eb99edf841994f2a9a053912b489d2a94ff).
- [Schema API của repo tham khảo](https://github.com/jamwithai/production-agentic-rag-course/blob/424a0eb99edf841994f2a9a053912b489d2a94ff/src/schemas/api/ask.py).
- [FPT Token Factory · DeepSeek-V4.1-Flash-1214](https://factory.fpt.ai/models/deepseek-v4.1-flash-1214).
- [FPT AI Factory Console](https://neo.fpt.ai/).
- [FastAPI CORS](https://fastapi.tiangolo.com/tutorial/cors/).
- [Render deploy FastAPI](https://render.com/docs/deploy-fastapi).
- [Render uv version](https://render.com/docs/uv-version).
- [Render free instances](https://render.com/docs/free).
- [uv locking and syncing](https://docs.astral.sh/uv/concepts/projects/sync/).
- [Supabase hybrid search](https://supabase.com/docs/guides/ai/hybrid-search).

*Kết thúc bản kế hoạch v3.0.*
