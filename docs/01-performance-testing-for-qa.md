# 01 — Performance Testing Foundations for QA Engineers

![Bản đồ 5 Hình dạng Tải và Lộ trình Performance Testing k6](../assets/map-01-five-load-profiles-and-roadmap.svg)

> **Mục tiêu chương này:** Xây dựng tư duy kỹ thuật vững chắc cho QA Engineer khi bước vào Performance Engineering — phân biệt chính xác 5 loại kiểm thử hiệu năng, hiểu lý do **Average Latency đánh lừa người đọc**, nắm vững **Little's Law** cùng vai trò của **Think Time (`sleep()`)**, và chuẩn bị sẵn các câu trả lời sắc bén cho vòng phỏng vấn Senior/Staff QA.

---

## 1. Năm loại Performance Test cốt lõi

Nhiều đội ngũ chỉ nói chung chung *"chạy load test đi"* mà không xác định rõ câu hỏi kỹ thuật cần trả lời. Trong thực hành chuyên nghiệp (chuẩn ISTQB Performance Testing & SRE), mỗi loại kiểm thử phục vụ một mục tiêu hoàn toàn khác nhau:

| Loại Test | Câu hỏi cần trả lời | Hình dạng tải (Traffic Profile) | Thời lượng điển hình | Lỗi đặc trưng phát hiện được | Kịch bản trong Repo |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Smoke Test** | Kịch bản test có lỗi cú pháp/auth không? Hệ thống có chạy ổn ở tải tối thiểu không? | Tải rất thấp, phẳng (1–5 VUs) | 30 giây – 2 phút | Broken endpoints, sai payload, lỗi cấu hình môi trường, regression nghiêm trọng | [`k6/smoke.js`](../k6/smoke.js) |
| **Load Test** | Hệ thống có đạt toàn bộ **SLO** ở mức tải ngày thường và giờ cao điểm dự kiến không? | Ramp-up → Steady State (1x Peak) → Ramp-down | 10 – 30 phút | Truy vấn DB chậm (`slow_db`), thiếu cache, serialization overhead, cấu hình thread/pool dưới chuẩn | [`k6/load.js`](../k6/load.js) |
| **Stress Test** | Hệ thống gãy ở đâu (**Breaking Point**)? Khi quá tải, nó suy thoái êm ái (graceful degradation) hay sập dây chuyền? | Tăng bậc thang vượt ngưỡng (1.5x → 2x → 3x+ Peak) | 15 – 45 phút | Cạn kiệt Connection Pool (`pool_exhaust` → `503`), lock contention, cascading timeouts, autoscaling quá chậm | [`k6/stress.js`](../k6/stress.js) |
| **Spike Test** | Khi lưu lượng **Flash Sale** vọt lên 5x–10x trong vài giây rồi rút xuống, hệ thống có sống sót và tự hồi phục không? | Baseline thấp → Nhảy dựng đột ngột → Trở về Baseline | 5 – 15 phút | Cold-start lag, thundering herd vào DB/cache, queue tràn không tự xả sau khi tải rút | [`k6/spike.js`](../k6/spike.js) |
| **Soak (Endurance) Test** | Hệ thống có giữ được hiệu năng ổn định sau nhiều giờ chạy liên tục ở tải trung bình-cao không? | Tải ổn định ~70%–80% Peak kéo dài | 2 – 24 giờ (mô phỏng rút gọn trong lab) | **Memory Leak** (`memory_leak`), rò rỉ DB connection/file descriptor, ổ đĩa đầy log, suy giảm hiệu năng GC | [`k6/soak.js`](../k6/soak.js) |

```mermaid
flowchart TD
    A["1. Smoke Test (Sanity & CI Gate)"] --> B["2. Load Test (Validate Normal & Peak SLO)"]
    B --> C["3. Stress Test (Find Breaking Point)"]
    B --> D["4. Spike Test (Flash Sale Surge & Recovery)"]
    B --> E["5. Soak Test (Detect Memory & Resource Leaks)"]
    C --> F["Capacity Plan & Scaling Thresholds"]
    D --> F
    E --> F
```

