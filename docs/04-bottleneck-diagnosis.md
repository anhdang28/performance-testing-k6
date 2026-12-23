# 04 — Senior QA Bottleneck Diagnosis (Correlating Client & Server Telemetry)

![Bản đồ Chẩn đoán 4 Loại Bottleneck Kinh điển](../assets/map-04-four-bottleneck-diagnosis-curves.svg)

> **Mục tiêu chương này:** Nâng tầm kỹ năng từ *"người chạy tool báo lỗi p95 chậm"* lên **Staff QA có khả năng khoanh vùng nguyên nhân gốc rễ (Root-Cause Diagnosis)**. Bạn sẽ học cách đối chiếu chỉ số phía Client (k6) với chỉ số phía Server (`/metrics` trên [`target-app/server.mjs`](../target-app/server.mjs)) để bắt chính xác 4 kịch bản sự cố kinh điển: `slow_db`, `pool_exhaust`, `memory_leak`, và **Load Generator Saturation Trap**.

---

## 1. Tư duy chẩn đoán: Client Metrics = Triệu chứng, Server Telemetry = Nguyên nhân

Một sai lầm phổ biến là gửi cho Backend Developer một dòng tin nhắn: *"API bị chậm, p95 lên 900 ms, fix đi"*. Phản hồi bạn nhận lại thường sẽ là *"Máy anh chạy nhanh lắm, chắc tool test của em có vấn đề"*.

Một **Senior/Staff QA** luôn chẩn đoán dựa trên **2 góc nhìn song song (Two-Sided Correlation)**:

1. **Client-side Telemetry (k6):** Đo cảm nhận thực tế của người dùng — `p50/p95/p99`, `http_req_failed`, status code breakdown (`200` vs `503` vs `timeout`), RPS đạt được, `http_req_waiting` (TTFB) vs `http_req_connecting`.
2. **Server-side Telemetry (`GET /metrics` trên `MiniShop`):** Đo sức khỏe bên trong hệ thống — DB query latency, active/waiting connections trong DB pool, bộ nhớ tiến trình (`heapUsedMB`, `rssMB`), tổng số request bị từ chối vì đầy pool.

### Cây quyết định chẩn đoán nhanh (Triage Decision Tree)

```mermaid
flowchart TD
    START["Performance Degradation Observed in k6"] --> Q1{"Are HTTP 503 or 5xx errors spiking?"}

    Q1 -- "Yes (Step-function 503)" --> M1["Check /metrics: activeConnections & poolExhausted"]
    M1 --> RC2["Root Cause 2: DB Connection Pool Exhaustion (pool_exhaust)"]

    Q1 -- "No (Mostly HTTP 200)" --> Q2{"Does latency grow gradually over time during steady load?"}

    Q2 -- "Yes (Degrades over duration)" --> M2["Check /metrics: heapUsedMB & rssMB slope"]
    M2 --> RC3["Root Cause 3: Memory Leak & GC Pauses (memory_leak)"]

    Q2 -- "No (High latency immediately)" --> Q3{"Is Server CPU & /metrics DB latency high?"}

    Q3 -- "Yes (High DB latency)" --> RC1["Root Cause 1: Unindexed DB Slow Query (slow_db)"]
    Q3 -- "No (Server looks idle!)" --> RC4["Root Cause 4: Load Generator Saturation Trap (Check k6 host!)"]
```

---

## 2. Kịch bản 1: Unindexed DB Slow Query (`FAULT_MODE=slow_db`)

### Bản chất sự cố
Một truy vấn tìm kiếm sản phẩm (`GET /api/search`) hoặc lọc danh mục (`GET /api/products`) thiếu **Database Index**, buộc cơ sở dữ liệu phải quét toàn bộ bảng (**Full Table Scan**). Trong [`target-app/server.mjs`](../target-app/server.mjs), bật `FAULT_MODE=slow_db` mô phỏng chính xác độ trễ truy vấn tăng cao theo tải và kích thước bảng.

