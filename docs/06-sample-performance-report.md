# 06 — Sample Performance Test Report: MiniShop Flash Sale Readiness

> **Tài liệu mẫu chuẩn Production:** Đây là mẫu báo cáo hiệu năng **Before vs After Bottleneck Optimization** hoàn chỉnh mà Staff QA gửi tới Engineering Manager, Tech Lead, SRE và Product Owner trước quyết định phát hành sự kiện **MiniShop Flash Sale**. Mọi số liệu dưới đây minh họa sự đối chiếu trực tiếp giữa các chế độ lỗi (`slow_db`, `pool_exhaust`) và trạng thái tối ưu (`none`) của [`target-app/server.mjs`](../target-app/server.mjs).

---

## 1. Executive Summary & Go/No-Go Verdict

| Thông tin chung | Chi tiết |
| :--- | :--- |
| **Hệ thống kiểm thử (SUT)** | `MiniShop` E-Commerce API (`v2.4.0-rc2` — Flash Sale Release) |
| **Mục tiêu sự kiện** | Đảm bảo chịu tải giờ cao điểm & xung kích **Flash Sale (5x–10x Normal Peak)** đạt đủ SLO |
| **Phạm vi kịch bản** | [`k6/smoke.js`](../k6/smoke.js), [`k6/load.js`](../k6/load.js), [`k6/stress.js`](../k6/stress.js), [`k6/spike.js`](../k6/spike.js), [`k6/soak.js`](../k6/soak.js) |
| **Quyết định phát hành (Verdict)** | **GO (CONDITIONAL)** — Đạt 100% SLO sau khi khắc phục `PERF-001` (`slow_db`) và `PERF-002` (`pool_exhaust`), kèm 2 điều kiện giám sát Production ở Mục 6 |

### Tóm tắt kết quả cho Lãnh đạo
- **Trước tối ưu (Pre-Fix):** Hệ thống **KHÔNG ĐẠT** điều kiện phát hành do 2 điểm nghẽn nghiêm trọng được phát hiện qua đối chiếu k6 + `/metrics`:
  1. **`PERF-001` (`slow_db`):** Truy vấn tìm kiếm & lọc sản phẩm thiếu index đẩy `p95` toàn hệ thống lên **`845 ms`** (vượt gấp 3.4x ngưỡng SLO `250 ms`) và làm throughput sụt giảm **58%**.
  2. **`PERF-002` (`pool_exhaust`):** DB Connection Pool cạn kiệt dưới áp lực Stress/Spike, phát sinh **`14.8%` lỗi `HTTP 503`** (vượt gấp ~15x ngưỡng cho phép `< 1.0%`) và đẩy `Checkout p95` lên **`1,120 ms`**.
- **Sau tối ưu (Post-Fix — Baseline `none`):** Sau khi bổ sung composite index, tách lời gọi ngoài khỏi DB transaction và tinh chỉnh connection pool, toàn bộ các bài **Load, Stress, Spike và Soak** đều **ĐẠT SLO**: `Overall p95` giảm từ **`845 ms` xuống `86 ms`** (**nhanh hơn 9.8x**), tỉ lệ lỗi giảm từ **`14.8%` xuống `0.00%`**, và biểu đồ bộ nhớ Soak giữ phẳng (không có dấu hiệu `memory_leak`).

---

## 2. Test Environment & Workload Configuration

