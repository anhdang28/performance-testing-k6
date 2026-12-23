# Performance Testing with k6 — MiniShop E-Commerce Lab

[![CI Verification](https://github.com/anhdang28/performance-testing-k6/actions/workflows/verify.yml/badge.svg)](https://github.com/anhdang28/performance-testing-k6/actions/workflows/verify.yml)
[![k6](https://img.shields.io/badge/load%20testing-k6-7D64FF?logo=k6&logoColor=white)](https://k6.io/)
[![Visual Maps](https://img.shields.io/badge/Visual%20Maps-Hero%20%2B%205%20SVG%20Maps-7c3aed)](#bản-đồ-kiến-trúc--hình-ảnh-minh-họa-visual-maps)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

![Performance Engineering, Grafana k6 Load Testing and Bottleneck Diagnosis Banner](./assets/hero-performance-testing-banner.jpg)

> **Bộ thực hành Performance Engineering & Load Testing chuẩn Production dành cho QA Engineer**, xây dựng xoay quanh hệ thống thương mại điện tử mô phỏng **`MiniShop`**. Từ thiết kế Workload Modeling, `SharedArray` data pool, Multi-Scenario + Per-Endpoint SLOs, gắn nhãn dữ liệu `X-Perf-Run-Id` kèm `teardown()` dọn dẹp an toàn, chẩn đoán 4 loại bottleneck kinh điển cho đến tích hợp Performance Gate vào GitHub Actions CI.

---

## Tại sao Repository này tồn tại?

Phần lớn kiểm thử tự động (Unit, API, E2E) chỉ trả lời câu hỏi: *"Hệ thống có chạy đúng với **1 người dùng** hay không?"*. Trong thực tế sản xuất — đặc biệt vào các đợt **Flash Sale** khi lưu lượng tăng gấp 5x–10x — hệ thống thường không chết vì sai logic nghiệp vụ, mà sụp đổ vì:

- Truy vấn cơ sở dữ liệu thiếu index làm **Tail Latency (`p95`/`p99`)** tăng vọt dù **Average Latency** trông vẫn "bình thường".
- **DB Connection Pool** cạn kiệt dưới áp lực đồng thời, trả về hàng loạt lỗi `HTTP 503 Service Unavailable`.
- **Memory Leak** âm thầm tích tụ qua nhiều giờ chạy ổn định (Smoke và Load test đều xanh, nhưng Production crash lúc nửa đêm).
- Kịch bản tải sai mô hình (dùng Closed Workload thay vì Open Workload) gây ra lỗi **Coordinated Omission**, che giấu hoàn toàn độ trễ hàng đợi thực tế.
- Thiếu quy trình **Pre-Flight**, không dùng `SharedArray` làm tràn RAM Load Generator, hoặc không dọn dẹp dữ liệu synthetic sau khi test làm ô nhiễm môi trường Staging.

Repository này cung cấp một **phòng thí nghiệm khép kín, tái lập 100%** (reproducible lab) giúp QA Engineer có thể clone và áp dụng trực tiếp mẫu kịch bản vào dự án thật với **Fault Injection**, **Authenticated Multi-Scenario Load**, **Scoped Teardown Cleanup** và **Server-side Telemetry (`/metrics`)**.

---

## Bản đồ Kiến trúc & Hình ảnh Minh họa (Visual Maps)

![Bản đồ 5 Hình dạng Tải và Lộ trình Performance Testing k6](./assets/map-01-five-load-profiles-and-roadmap.svg)

| Bản đồ trực quan (`assets/`) | Phạm vi minh họa | Xem trực tiếp trong chương |
| :--- | :--- | :--- |
| **[map-01-five-load-profiles-and-roadmap.svg](./assets/map-01-five-load-profiles-and-roadmap.svg)** | 5 đồ thị hình dạng tải (**Smoke · Load · Stress · Spike · Soak**) & lộ trình 7 chương + 6 script k6 | [Chương 01](./docs/01-performance-testing-for-qa.md) |
| **[map-02-average-lie-percentiles-and-littles-law.svg](./assets/map-02-average-lie-percentiles-and-littles-law.svg)** | Ví dụ số học **Average Lie (`128ms`) vs `p95`/`p99` (`1,800ms`)**, **Little's Law** & phân tầng **SLI / SLO / SLA** | [Chương 02](./docs/02-workload-modeling-and-slo.md) |
| **[map-03-closed-vs-open-workload-coordinated-omission.svg](./assets/map-03-closed-vs-open-workload-coordinated-omission.svg)** | So sánh **Closed Workload (`ramping-vus`)** vs **Open Workload (`constant-arrival-rate`)** chống **Coordinated Omission** & vòng đời 4 giai đoạn k6 | [Chương 03](./docs/03-k6-architecture-and-thresholds.md) |
| **[map-04-four-bottleneck-diagnosis-curves.svg](./assets/map-04-four-bottleneck-diagnosis-curves.svg)** | Ma trận chẩn đoán 2 chiều (**Client k6 ↔ Server `/metrics`**) cho `slow_db`, `pool_exhaust`, `memory_leak` & **Load Generator Saturation Trap** | [Chương 04](./docs/04-bottleneck-diagnosis.md) |
| **[map-05-multi-scenario-preflight-and-ci-gate.svg](./assets/map-05-multi-scenario-preflight-and-ci-gate.svg)** | Kiến trúc **`k6/multi-scenario.js`** (`SharedArray`, 3 scenarios, Per-Endpoint SLO, `X-Perf-Run-Id` cleanup), **Pre-Flight 6 điểm** & **Kill-Switch** | [Chương 07](./docs/07-pre-flight-and-production-runbook.md) |

---

## Kiến trúc hệ thống thực hành

```mermaid
flowchart LR
    subgraph LoadGen["Load Generation Layer"]
        DATA["SharedArray Data Pool (k6/data/users.json + skus.json)"]
        K6["6 k6 Scripts (smoke / load / stress / spike / soak / multi-scenario)"]
        LOCAL["Local Load Runner (scripts/local-load-runner.mjs)"]
        DATA --> K6
    end

    subgraph Target["MiniShop Target App (target-app/server.mjs)"]
        AUTH["Auth & Cleanup (/api/auth/login + /qa/perf-cleanup)"]
        API["REST API (Browse / Search / Checkout + X-Perf-Run-Id)"]
        FAULT["Fault Modes (none / slow_db / pool_exhaust / memory_leak)"]
        METRICS["Telemetry Endpoint (/metrics + syntheticOrderCount)"]
        AUTH --> API
        API --> FAULT
        FAULT --> METRICS
    end

    subgraph Gate["Analysis & Quality Gate"]
        THRESH["Per-Endpoint k6 Thresholds & SLO Gate"]
        ANALYZER["Result Analyzer (scripts/analyze-results.mjs)"]
        CI["GitHub Actions CI (.github/workflows/verify.yml)"]
        THRESH --> ANALYZER
        ANALYZER --> CI
    end

    K6 --> AUTH
    K6 --> API
    LOCAL --> API
    API --> THRESH
    METRICS --> ANALYZER
```

> [!NOTE]
> **Minh bạch về môi trường chạy (Local Load Runner vs Real `k6` trong CI):**
> Repository này tách bạch rõ 2 chế độ thực thi để bạn luôn kiểm chứng được code kể cả trên máy chưa cài sẵn binary `k6`:
> 1. **Local Load Runner ([`scripts/local-load-runner.mjs`](scripts/local-load-runner.mjs))**: Bộ chạy tải nhẹ viết bằng các module tích hợp sẵn của Node.js 22+ (`node:http`, `node:perf_hooks`), dùng để chạy nhanh 10 bài test xác minh ([`tests/perf-harness.test.mjs`](tests/perf-harness.test.mjs)), kiểm chứng các chế độ Fault Injection, Auth + Scoped Cleanup và sinh báo cáo local bằng `npm run load:local`.
> 2. **Real `k6` Execution ([`.github/workflows/verify.yml`](.github/workflows/verify.yml))**: GitHub Actions CI cài đặt binary **k6 chính thức**, khởi chạy [`target-app/server.mjs`](target-app/server.mjs) và chạy thật cả [`k6/smoke.js`](k6/smoke.js) lẫn [`k6/multi-scenario.js`](k6/multi-scenario.js) (`CI_SMOKE=1`) để kiểm duyệt Per-Endpoint SLO Thresholds và xuất báo cáo vào Step Summary.

---

## Lộ trình Tài liệu Chuyên sâu (7 Chương)

Tài liệu được thiết kế theo lộ trình từ nền tảng đến chẩn đoán và vận hành cấp độ Senior/Staff QA, kết hợp lý thuyết chuẩn quốc tế, công thức tính toán thực tế và runbook thực chiến:

| # | Tài liệu | Trọng tâm kiến thức |
| :--- | :--- | :--- |
| 01 | [Performance Testing Foundations for QA](docs/01-performance-testing-for-qa.md) | So sánh 5 loại test (*Smoke, Load, Stress, Spike, Soak*), tại sao Average nói dối còn `p50/p95/p99` nói thật (ví dụ số học), Little's Law, Think Time (`sleep()`), Interview Takeaways. |
| 02 | [Workload Modeling & SLI / SLO / SLA](docs/02-workload-modeling-and-slo.md) | Quy đổi lưu lượng kinh doanh & hệ số Flash Sale 5x–10x thành VUs/RPS, phân bổ tải `MiniShop` (70/20/10), phân biệt SLI/SLO/SLA, Error Budget, Anti-Patterns. |
| 03 | [k6 Architecture, Executors & Thresholds](docs/03-k6-architecture-and-thresholds.md) | Kiến trúc k6, Closed Workload (`ramping-vus`) vs Open Workload (`constant-arrival-rate`), cái bẫy **Coordinated Omission**, Custom Metrics (`Trend`/`Rate`/`Counter`), Thresholds Gate & `handleSummary`. |
| 04 | [Senior QA Bottleneck Diagnosis](docs/04-bottleneck-diagnosis.md) | Đối chiếu metrics phía k6 với `/metrics` phía server để bắt đúng 4 bệnh: `slow_db`, `pool_exhaust` (`503`), `memory_leak` khi Soak, và **Load Generator Saturation Trap**. |
| 05 | [CI Performance Gates & Runner Variance](docs/05-ci-performance-gates.md) | Tích hợp `k6` vào GitHub Actions (`verify.yml`), phân tầng PR Smoke Gate vs Nightly Regression, xử lý nhiễu **Noisy-Neighbor** trên shared runners, Artifacts & Step Summary. |
| 06 | [Sample Performance Report — MiniShop](docs/06-sample-performance-report.md) | Báo cáo kiểm thử hiệu năng mẫu chuẩn production (**Before vs After**): đối chiếu Baseline vs `slow_db` vs `pool_exhaust`, bảng điểm SLO, rủi ro tồn đọng & Human Sign-Off. |
| 07 | [Pre-Flight Checklist & Production Runbook](docs/07-pre-flight-and-production-runbook.md) | Runbook thực chiến trước giờ chạy tải: SRE/WAF/Alert Pre-Flight, kiểm tra Load Generator (`ulimit -n`, `SharedArray`), gắn nhãn `X-Perf-Run-Id` & `teardown()` cleanup + SQL check, và tiêu chí Kill-Switch dừng khẩn cấp. |

---

## Danh mục 6 Kịch bản k6 (`k6/`) & `SharedArray` Data Pool

Tất cả kịch bản dùng chung thư viện [`k6/lib/helpers.js`](k6/lib/helpers.js) đã tích hợp **`SharedArray`** (từ `k6/data`) đọc dữ liệu một lần duy nhất cho mọi VU từ [`k6/data/users.json`](k6/data/users.json) (10 synthetic buyers) và [`k6/data/skus.json`](k6/data/skus.json) (10 seeded SKUs):

| Script | Loại kiểm thử | Mục tiêu chính | Workload & SLO Highlights |
| :--- | :--- | :--- | :--- |
| [`k6/smoke.js`](k6/smoke.js) | **Smoke Test** | Xác minh hệ thống & kịch bản tải hoạt động ổn định dưới tải tối thiểu trước khi chạy tải lớn hoặc làm PR Gate trong CI. | Tải nhỏ cố định (2 VUs, 5s). |
| [`k6/load.js`](k6/load.js) | **Load Test** | Xác nhận `MiniShop` đáp ứng đầy đủ SLO ở mức tải ngày thường & giờ cao điểm. | `ramping-vus`: Ramp-up → Steady State → Ramp-down. |
| [`k6/stress.js`](k6/stress.js) | **Stress Test** | Đẩy tải vượt ngưỡng thiết kế theo từng bậc thang để tìm **Breaking Point** và quan sát cơ chế suy thoái (graceful degradation vs crash). | Ramping stages tăng dần vượt peak. |
| [`k6/spike.js`](k6/spike.js) | **Spike Test** | Mô phỏng lưu lượng **Flash Sale** nhảy vọt đột ngột (5x–10x trong vài giây) và kiểm tra khả năng tự hồi phục sau đỉnh. | Baseline → Sudden Surge → Recovery. |
| [`k6/soak.js`](k6/soak.js) | **Soak / Endurance Test** | Duy trì tải ổn định bằng Open Workload để phát hiện suy giảm tài nguyên chậm như **Memory Leak** và tránh Coordinated Omission. | `constant-arrival-rate` + lấy mẫu `/metrics` định kỳ. |
| [`k6/multi-scenario.js`](k6/multi-scenario.js) | **Multi-Scenario Production Template** | Chạy song song 3 luồng tải độc lập (`browse_catalog` `ramping-vus` 70%, `checkout_flow` `constant-arrival-rate` 25% có JWT Bearer + `X-Perf-Run-Id`, `health_canary` 1 VU) kèm `setup()` auth pool và `teardown()` dọn sạch đơn hàng synthetic. | **Per-Endpoint SLO Thresholds**: `catalog p95<120ms`, `search p95<150ms`, `checkout p95<200ms / p99<350ms`, `health p95<50ms` (hỗ trợ `CI_SMOKE=1`). |

---

## MiniShop Target App, Auth/Cleanup & Chế độ Fault Injection

Ứng dụng mẫu [`target-app/server.mjs`](target-app/server.mjs) mô phỏng các API cốt lõi của sàn thương mại điện tử `MiniShop`:
- **Business APIs:** `GET /api/products`, `GET /api/search?q=...`, `POST /api/orders` (hỗ trợ tùy chọn `Authorization: Bearer <token>` và `X-Perf-Run-Id`)
- **Auth & Scoped Teardown APIs:** `POST /api/auth/login` (10 tài khoản synthetic `buyer-01@minishop.test` .. `buyer-10@minishop.test`), `POST /qa/perf-cleanup` (xóa chính xác đơn hàng theo `perfRunId`)
- **Telemetry APIs:** `GET /health`, `GET /metrics` (xuất `poolExhaustedCount`, `retainedLeakEntries`, `syntheticOrderCount`, `heapUsedMb`)

| `BOTTLENECK_MODE` | Mô phỏng sự cố thực tế | Triệu chứng kỳ vọng phía Client (k6) | Tín hiệu xác nhận tại `/metrics` |
| :--- | :--- | :--- | :--- |
| `none` | Trạng thái khỏe mạnh (Baseline tối ưu) | `p95`/`p99` thấp, `http_req_failed` = 0% | Latency thấp, pool ổn định, heap phẳng |
| `slow_db` | Truy vấn thiếu index / Full Table Scan | `p95`/`p99` tăng vọt, throughput giảm rõ rệt | Độ trễ DB query tăng cao bất thường (`45–95 ms`) |
| `pool_exhaust` | Cạn kiệt DB Connection Pool dưới tải đồng thời | Tỉ lệ lỗi `HTTP 503` tăng mạnh tại điểm gãy | `activeDbConnections` chạm `maxDbConnections`, `poolExhaustedCount` tăng |
| `memory_leak` | Rò rỉ bộ nhớ (unbounded cache / retained refs) | Ban đầu bình thường, sau xuất hiện gai latency (GC) | `retainedLeakEntries` & `heapUsedMb` tăng đơn điệu theo thời gian |

---

## Quickstart (Chạy thử trong 2 phút)

### Yêu cầu môi trường
- **Node.js 22+** (khuyên dùng bản LTS 22 trở lên — sử dụng các module chuẩn tích hợp sẵn, không cần cài thêm gói npm phụ thuộc ngoài).
- **k6** (khuyến nghị cài đặt để chạy trực tiếp các kịch bản trong `k6/` — xem hướng dẫn tại [grafana.com/docs/k6/latest/set-up/install-k6](https://grafana.com/docs/k6/latest/set-up/install-k6/)).

### 1. Chạy bộ kiểm thử xác minh Harness (10 tests) & cấu trúc Repo

```bash
npm test
```

Lệnh này chạy trình kiểm tra toàn vẹn [`scripts/validate-repo.mjs`](scripts/validate-repo.mjs) và toàn bộ 10 test case (`PERF-01` .. `PERF-10`) trong [`tests/perf-harness.test.mjs`](tests/perf-harness.test.mjs) (bao gồm xác minh Auth, `X-Perf-Run-Id`, `/qa/perf-cleanup`, `SharedArray`, Multi-Scenario và 4 chế độ Fault Injection).

### 2. Chạy Local Load Runner (không cần cài sẵn binary `k6`)

```bash
npm run load:local
```

Lệnh này tự động kích hoạt [`scripts/local-load-runner.mjs`](scripts/local-load-runner.mjs) để gửi tải mô phỏng tới `MiniShop`, thu thập `p50`/`p95`/`p99`, error rate và đánh giá SLO gate ngay tại máy local.

### 3. Chạy `k6` thật chống lại MiniShop Target App

Mở **Terminal 1** — khởi chạy ứng dụng `MiniShop` (mặc định `BOTTLENECK_MODE=none`, có thể đổi sang `slow_db`, `pool_exhaust`, hoặc `memory_leak`):

```bash
# Chế độ khỏe mạnh (Baseline)
node target-app/server.mjs

# Hoặc bật chế độ mô phỏng sự cố để thực hành chẩn đoán
BOTTLENECK_MODE=slow_db node target-app/server.mjs
```

Mở **Terminal 2** — chạy kịch bản `k6` mong muốn:

```bash
# 1. Smoke test nhanh xác minh kịch bản & target app
k6 run k6/smoke.js

# 2. Multi-Scenario chuẩn Production (3 scenarios song song + Per-Endpoint SLO + setup auth + teardown cleanup)
PERF_RUN_ID=local-demo-01 k6 run k6/multi-scenario.js

# 2b. Chế độ nhanh 5s cho kiểm thử CI cục bộ
CI_SMOKE=1 PERF_RUN_ID=local-ci-smoke k6 run k6/multi-scenario.js

# 3. Load / Stress / Spike / Soak tests
k6 run k6/load.js
k6 run k6/stress.js
k6 run k6/spike.js
k6 run k6/soak.js
```

> [!TIP]
> Sau khi chạy xong, bạn có thể dùng [`scripts/analyze-results.mjs`](scripts/analyze-results.mjs) để tổng hợp tệp kết quả JSON từ k6 hoặc local runner thành báo cáo đối chiếu SLO dạng bảng Markdown rõ ràng, đồng thời kiểm tra [Chương 07 — Pre-Flight & Production Runbook](docs/07-pre-flight-and-production-runbook.md) trước khi áp dụng lên Staging thật.

---

## Cấu trúc Thư mục Repository

```text
performance-testing-k6/
├── .github/
│   └── workflows/
│       └── verify.yml                         # CI workflow: validator + 10 tests + real k6 smoke & multi-scenario
├── assets/
│   ├── hero-performance-testing-banner.jpg    # Ảnh minh họa Performance Engineering & Grafana k6 (16:9)
│   ├── map-01-five-load-profiles-and-roadmap.svg
│   ├── map-02-average-lie-percentiles-and-littles-law.svg
│   ├── map-03-closed-vs-open-workload-coordinated-omission.svg
│   ├── map-04-four-bottleneck-diagnosis-curves.svg
│   └── map-05-multi-scenario-preflight-and-ci-gate.svg
├── docs/
│   ├── 01-performance-testing-for-qa.md
│   ├── 02-workload-modeling-and-slo.md
│   ├── 03-k6-architecture-and-thresholds.md
│   ├── 04-bottleneck-diagnosis.md
│   ├── 05-ci-performance-gates.md
│   ├── 06-sample-performance-report.md
│   └── 07-pre-flight-and-production-runbook.md # Pre-flight checklist, SharedArray, X-Perf-Run-Id & Kill-Switch
├── k6/
│   ├── data/
│   │   ├── users.json                         # 10 synthetic buyers loaded via k6 SharedArray
│   │   └── skus.json                          # 10 seeded MiniShop SKUs loaded via k6 SharedArray
│   ├── lib/
│   │   └── helpers.js                         # SharedArray loaders, auth pool, scoped cleanup, step helpers & metrics
│   ├── smoke.js                               # Smoke test (PR CI gate)
│   ├── load.js                                # Standard load test
│   ├── stress.js                              # Breaking-point stress test
│   ├── spike.js                               # Flash Sale surge & recovery test
│   ├── soak.js                                # Open-workload endurance test for memory leak detection
│   └── multi-scenario.js                      # 3 parallel scenarios + Per-Endpoint SLO thresholds + setup/teardown
├── scripts/
│   ├── local-load-runner.mjs                  # Zero-dependency Node.js load runner for local verification
│   ├── analyze-results.mjs                    # SLO evaluator & Markdown report generator
│   └── validate-repo.mjs                      # Repository integrity, Mermaid, JSON data & k6 script validator
├── target-app/
│   └── server.mjs                             # MiniShop HTTP server with auth, scoped cleanup, /metrics & 4 fault modes
├── tests/
│   └── perf-harness.test.mjs                  # 10 automated tests (PERF-01..PERF-10) verifying server, auth, cleanup & k6
└── README.md
```

---

## Bước tiếp theo

Bắt đầu từ [Chương 01 — Performance Testing Foundations for QA](docs/01-performance-testing-for-qa.md) để nắm vững nền tảng, hoặc đi thẳng tới [Chương 07 — Pre-Flight Checklist & Production Runbook](docs/07-pre-flight-and-production-runbook.md) và [`k6/multi-scenario.js`](k6/multi-scenario.js) nếu bạn đã sẵn sàng mang mẫu kiến trúc này vào dự án Staging thực tế.