> [!TIP]
> **Quy tắc vàng trước khi chạy bất kỳ Stress/Spike/Soak Test nào:** Luôn chạy **Smoke Test** trước tiên. Không có gì lãng phí thời gian bằng việc chuẩn bị một phiên Soak Test kéo dài 4 tiếng rồi phát hiện ra 100% request trả về `401 Unauthorized` chỉ vì token hết hạn từ phút đầu tiên.

---

## 2. Tại sao Average Latency nói dối — còn `p50 / p95 / p99` nói lên sự thật?

Một trong những sai lầm kinh điển nhất của báo cáo hiệu năng là chỉ ghi: *"Thời gian phản hồi trung bình (Average Response Time) là 112 ms — ĐẠT!"*.

Phân phối độ trễ (latency distribution) của các hệ thống web **không bao giờ tuân theo phân phối chuẩn (Normal Distribution / Bell Curve)**; nó luôn **lệch phải nặng (Right-Skewed / Long-Tail Distribution)** do Garbage Collection pauses, DB row locks, cache misses, và TCP retransmissions.

### Ví dụ số học cụ thể trên `MiniShop`

Giả sử chúng ta đo **20 requests** tới endpoint `POST /api/checkout` của `MiniShop` (đơn vị: milliseconds):

| Nhóm Request | Số lượng | Độ trễ từng request (ms) | Tổng thời gian nhóm (ms) |
| :--- | :---: | :--- | :---: |
| Fast path (Cache hit / DB rảnh) | 15 | `40, 42, 44, 45, 46, 48, 49, 50, 50, 52, 53, 54, 55, 56, 58` | 742 ms |
| Medium path (Kiểm tra tồn kho nhẹ) | 3 | `85, 95, 110` | 290 ms |
| Slow path (Chờ DB lock ngắn) | 1 | `180` | 180 ms |
| **Outlier (Full table scan / Lock contention)** | **1** | **`2,400`** | **2,400 ms** |

Bây giờ hãy tính các chỉ số thống kê từ 20 số liệu đã sắp xếp tăng dần ở trên:

- **Average (Mean):** $(742 + 290 + 180 + 2400) / 20 = 3612 / 20 =$ **`180.6 ms`**
- **`p50` (Median — phân vị thứ 50):** ~**`52 ms`** (50% người dùng trải nghiệm nhanh hơn 52 ms)
- **`p90` (phân vị thứ 90):** ~**`110 ms`** (90% người dùng trải nghiệm ≤ 110 ms)
- **`p95` (phân vị thứ 95):** **`180 ms`** (95% requests ≤ 180 ms, vẫn còn 5% chậm hơn)
- **`p99` / Max (Tail Latency):** **`2,400 ms`** (nhóm người dùng kém may mắn nhất phải chờ 2.4 giây!)

Hãy thử một kịch bản thực tế hơn với **100 requests**: 95 requests mất `50 ms`, 4 requests mất `150 ms`, và 1 request bị nghẽn mất `4,000 ms`:

- **Average:** $(95 \times 50 + 4 \times 150 + 1 \times 4000) / 100 =$ **`93.5 ms`** → Nếu nhìn Average, báo cáo trông *cực kỳ đẹp* dưới ngưỡng 200 ms!
- **`p50`:** **`50 ms`**
- **`p95`:** **`50 ms`** (nhưng ngay phía trên nó bắt đầu tăng mạnh)
- **`p99`:** **`150 ms` – `4,000 ms`** (tùy công thức nội suy phân vị; cứ 100 giao dịch thanh toán lại có 1 khách hàng bị treo 4 giây!).

