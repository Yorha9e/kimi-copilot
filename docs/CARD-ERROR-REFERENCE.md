# 卡片错误参考档案（kimi-copilot）

> 用途：通用监视台开发时的错误模式参考。每条记录：现象 / 根因 / 证据 / 处置 / 状态。
> 整理时间：2026-07-23。数据来源：真实生产环境（双 home、217 sessions、380 agents、~400MB wire.jsonl）。

---

## 已修复

### E1. 状态源热循环（connect / disconnect / 连接中 三态跳变）

- **现象**：卡片在 connect、disconnect、连接中 之间反复跳，无法正常使用。
- **根因**：前端状态机设计缺陷——健康探针**单次**失败（1.5s 超时）即 `es.close()` 拆连接 → 外层立即重新 discover → `view.clear()` 清空全部行 → 新建 EventSource 重收 280KB 全量 snapshot。下游服务（omkc-status）单线程事件循环在扫描期间秒级~分钟级阻塞，探针一超时就拆健康连接，重连又撞阻塞，形成热循环。叠加 Rust 侧 `discover` 200ms 单次探针（阻塞期判 null → 闪降级文案）。
- **证据**：netstat 观察卡片 WebView2 进程的 TCP 连接，修复前 TIME_WAIT 持续增长（频繁重连）。
- **处置**：kimi-copilot `d100681`——① 连续 3 次失败才拆连接（≈10s 迟滞窗）；② EventSource error 只改文案不参与 teardown（重连决策唯一归属健康探针）；③ 重连不清屏（snapshot 到达才替换）；④ 指数退避封顶 60s；⑤ Rust 探针 200ms→1s；⑥ Bus 半区同款 bug 一并修。
- **教训**：**重连必须带迟滞**；单次探针失败 ≠ 服务丢失；重连不要全量重建 UI；EventSource 自带重连与主动重连会打架，决策权要唯一。
- **状态**：已修复（netstat 实证 60s 零重连）。

### E2. omkc-status 扫描阻塞事件循环

- **现象**：服务启动后 2-3 分钟 HTTP 完全不响应（TCP 能连、无响应）；稳态期 /health 偶发 >15s 完全卡死（90s 45 次探测抓到 1 次），突破卡片 10s 迟滞窗引发 E1 残余跳动。
- **根因**：① 启动同步全量 pump——`scan()` 同步递归 + `readSync` 一次性读入整个 wire.jsonl（单文件最大 20MB，两 home ~400MB / 745 文件 / 48 万行）+ 每行 JSON.parse，全在事件循环线程；② fs.watch 回调风暴里同步执行全树 rescan，omkc 活跃写入时事件成串到达、全量扫描排队叠加，冻结事件循环十几秒。
- **证据**：真实数据复现（启动冻结 2.44s，生产放大到 2-3min）；/health 时序测量。
- **处置**：omkc-status `64338ae`——全异步分片（每 16 次 fs 操作 setImmediate 让出；tail 256KB 分块读）；扫描串行化 + 500ms/100ms 去抖（风暴塌缩成单次）；初始扫描期 /health 带 `scanning` 标志、/state 带 `scan` 进度字段；SSE 广播 50ms 窗口按 agent 合并。
- **教训**：**单线程服务的事件循环是最宝贵的资源**——任何"同步全量"在真实数据量下都是定时炸弹；watch 回调里禁止做全量工作；fold 要增量（本项目 fold 本来就是 O(1) 增量，不是阻塞源）。
- **状态**：已修复（/health 全程 <25ms，20/20 测试）。

### E3. SSE 首帧永不发出（status-export）

- **现象**：omkc 内嵌 SSE（status-export）客户端 fetch 永不 resolve。
- **根因**：`writeHead` 后无 body 时响应头不立即发出——需 `res.flushHeaders()`；另 `req.on('close')` 在无 body 的 GET 完成后立即触发导致客户端被秒踢，应改用 `res.on('close')`。
- **状态**：已修复（omkc `016bc19b6`）。

### E4. Tauri 构建缓存嵌旧绝对路径

- **现象**：项目目录搬迁后 `tauri build` 失败（`failed to read plugin permissions ... <旧路径>`）。
- **根因**：`src-tauri/target` 整体搬迁，tauri-build 缓存嵌入旧绝对路径。
- **处置**：删除 `target/release/build/tauri-*` 缓存目录后增量重建。
- **状态**：已修复（一次性）。

