# 07 — Pre-Flight Checklist & Production Load Testing Runbook

![Bản đồ Kiến trúc Multi-Scenario k6, Pre-Flight Safety và Kill-Switch](../assets/map-05-multi-scenario-preflight-and-ci-gate.svg)

> **Tài liệu vận hành thực chiến cho QA Engineer:** Viết kịch bản k6 chạy mượt trên máy cá nhân mới chỉ đi được 50% chặng đường. 50% còn lại quyết định sự khác biệt giữa một bài kiểm thử chuyên nghiệp và một **sự cố sập Staging ngoài ý muốn** nằm ở kỷ luật **Pre-Flight**, kiểm soát **Load Generator**, gắn nhãn dữ liệu giả lập (`X-Perf-Run-Id`), quy trình dọn dẹp an toàn (`teardown()`), và bộ tiêu chí **Kill-Switch** dừng test khẩn cấp.

---

## 1. Pre-Flight Checklist (Trước khi bấm `k6 run` 30–60 phút)

Trước khi đổ tải lớn (Load / Stress / Spike / Soak) vào môi trường **Staging** hoặc **Pre-Production**, QA Engineer bắt buộc phải xác nhận hoàn tất 6 hạng mục sau cùng SRE/DevOps và Backend Lead:

| # | Hạng mục Pre-Flight | Việc cần xác minh cụ thể | Rủi ro nếu bỏ qua | Chủ trì xác nhận |
| :---: | :--- | :--- | :--- | :--- |
| 1 | **SRE / DevOps Approval & Calendar** | Thông báo rõ khung giờ bắt đầu/kết thúc, mức VUs/RPS tối đa và tên kênh chat điều phối (ví dụ `#perf-war-room`). | SRE tưởng hệ thống đang bị DDoS thật và kích hoạt incident khẩn cấp. | QA + SRE |
| 2 | **Staging Environment Isolation** | Xác nhận Staging không dùng chung database cluster, Redis, message broker hay NAT Gateway với Production hoặc môi trường UAT của team khác. | Bài Stress test làm cạn IOPS của DB dùng chung, gây ảnh hưởng chéo toàn công ty. | DevOps / SRE |
| 3 | **WAF / Cloudflare / Rate-Limiter Allowlist** | Cấu hình rule tạm thời allowlist IP của Load Generator hoặc header định danh (`X-Perf-Run-Id`) trên WAF / API Gateway (chỉ áp dụng ở Staging, có thời hạn tự hủy). | WAF chặn 95% request bằng `HTTP 403`/`429` — bạn đo hiệu năng WAF chứ không đo ứng dụng. | Security / SRE |
| 4 | **Mute Synthetic Alerts (PagerDuty / Slack)** | Bật **Maintenance Window** có thời hạn cho các cảnh báo Staging trên PagerDuty/Opsgenie/Slack (giữ nguyên dashboard Grafana/Datadog để quan sát trực tiếp). | Gây báo động giả (Alert Fatigue) đánh thức kỹ sư trực on-call giữa đêm. | SRE |
| 5 | **Database Backup / Snapshot** | Chụp snapshot hoặc xác nhận điểm khôi phục (Point-in-Time Recovery) cho Staging DB trước khi sinh hàng chục nghìn bản ghi synthetic orders. | Dữ liệu kiểm thử hỏng hoặc script cleanup lỗi không thể hoàn tác nhanh. | DBA / DevOps |
| 6 | **Disable Outbound Side Effects** | Xác nhận các dịch vụ gửi Email, SMS OTP, Push Notification, và Payment Webhook trên Staging đang trỏ vào **Sandbox / Sink** (không bắn ra đối tác thật). | Đốt sạch hạn mức phí SMS/Email hoặc kích hoạt cảnh báo gian lận từ cổng thanh toán. | Backend Lead |

> [!CAUTION]
> **Tuyệt đối không chạy Load / Stress / Spike Test trực tiếp trên Production** nếu chưa có kiến trúc cô lập dữ liệu (Shadow Traffic / Synthetic Tenant Isolation), kế hoạch Rollback được duyệt bởi CTO/VP Engineering và sự giám sát song song của SRE. Mọi bài test trong repository này được thiết kế để thực thi an toàn trên **Staging cô lập** hoặc **Local Lab**.

