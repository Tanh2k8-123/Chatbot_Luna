# Luna | Tư vấn trên website và liên hệ shop qua Zalo

**Bản làm rõ nghiệp vụ trước v3 · 22/12/2026 · Chờ chốt phương án**

Khách nhận tư vấn ngay trong tab đang mở. Khi cần người thật, khách chủ động nhắn đến số Zalo của shop. Chủ shop đọc và trả lời trong Zalo. Sau khi đóng tab, Luna không chủ động liên hệ, gửi thông báo hay hứa khôi phục cuộc trò chuyện. Nếu khách đã nhắn trên Zalo, cuộc trao đổi đó có thể tiếp tục độc lập.

**Giả định để duyệt** — Pilot dùng số Zalo công khai đã được shop xác nhận. Không tích hợp API Zalo, không tạo phiếu, chưa có màn hình để nhân viên trả lời trực tiếp trong widget. Số thật, liên kết và giờ trực chưa được cung cấp. Tài liệu này không thay thế [kế hoạch v2](Luna_Chatbot_Plan_Architecture_Technical_v2.md).

## Luồng khách nhìn thấy

```mermaid
flowchart TD
    A["Khách nhắn trên website"] --> B{"Cần người xử lý ngay?"}
    B -->|Có| F["Hiện liên hệ Zalo của shop"]
    B -->|Không| C["Tra cứu và trả lời phần đã xác minh"]
    C --> D{"Còn vướng mắc?"}
    D -->|Không| E["Tiếp tục tư vấn hoặc nhận đánh giá"]
    D -->|Khách có thể làm rõ| G["Hỏi một lần"]
    G --> H{"Đã có đủ thông tin?"}
    H -->|Có| R["Trả lời sau khi kiểm tra đủ căn cứ"]
    R --> E
    H -->|Chưa| F
    D -->|Cần shop xác minh| F
    F --> I["Khách xem, sửa và sao chép tóm tắt"]
    F --> J["Khách mở Zalo hoặc dùng số hiển thị"]
    I --> J
    J --> K["Khách tự gửi tin trong Zalo"]
    K --> L["Shop đọc, kiểm tra và trả lời trên Zalo"]
```

Khách có thể bỏ qua phần tóm tắt. Website chỉ quan sát được các thao tác trong widget đến lúc khách bấm nút. Việc gửi trong Zalo và phản hồi của shop nằm ngoài tầm quan sát của Luna.

## 1. Một tình huống, ba việc khác nhau

Khách nhắn “Bản đèn mình mua có kèm remote không? Mở hộp không thấy. Shop gửi bù giúp mình nhé.”

| Việc cần làm | Ai chịu trách nhiệm | Khi nào coi là xong |
|---|---|---|
| Xác định bộ sản phẩm theo mô tả | Bot tra đúng biến thể và nguồn phù hợp. Nếu thiếu thông tin thì hỏi một lần | Khách biết bộ nào có remote và điều gì còn phải kiểm tra |
| Kiểm tra đơn cụ thể | Nhân viên đối chiếu đơn, kênh bán, nội dung áp dụng lúc mua và dữ liệu đóng gói | Đã ghi nhận kết quả kiểm tra cùng căn cứ |
| Quyết định và thực hiện phương án | Người được shop phân quyền | Đã thực hiện phương án, có bằng chứng phù hợp và cập nhật cho khách |

**Câu trả lời khi chưa rõ phiên bản**

> Mình hiểu là bạn mở hộp nhưng chưa thấy remote. Bạn có thể xem giúp mình tên phiên bản trên đơn không? Nếu chưa tìm được, bạn có thể nhắn Zalo cho shop để nhờ kiểm tra.


**Câu trả lời khi đã biết tên bản nhưng chưa đối chiếu đơn**

> Danh sách phụ kiện hiện tại của bản bạn nêu có remote. Shop cần kiểm tra phiên bản trên đơn và thông tin đóng gói trước khi xác nhận có gửi thiếu hay không.

Nếu khách không biết phiên bản, vẫn cho mở Zalo. Đừng ép khách tự xác minh thông tin chỉ shop tra được. Tên bản do khách nhập, trang đang mở và danh sách phụ kiện hôm nay đều chưa chứng minh nội dung đơn đã mua.


