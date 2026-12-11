> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索

以 `launch/eucli-inst.toml` 拉起 Go 侧车与 Vite 开发服务器，再用无头 `playwright-cli` 按确定性伪随机序列连续执行界面动作，并在每一步后校验硬不变量。

## 外层模式（默认）

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261210 --steps 24
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --backend-exe <ai-draw-backend.exe>
```

- `--seed <safeInt>`：伪随机种子，默认 `20261210`；相同种子与步数完全复现同一动作序列；
- `--steps <1..500>`：动作步数，默认 `24`；
- `--backend-exe <path>`：复用现成侧车；未传时在系统临时目录现场 `go -C backend-go build`，结束后清理；
- `eucli-inst` 托管整棵进程树，运行结束后核验 `protect: clean`、租约回收、终态截图与报告留证。

## 内层模式（`--inner`）

由外层经 `eucli-inst run` 注入 `EUCLI_INST_EVIDENCE_DIR`、`EUCLI_INST_LEASE_ID` 等环境变量后执行，以证据目录为工作目录：

1. 无头打开页面，安装 `console.error` / `error` / `unhandledrejection` 监听并清空控制台；
2. 等待绘图工作台就绪，抽样初始硬不变量；
3. 按权重选择动作并逐步执行，每步立即抽样硬不变量与控制台错误数；
4. 全部通过后保存 `ui-property-final.png` 与 `verify-ui-property.report.json`。

伪随机序列由纯确定性 `mulberry32(seed)` 生成，不读取时钟，也不使用 `Math.random()`；所有等待均为带超时的条件轮询，不使用盲目休眠。

## 动作空间

| 动作 | 权重 | 说明 |
| --- | --- | --- |
| `fill_prompt` | 28 | 向提示词输入框写入由种子派生的文本并回读校验 |
| `nudge_batch_count` | 22 | 点击“批量加一/批量减一” |
| `toggle_settings_or_tasks_panel` | 18 | 打开设置对话框或任务菜单，确认可见后按 Esc 关闭 |
| `press_navigation_key` | 16 | 发送方向键、翻页键、Home/End、Tab 等导航按键 |
| `resize_viewport` | 12 | 在固定视口表中选择并调整窗口尺寸 |
| `reload_page` | 4 | 重新加载页面并等待工作台恢复就绪 |

## 每步硬不变量

1. 页面未捕获异常与 `console error` 数量均为 0；
2. 绘图工作台持续挂载，未回落到 `.bootFallback` 报错态，批量计数始终为 `1..20` 的正整数；
3. `reload_page` 后工作台重新就绪，且异常数量仍为 0。

## 故障复现

任意一步违背不变量时，内层立即：

1. 截取故障截图 `ui-property-failure.png`；
2. 写出 `ok: false` 的 `verify-ui-property.report.json`，包含 `seed`、`failedStep`、完整 `trace` 与 `reproduceCommand`；
3. 向 stderr 打印可直接复现的命令并以非 0 退出。

复现命令形如：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261210 --steps 24
```

## 隔离与回收

- 端口、数据、临时与证据目录全部由 `eucli-inst` 按租约分配，运行数据不落源码工作区；
- 内层失败也会写出报告，外层据此失败并保留证据；
- 浏览器会话名由租约 ID 派生，`finally` 必执行 `close` 清理。
