# cf-adapter（ai-draw 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## `index.mjs` 子命令

在 `eucli-cf exec` 注入的环境变量下运行：`node .dev-tools/cf-adapter/index.mjs <子命令>`。

| 子命令 | 说明 | stdout 契约 |
| --- | --- | --- |
| `deps` | 准备空间级依赖缓存并挂载 `node_modules` | `{"status":"ok"}` |
| `build` | 正式档位编译并装配到 `build/package` | `{"status":"ok","data":{...}}` |
| `start` | 启动隐藏式隔离实例 | `{"status":"ok","data":{...}}` |
| `health` | 校验实例进程与控制通道 | `{"status":"ok"}` |
| `stop` | 停止隔离实例 | `{"status":"ok"}` |
| `seed` | 数据基线（不适用） | `{"status":"not-applicable"}` |
| `test` | 全量回归（前端、Go、Rust） | `{"status":"ok"}` |
| `package` | 真实 Release 编译 + 原始 ZIP（见下） | 单行紧凑 JSON（无 `status` 包装） |

### `package` 子命令

`node .dev-tools/cf-adapter/index.mjs package` 由 `eucli-cf exec` 在临时分支内运行，用**真实 Release 参数**编译（不使用 `verify` 的快速档位，也不设置 `CARGO_PROFILE_RELEASE_*` 降级变量），所有构建产物都留在当前分支自己的 `EUCLI_CF_BUILD_DIR` 内：

- `release-cargo-target/`：Release 编译的 `CARGO_TARGET_DIR`
- `release-stage/package/`：装配目录（`fw-app.build.json` 的 `profiles.release.files` + 运行时 `fw-app.json`）
- `release-out/<appId>-<version>-windows.zip`：原始 ZIP

成功时 stdout 仅输出一行紧凑 JSON（日志全部走 stderr），退出码 `0`：

```json
{"appId":"ai-draw","version":"0.1.9","zipName":"ai-draw-0.1.9-windows.zip","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

失败时错误写入 stderr、退出码 `1`。无论成败，`finally` 都会清理工作树中间产物并还原行尾差异。

## `run-ephemeral.mjs` 子命令

面向 `eucli-run.json` 的极薄隔离调度脚本：仅用 Node 内置模块，不写任何磁盘文件；通过 `eucli-cf` 把动作调度到 `000-ephemeral/*` 临时分支，主源码树与 C 盘零写入。

| 子命令 | 说明 | stdout 契约 |
| --- | --- | --- |
| `package` | 开 `000-ephemeral/pkg-<ts>-<pid>` 临时分支，在其中执行 `index.mjs package`；成功时保留分支并合并 `branch` 字段，失败时立即退役并退出码 `1` | 单行 JSON（含 `branch`） |
| `package-cleanup [branch]` | 退役指定临时打包分支（必须 `000-ephemeral/pkg-` 前缀）；未传参时清理 `status` 中全部临时打包分支 | `{"status":"ok","retired":[...]}` |
| `test` | 开 `000-ephemeral/test-<ts>-<pid>` 临时分支执行 `npm run test`，`finally` 无条件退役该分支，按测试退出码退出 | 测试输出实时透传 |

典型发布流程：`eucli-run run ai-draw package` 取得 `zipPath` 与 `branch`，发布流程结束后由 `eucli-run run ai-draw package-cleanup -- <branch>` 销毁临时分支及其整个 `runtime/`。