| Tham số | Giá trị cấu hình |
| :--- | :--- |
| **Target App** | [`target-app/server.mjs`](../target-app/server.mjs) (Node.js 22 LTS, dedicated staging instance 4 vCPU / 8 GB RAM) |
| **Load Generator** | `k6` chạy trên node độc lập (4 vCPU / 8 GB RAM, CPU peak trong lúc test `< 42%` — đã xác nhận không bị Load Generator Saturation) |
| **Workload Mix** | **70%** Browse (`GET /api/products`) / **20%** Search (`GET /api/search`) / **10%** Checkout (`POST /api/checkout`) |
| **Telemetry Correlated** | Client-side `k6` JSON summary ([`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs)) + Server-side `GET /metrics` |

---

## 3. Before vs After Bottleneck Comparison Table

Bảng dưới đây đối chiếu 3 lần chạy chuẩn hóa trên cùng một Workload Profile (Load & Flash Sale Peak) để chứng minh tác động định lượng của từng bản vá:

| Metric / Chỉ số | Ngưỡng SLO | Run A: Pre-Fix (`slow_db`) | Run B: Pre-Fix (`pool_exhaust`) | Run C: Post-Fix Baseline (`none`) | Cải thiện (Post-Fix vs Worst) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Overall `p50` (Median)** | — | 390 ms | 115 ms | **34 ms** | -91.3% |
| **Overall `p95`** | `< 250 ms` | **845 ms (FAIL)** | **760 ms (FAIL)** | **86 ms (PASS)** | **-89.8%** |
| **Overall `p99`** | `< 500 ms` | **1,420 ms (FAIL)** | **1,380 ms (FAIL)** | **192 ms (PASS)** | **-86.5%** |
| **Browse `p95`** | `< 150 ms` | 680 ms (FAIL) | 410 ms (FAIL) | **48 ms (PASS)** | -92.9% |
| **Search `p95`** | `< 200 ms` | 960 ms (FAIL) | 520 ms (FAIL) | **72 ms (PASS)** | -92.5% |
| **Checkout `p95`** | `< 250 ms` | 540 ms (FAIL) | **1,120 ms (FAIL)** | **135 ms (PASS)** | **-87.9%** |
| **Throughput (Sustained RPS)** | `≥ 100% target` | 42% target (FAIL) | 64% target (FAIL) | **100% target (PASS)** | **+2.38x RPS** |
| **Error Rate (`http_req_failed`)** | `< 1.0%` | 0.40% (timeout) | **14.80% (`HTTP 503` — FAIL)** | **0.00% (PASS)** | **Zero 503s** |
| **Server `/metrics` Peak Pool Usage** | `< 85%` | 62% | **100% (Exhausted)** | **54% (Healthy)** | Ổn định |
| **Soak Memory Growth (`heapUsedMB`)** | `< +20%` sau warm-up | +3.2% (Phẳng) | +4.1% (Phẳng) | **+2.8% (Phẳng — PASS)** | Không leak |
| **SLO Verdict** | **ALL PASS** | **FAIL** | **FAIL** | **PASS** | **Ready** |

### Biểu đồ so sánh `p95` Latency (ms) — Before vs After

```mermaid
xychart-beta
    title "MiniShop p95 Latency Comparison (ms) - Lower is Better"
    x-axis ["Pre-Fix slow_db", "Pre-Fix pool_exhaust", "SLO Limit", "Post-Fix Baseline"]
    y-axis "p95 Latency (ms)" 0 --> 1200
    bar [845, 760, 250, 86]
```

> [!NOTE]
> **Ghi chú về việc tái hiện số liệu trong Lab:**
> Bạn có thể tự tái lập xu hướng tương đương trên máy cá nhân bằng cách lần lượt chạy `target-app/server.mjs` với `FAULT_MODE=slow_db`, `FAULT_MODE=pool_exhaust`, `FAULT_MODE=memory_leak` và `FAULT_MODE=none`, sau đó chạy `k6 run k6/load.js` (hoặc `npm run load:local`) và phân tích kết quả qua [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs).

---

## 4. Detailed SLO Scorecard (Post-Fix `v2.4.0-rc2`)

| # | Hạng mục kiểm thử | Kịch bản k6 | Kết quả đo thực tế | Ngưỡng SLO | Trạng thái |
| :---: | :--- | :--- | :--- | :---: | :---: |
| 1 | Sanity & CI Smoke Gate | [`k6/smoke.js`](../k6/smoke.js) | `p95 = 32 ms`, `errors = 0.00%`, `checks = 100%` | `p95 < 500 ms`, `errors < 1%` | **PASS** |
| 2 | Normal & Peak Load (70/20/10) | [`k6/load.js`](../k6/load.js) | `p95 = 86 ms`, `p99 = 192 ms`, `errors = 0.00%` | `p95 < 250 ms`, `p99 < 500 ms` | **PASS** |
| 3 | Breaking Point Stress | [`k6/stress.js`](../k6/stress.js) | Ổn định tới **2.4x Peak**; suy thoái êm ái từ 2.8x (trả `503` có kiểm soát, không crash tiến trình) | Breaking Point `≥ 2.0x Peak` | **PASS** |
| 4 | Flash Sale Surge & Recovery | [`k6/spike.js`](../k6/spike.js) | `p95` đỉnh = `295 ms`, `errors = 0.35%`; hồi về `< 60 ms` trong vòng **18 giây** sau khi tải rút | Spike `p95 < 450 ms`, `errors < 2%`, hồi phục `< 60s` | **PASS** |
| 5 | Endurance & Memory Stability | [`k6/soak.js`](../k6/soak.js) | `heapUsedMB` dao động ổn định `48–52 MB` (tăng `+2.8%`), không có gai GC bất thường | Tăng `< 20%` sau warm-up | **PASS** |

---

## 5. Bottleneck Remediation Log

| Defect ID | Chế độ lỗi tương ứng | Nguyên nhân gốc rễ (Root Cause từ `/metrics`) | Biện pháp khắc phục đã áp dụng | Xác minh lại |
| :--- | :--- | :--- | :--- | :---: |
| **PERF-001** | `slow_db` | Thiếu composite index trên bảng sản phẩm cho truy vấn lọc/tìm kiếm; `dbQueryLatencyMs` trung bình > `420 ms` | Bổ sung composite index `(category_id, status, price)` và full-text index cho cột tìm kiếm; bổ sung cache ngắn hạn 30s cho danh mục hot | **Verified Fixed** |
| **PERF-002** | `pool_exhaust` | `POST /api/checkout` giữ DB connection trong lúc chờ gọi dịch vụ xác thực bên ngoài, khiến `activeConnections` chạm trần 100% và sinh `HTTP 503` | Đưa lời gọi ngoài ra trước transaction, giảm DB hold time xuống `< 18 ms`, thiết lập `acquireTimeout` hợp lý và fail-fast | **Verified Fixed** |
| **PERF-003** | `memory_leak` *(Risk Check)* | Đánh giá rủi ro bộ đệm cache cục bộ tăng không giới hạn trong phiên Soak dài giờ | Áp dụng chính sách LRU Cache giới hạn dung lượng tối đa + TTL 5 phút; xác nhận phẳng qua [`k6/soak.js`](../k6/soak.js) | **Verified Clean** |

---

## 6. Residual Risks, Production Monitoring Plan & Human Sign-Off

### 6.1. Rủi ro tồn đọng (Residual Risks)

> [!WARNING]
> Dù toàn bộ bài test nội bộ đều **PASS**, các rủi ro ngoài phạm vi môi trường Staging sau đây vẫn cần kế hoạch ứng phó trong đêm Flash Sale:
> 1. **Third-Party Payment Gateway Latency:** Trong Staging, cổng thanh toán được mock ổn định; trên Production, nếu đối tác thanh toán chậm bất thường lúc 00:00, cần kích hoạt Circuit Breaker và chuyển sang hàng đợi bất đồng bộ (async order processing).
> 2. **Cache Cold Start lúc mở bán (Thundering Herd):** Cần chạy tác vụ **Cache Pre-warming** danh mục sản phẩm Flash Sale ít nhất **15 phút trước 00:00**.
> 3. **Hành vi Bot / Scalper vượt ngưỡng 10x:** Cần bật Rate Limiting tại API Gateway / WAF ở mức biên để bảo vệ tầng ứng dụng và DB Connection Pool.

### 6.2. Điều kiện giám sát bắt buộc khi Go-Live (Conditional Go Guardrails)

- Thiết lập cảnh báo tự động (PagerDuty / Slack Alert) khi `activeConnections / maxPoolSize > 80%` liên tục 2 phút.
- Thiết lập cảnh báo sớm khi `p95` của `POST /api/checkout > 220 ms` hoặc tỉ lệ `HTTP 503 > 0.5%`.
- Thiết lập cảnh báo tăng trưởng `heapUsedMB > 75%` giới hạn container để kịp thời rolling restart có kiểm soát nếu có rò rỉ mới phát sinh trên Production.

### 6.3. Human Sign-Off

| Vai trò | Trách nhiệm xác nhận | Quyết định | Điều kiện / Ghi chú |
| :--- | :--- | :---: | :--- |
| **Staff QA / Performance Lead** | Xác nhận tính toàn vẹn dữ liệu test, không có Load Generator Saturation, đạt 100% SLO | **APPROVED** | Duy trì PR Smoke Gate trong [`.github/workflows/verify.yml`](../.github/workflows/verify.yml) |
| **Backend Tech Lead** | Xác nhận các bản vá `PERF-001`, `PERF-002`, `PERF-003` đã merge vào branch phát hành | **APPROVED** | Đã kiểm tra migration index không khóa bảng trên Production |
| **SRE / Platform Lead** | Xác nhận cấu hình autoscaling, WAF rate limit và dashboard alert `/metrics` | **APPROVED (CONDITIONAL)** | Hoàn tất cache pre-warming trước giờ G 15 phút |
| **Product Owner** | Chấp thuận các rủi ro tồn đọng & kịch bản fallback khi đối tác thanh toán chậm | **APPROVED** | Sẵn sàng mở bán Flash Sale `MiniShop` |

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| [05 — CI Performance Gates](./05-ci-performance-gates.md) | [README](../README.md) | [07 — Pre-Flight & Production Runbook](./07-pre-flight-and-production-runbook.md) |
