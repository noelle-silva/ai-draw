> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

日常验证统一走仓库根的上层编排与造数入口，动作名与 `eucli-run.json` 一一对应：

```powershell
eucli-run run ai-draw verify-fast     # 快速闭环：静态检查 + 属性单测 + 轻量界面验收
eucli-run run ai-draw verify-all      # 整仓全量验收：静态 + 全部单测 + 界面快检 + 测试数据真机 + 桌面静默实机
eucli-run run ai-draw testdata-list   # 查看测试数据生成器预设与主题清单
```

底层 `atom-*` 原子可单独直调，上层 `verify-*` 只按动作名做自由叠层封装；真实契约与完整动作清单以 [eucli-run.json](../eucli-run.json) 为准。各组件的参数细节与产物说明由各工具自述，导航如下：

- [.dev-tools：开发工具与分支适配器](../.dev-tools/README.md)
- [general-verification-tools：长期验证原子](../.dev-tools/general-verification-tools/README.md)
- [eucli-testdata：测试数据生成器](../.dev-tools/eucli-testdata/README.md)

<!-- edm-dep: package.json @ 0479d3c46800 -->
<!-- edm-dep: fw-app.json @ 7a4f3f94c433 -->
<!-- edm-dep: eucli-run.json @ 10a6dee8aa91 -->