### Dấu hiệu nhận diện 2 phía
- **Phía Client (k6):**
  - `http_req_waiting` (Time To First Byte — TTFB) chiếm > 95% tổng `http_req_duration`.
  - `p95` và `p99` trên các endpoint đọc (`search`, `browse`) tăng vọt ngay cả ở mức tải vừa phải (ví dụ từ ~50 ms nhảy lên 600–1,200 ms).
  - Tỉ lệ lỗi `http_req_failed` vẫn gần **0%** (trừ khi độ trễ vượt quá timeout của client).
  - Theo **Little's Law**, khi Response Time tăng gấp 10 lần với cùng số VUs (Closed Model), **Throughput (RPS) sụt giảm thê thảm**.
- **Phía Server (`/metrics`):**
  - Chỉ số độ trễ DB tăng vọt và bám sát `http_req_waiting` phía k6.
  - Bộ nhớ RAM (`heapUsedMB`) vẫn ổn định, phẳng.

### Cách tái lập trong Lab & Hướng xử lý đề xuất cho Dev
```bash
# Terminal 1
FAULT_MODE=slow_db node target-app/server.mjs
# Terminal 2
k6 run k6/load.js
```
- **Khuyến nghị kỹ thuật:** Chạy `EXPLAIN ANALYZE` trên truy vấn chậm, bổ sung **Composite Index** / Full-Text Search index phù hợp, áp dụng cursor-based pagination thay cho `OFFSET` sâu, và cân nhắc cache kết quả danh mục nóng (Redis / CDN).

---

## 3. Kịch bản 2: DB Connection Pool Exhaustion (`FAULT_MODE=pool_exhaust` → `HTTP 503`)

### Bản chất sự cố
Mỗi kết nối đến database tiêu tốn RAM và process/thread trên DB server, do đó backend luôn giới hạn một **Connection Pool** có kích thước tối đa (ví dụ `maxPoolSize = 10`). Khi số request đồng thời cần giữ kết nối vượt quá `maxPoolSize`, các request đến sau phải xếp hàng chờ; nếu hàng chờ đầy hoặc quá timeout chờ kết nối, ứng dụng lập tức từ chối bằng **`HTTP 503 Service Unavailable`** (hoặc treo cứng dẫn đến cascading timeout).

### Dấu hiệu nhận diện 2 phía
- **Phía Client (k6):**
  - Đường cong hiệu năng có hình **gậy khúc côn cầu (Hockey-Stick Curve)**: dưới ngưỡng chịu tải của pool, mọi thứ xanh đẹp; nhưng vừa vượt ngưỡng **Inflection Point**, `http_req_duration` dựng đứng và **`HTTP 503`** bùng nổ theo bậc thang.
  - `http_req_failed` vượt xa ngưỡng SLO `1%` (thường lên `10%–40%` trong Stress/Spike Test).
  - Endpoint ghi (`POST /api/checkout`) bị ảnh hưởng nặng nhất vì giữ transaction/connection lâu hơn.
- **Phía Server (`/metrics`):**
  - Số kết nối hoạt động (`activeConnections`) chạm trần `maxPoolSize` liên tục.
  - Số request bị từ chối do cạn pool (`poolExhausted` / `rejectedRequests`) tăng tương ứng đúng với số lỗi `503` mà k6 ghi nhận!

### Cách tái lập trong Lab & Hướng xử lý đề xuất cho Dev
```bash
# Terminal 1
FAULT_MODE=pool_exhaust node target-app/server.mjs
# Terminal 2
k6 run k6/stress.js
```
- **Khuyến nghị kỹ thuật:**
  1. **Giảm thời gian giữ kết nối (Hold Time):** Không bao giờ gọi API bên thứ ba (như cổng thanh toán hay gửi email) *bên trong* một DB transaction đang giữ connection!
  2. **Tinh chỉnh Pool Size đúng khoa học:** Pool quá lớn làm DB bị context-switching và chết nhanh hơn; cân đối theo số CPU cores của DB kết hợp connection pooler chuyên dụng (PgBouncer / RDS Proxy).
  3. **Fail Fast & Circuit Breaker:** Thiết lập `acquireTimeout` hợp lý và trả `503` kèm `Retry-After` thay vì để hàng nghìn request treo hàng phút gây sập toàn bộ cụm máy chủ.

---

## 4. Kịch bản 3: Memory Leak trong Soak Test (`FAULT_MODE=memory_leak`)

