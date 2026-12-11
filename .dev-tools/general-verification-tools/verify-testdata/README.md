> 归属：[长期验证原子](../README.md)

# verify-testdata：测试数据生成器真机端到端验收

把 `eucli-testdata` 生成的数据灌入 `eucli-inst` 命名租约，拉起真实编译的 `backend-go` 本地侧车与 `dev-web` 轻量托管实例，经真实 WebSocket RPC 逐项核验四个数据分片、参考图与输出图；再用冻结异常样本对真实侧车做反证，最后验证 `clean` 的安全回收与普通目录拒绝。

## 前置条件

- Node 22+（使用原生全局 `WebSocket`）；
- Go 工具链可执行 `go -C backend-go build`；
- `eucli-inst-server` 正在运行，`eucli-inst` 已在 PATH 中；
- 仓库依赖已安装（`dev-web` 托管需要 `node_modules/vite`）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：真实租约 + 真实本地侧车 RPC

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 以唯一命名租约申请 `eucli-inst` 隔离目录，向 `data` 目录写入两批测试数据：
   - `--preset showcase --seed 20261211`；
   - `--append --topics custom-inject`，注入一条自定义提示词与 `debugMode`、`promptHistoryLimit` 设置字段。
3. 通过 `eucli-inst up` 拉起 `dev-web` 轻量托管实例，读取 `http://127.0.0.1:<port.web>/__ai_draw_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
4. 按 `backend-go/direct_server.go` 与 `backend-go/protocol.go` 的真实帧协议逐项断言：
   - `protocol.hello`：`serverProtocolVersion === 1` 且 `appId === "ai-draw"`；
   - `settings.read`：演示供应商使用占位地址与占位密钥，`debugMode === true`，`promptHistoryLimit === 77`，提示词历史包含 showcase 批次文本；
   - `promptLibrary.read`：演示收藏夹、定向注入收藏夹与注入提示词全部可读；
   - `taskHistory.read`：至少 8 条 showcase 任务，字段形状合法；
   - `referenceImages.list` 与 `referenceImages.read`：3 张参考图，全部通过 PNG 魔数校验；
   - `referenceLibrary.read`：索引路径全部来自真实参考图列表，收藏夹与活跃视图合法；
   - `outputImages.list` 与 `outputImages.read`：2 张输出图，全部通过 PNG 魔数校验。
5. `eucli-inst down` 后断言 `protectReport.clean === true`，释放租约后断言 `eucli-inst ls --json` 不含本次租约。

## 场景 B：冻结异常样本反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --json`。
2. 以 `FW_APP_DATA_DIR=<tmp>/future-version` 启动真实侧车，断言进程非零退出且 stderr 报告「数据版本过高：当前 999，程序支持 2」。
3. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-prompt-library` 启动真实侧车，完成 `protocol.hello` 后调用 `promptLibrary.read`，断言显式返回 JSON 解析错误，且 `promptLibrary.json` 的原损坏字节未被静默覆盖。
4. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-migrations` 启动真实侧车，断言启动期显式失败且 `_migrations.json` 原损坏字节不变。
5. 断言 `eucli-testdata clean` 拒绝普通目录且内容不被改动；再执行 `clean --out <tmp>/legacy --json`，断言 `ok: true`、`removed: true` 且目录彻底消失。

## 收尾与零污染

- 命名租约在 `finally` 中保证 `down` 与 `lease release`，即使中途失败也不残留实例；
- 临时侧车与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归删除；
- 运行前后比对 `git status --porcelain=v1 --untracked-files=all`，断言源码工作区零变化。

## 备注

- 本原子只验证测试数据与本地侧车的真实读取链路，不依赖任何外部绘图上游在线；
- 生成器本身的预设、主题与安全守则见 [eucli-testdata README](../../eucli-testdata/README.md)。
