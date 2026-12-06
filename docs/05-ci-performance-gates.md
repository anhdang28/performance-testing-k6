# 05 — CI/CD Performance Gates & Managing Shared-Runner Variance

> **Mục tiêu chương này:** Thiết kế chiến lược tích hợp `k6` vào GitHub Actions một cách thực dụng và bền vững — tách bạch **PR Smoke Gate** (nhanh, ổn định) với **Nightly Load Regression** (chuyên sâu), giải quyết triệt để bài toán nhiễu **Noisy-Neighbor Variance** trên shared CI runners, và tổ chức Artifact Retention + GitHub Step Summary chuyên nghiệp.

---

## 1. Chiến lược phân tầng Performance Gates trong CI/CD

Một sai lầm rất phổ biến khi áp dụng *Shift-Left Performance Testing* là cố gắng nhét một bài Load Test 20 phút vào mỗi Pull Request. Hậu quả: pipeline chậm, developer khó chịu, runner bị nghẽn và đội ngũ nhanh chóng tắt luôn job kiểm thử hiệu năng!

Thay vào đó, hãy áp dụng mô hình **3 tầng Performance Gates**:

```mermaid
flowchart LR
    subgraph Tier1["Tier 1: PR / Push Gate (.github/workflows/verify.yml)"]
        T1A["npm test & validate-repo.mjs"] --> T1B["Start MiniShop Target App"]
        T1B --> T1C["k6 run k6/smoke.js (Fast Sanity & Error Gate)"]
    end

    subgraph Tier2["Tier 2: Nightly Regression (Scheduled CI)"]
        T2A["Deploy to Dedicated Staging"] --> T2B["k6/load.js & k6/stress.js"]
        T2B --> T2C["Compare Trend vs 7-Day Baseline"]
    end

    subgraph Tier3["Tier 3: Pre-Release / Flash Sale Readiness"]
        T3A["Production-like Cluster"] --> T3B["k6/spike.js & k6/soak.js"]
        T3B --> T3C["Go/No-Go Performance Report & Sign-Off"]
    end

    Tier1 --> Tier2
    Tier2 --> Tier3
```

| Tầng Pipeline | Thời điểm kích hoạt | Kịch bản chạy | Môi trường | Mục tiêu chính | Thời lượng |
| :--- | :--- | :--- | :--- | :--- | :---: |
| **Tier 1 — PR Gate** | Mỗi Pull Request & Push lên `main` | [`tests/perf-harness.test.mjs`](../tests/perf-harness.test.mjs), [`scripts/validate-repo.mjs`](../scripts/validate-repo.mjs), [`k6/smoke.js`](../k6/smoke.js) | GitHub-hosted runner (`ubuntu-latest`) | Chặn lỗi kịch bản, lỗi HTTP `5xx`, regression hiệu năng nghiêm trọng | **1 – 2 phút** |
| **Tier 2 — Nightly Regression** | Hàng đêm (cron `0 2 * * *`) | [`k6/load.js`](../k6/load.js), [`k6/stress.js`](../k6/stress.js) | Dedicated Staging (tài nguyên cố định) | Phát hiện sớm **latency drift** (+15%–20% so với baseline tuần trước) | 15 – 30 phút |
| **Tier 3 — Pre-Release / Event** | Trước release lớn / Flash Sale | [`k6/spike.js`](../k6/spike.js), [`k6/soak.js`](../k6/soak.js) | Production-like Staging | Xác nhận năng lực chịu tải 5x–10x và không có `memory_leak` | 1 – 4 giờ |

---

## 2. Bài toán Noisy-Neighbor Variance trên Shared CI Runners

Các máy ảo dùng chung như GitHub-hosted `ubuntu-latest` chạy trên hạ tầng đa thuê bao (multi-tenant VMs) nơi CPU, I/O đĩa và mạng được chia sẻ giữa nhiều job khác nhau cùng lúc. Hiện tượng này gọi là **Noisy-Neighbor Variance**.

### Tại sao đặt Absolute Millisecond Gate quá chặt trên Shared CI sẽ gây Flaky Pipeline?

Giả sử trên máy local khỏe mạnh, `MiniShop` đạt `p95 = 35 ms`. Nếu bạn đặt threshold trong PR Gate trên `ubuntu-latest` là `http_req_duration: ['p(95)<50']`:
- Sáng thứ Hai, host VM rảnh → CI chạy ra `38 ms` → **PASS**.
- Chiều thứ Ba, một tenant khác trên cùng máy chủ vật lý đang build Docker nặng → CPU bị CPU-steal 25% → CI chạy ra `78 ms` dù code **không hề thay đổi một dòng nào** → **FALSE FAIL!**

Khi CI báo đỏ giả 3 lần liên tiếp, developer sẽ mất niềm tin vào QA Performance Gate và yêu cầu gỡ bỏ nó.

> [!IMPORTANT]
> **Nguyên tắc vàng khi đặt Threshold theo môi trường:**
> - Trên **Shared CI Runner (`verify.yml`)**: Hãy kiểm tra nghiêm ngặt **Độ tin cậy (`http_req_failed < 0.01`, `checks > 0.99`)** và dùng **ngưỡng latency bảo vệ rộng (Sanity Guardrail, ví dụ `p(95) < 500ms`)** để bắt các lỗi nghiêm trọng (như quên index gây chậm hàng giây hoặc infinite loop), *không* dùng shared runner để đo benchmark từng millisecond!
> - Trên **Dedicated Staging (Nightly/Pre-Release)**: Môi trường có tài nguyên cô lập (dedicated CPU/RAM, DB ổn định) mới là nơi áp dụng **SLO chặt (`p95 < 150ms–250ms`)** và **Baseline Trend Comparison** (so sánh `p95` hiện tại với trung bình động 7 ngày gần nhất, cảnh báo khi lệch > +20%).