**Nội dung có thể sao chép sang Zalo**

> Chào shop, mình mua đèn [tên mẫu nếu đã biết]. Khi mở hộp mình chưa thấy remote. Nhờ shop kiểm tra giúp phiên bản mình mua có kèm remote không và hướng xử lý tiếp theo.

Bỏ phần trong ngoặc nếu chưa có tên mẫu. Không tự chèn số điện thoại, địa chỉ, mã đơn, ảnh hoặc toàn bộ lịch sử. Khách tự bổ sung thông tin cần thiết trực tiếp với shop. Nếu nhắn từ Zalo, shop cần đối chiếu đơn theo quy trình của mình trước khi cung cấp thông tin đơn.

## 2. Ai phụ trách từng tình huống?

| Tình huống | Luna trong widget | Người phụ trách trên Zalo |
|---|---|---|
| Chọn đèn, so sánh, giá, phụ kiện | Tra đúng phiên bản, gợi ý theo điều kiện đã xác minh | Xác minh dữ liệu thiếu, báo giá riêng hoặc yêu cầu đặc biệt |
| Thiếu thông số, nguồn mâu thuẫn | Trả phần biết, nêu phần chưa rõ, mời nhắn shop nếu cần | Kiểm tra nguồn, trả lời khách và sửa dữ liệu nếu cần |
| “Đổi hàng trong mấy ngày?” | Giải thích chính sách đúng kênh, thời điểm và điều kiện | Xử lý ngoại lệ hoặc xác định đơn cụ thể có đủ điều kiện không |
| “Đổi giúp mình đơn vừa mua” | Hiện Zalo ngay, có thể kèm quy trình đã duyệt | Xác minh đơn, quyết định và thực hiện đổi, hoàn nếu được phép |
| Sử dụng hoặc lỗi kỹ thuật | Dẫn đúng hướng dẫn đã duyệt. Dừng nếu có dấu hiệu rủi ro | Kiểm tra tình trạng thực tế, xử lý bảo hành và sự cố |
| Phản ánh nguy cơ an toàn | Ưu tiên thông báo an toàn đã duyệt và kênh hỗ trợ, dừng bán thêm. Không yêu cầu khách chờ Zalo để xử lý nguy cơ cấp bách | Áp dụng quy trình sự cố riêng của shop |
| Muốn gặp người, khiếu nại | Hiện thẳng thông tin Zalo, không bắt khách trả lời bảng câu hỏi | Đọc tin khách thực sự gửi, làm rõ và cập nhật kết quả trong Zalo |
| Khách hỏi “Shop đã nhận tin chưa?” | “Mình chưa xem được tin nhắn Zalo. Bạn kiểm tra giúp mình trong cuộc trò chuyện với shop nhé.” | Xác nhận trực tiếp khi nhận được tin |

**Không chuyển mọi câu hỏi lạ sang Zalo.** Nếu khách chỉ dùng từ khác, Luna thử bí danh và nguồn liên quan. Nếu thiếu dữ kiện do khách quyết định, hỏi một câu. Nếu thiếu dữ liệu của shop, nêu đúng phần chưa rõ và đưa lựa chọn liên hệ. Kiến thức chung có thể dùng cho gợi ý thẩm mỹ nếu shop cho phép. Mọi cam kết về sản phẩm và đơn hàng phải có nguồn.

## 3. Thiết kế thẻ liên hệ

> **Trao đổi với shop qua Zalo**  
> Zalo của shop · [số đã xác minh]  
> Bạn có thể sao chép câu hỏi rồi mở Zalo, dán và bấm Gửi để shop nhận được tin.  
> **Mở Zalo** · **Sao chép câu hỏi** · **Sao chép số**  
> Tiếp tục hỏi Luna