### E5. 卡片无限 "connecting"（moamcp web 卡片）

- **现象**：浏览器卡片一直 connecting 不进下一步。
- **根因**：SSE 连接成功但长时间无 `task_initialized` 事件（任务不存在/Bus 无数据），前端无超时态。
- **处置**：moamcp `ff94ebc`——3 秒无事件转 `waiting` 态并显示原因 + 返回任务选择器链接。
- **状态**：已修复。

---

## 未修复 / 留档观察

### O1. Bus 半区 bus lost ⇄ connected 反复横跳 + 偶发"等待 bus"

- **现象**（2026-07-23 用户报告）：E1/E2 修复、agent 状态半区稳定后，Bus 半区仍在 bus lost 和 connected 之间反复跳，偶尔进入"等待 bus 启动"状态。
- **候选原因 A：8913 双实例抢端口**。netstat 实测：旧孤儿进程（PID 32032，2026-07-22 启动的旧版 moamcp，绑 `0.0.0.0:8913`——loopback 修复前的版本）与新实例（PID 66984，绑 `127.0.0.1:8913`，已注册 `~/.moamcp/instances`）共存；探测时出现过一次 `Could not connect`（5 次采样中 1 次）。另外 `bus.port` 文件写的是过期值 8914（cwd 时代的残留，见 MOAMCP_PORT_DISCOVERY.md 背景）。
- **候选原因 B**：Bus 进程自身事件循环阻塞或重启（旧实例代码版本老，无 loopback/生命周期修复）。
- **候选原因 C**：widget bus.ts 残余逻辑问题（E1 修复已覆盖探针迟滞，但零任务时选择器每 3s 重建 UI 的 cosmetic 闪烁仍在）。
- **处置**：暂未处理（用户决定纯 MOA debate 桌面化暂停，观测留 web 卡片）。待办：杀旧孤儿 PID 32032 验证候选 A。
- **教训**：**实例发现必须单一事实源**（注册表 + pid 探活 + HTTP 探针三重）；旧进程绑 0.0.0.0 还有安全面问题（loopback-only 是必要纪律）；`bus.port` 兼容文件只应作为 fallback，不能作为权威。

### O2. omkc-status 初始扫描期间的体验

- E2 修复后启动全程 /health 可响应，但 48 万条 catch-up 仍需 ~40s；此期间 /state 数据不完整（带 `scan` 进度字段）。消费方应读取 `scan.scanning` 标志展示"扫描中"而非"无数据"。
- **状态**：契约已提供，widget 尚未消费 `scan` 字段。

### O3. Windows 后台 node 进程孤儿化

- 排障中发现：Windows 下通过 TaskStop/`&` 后台启动的 node 进程会变孤儿残留端口；omkc-status 的 EADDRINUSE +1 机制会掩盖这个问题——39627 上跑的可能不是你刚启动的那个进程。
- **处置**：消费方（widget discover）应先读 server.json 的 pid 并探活，而不是只看端口。
- **状态**：留档。

### O4. 数据粒度固有限制（设计取舍，非 bug）

- wire 源无 turn.end 记录 → 中断态 agent 显示 busy=true 直到 stale（60s）；消费方应结合 `stale` 渲染。
- `context.update_token_count` 低频 → contextTokens 常缺省（omkc SSE 源在线时补齐）。
- 折叠表粒度：两次 broadcast 之间同一 agent 连发多个工具调用只记最后一个（工具日志靠 diff 相邻状态）。
- omkc SSE 事件无 `home` 字段，不覆盖 wire 已填的标签。
- **状态**：留档，UI 渲染时遵守。

---

## 通用监视台设计清单（从上述错误提炼）

1. 任何重连逻辑：迟滞（连续 N 次失败才判死）+ 指数退避 + 不清屏重建。
2. 任何单线程服务：禁止同步全量操作；watch 回调只做标记，工作去抖串行执行。
3. 实例发现：注册表 + pid 探活 + HTTP 探针三重验证；loopback-only；端口文件只作 fallback。
4. 大 snapshot 场景：首帧分批/增量同步优先；避免每轮全量。
5. 服务要有"启动中/扫描中"的一等状态并写进契约，消费方必须渲染。
6. Windows 特有风险：exe 运行锁（rename 可绕过）、后台进程孤儿化占端口、CRLF/路径分隔符。