> [!WARNING]
> **Hiệu ứng Khuếch đại Đuôi trễ (Tail Latency Amplification):**
> Trong kiến trúc hiện đại, một trang chi tiết sản phẩm của `MiniShop` thường gọi song song hoặc tuần tự **10 API backend** (Catalog, Pricing, Inventory, Promo, Reviews, Recommendations...). Nếu mỗi API có xác suất 1% bị chậm (tức `p99` xấu), thì xác suất để **ít nhất 1 trong 10 API bị chậm** trên màn hình người dùng là:
> $$1 - (0.99)^{10} \approx 9.56\%$$
> Nói cách khác, lỗi ở `p99` của từng dịch vụ nhỏ sẽ biến thành trải nghiệm chậm cho gần **10% tổng số người dùng**!

### Cách đọc đúng bộ 3 phân vị trong báo cáo QA

- **`p50` (Median):** Phản ánh trải nghiệm phổ biến nhất ("trường hợp thông thường"). Nếu `p50` tăng, toàn bộ hệ thống đang bị chậm nền (ví dụ: CPU bão hòa hoặc thiếu index ở truy vấn phổ biến).
- **`p95`:** Chỉ số tiêu chuẩn cho **SLO cốt lõi** — đảm bảo 19 trên 20 lượt gọi có trải nghiệm mượt mà.
- **`p99`:** "Nhiệt kế" phát hiện các điểm nghẽn ẩn giấu (DB lock, GC pause, cold cache, connection pool contention). Khi khoảng cách giữa `p99` và `p50` phình to (ví dụ `p99 / p50 > 10x`), hệ thống đang có độ bất ổn định rất cao.

---

## 3. Little's Law & Vai trò sống còn của Think Time (`sleep()`)

### 3.1. Little's Law — Định luật cơ bản nhất của Performance Engineering

Trong lý thuyết hàng đợi (Queueing Theory), **Little's Law** liên kết 3 đại lượng cốt lõi của bất kỳ hệ thống ổn định nào:

$$\text{Concurrency } (L) = \text{Throughput } (\lambda) \times \text{Response Time } (W)$$

Trong ngữ cảnh kiểm thử tải với k6, nếu mỗi Virtual User (VU) thực hiện một vòng lặp gồm thời gian hệ thống xử lý ($R$) và thời gian người dùng dừng đọc/suy nghĩ (**Think Time**, $Z$), công thức trở thành:

$$\text{VUs} = \text{RPS} \times (R + Z)$$

Trong đó:
- **VUs (Virtual Users):** Số người dùng ảo chạy đồng thời.
- **RPS (Requests Per Second):** Lưu lượng đầu ra (Throughput).
- **$R$ (Response Time):** Thời gian phản hồi trung bình của server (tính bằng giây).
- **$Z$ (Think Time):** Thời gian nghỉ giữa các hành động của người dùng (`sleep()` trong k6, tính bằng giây).

### 3.2. Bài toán tính toán thực tế trên `MiniShop`

Giả sử Product Owner yêu cầu `MiniShop` chịu được **100 RPS** ở giờ cao điểm.
- Thời gian phản hồi trung bình của server: $R = 0.2\text{ giây}$ (`200 ms`).
- Thời gian Think Time trung bình giữa hai thao tác của khách hàng: $Z = 1.8\text{ giây}$.

Áp dụng Little's Law:

$$\text{VUs cần thiết} = 100 \times (0.2 + 1.8) = 200 \text{ VUs}$$

### 3.3. Chuyện gì xảy ra nếu QA quên viết `sleep()` (Think Time = 0)?

Nếu QA giữ nguyên `200 VUs` nhưng **xóa `sleep()`** ($Z = 0$), mỗi VU vừa nhận xong response lập tức bắn tiếp request mới trong vòng lặp vô hạn:

$$\text{RPS thực tế bị đẩy lên} = \frac{200}{0.2 + 0} = 1,000 \text{ RPS} \quad (\text{gấp 10 lần mục tiêu!})$$

