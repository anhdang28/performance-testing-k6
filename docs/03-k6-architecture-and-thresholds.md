# 03 — k6 Architecture, Workload Executors & Quality Gate Thresholds

![Bản đồ Closed vs Open Workload, Coordinated Omission và Vòng đời k6](../assets/map-03-closed-vs-open-workload-coordinated-omission.svg)

> **Mục tiêu chương này:** Hiểu sâu cách k6 vận hành bên dưới để viết kịch bản tải chính xác như một Performance Engineer: phân biệt **Closed Workload vs Open Workload**, tránh cái bẫy kinh điển **Coordinated Omission**, thiết kế **Custom Metrics**, dùng **Thresholds** làm CI Quality Gate tự động, và xuất báo cáo chuẩn hóa bằng `handleSummary()`.

---

## 1. Kiến trúc thực thi của k6

Khác với các công cụ truyền thống tạo một OS Thread nặng nề cho mỗi người dùng ảo (như các công cụ chạy trên JVM cũ dễ tiêu tốn nhiều GB RAM chỉ với vài trăm users), **k6 được viết bằng ngôn ngữ Go** và nhúng một JavaScript runtime gọn nhẹ (**Sobek** — hỗ trợ ES6).

- Mỗi **Virtual User (VU)** chạy trên một **goroutine** nhẹ của Go với không gian thực thi JS riêng biệt → một máy trạm thông thường có thể dễ dàng giả lập hàng nghìn VUs đồng thời mà vẫn giữ footprint RAM thấp.
- **Lưu ý quan trọng:** k6 **không** chạy trên Node.js; vì vậy bạn không thể `import fs from 'node:fs'` trực tiếp trong script k6, mà dùng các module chuẩn của k6 (`k6/http`, `k6/metrics`, `k6`, `k6/execution`).

### Vòng đời 4 giai đoạn của một k6 Script

| Giai đoạn | Tần suất chạy | Mục đích & Giới hạn |
| :--- | :--- | :--- |
| **1. `init` context** (top-level code) | 1 lần cho mỗi VU khi khởi tạo | Import modules, đọc file test data (`open()`), khai báo `options`, `thresholds`, khởi tạo custom metrics. **Không** được gọi HTTP ở đây. |
| **2. `setup()`** | Đúng **1 lần** trước khi test bắt đầu | Warm-up, đăng nhập lấy token dùng chung, gọi `/health` xác nhận Target App sẵn sàng, trả về object `data` cho các VUs. |
| **3. `VU code` (`export default function (data)`)** | Lặp đi lặp lại suốt thời gian test | Thực thi các kịch bản HTTP (`browse`, `search`, `checkout`), ghi nhận `check()` và Custom Metrics, gọi `sleep()`. |
| **4. `teardown(data)` & `handleSummary(data)`** | Đúng **1 lần** sau khi test kết thúc | Dọn dẹp dữ liệu test (`teardown`), và xuất báo cáo tổng hợp đa định dạng (`handleSummary`). |

---

## 2. Closed Workload vs Open Workload & Cái bẫy Coordinated Omission

Đây là ranh giới quan trọng nhất phân biệt một người *biết chạy k6* với một **Senior/Staff QA Performance Engineer**.

### 2.1. Closed Workload Model (`ramping-vus`, `constant-vus`)

Trong **Closed Model**, số lượng VUs là cố định theo lịch trình, và **một VU chỉ gửi request tiếp theo sau khi request trước đã trả về xong**.

- **Phù hợp với:** Hệ thống nội bộ có số lượng nhân viên giới hạn (ví dụ: tổng đài 50 nhân viên trực điện thoại — nhân viên không thể bấm lưu đơn mới khi màn hình cũ còn đang xoay vòng).
- **Nhược điểm chí mạng khi test E-Commerce công cộng:** Nếu server `MiniShop` đột nhiên chậm từ `50 ms` lên `2,000 ms`, tất cả các VUs trong Closed Model sẽ **tự động đứng chờ 2 giây** rồi mới gửi tiếp → tốc độ bắn request (RPS) tự giảm mạnh! Hệ thống tải của bạn đã *vô tình "lịch sự" giảm tải giúp server* đúng lúc server đang hấp hối!

### 2.2. Open Workload Model (`constant-arrival-rate`, `ramping-arrival-rate`)

Trong **Open Model**, tốc độ đến của người dùng mới (**Arrival Rate — iterations/second**) được giữ cố định hoặc tăng theo biểu đồ **bất kể server có trả lời kịp hay không**.

