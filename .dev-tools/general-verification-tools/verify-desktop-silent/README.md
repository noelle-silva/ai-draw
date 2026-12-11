> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档桌面验收

以 `launch/eucli-inst-desktop.toml` 在租约临时目录组装独立桌面副本，静默启动真实 Tauri 客户端与 WebView2 远程调试端口，再做真机运行时断言。

## 外层模式（默认）

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <应用包目录>
```

- 未传 `--app-dir` 时按顺序探测 `dist-app/v5-windows/package`、`dist-app/v5-windows-dev/package`；
- 两者都不存在时，只有传入 `--build-if-missing` 才会执行 `pnpm run build:app:dev`；
- 外层硬核验：`protect: clean`、内层报告标记、租约临时目录下应用进程与租约数据目录相关进程残留数为 0、CDP 端口已关闭不可建连。

## 内层模式（`--inner`）

由外层经 `eucli-inst run` 注入环境变量后执行：

1. 校验 `/json/version` 与 `/json/list` 出现应用页面目标；
2. 通过 PowerShell + `user32.dll` 的 `EnumWindows` / `IsWindowVisible` / `GetClassName` 核验 `ai-draw-app.exe` 可见应用窗口数为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI` 基础设施窗口）；
3. 优先 `playwright-cli attach --cdp` 接入真机 WebView2，失败时回退 `chrome-devtools`；
4. 校验 `window.__TAURI_INTERNALS__`、绘图主界面就绪、`msedgewebview2.exe` 命令行指向租约数据目录、控制台与页面未捕获异常为 0；
5. 保存 `desktop-silent-verified.png` 与 `verify-desktop-silent.report.json`，`finally` 必执行 detach / stop。

## 前提与回收

- 需要已完成的应用包（含 `ai-draw-app.exe` 与 `ai-draw-backend.exe`）；
- 源应用目录只读，副本、数据、临时与证据目录全部由 `eucli-inst` 按租约提供；
- 进程树由 Windows Job Object 托管，退出后外层再次以 `Win32_Process` 与 TCP 探针复核清零。
