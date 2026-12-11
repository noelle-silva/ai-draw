> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面验收

以 `launch/eucli-inst.toml` 拉起 Go 侧车与 Vite 开发服务器，再用无头 `playwright-cli` 驱动真实页面完成核心交互与持久化回环。

## 外层模式（默认）

```text
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <ai-draw-backend.exe>
```

- 未传 `--backend-exe` 时，在系统临时目录现场执行 `go -C backend-go build`，结束后清理，不污染源码工作区；
- 通过 `eucli-inst run --manifest launch/eucli-inst.toml` 托管整棵进程树，运行结束后核验 `protect: clean`、租约回收、截图与报告留证。

## 内层模式（`--inner`）

由外层经 `eucli-inst run` 注入环境变量后执行，以证据目录为工作目录：

1. 校验 `/__ai_draw_dev_endpoint` 的响应头、后端地址、令牌与数据目录；
2. 无头打开页面（1280×800），安装 `error` / `unhandledrejection` 监听；
3. 等待绘图工作台就绪，输入提示词并在提示词收藏夹保存条目；
4. reload 后复查条目持久化；
5. 断言控制台错误与页面未捕获异常为 0，保存 `ui-light-verified.png` 与 `verify-ui-light.report.json`。

所有等待均为带超时的条件轮询；`finally` 必关闭无头浏览器会话。

## 隔离与回收

- 端口、数据、临时与证据目录全部由 `eucli-inst` 按租约分配，运行数据不落源码工作区；
- 内层失败也会写出 `ok: false` 报告，外层据此失败并保留证据。