- **Phù hợp với:** Sàn thương mại điện tử `MiniShop`, đặc biệt là sự kiện **Flash Sale**. Nếu khách hàng A đang bị quay vòng loading 3 giây, hàng trăm khách hàng B, C, D ở khắp nơi **không hề biết** và vẫn tiếp tục bấm vào mua hàng đều đặn mỗi giây!
- Khi server chậm, k6 tự động cấp thêm VU từ pool `preAllocatedVUs` / `maxVUs` để duy trì đúng nhịp RPS mục tiêu, từ đó **phơi bày hoàn toàn hiện tượng tích tụ hàng đợi (queue buildup)** và **tail latency thật sự**.

### 2.3. Minh họa cái bẫy Coordinated Omission

**Coordinated Omission** (thuật ngữ nổi tiếng do Gil Tene đặt ra) xảy ra khi công cụ sinh tải bị đồng bộ hóa với độ trễ của server (như trong Closed Model), khiến những request lẽ ra phải đến trong lúc server bị treo **không bao giờ được gửi đi và không bao giờ được ghi vào thống kê `p99`** — làm báo cáo hiệu năng đẹp hơn thực tế gấp nhiều lần.

```mermaid
flowchart TD
    subgraph Closed["Closed Model (ramping-vus) - Coordinated Omission Trap"]
        C1["Server pauses 2s (DB Lock / GC)"] --> C2["VU waits 2s before sending next request"]
        C2 --> C3["Throughput drops automatically (Client throttles itself)"]
        C3 --> C4["Queue never builds up - Latency report looks artificially good"]
    end

    subgraph Open["Open Model (ramping-arrival-rate) - Realistic Flash Sale"]
        O1["Server pauses 2s (DB Lock / GC)"] --> O2["New arrivals keep coming at 100 RPS regardless"]
        O2 --> O3["k6 spawns extra VUs from maxVUs pool"]
        O3 --> O4["Real Queue Buildup & True Tail Latency (p95/p99) exposed"]
    end
```

> [!WARNING]
> **Dấu hiệu cảnh báo khi dùng Open Workload (`constant-arrival-rate`):**
> Luôn theo dõi metric `dropped_iterations` trong báo cáo k6! Nếu `dropped_iterations > 0`, nghĩa là bạn đã cấu hình `maxVUs` quá thấp (hoặc máy chạy k6 không đủ tài nguyên) nên k6 không thể cấp thêm VU để giữ đúng nhịp arrival rate — lúc đó bài test lại vô tình rơi về trạng thái giới hạn tải.

### 2.4. Bảng chọn Executor trong k6

| Executor | Mô hình | Ứng dụng điển hình trong `MiniShop` | Kịch bản tương ứng |
| :--- | :---: | :--- | :--- |
| `constant-vus` | Closed | Chạy nhanh kiểm tra luồng & xác nhận script không lỗi | [`k6/smoke.js`](../k6/smoke.js) |
| `ramping-vus` | Closed | Mô phỏng người dùng theo phiên có Think Time (`sleep()`), kiểm tra Soak dài hạn | [`k6/load.js`](../k6/load.js), [`k6/soak.js`](../k6/soak.js) |
| `constant-arrival-rate` | Open | Giữ chính xác `X RPS` ổn định để benchmark độ trễ không bị Coordinated Omission | Benchmark SLA/SLO cố định |
| `ramping-arrival-rate` | Open | Đẩy RPS tăng theo bậc thang (Stress) hoặc nhảy vọt đột ngột 5x–10x (Flash Sale Spike) | [`k6/stress.js`](../k6/stress.js), [`k6/spike.js`](../k6/spike.js) |

---

## 3. Custom Metrics (`Trend`, `Rate`, `Counter`, `Gauge`) & Tagging

Ngoài các built-in metrics như `http_req_duration` và `http_req_failed`, k6 cho phép định nghĩa **4 loại Custom Metrics** để phản ánh chính xác hành vi nghiệp vụ của `MiniShop` (được đóng gói dùng chung trong [`k6/lib/helpers.js`](../k6/lib/helpers.js)):

| Loại Metric | Kiểu thống kê thu được | Ví dụ thực tế trên `MiniShop` |
| :--- | :--- | :--- |
| **`Trend`** | `avg`, `min`, `med (p50)`, `p(90)`, `p(95)`, `p(99)`, `max` | `checkout_duration` — đo riêng độ trễ nghiệp vụ thanh toán |
| **`Rate`** | Tỉ lệ phần trăm các giá trị truthy (`true` / `1`) | `checkout_success_rate` — tỉ lệ đơn hàng tạo thành công có `orderId` hợp lệ |
| **`Counter`** | Tổng cộng dồn tích lũy suốt bài test | `pool_exhausted_errors` — đếm chính xác số lần gặp `HTTP 503` |
| **`Gauge`** | Lưu giá trị tức thời (min, max, latest) | `server_heap_used_mb` — ghi nhận mức RAM hiện tại từ `/metrics` |