---

## 2. Load Generator Health & `SharedArray` Memory Hygiene

Một trong những sai lầm đắt giá nhất của kiểm thử hiệu năng là **Load Generator Saturation** (bản thân máy phát tải k6 hết CPU, RAM hoặc File Descriptors trước khi hệ thống đích kịp chạm ngưỡng — chi tiết xem thêm ở [Chương 04](./04-bottleneck-diagnosis.md)).

### 2.1. Checklist sức khỏe máy phát tải (Load Generator Node)

Trước và trong suốt quá trình chạy tải lớn, hãy kiểm tra 4 chỉ số hệ điều hành trên máy chạy `k6`:

| Tài nguyên | Ngưỡng an toàn bắt buộc | Lệnh kiểm tra nhanh trên Linux/macOS | Hành động nếu vi phạm |
| :--- | :--- | :--- | :--- |
| **CPU Utilization** | `< 80%` liên tục | `top` / `htop` / `mpstat 1` | Dừng test, tăng vCPU cho Load Generator hoặc chia tải phân tán (k6 Operator / multiple nodes). |
| **Available RAM** | Còn trống `≥ 25%` | `free -m` / `vm_stat` | Kiểm tra xem script có đọc JSON khổng lồ ngoài `SharedArray` không; giảm `discardResponseBodies` overhead. |
| **File Descriptors (`ulimit -n`)** | `≥ 65535` (tối thiểu gấp 4x số VUs mở kết nối đồng thời) | `ulimit -n` | Tăng giới hạn bằng `ulimit -n 65535` trước khi chạy `k6 run` để tránh lỗi `too many open files`. |
| **Ephemeral TCP Ports** | Không cạn port ở trạng thái `TIME_WAIT` | `ss -s` hoặc `netstat -an \| grep TIME_WAIT \| wc -l` | Bật HTTP Keep-Alive (mặc định bật trong k6), mở rộng `net.ipv4.ip_local_port_range` trên Linux. |

### 2.2. Quản lý bộ nhớ chuẩn Production với `k6/data` `SharedArray`

Trong kiến trúc k6, mỗi Virtual User (VU) chạy trong một JavaScript runtime độc lập. Nếu bạn nạp tệp danh sách tài khoản bằng `JSON.parse(open('../data/users.json'))` trực tiếp ở phạm vi toàn cục:

- Với tệp test data **10 MB** và **500 VUs**, k6 sẽ nhân bản mảng JSON đó **500 lần**, ngốn ngay **5 GB RAM** chỉ riêng cho dữ liệu đầu vào trước khi gửi request đầu tiên!

Giải pháp chuẩn mực đã được cài đặt sẵn trong [`k6/lib/helpers.js`](../k6/lib/helpers.js) sử dụng `SharedArray` từ module `k6/data` kết hợp kho dữ liệu mẫu [`k6/data/users.json`](../k6/data/users.json) và [`k6/data/skus.json`](../k6/data/skus.json):

```javascript
import { SharedArray } from 'k6/data';

// Dữ liệu được parse ĐÚNG 1 LẦN duy nhất trong bộ nhớ và chia sẻ read-only cho mọi VU
export const USERS = new SharedArray('minishop_users', () =>
  JSON.parse(open('../data/users.json')),
);

export const SKUS = new SharedArray('minishop_skus', () =>
  JSON.parse(open('../data/skus.json')),
);
```

> [!TIP]
> Với các bài Load/Stress không cần kiểm tra toàn văn response body ở các API đọc lớn, bạn có thể kết hợp thêm `discardResponseBodies: true` trong `options` (và chỉ truyền `responseType: 'text'` ở những request cần `res.json()`) để giảm thêm **30%–50% áp lực RAM và Garbage Collector** trên Load Generator.

---

## 3. Synthetic Test Data Tagging (`X-Perf-Run-Id`) & Safe Post-Test Cleanup

Chạy xong bài Load test rồi để lại **50.000 đơn hàng rác** trong Staging DB sẽ làm sai lệch báo cáo BI, phá vỡ test tự động E2E ngày hôm sau và làm phình kích thước bảng dữ liệu. Quy trình chuẩn trong [`k6/multi-scenario.js`](../k6/multi-scenario.js) giải quyết triệt để vấn đề này theo 3 bước khép kín:

1. **Pre-Authentication trong `setup()`:** Đăng nhập sẵn tập tài khoản synthetic buyers (`buyer-01@minishop.test` .. `buyer-10@minishop.test`) qua `POST /api/auth/login` một lần duy nhất thay vì gọi login lặp đi lặp lại trong vòng lặp checkout.
2. **Gắn nhãn định danh từng lần chạy (`X-Perf-Run-Id`):** Mọi request ghi dữ liệu (`POST /api/orders`) đều đính kèm header `X-Perf-Run-Id: <run-id>` (ví dụ `PERF_RUN_ID=staging-20261206-load01`). Server lưu vết `perfRunId` cùng bản ghi đơn hàng và phản ánh tổng số đơn synthetic tại `GET /metrics` (`syntheticOrderCount`).
3. **Dọn dẹp có phạm vi trong `teardown()`:** Ngay khi mọi scenario kết thúc (kể cả khi Threshold bị `FAIL`), k6 tự động gọi `teardown(data)` -> `POST /qa/perf-cleanup` với `{ perfRunId }` để xóa **đúng các đơn hàng của phiên chạy đó**, tuyệt đối không đụng tới dữ liệu của QA khác hay phiên chạy song song.

### Lệnh chạy thực tế có gắn nhãn & dọn dẹp tự động

```bash
# 1. Khởi chạy MiniShop Target Server ở Terminal 1
node target-app/server.mjs

# 2. Chạy kịch bản Multi-Scenario (3 scenarios song song + Per-Endpoint SLO + setup/teardown cleanup)
PERF_RUN_ID="qa-staging-$(date +%Y%m%d-%H%M%S)" \
BASE_URL="http://127.0.0.1:3000" \
k6 run k6/multi-scenario.js

# 3. Xác minh sau khi teardown() chạy xong: syntheticOrderCount phải trở về 0
curl -s http://127.0.0.1:3000/metrics | grep syntheticOrderCount
```

### Mẫu truy vấn SQL kiểm tra hậu kiểm trên Staging thực tế (PostgreSQL / MySQL)

Trên dự án thật sử dụng cơ sở dữ liệu quan hệ, sau khi `teardown()` hoàn tất, QA luôn chạy câu lệnh xác minh độc lập để chứng minh **0 bản ghi synthetic tồn dư**:

```sql
-- 1. Kiểm tra số lượng bản ghi còn sót theo đúng X-Perf-Run-Id
SELECT perf_run_id, COUNT(*) AS leftover_orders
FROM orders
WHERE perf_run_id = 'qa-staging-20261206-load01'
GROUP BY perf_run_id;

-- 2. (Chỉ dùng nếu teardown bị gián đoạn giữa chừng) Xóa có phạm vi theo perf_run_id & email synthetic
DELETE FROM order_items
WHERE order_id IN (
  SELECT id FROM orders WHERE perf_run_id = 'qa-staging-20261206-load01'
);

DELETE FROM orders
WHERE perf_run_id = 'qa-staging-20261206-load01'
  AND buyer_email LIKE '%@minishop.test';
```

---

## 4. Mid-Test Abort / Kill-Switch Criteria (Tiêu chí dừng test khẩn cấp)

Đừng bao giờ ngồi nhìn biểu đồ đỏ rực suốt 15 phút chỉ để "chờ test chạy hết cho đẹp báo cáo". Hãy thống nhất trước **Kill-Switch Criteria** với SRE để bấm `Ctrl+C` (hoặc dừng job CI) ngay lập tức khi một trong các ngưỡng sau bị phá vỡ:

