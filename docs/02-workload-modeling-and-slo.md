# 02 — Workload Modeling & Defining SLI / SLO / SLA

![Bản đồ Lời nói dối của Average Latency, Little's Law và SLI/SLO/SLA](../assets/map-02-average-lie-percentiles-and-littles-law.svg)

> **Mục tiêu chương này:** Biến những con số kinh doanh mơ hồ (*"hôm Flash Sale chắc đông gấp mấy lần bình thường"*) thành **Workload Model** có cơ sở toán học rõ ràng cho `MiniShop`, phân biệt rạch ròi **SLI vs SLO vs SLA**, thiết lập bảng SLO định lượng và nhận diện các Anti-Patterns phổ biến nhất khi thiết kế tải.

---

## 1. Quy đổi Lưu lượng Kinh doanh thành VUs & RPS

Một Workload Model chuẩn không bao giờ bắt đầu từ việc mở file k6 và gõ bừa `vus: 100`. Nó luôn bắt đầu từ **dữ liệu kinh doanh (Business Analytics / Access Logs)** hoặc **dự báo tăng trưởng (Capacity Forecast)**.

```mermaid
flowchart LR
    BIZ["Business Forecast (Daily Orders & Conversion Rate)"] --> PEAK["Peak Hour Factor & Flash Sale Multiplier (5x-10x)"]
    PEAK --> RPS["Target Peak RPS"]
    RPS --> MIX["Traffic Mix (70% Browse / 20% Search / 10% Checkout)"]
    MIX --> K6CFG["k6 Scenarios & Thresholds (k6/load.js & k6/spike.js)"]
```

### Ví dụ quy đổi thực tế cho `MiniShop`

Giả sử bộ phận Kinh doanh & Product cung cấp dự báo cho `MiniShop` như sau:

1. **Lưu lượng ngày thường:** `20,000` đơn hàng hoàn tất/ngày.
2. **Tỉ lệ chuyển đổi (Conversion Rate):** `5%` phiên truy cập dẫn tới đặt hàng → Tổng số phiên truy cập/ngày = $20,000 / 0.05 = 400,000$ phiên/ngày.
3. **Số API calls trung bình trên mỗi phiên:** Giả sử trung bình mỗi phiên thực hiện `10` API calls (duyệt danh mục, tìm kiếm, xem sản phẩm, và một phần đi đến checkout) → `4,000,000` API calls/ngày.
4. **Hệ số tập trung giờ cao điểm (Peak Hour Concentration):** Trong thương mại điện tử, traffic không trải đều 24 giờ! Thường **15%–20%** tổng lưu lượng cả ngày tập trung vào **1 giờ cao điểm** (ví dụ 20:00–21:00). Lấy mức 18%:
   - Số API calls trong giờ cao điểm ngày thường = $4,000,000 \times 0.18 = 720,000$ requests/giờ.
   - **Normal Peak RPS:** $720,000 / 3,600 =$ **`200 RPS`**.
5. **Hệ số Flash Sale (Peak Factor 5x–10x):**
   - **Load Test (Cao điểm cuối tuần / Chiến dịch nhẹ — 2x):** `400 RPS`.
   - **Spike Test (Flash Sale mở bán lúc 00:00 — 5x đến 10x):** `1,000 RPS` đến `2,000 RPS` trong giai đoạn xung kích.
6. **Quy đổi sang VUs theo Little's Law** (khi chạy Closed Model với Response Time $R = 0.15\text{ s}$ và Think Time $Z = 1.85\text{ s}$, tức tổng chu kỳ `2.0 s`):
   - Ở Normal Peak `200 RPS`: $\text{VUs} = 200 \times 2.0 = 400 \text{ VUs}$.

> [!NOTE]
> **Quy mô trong Lab `MiniShop` cục bộ:**
> Để bạn có thể chạy trọn vẹn bài thực hành trên một máy laptop cá nhân hoặc GitHub Actions shared runner (2 vCPU) mà không làm treo máy, các kịch bản trong [`k6/`](../k6/load.js) được **scale down theo đúng tỉ lệ** (giữ nguyên cấu trúc traffic mix 70/20/10, giữ nguyên hệ số nhân giữa Smoke → Load → Stress → Spike) để phản ánh đúng hành vi của các bottleneck `slow_db`, `pool_exhaust`, và `memory_leak`.

---

## 2. Thiết kế Workload Mix của `MiniShop` (70 / 20 / 10)

Không phải mọi API đều tốn tài nguyên như nhau. Nếu bạn chỉ bắn 100% tải vào `GET /health` hoặc `GET /api/products`, kết quả sẽ quá lạc quan vì bỏ qua chi phí ghi đĩa và khóa giao dịch của `POST /api/checkout`. Ngược lại, nếu bắn 100% tải vào `POST /api/checkout`, bạn đang tạo ra kịch bản phi thực tế khiến database bị nghẽn ghi sai lệch.

Dựa trên hành vi mua sắm thực tế (Browse-to-Buy Funnel), `MiniShop` áp dụng **Workload Mix chuẩn 70 / 20 / 10** được định nghĩa trong [`k6/lib/helpers.js`](../k6/lib/helpers.js) và thực thi trong [`k6/load.js`](../k6/load.js):

| Hành trình người dùng | Endpoint | Tỉ trọng | Bản chất tài nguyên | Nguy cơ Bottleneck chính |
| :--- | :--- | :---: | :--- | :--- |
| **Browse Catalog** | `GET /api/products` | **70%** | Read-heavy, trả về danh sách sản phẩm | Chậm khi thiếu index/pagination hoặc DB query lag (`slow_db`) |
| **Search Products** | `GET /api/search?q=...` | **20%** | Read + Filter/Scan chuỗi tìm kiếm | Full table scan (`slow_db`), CPU cao khi query phức tạp |
| **Checkout Order** | `POST /api/checkout` | **10%** | Write-heavy, giữ DB connection & transactional lock | Cạn kiệt Connection Pool (`pool_exhaust` → `503`), lock contention |

> [!TIP]
> **Phân bổ tải chính xác trong k6:**
> Thay vì viết cứng 1 vòng lặp cố định `browse → search → checkout` (khi đó tỉ lệ bị ép thành 33/33/33!), hãy dùng **weighted random selection** (ví dụ `Math.random() < 0.70` cho Browse, `< 0.90` cho Search, phần còn lại cho Checkout) hoặc tách thành **3 k6 Scenarios độc lập** chạy song song với `exec` và `rate` riêng biệt.

---

## 3. Phân biệt SLI vs SLO vs SLA & Error Budget

Trong kỹ thuật SRE & Performance Testing, ba khái niệm này thường bị dùng lẫn lộn. Bảng dưới đây phân định rạch ròi vai trò của từng khái niệm:

| Khái niệm | Tên đầy đủ | Định nghĩa ngắn gọn | Ai sở hữu? | Ví dụ cụ thể trên `MiniShop` |
| :--- | :--- | :--- | :--- | :--- |
| **SLI** | Service Level Indicator | **Thước đo định lượng** (công thức đo) phản ánh chất lượng dịch vụ tại một thời điểm | Engineering & QA | Tỉ lệ phần trăm request `POST /api/checkout` hoàn thành dưới 250 ms với mã HTTP `2xx` |
| **SLO** | Service Level Objective | **Mục tiêu kỹ thuật nội bộ** đặt lên SLI trong một cửa sổ thời gian (làm căn cứ cho CI Gate & Alerting) | Engineering, SRE, Product | `p95` của Checkout ≤ `250 ms` và tỉ lệ lỗi hệ thống `< 1%` trong 30 ngày / suốt bài Load Test |
| **SLA** | Service Level Agreement | **Cam kết hợp đồng pháp lý** với khách hàng/đối tác, luôn nới lỏng hơn SLO và gắn liền với **chế tài bồi thường** | Business, Legal, Executive | Cam kết uptime hệ thống thanh toán `≥ 99.5%` mỗi tháng; nếu vi phạm sẽ hoàn 10% phí dịch vụ cho merchant |

### Quy tắc "Vùng đệm an toàn" (Safety Buffer)

Luôn thiết lập theo thứ tự chặt dần từ ngoài vào trong:

$$\text{SLA (Cam kết khách hàng)} \;\;<\;\; \text{SLO (Mục tiêu nội bộ)} \;\;<\;\; \text{Internal Alert / CI Gate}$$

Ví dụ: Nếu SLA cam kết Availability `99.5%`, đội kỹ thuật sẽ đặt SLO nội bộ là `99.9%`. Khi vi phạm SLO, đội ngũ có thời gian khắc phục trước khi chạm tới điều khoản phạt của SLA.

### Error Budget (Ngân sách Lỗi)

Error Budget là phần còn lại của SLO Availability: $\text{Error Budget} = 100\% - \text{SLO}$.

| Mục tiêu SLO Availability | Error Budget | Thời gian gián đoạn tối đa / 30 ngày | Ý nghĩa vận hành |
| :---: | :---: | :---: | :--- |
| `99.0%` | `1.0%` | ~7 giờ 18 phút | Chấp nhận được cho ứng dụng nội bộ không trọng yếu |
| `99.9%` | `0.1%` | **43 phút 12 giây** | Tiêu chuẩn phổ biến cho sàn e-commerce quy mô vừa (`MiniShop`) |
| `99.95%` | `0.05%` | 21 phút 36 giây | Hệ thống thanh toán / giỏ hàng trong mùa cao điểm |
| `99.99%` | `0.01%` | 4 phút 19 giây | Hạ tầng tài chính lõi (chi phí multi-region cực cao) |

---

## 4. Bảng SLO chính thức của `MiniShop`

Đây là bộ SLO chuẩn làm căn cứ đánh giá ĐẠT / KHÔNG ĐẠT trong các kịch bản [`k6/`](../k6/load.js), trình phân tích [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs), và báo cáo mẫu ở [Chương 06](./06-sample-performance-report.md):

| Nhóm chỉ số | Metric / SLI | Ngưỡng SLO (Load Test Baseline) | Ngưỡng chấp nhận Spike Test | Lý do nghiệp vụ |
| :--- | :--- | :---: | :---: | :--- |
| **Browse Latency** | `http_req_duration{endpoint:browse}` | `p95 < 150 ms`, `p99 < 300 ms` | `p95 < 300 ms` | Khách hàng rời bỏ trang ngay nếu danh mục tải chậm |
| **Search Latency** | `http_req_duration{endpoint:search}` | `p95 < 200 ms`, `p99 < 400 ms` | `p95 < 400 ms` | Tìm kiếm phải đủ nhanh để hỗ trợ lọc sản phẩm tức thì |
| **Checkout Latency** | `http_req_duration{endpoint:checkout}` | `p95 < 250 ms`, `p99 < 500 ms` | `p95 < 500 ms` | Chậm lúc thanh toán làm khách bấm đúp hoặc hủy đơn |
| **Overall Latency** | `http_req_duration` (toàn hệ thống) | `p95 < 250 ms`, `p99 < 500 ms` | `p95 < 450 ms` | Đảm bảo chất lượng đồng đều trên toàn bộ traffic mix |
| **Reliability** | `http_req_failed` (5xx / network errors) | **`< 1.0%`** (mục tiêu thực tế `0.0%`) | **`< 2.0%`** | Ngăn chặn sự cố `503` hàng loạt khi pool bị áp lực |
| **Business Checks** | `checks` pass rate (đúng JSON & schema) | **`> 99.0%`** | **`> 98.0%`** | HTTP `200` nhưng trả về body rỗng vẫn là lỗi nghiêm trọng |
| **Memory Stability** | Server `/metrics` `heapUsedMB` (Soak) | Tăng trưởng phẳng (không tăng đơn điệu > 20% sau warm-up) | Hồi phục sau khi tải rút | Đảm bảo không có `memory_leak` khi chạy dài giờ |

---

## 5. Summary & Workload Modeling Anti-Patterns

### 5 Anti-Patterns phổ biến nhất mà QA cần tránh

1. **The Uniform Traffic Myth (Giả định lưu lượng phẳng):** Chia tổng traffic ngày cho 86,400 giây rồi lấy con số trung bình đó đi Load Test. Thực tế giờ cao điểm thường cao gấp 3x–5x trung bình ngày, và Flash Sale gấp 5x–10x giờ cao điểm.
2. **Test Data Skew (Thiên lệch dữ liệu test):** Cho tất cả 500 VUs cùng tìm 1 từ khóa `"shoes"` và cùng mua 1 sản phẩm `SKU-001`. Điều này tạo ra 2 lỗi đối lập: (a) Cache hit rate ảo 100% ở API đọc (che giấu lỗi DB), và (b) Row-lock giả tạo trên 1 dòng dữ liệu duy nhất ở API ghi! Hãy dùng tập dữ liệu đa dạng (parameterized CSV/array) phản ánh phân bố thực tế (ví dụ luật Pareto 80/20: 20% sản phẩm hot chiếm 80% lượt xem).
3. **Bỏ qua giai đoạn Warm-up:** Chấm điểm SLO ngay từ giây đầu tiên khi JIT compiler, DB connection pool và Redis cache còn lạnh (cold start). Hãy luôn có giai đoạn **ramp-up / warm-up** hoặc tách metric warm-up trước khi đánh giá steady-state.
4. **Đặt SLO cảm tính không có nền tảng:** Copy con số `p95 < 100 ms` từ bài blog trên mạng mà không hỏi Product/Backend xem endpoint có gọi cổng thanh toán bên thứ ba mất sẵn `180 ms` hay không.
5. **Chỉ kiểm tra HTTP Status `200`:** Một số hệ thống trả về `HTTP 200 OK` kèm body `{ "error": "Out of capacity" }`. Luôn kết hợp `check()` xác minh nội dung response nghiệp vụ.

> [!WARNING]
> **Nguyên tắc vàng:** Một bài Load Test chạy **đúng Workload Model** ở quy mô vừa phải có giá trị gấp 10 lần một bài test bắn hàng chục nghìn RPS vào sai endpoint và sai dữ liệu!

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| [01 — Performance Testing Foundations](./01-performance-testing-for-qa.md) | [README](../README.md) | [03 — k6 Architecture & Thresholds](./03-k6-architecture-and-thresholds.md) |