### Bản chất sự cố
Ứng dụng vô tình giữ lại tham chiếu đối tượng trong bộ nhớ sau mỗi request (ví dụ: in-memory cache không có giới hạn kích thước / thiếu cơ chế LRU eviction, mảng lưu lịch sử request toàn cục, hoặc đăng ký Event Listener lặp lại mà không gỡ bỏ). Garbage Collector không thể thu hồi vùng nhớ này.

> [!CAUTION]
> **Tại sao Memory Leak cực kỳ nguy hiểm?**
> Bởi vì nó **vượt qua toàn bộ Smoke Test và Load Test ngắn hạn một cách hoàn hảo!** Trong 5–10 phút đầu tiên, RAM chỉ tăng thêm vài chục MB, `p95` vẫn xanh, error rate = `0%`. Chỉ khi chạy **Soak Test** đủ lâu (hoặc lên Production sau vài giờ/vài ngày), bộ nhớ chạm giới hạn heap mới gây ra **GC Thrashing** (độ trễ nhảy vọt từng cơn) và cuối cùng **OOM Killer** đánh sập container!

### Dấu hiệu nhận diện 2 phía
- **Phía Client (k6):**
  - Ở giai đoạn đầu của [`k6/soak.js`](../k6/soak.js), `p50`/`p95` rất đẹp và ổn định.
  - Theo thời gian, xuất hiện các **gai latency định kỳ (Periodic Latency Spikes)** trên `p99` khi V8/JVM phải dừng ứng dụng (Stop-the-World) để quét heap ngày càng phình to.
  - Giai đoạn cuối: xuất hiện lỗi `connection reset by peer` / `EOF` khi tiến trình bị OOM crash và khởi động lại.
- **Phía Server (`/metrics`):**
  - Biểu đồ **`heapUsedMB` / `rssMB`** có **độ dốc dương tuyến tính (monotonically increasing saw-tooth)** — sau mỗi chu kỳ Garbage Collection, đáy đồ thị bộ nhớ không bao giờ quay về mức baseline ban đầu mà cứ nhích cao dần theo số lượng request đã xử lý.

### Cách tái lập trong Lab & Hướng xử lý đề xuất cho Dev
```bash
# Terminal 1
FAULT_MODE=memory_leak node target-app/server.mjs
# Terminal 2
k6 run k6/soak.js
```
- **Khuyến nghị kỹ thuật:** Chụp 2–3 **Heap Snapshots** cách nhau 10 phút trong lúc chạy Soak Test (dùng `--inspect` / Chrome DevTools Memory Profiler) và xem **Retainers diff** để chỉ chính xác biến/cấu trúc dữ liệu đang giữ tham chiếu. Thay thế `Map`/`Array` không giới hạn bằng LRU Cache có `maxSize` và `TTL` rõ ràng.

---

## 5. Kịch bản 4: Load Generator Saturation Trap (Cái bẫy tự làm nghẽn máy phát tải!)

Đây là câu hỏi phân loại đẳng cấp **Staff QA**:

> *Tình huống:* Bạn tăng tải từ `200 VUs` lên `500 VUs` rồi `1,000 VUs` để tìm điểm gãy của `MiniShop`. Bạn thấy RPS đi ngang ở mức `450 RPS` không tăng thêm nữa, còn `p95` phía k6 tăng vọt từ `80 ms` lên `1,200 ms`. Bạn định kết luận `MiniShop` đã chạm trần ở `450 RPS` — **nhưng khi nhìn sang `/metrics` và Grafana của server, CPU của `MiniShop` mới chỉ ở mức 25% và DB hoàn toàn nhàn rỗi!**

**Chuyện gì đã xảy ra?** Chính **máy chạy k6 (Load Generator)** mới là nút thắt cổ chai!

### 4 nguyên nhân phổ biến khiến Load Generator tự bão hòa
1. **Cạn CPU / RAM trên máy chạy k6:** Xử lý TLS handshake, nén/giải nén gzip và `JSON.parse()` payload lớn cho hàng nghìn VUs đẩy CPU của runner lên 100%, khiến chính k6 bị trễ khi đọc response → số đo `http_req_duration` phía client bị cộng thêm thời gian chờ CPU của máy phát tải!
2. **Cạn Ephemeral Ports (`TIME_WAIT` exhaustion):** Nếu tắt HTTP Keep-Alive hoặc mở quá nhiều kết nối TCP mới liên tục, hệ điều hành cạn dải port tạm (~28,000 ports), sinh ra lỗi `bind: cannot assign requested address`.
3. **Chạm giới hạn File Descriptors (`ulimit -n`):** Mặc định trên nhiều máy Linux/macOS, `ulimit -n` chỉ là `256` hoặc `1024`. Mỗi socket TCP tốn 1 file descriptor → vượt ngưỡng này k6 báo `too many open files`.
4. **Nghẽn băng thông mạng (Network Interface / NAT Gateway Saturation):** Bắn tải từ laptop qua Wi-Fi công ty hoặc đi qua một NAT Gateway có giới hạn băng thông/conntrack table.