| Yếu tố | Kịch bản CÓ Think Time (`sleep(1.8)`) | Kịch bản KHÔNG có Think Time (`sleep = 0`) |
| :--- | :--- | :--- |
| Hành vi người dùng | Thực tế: khách mở trang → đọc 2s → bấm tìm kiếm → thêm giỏ hàng | Phi thực tế: robot spam liên tục như tấn công DoS |
| Số VUs để đạt 100 RPS | 200 VUs (giữ đúng số session/connection mở đồng thời như Production) | Chỉ cần ~20 VUs (đánh giá sai hoàn toàn mức tiêu thụ Session/RAM/Connection Pool!) |
| Rủi ro đo lường | Thấp — phản ánh sát thực tế Production | Rất cao — có thể làm nghẽn Load Generator hoặc gây quá tải giả tạo |

> [!IMPORTANT]
> **Ghi nhớ về Concurrency vs Throughput:**
> Đừng bao giờ chỉ dùng 10 VUs không có `sleep()` để giả lập 100 RPS rồi kết luận *"server chịu được 100 RPS nên yên tâm"*. Trên Production, 100 RPS đến từ hàng trăm người dùng đồng thời giữ kết nối HTTP keep-alive, bộ nhớ session và DB connection khác hẳn với 10 vòng lặp chặt. Hãy luôn dùng Think Time có độ ngẫu nhiên (jitter, ví dụ `sleep(1 + Math.random() * 2)`) để tránh các VU đồng bộ hóa nhịp đập thành sóng nhân tạo.

---

## 4. Summary & Interview Takeaways

### Tóm tắt nhanh
1. Chọn đúng **loại test** theo câu hỏi kinh doanh: *Smoke* để kiểm tra tính đúng đắn, *Load* để chứng nhận SLO, *Stress* để tìm điểm gãy, *Spike* cho Flash Sale, *Soak* để bắt Memory Leak.
2. **Không bao giờ** ký duyệt hiệu năng dựa trên **Average Latency**; luôn đánh giá bộ ba `p50 / p95 / p99` cùng Error Rate và Throughput.
3. Dùng **Little's Law** ($\text{VUs} = \text{RPS} \times (R + Z)$) để tính toán tải có cơ sở toán học, và luôn mô phỏng **Think Time** thực tế (trừ khi bạn chủ đích dùng Open Workload Arrival Rate — sẽ học ở [Chương 03](./03-k6-architecture-and-thresholds.md)).

### Câu hỏi phỏng vấn Senior/Staff QA thường gặp

- **Q1: "Hệ thống có average response time 80 ms, vậy đã đủ điều kiện lên Production chưa?"**
  - *Cách trả lời ghi điểm:* Chưa đủ. Average bị kéo thấp bởi đa số request nhanh và che giấu **tail latency**. Cần kiểm tra `p95`, `p99`, tỉ lệ lỗi (`http_req_failed`), throughput tại mức tải mục tiêu, và phân tích **Tail Latency Amplification** nếu trang giao diện gọi nhiều API phụ thuộc.
- **Q2: "Sự khác biệt thực tế giữa Stress Test và Spike Test là gì?"**
  - *Cách trả lời ghi điểm:* **Stress Test** tăng tải *từ từ theo bậc* vượt quá công suất thiết kế để xác định chính xác ngưỡng gãy (breaking point) và năng lực chịu tải cực đại. **Spike Test** tăng tải *đột ngột trong thời gian cực ngắn* (như mở bán Flash Sale lúc 00:00) để kiểm tra khả năng hấp thụ xung kích (autoscaling cold-start, queue, cache stampede) và quan trọng nhất là **khả năng tự hồi phục (recovery)** khi tải trở về bình thường.
- **Q3: "Nếu chạy Load Test 15 phút đều xanh, tại sao Production vẫn crash sau 6 tiếng?"**
  - *Cách trả lời ghi điểm:* Load Test ngắn hạn không đủ thời gian để các lỗi tích lũy chậm bộc lộ (Memory Leak, connection leak, tăng kích thước bảng tạm/log). Đó là lý do cần **Soak Test** kết hợp theo dõi biểu đồ `heapUsedMB` / `rssMB` và số connection mở theo thời gian.

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| — | [README](../README.md) | [02 — Workload Modeling & SLO](./02-workload-modeling-and-slo.md) |