### Mẫu áp dụng Tags & Custom Metrics

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

export const checkoutDuration = new Trend('checkout_duration', true);
export const checkoutSuccessRate = new Rate('checkout_success_rate');
export const serviceUnavailableCount = new Counter('http_503_errors');

export function runCheckout(baseUrl) {
  const payload = JSON.stringify({ productId: 'sku-101', quantity: 1 });
  const res = http.post(`${baseUrl}/api/checkout`, payload, {
    headers: { 'Content-Type': 'application/json' },
    tags: { endpoint: 'checkout' }, // Tag giúp lọc threshold riêng cho từng API
  });

  checkoutDuration.add(res.timings.duration);
  if (res.status === 503) {
    serviceUnavailableCount.add(1);
  }

  const ok = check(res, {
    'checkout status is 200 or 201': (r) => r.status === 200 || r.status === 201,
  });
  checkoutSuccessRate.add(ok);
}
```

---

## 4. Thresholds như một CI Quality Gate tự động

**Thresholds** là cơ chế biến bảng SLO ở [Chương 02](./02-workload-modeling-and-slo.md) thành **mã thực thi kiểm duyệt tự động (Pass/Fail Policy)**.

Khi bất kỳ điều kiện nào trong `options.thresholds` bị vi phạm, k6 sẽ:
1. Đánh dấu rõ dấu `✗` ngay bên cạnh metric vi phạm trên báo cáo đầu ra.
2. Thoát tiến trình với **Exit Code `99`** (thay vì `0`), khiến bước CI trong GitHub Actions (`.github/workflows/verify.yml`) tự động báo đỏ và chặn merge/deploy!

```javascript
export const options = {
  thresholds: {
    // 1. SLO tổng thể trên toàn hệ thống
    http_req_duration: ['p(95)<250', 'p(99)<500'],

    // 2. SLO chi tiết theo Tag của từng Endpoint
    'http_req_duration{endpoint:browse}': ['p(95)<150'],
    'http_req_duration{endpoint:search}': ['p(95)<200'],
    'http_req_duration{endpoint:checkout}': ['p(95)<250'],

    // 3. Ngưỡng độ tin cậy với cơ chế ngắt sớm khi hệ thống sập nặng
    http_req_failed: [
      {
        threshold: 'rate<0.01',
        abortOnFail: true,
        delayAbortEval: '15s', // Chờ 15s warm-up trước khi kích hoạt abort sớm
      },
    ],

    // 4. Ngưỡng trên Custom Metrics nghiệp vụ
    checkout_success_rate: ['rate>0.99'],
  },
};
```

> [!TIP]
> **Luôn kết hợp `abortOnFail: true` với `delayAbortEval` trong Stress/Soak Test:**
> Nếu hệ thống bị `pool_exhaust` sập ngay từ phút thứ 2 của một bài Soak Test kéo dài 1 tiếng, `abortOnFail` giúp dừng bài test sớm để tiết kiệm tài nguyên CI và bảo vệ môi trường staging. Trong khi đó `delayAbortEval: '15s'` tránh việc 1 lỗi nhỏ trong giai đoạn khởi động (cold start) ngắt oan cả bài test.

---

## 5. Custom Reporting với `handleSummary()`

Mặc định k6 chỉ in kết quả ra màn hình terminal (stdout). Trong quy trình CI/CD chuyên nghiệp, chúng ta sử dụng hook **`handleSummary(data)`** để xuất đồng thời nhiều định dạng artifact:

1. **Standard Console Output (`stdout`):** Để developer đọc nhanh trực tiếp trong terminal hoặc CI log.
2. **Structured JSON (`results/summary.json`):** Làm đầu vào chuẩn hóa cho công cụ phân tích [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs) và lưu trữ so sánh xu hướng (trend comparison) giữa các bản phát hành.
3. **Markdown Summary (`results/summary.md`):** Ghi trực tiếp vào `$GITHUB_STEP_SUMMARY` của GitHub Actions để mọi người xem bảng SLO mà không cần tải file log về máy.

```javascript
export function handleSummary(data) {
  return {
    stdout: formatConsoleSummary(data),
    'results/k6-summary.json': JSON.stringify(data, null, 2),
  };
}
```

> [!NOTE]
> Trong repository này, bạn có thể chạy [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs) trên tệp JSON xuất ra từ k6 hoặc từ [`scripts/local-load-runner.mjs`](../scripts/local-load-runner.mjs) để tự động kiểm tra trạng thái PASS/FAIL theo SLO và in báo cáo Markdown nhất quán.

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| [02 — Workload Modeling & SLO](./02-workload-modeling-and-slo.md) | [README](../README.md) | [04 — Senior QA Bottleneck Diagnosis](./04-bottleneck-diagnosis.md) |