### Ma trận cấu hình Gate theo Môi trường

| Môi trường | Loại Threshold phù hợp | Ví dụ `http_req_failed` | Ví dụ `http_req_duration` | Xử lý khi vượt ngưỡng |
| :--- | :--- | :---: | :---: | :--- |
| **Local Dev** (`npm run load:local`) | Quick feedback & Fault lab | `< 1%` | So sánh tương đối giữa `none` vs `slow_db` | Cảnh báo trên terminal |
| **Shared CI (`verify.yml`)** | Smoke & Structural Gate | **`< 1%` (Bắt buộc)** | Sanity guardrail rộng (ví dụ `p(95)<500`) | **Fail PR build** (exit code `99`) |
| **Dedicated Staging (Nightly)** | SLO & Regression Trend Gate | **`< 1%` (Bắt buộc)** | SLO chuẩn `MiniShop` + Delta `< +15%` vs baseline | Fail job + gửi alert Slack/Issue |

---

## 3. Giải phẫu Workflow [`.github/workflows/verify.yml`](../.github/workflows/verify.yml)

Workflow CI trong repository này minh họa đầy đủ một quy trình xác minh tự động khép kín cho hệ thống kiểm thử hiệu năng:

1. **Checkout & Setup Node.js 22+:** Thiết lập runtime chuẩn cho target app và bộ công cụ kiểm thử.
2. **Automated Harness & Repo Integrity Verification:**
   - Chạy `npm test` ([`tests/perf-harness.test.mjs`](../tests/perf-harness.test.mjs)) để xác nhận [`target-app/server.mjs`](../target-app/server.mjs), cả 4 chế độ fault injection (`none`, `slow_db`, `pool_exhaust`, `memory_leak`), [`scripts/local-load-runner.mjs`](../scripts/local-load-runner.mjs), và [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs) đều hoạt động chính xác.
   - Chạy [`scripts/validate-repo.mjs`](../scripts/validate-repo.mjs) để kiểm tra cấu trúc thư mục, tính hợp lệ của kịch bản và không có liên kết gãy trong tài liệu.
3. **Install Real `k6` Binary:** Cài đặt công cụ `k6` chính thức trên runner (chạy thật chứ không giả lập).
4. **Boot Target App & Readiness Probe:** Khởi động [`target-app/server.mjs`](../target-app/server.mjs) dưới nền và dùng vòng lặp chờ `/health` trả về `200 OK` trước khi bắn tải (tránh race condition khiến các request đầu bị `connection refused`).
5. **Execute Real `k6` Smoke Gate:** Chạy `k6 run k6/smoke.js` với xuất summary JSON. Nếu bất kỳ threshold nào vi phạm, k6 trả exit code `99` và chặn pipeline ngay lập tức.
6. **Analyze, Publish Step Summary & Upload Artifacts:** Chạy [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs) để chuyển JSON thành bảng đánh giá SLO, đẩy lên **GitHub Actions Step Summary** (`$GITHUB_STEP_SUMMARY`) và lưu artifact kết quả kèm bước dọn dẹp tiến trình server nền (`if: always()`).

> [!TIP]
> **Luôn có bước `Readiness Probe` và `Cleanup (if: always())` trong CI:**
> Không bao giờ dùng `sleep 5` mù quáng sau khi khởi động server nền trong CI — hãy poll `/health` với timeout tối đa (ví dụ tối đa 15 giây, mỗi giây kiểm tra 1 lần). Và luôn đặt `if: always()` cho bước tắt server nền & upload artifacts để ngay cả khi k6 fail (exit code `99`), bạn vẫn có trọn vẹn file JSON & log để điều tra nguyên nhân!

---

## 4. Artifact Retention, Step Summary & Quản trị Threshold

### 4.1. Artifact Retention & So sánh Xu hướng
Mỗi lần chạy CI nên lưu lại bộ artifact gồm:
- `k6-summary.json`: Dữ liệu thô phục vụ đối chiếu lịch sử (retention 14–30 ngày trên GitHub Actions, hoặc đẩy sang time-series DB như Prometheus / InfluxDB / Grafana Cloud k6 nếu chạy Nightly).
- `perf-report.md`: Báo cáo phân tích SLO đã được định dạng sẵn từ [`scripts/analyze-results.mjs`](../scripts/analyze-results.mjs).
- Snapshot `server-metrics.json`: Trạng thái `/metrics` của `MiniShop` ngay trước và sau khi chạy tải (đặc biệt hữu ích để xem độ tăng `heapUsedMB`).

### 4.2. Kỷ luật quản trị Threshold (Chống hiện tượng "Threshold Drift")

Một bẫy văn hóa kỹ thuật rất hay gặp: mỗi lần tính năng mới làm `p95` tăng thêm 30 ms khiến CI đỏ, ai đó lại mở PR sửa threshold từ `200 ms → 250 ms → 350 ms → 600 ms` cho "xanh build". Sau 6 tháng, ứng dụng chậm gấp 3 lần nhưng CI vẫn xanh 100%!

**Quy tắc quản trị của Staff QA:**
- Mọi thay đổi nới lỏng `thresholds` trong thư mục `k6/` phải yêu cầu **CODEOWNERS approval** từ QA Lead / SRE.
- Phải kèm bằng chứng lý do nghiệp vụ (ví dụ: bổ sung bước kiểm tra gian lận thanh toán bắt buộc mất thêm 40 ms được Product Owner phê duyệt), không bao giờ nới lỏng chỉ để che giấu một regression chưa được tối ưu.

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| [04 — Senior QA Bottleneck Diagnosis](./04-bottleneck-diagnosis.md) | [README](../README.md) | [06 — Sample Performance Report](./06-sample-performance-report.md) |