- Hiện số ở dạng văn bản để khách dùng máy tính có thể nhập trên điện thoại. Nếu không mở được liên kết, vẫn xem và sao chép được số. Nếu chỉ có số đã xác minh, ẩn nút mở liên kết. Nếu chưa có cả hai, chỉ cho sao chép câu hỏi và báo chưa có liên hệ được xác nhận.
- Mở liên kết bằng thao tác của khách, giữ tab chat nếu thiết bị cho phép. Không gắn nội dung hội thoại hoặc thông tin riêng vào URL. Nút sao chép chỉ báo thành công sau khi thiết bị xác nhận, nếu lỗi cho chọn văn bản thủ công.
- Sau thao tác, nhắc “Bạn nhớ bấm Gửi trong Zalo để shop nhận được tin nhé.” Không hiển thị “Đã bàn giao”, “Đang chờ nhân viên” hay “Shop sẽ phản hồi trong 5 phút”.
- Nếu khách quay lại tab và nói đã có người phụ trách, bot có thể tiếp tục tư vấn chủ đề khác. Với cùng sự việc, nhắc khách theo dõi ở Zalo, tránh tự hứa phương án khác. Bấm liên kết chưa chứng minh đã có người nhận.
- Thu gọn rồi mở widget trong cùng tab vẫn giữ ngữ cảnh. Đề xuất cho phép tải lại cùng tab nếu phiên còn hiệu lực. Đóng tab kết thúc hỗ trợ trên web. Giữ dữ liệu nội bộ bao lâu là quyết định riêng, cần quy định tại G0. Không đồng nhất hết phiên với xóa ngay bản ghi trên máy chủ.
- Khi hết giờ làm việc, chỉ hiển thị lịch đã duyệt nếu có. Khách tự chọn gửi tin Zalo. Không bắt buộc cung cấp số cá nhân cho widget để tiếp tục.

## 4. Thay đổi dự kiến so với v2

| Nội dung | Đề xuất để duyệt trước khi viết v3 |
|---|---|
| Kết quả trả lời | Giữ answered, partial, unknown và các trạng thái phù hợp. Với yêu cầu gặp người, dùng contact_offered để thể hiện đã đưa cách liên hệ. Thay cách dùng handoff dễ gây hiểu nhầm trong §7.4 và §8.6 |
| Thao tác giao diện | Tách hành động mở Zalo, sao chép số và sao chép câu hỏi khỏi kết quả tư vấn. Ví dụ giá đã biết, phụ kiện chưa rõ vẫn là partial dù có nút Zalo |
| Khi dịch vụ chat lỗi | Cho widget hiển thị thông tin liên hệ công khai từ cấu hình website đã duyệt, độc lập với model. Không chỉ dựa vào phản hồi của API chat |
| Phần việc nội bộ | Ghi nhận chủ đề thiếu, mẫu đèn và trường cần xác minh để shop bổ sung. Không tạo yêu cầu liên hệ lại hay thu thông tin liên hệ cá nhân |
| Sau pilot | Chỉ thêm hàng chờ, nhận việc, lưu bằng chứng và hẹn cập nhật nếu shop muốn quản lý xử lý ngay trong Luna. Cần chốt kênh trả kết quả sau khi khách rời web trước khi triển khai |

Một người có thể vận hành pilot bằng cách kiểm tra Zalo theo lịch tự đặt và định kỳ xem nhóm câu hỏi thiếu dữ liệu. Khi phát hiện mô tả dễ hiểu nhầm, shop sửa ở nguồn chính, duyệt lại và thêm câu hỏi tương ứng vào bộ kiểm thử. Tránh tự động nhập tin nhắn Zalo vào kho kiến thức.

## 5. Dùng DeepSeek ở bước nào?