### Checklist 4 bước kiểm chứng Load Generator trước khi kết luận lỗi Backend

1. **Giám sát chính máy chạy k6:** Luôn kiểm tra CPU (`< 80%`) và RAM của máy chạy k6 trong suốt bài test.
2. **Kiểm tra `dropped_iterations` và `http_req_connecting`:** Nếu `http_req_connecting` tăng mạnh trong khi server còn nhàn, hãy kiểm tra mạng, DNS, firewall hoặc `ulimit -n`.
3. **Kỹ thuật "Canary Probe" (Kiểm chứng độc lập):** Trong lúc máy Load Generator báo `p95 = 1,200 ms`, hãy mở một **máy độc lập khác** (hoặc chạy `curl -w "%{time_total}\n"` ngay trên cùng mạng với server) gọi 1 request đơn lẻ.
   - Nếu máy độc lập cũng mất `1,200 ms` → **Server thật sự chậm**.
   - Nếu máy độc lập chỉ mất `45 ms` → **100% Load Generator đang bị bão hòa!**
4. **Phân tán tải (Distributed Load Generation):** Khi cần mô phỏng tải rất lớn, nâng `ulimit -n 65535`, bật HTTP Keep-Alive mặc định, tắt thu thập body không cần thiết (`discardResponseBodies: true` nếu không cần parse JSON), hoặc phân tán k6 ra nhiều worker nodes (`k6-operator` trên Kubernetes).

---

## 6. Bảng tổng hợp "Dấu vân tay" của 4 loại Bottleneck

| Bottleneck | Dấu hiệu phía k6 (Client) | Dấu hiệu phía `/metrics` (Server) | Xác nhận & Khắc phục chính |
| :--- | :--- | :--- | :--- |
| **`slow_db`** (Unindexed Query) | `p95`/`p99` & `http_req_waiting` cao ngay; error ~0%; RPS tụt | DB query latency cao; pool chưa đầy; RAM phẳng | `EXPLAIN ANALYZE`, thêm Index, tối ưu query & caching |
| **`pool_exhaust`** (Cạn DB Pool) | Đường cong Hockey-Stick; bùng nổ **`HTTP 503`** tại điểm gãy | `activeConnections == maxPoolSize`; `poolExhausted` tăng vọt | Rút ngắn transaction hold time, tuning pool & pooler, fail-fast |
| **`memory_leak`** (Rò rỉ bộ nhớ) | Smoke/Load ngắn XANH; Soak dài xuất hiện gai `p99` rồi crash | `heapUsedMB` / `rssMB` tăng đơn điệu không hồi sau GC | So sánh Heap Snapshot, đặt giới hạn LRU/TTL cho cache |
| **Load Generator Saturation** | RPS phẳng dù tăng VUs; `p95` tăng; có thể có `dropped_iterations` | **Server CPU, DB latency, Pool đều thấp / nhàn rỗi!** | Canary Probe check, nâng `ulimit -n`, scale-out máy chạy k6 |

> [!TIP]
> **Mẹo phỏng vấn Staff QA:** Khi nhà tuyển dụng hỏi *"Làm sao bạn chắc chắn kết quả Load Test của bạn là đáng tin cậy?"*, hãy nhắc ngay đến **Two-Sided Correlation** (đối chiếu k6 với server telemetry) và **Canary Probe** để loại trừ **Load Generator Saturation Trap** — đây là chi tiết thực chiến mà chỉ người từng chạy tải lớn mới biết.

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| [03 — k6 Architecture & Thresholds](./03-k6-architecture-and-thresholds.md) | [README](../README.md) | [05 — CI Performance Gates](./05-ci-performance-gates.md) |
