> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `ai-draw` 的长期验证工具，一个工具一个子目录。全部工具可独立直调，并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层：底层原子只做一件事，上层封装只做串行编排，支持任意多层嵌套。

## 原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 三语言统一静态检查：`tsc --noEmit`、`eslint .`、Go `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据真机验收：隔离命名租约 + 真实 Go 本地侧车 + 真实 WebSocket RPC，覆盖 `showcase` 预设、增量注入、冻结异常样本反证与 `clean` 安全回收 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面验收：`eucli-inst` 托管 Go 侧车与 Vite 开发服务器，无头 `playwright-cli` 完成真实交互与持久化回环 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：确定性伪随机序列驱动无头 `playwright-cli` 连续多步交互，逐步校验工作台挂载、批量计数与异常计数 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档验收：租约临时目录组装桌面副本，静默启动 Tauri + WebView2，核验隐藏窗口、真机 CDP、隔离目录与进程树清零 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层只按动作名串行调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-version-check` | 静态检查、密钥扫描与版本一致性 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-testdata` → `atom-test-secret-scan` | 全部单测（含属性测试、测试数据与密钥扫描原子单测） |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 界面快检双档：确定性交互回环 + 随机属性探索 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 提交前快检：静态检查、属性测试与界面快检 |
| `verify-all` | `verify-static` → `verify-unit` → `verify-ui-fast` → `atom-inst-testdata` → `atom-desktop-silent` | 全量闭环：静态检查、全部单测、界面快检、测试数据真机端到端与桌面静默验收 |

测试数据相关动作：

- `atom-test-testdata`：`eucli-testdata` 生成器单测与 `verify-testdata` 辅助断言单测；
- `atom-inst-testdata`：真实 `eucli-inst` 租约 + 真实本地侧车的测试数据端到端验收；
- `testdata-list`：列出生成器当前挂载的全部预设与主题。

密钥扫描相关动作：

- `atom-secret-scan`：以仓根 `.gitleaks.toml` 依次执行 `dir`、`staged`、`git` 三种范围的静态密钥扫描（默认 `all`）；
- `atom-test-secret-scan`：密钥扫描原子的参数解析、三级定位与真实 `gitleaks` 负向反证单测。

界面验收相关动作：

- `atom-ui-light`：经 `launch/eucli-inst.toml` 托管 Go 侧车与 Vite，无头驱动真实页面完成交互与持久化回环；
- `atom-ui-property`：同一轻量档下以确定性伪随机序列连续执行多步界面动作，逐步校验硬不变量并留存动作轨迹；
- `atom-desktop-silent`：经 `launch/eucli-inst-desktop.toml` 在租约临时目录组装并静默启动真实 Tauri 客户端，完成隐藏窗口、真机 CDP 与进程树清零核验。

属性测试动作：

- `atom-test-property`：以 `vitest.property.config.ts` 运行 `src/**/*.property.test.ts`，固定种子与轮次，支持 `PROPERTY_SEED` 覆盖复现。

在仓库根运行封装：

```text
eucli-run run ai-draw verify-static
```

封装统一使用 `ProcessStartInfo('cmd.exe')` `/d /c` 的无插值命令形态：只按动作名从 `eucli-run.json` 取值，不做 PowerShell 变量插值，失败立即透传退出码。因此任意封装都可以安全地嵌套引用其他封装；也可在仓库根直接以 `pwsh` 执行同名动作命令完成同样演练。

<!-- edm-dep: eucli-run.json @ 10a6dee8aa91 -->