[Trang model DeepSeek-V4.1-Flash-1214 của FPT](https://factory.fpt.ai/models/deepseek-v4.1-flash-1214) mô tả API Chat Completions, kết quả có cấu trúc theo JSON Schema, khả năng đề nghị nhiều công cụ song song và chế độ thinking tùy chọn. FPT nêu bản này được xử lý và lưu trữ tại Nhật Bản. Vì vậy nên lọc thông tin nhận dạng trước khi gửi đến model và chỉ chuyển phần ngữ cảnh cần thiết. Không cần gửi dữ liệu Zalo của khách sang model.

| Loại lượt | Số lần gọi AI dự kiến | Cách làm |
|---|---:|---|
| Bấm liên hệ, xem số, sao chép, hỏi gặp người rõ ràng | 0 | Dùng cấu hình đã duyệt và mẫu có sẵn. Kênh này hoạt động cả khi model hết hạn mức |
| Giá khi đã rõ phiên bản | 0 | Backend đọc nguồn và dựng câu |
| Tin nhắn tự do hoặc nhiều ý | 1 | Dùng chế độ trực tiếp, lấy ý định, điều kiện, thuộc tính cần tra và lý do liên hệ dạng JSON. Backend kiểm tra rồi thực thi truy vấn |
| So sánh cần giải thích sau tra cứu | 1–2 | Tra song song các nguồn độc lập. Chỉ gọi thêm nếu cần tổng hợp căn cứ mới, kiểm tra kết quả trước khi hiện |
| Tóm tắt để khách nhắn Zalo | 0 lần bổ sung theo mặc định | Ghép mẫu từ tên sản phẩm và vấn đề đã nhận diện. Khách sửa được, bỏ trống điều chưa biết |

Đề xuất lấy giới hạn 2 lần mỗi tin nhắn kể cả retry của v2 làm mốc thử nghiệm. So sánh với cấu hình cho phép lần thứ ba ở nhóm phức tạp nếu có dữ kiện mới, còn đủ thời gian và hạn mức. Chưa có cơ sở để tăng mặc định lên 6 lần hoặc chờ 25 giây. Không hỏi lại model để đoán dữ liệu chưa có. Một lần gọi model có thể đề xuất nhiều tra cứu, mỗi tra cứu backend không mặc nhiên là một lần gọi AI.

FPT công bố mốc tối thiểu 50 yêu cầu/phút và 1.500.000 token/phút cho model này, hạn mức áp dụng theo thỏa thuận tài khoản. Ví dụ giả lập 30 tin/phút gồm 10 tin trực tiếp, 15 tin gọi một lần và 5 tin gọi hai lần sẽ dùng 25 yêu cầu/phút trước retry. Nếu cả 30 tin đều gọi hai lần thì cần 60 yêu cầu/phút. Cần đối chiếu cả số token, lưu lượng các ứng dụng dùng chung khóa và số lần thử lại. Chưa đo trên tài khoản của shop.

## 6. Nghiệm thu pilot

| Ca thử | Kết quả bắt buộc |
|---|---|
| “Cho gặp người thật” khi DeepSeek bị giới hạn | Vẫn thấy số đã duyệt, không cần gọi model |
| Giá đã biết, chưa rõ củ sạc | Trả đúng giá và nêu riêng phần chưa biết. Có thể sao chép câu hỏi về củ sạc |
| Khách báo thiếu remote | Phân biệt lời khách với xác nhận của shop, không hứa gửi bù |
| Khách đóng tab khi chưa gửi qua Zalo | Không tạo phiếu, không tự nhắn lại |
| Bấm mở Zalo rồi quay về web | Chưa đánh dấu đã gửi hoặc đã tiếp nhận. Vẫn có thể hỏi sản phẩm khác |
| Chưa có liên kết hoặc thiết bị không mở được | Có số đã duyệt để nhập tay. Nếu số cũng chưa duyệt, không đưa số mẫu |
| Khách dán số điện thoại và mã đơn | Kiểm tra dữ liệu gửi model, nội dung sao chép mặc định, URL và sự kiện đo lường không chứa các trường này |
| Khách nói shop đang xử lý | Không can thiệp vào phương án đã trao đổi trên Zalo |

Đo riêng chất lượng câu trả lời, số phiên nhấp mở Zalo trên số phiên đã thấy nút, lượt sao chép, phản hồi hữu ích, lý do thiếu dữ liệu, p95 và chi phí theo nhóm. Nếu shop muốn biết kết quả thực tế, có thể tổng hợp thủ công trên Zalo theo kỳ. Không lấy số lần bấm nút làm số tin đã gửi hay số vụ đã giải quyết.

**Cần chốt trước khi công khai** — Số Zalo cho phép hiển thị, liên kết đã thử trên điện thoại và máy tính nếu muốn có nút mở, người kiểm tra tin nhắn, lịch hỗ trợ nếu muốn công bố. Không cần khóa API để duyệt phương án này.
