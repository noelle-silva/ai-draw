> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- [eucli-testdata](eucli-testdata/README.md)：纯 Node ESM 零依赖测试数据生成器，提供 `fresh-empty`、`showcase`、`stress-gallery` 预设与 5 颗主题原子，覆盖演示态、压力态、定向注入与冻结异常样本。
- [general-verification-tools](general-verification-tools/README.md)：长期验证原子目录，提供三语言统一静态检查（`verify-static-lint`）、静态密钥扫描（`verify-secret-scan`）、测试数据真机验收（`verify-testdata`）与界面/桌面验收，并由仓根 `eucli-run.json` 的薄封装自由叠层调用。

<!-- edm-dep: .dev-tools/adapter.toml @ 964d7297fc7e -->