| # | Tín hiệu nguy hiểm (Abort Trigger) | Ngưỡng kích hoạt dừng ngay | Lý do & Hậu quả nếu cố chạy tiếp |
| :---: | :--- | :--- | :--- |
| 1 | **Tỉ lệ lỗi 5xx / Connection Refused tăng vọt** | `http_req_failed > 5%` kéo dài liên tục `> 60 giây` *(trừ bài Stress test tìm breaking point đã được SRE cho phép trước)* | Hệ thống đích đã sập hoặc DB Connection Pool bị treo hoàn toàn; kéo dài chỉ sinh thêm log rác tràn ổ đĩa. |
| 2 | **Staging DB chạm trần tài nguyên** | DB CPU `> 90%` hoặc Active Connections `= 100%` kéo dài `> 2 phút` kèm replication lag tăng mạnh | Nguy cơ treo kết nối quản trị (admin lock-out) khiến DBA không thể SSH/query để cứu DB. |
| 3 | **Health Canary thất bại liên tục** | Kịch bản `health_canary` (`GET /health`) trả lỗi hoặc `p95 > 500 ms` trong `30 giây` liên tiếp | Event loop / thread pool của ứng dụng đã bị nghẽn cứng, liveness probe của Kubernetes sắp restart toàn bộ Pod. |
| 4 | **Load Generator bị bão hòa** | CPU Load Generator `> 85%` hoặc xuất hiện lỗi `dial: too many open files` | Toàn bộ số liệu `p95`/`p99` thu được từ thời điểm này trở đi đều sai lệch và vô giá trị phân tích. |
| 5 | **Rò rỉ tác động ra bên ngoài** | Xuất hiện alert ngoài Maintenance Window, lỗi `HTTP 429` từ đối tác thứ ba, hoặc spike lưu lượng email/SMS | Nguy cơ mất tiền thật hoặc làm sập tích hợp dùng chung với môi trường khác. |

> [!IMPORTANT]
> Khi buộc phải dừng khẩn cấp bằng `Ctrl+C` (SIGINT), k6 sẽ ngừng phát request mới nhưng có thể **bỏ qua `teardown()`** nếu bạn bấm `Ctrl+C` hai lần liên tiếp. Trong trường hợp đó, hãy chủ động gọi lại endpoint dọn dẹp thủ công ngay sau khi hệ thống ổn định:
> `curl -X POST http://127.0.0.1:3000/qa/perf-cleanup -H 'Content-Type: application/json' -d '{"perfRunId":"<your-run-id>"}'`

---

## 5. End-to-End Load Test Execution Runbook Flow

Biểu đồ dưới đây tóm tắt toàn bộ quy trình vận hành chuẩn từ khâu chuẩn bị Pre-Flight đến bước xác minh hậu kiểm dữ liệu sạch:

```mermaid
flowchart TD
    START["Start: Performance Test Request"] --> PRE["Pre-Flight Gate (SRE Approval / Isolation / WAF / Mute Alerts / DB Snapshot)"]
    PRE --> READY{"All Pre-Flight Checks Passed?"}
    READY -- "No" --> FIXPRE["Resolve Blockers & Reschedule Window"]
    FIXPRE --> PRE
    READY -- "Yes" --> LG["Verify Load Generator Health (CPU < 80% / ulimit -n >= 65535 / SharedArray)"]
    LG --> SETUP["k6 setup(): Authenticate Buyer Pool (POST /api/auth/login)"]
    SETUP --> EXEC["Run Parallel Scenarios (browse_catalog + checkout_flow + health_canary)"]
    EXEC --> MONITOR["Live Telemetry Watch (k6 Metrics + Server /metrics + DB CPU/Pool)"]
    MONITOR --> ABORT{"Kill-Switch Triggered?"}
    ABORT -- "Yes" --> STOP["Abort Immediately (Ctrl+C) & Notify #perf-war-room"]
    STOP --> MANUALCLEAN["Run Manual Scoped Cleanup (POST /qa/perf-cleanup)"]
    ABORT -- "No" --> DONE{"Test Duration Completed?"}
    DONE -- "No" --> MONITOR
    DONE -- "Yes" --> TEARDOWN["k6 teardown(): Scoped Cleanup by X-Perf-Run-Id"]
    MANUALCLEAN --> VERIFYDB["Verify Zero Leftover Synthetic Data (/metrics + SQL Check)"]
    TEARDOWN --> VERIFYDB
    VERIFYDB --> REPORT["Analyze Per-Endpoint SLOs & Publish Performance Report"]
```

---

| Trước | Mục lục | Tiếp theo |
| :--- | :---: | ---: |
| [06 — Sample Performance Report](./06-sample-performance-report.md) | [README](../README.md) | — |
