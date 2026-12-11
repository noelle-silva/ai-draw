> 归属：[开发工具](../README.md)

# eucli-testdata：ai-draw 测试数据生成器

开发期测试数据生成器：在独立目录里生成可重复、可核验的 `ai-draw` 数据目录，覆盖全新空目录、完整演示态、批量压力态、定向注入与冻结异常样本。纯 Node ESM 实现，零第三方依赖，不修改产品源码、`package.json` 或 `pnpm-lock.yaml`。

全部 5 颗主题原子（`base` + 4 主题）与 3 套自由叠层封装均已挂载：

- 预设：`fresh-empty`、`showcase`、`stress-gallery`；
- 主题：`base`、`bulk-prompts`、`corrupt-and-legacy`、`custom-inject`、`studio-showcase`。

## 快速开始

在仓库根运行：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-draw-demo" --preset showcase --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-draw-demo" --append --topics custom-inject --custom-json '{"prompts":["追加一条提示词"]}' --json
node .dev-tools/eucli-testdata/cli.mjs clean --out "$env:TEMP\ai-draw-demo" --json
```

`generate` 的常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出目录，必填；必须是仓库之外的安全目录 |
| `--root <dir>` | 仓库根，缺省时从工具所在位置向上定位 |
| `--preset <name>` | 预设名称；与 `--topics` 同时给出时先预设后显式去重合并 |
| `--topics <a,b>` | 主题名称列表，逗号分隔 |
| `--seed <int>` | 随机种子，默认 `20261211` |
| `--scale <int>` | 生成规模，默认 `1`，必须大于等于 1 |
| `--reset` | 清空并重建本工具生成的目录 |
| `--append` | 在已有生成目录追加批次 |
| `--custom-file <path>` | 读取自定义规格原文 |
| `--custom-json <json>` | 直接提供自定义规格原文 |
| `--json` | 以 JSON 输出结果 |

退出码：成功 `0`，运行失败 `1`，参数错误 `2`。`clean --json` 额外返回 `removed`，表示目录是否真的从文件系统消失。

## 预设（自由叠层封装）

封装只声明主题组合与主题缺省值，不携带生成逻辑；`base` 由引擎自动前置，无需写入封装。

| 预设 | 主题组合 | 用途 |
| --- | --- | --- |
| `fresh-empty` | 仅引擎自动前置的 `base` | 全新空目录：默认设置与空的收藏夹、历史、参考图索引 |
| `showcase` | `studio-showcase` | 完整演示态：占位绘图设置、带标签提示词收藏、任务历史与 PNG 资产 |
| `stress-gallery` | `studio-showcase`、`bulk-prompts` | 大规模提示词与历史压力态 |

## 主题原子

| 主题 | 类别 | 落盘模式 | 职责 |
| --- | --- | --- | --- |
| `base` | base | 常规 | 数据契约元信息、迁移账本与四个规范化起始分片；`--append` 时只核验并复用 |
| `studio-showcase` | curated | 常规 | 占位供应商、多条带标签提示词收藏、任务历史、参考图与输出图 PNG |
| `bulk-prompts` | synthetic | 常规 | 由 `--scale` 线性放缩的确定性提示词收藏与任务历史 |
| `custom-inject` | custom | 常规 | 按 JSON 规格追加提示词条目并深合并设置字段 |
| `corrupt-and-legacy` | legacy | standaloneRaw | 冻结异常样本，独立成批，禁止 `--append` 或与常规主题混跑 |

`corrupt-and-legacy` 在 `<outDir>/` 下生成 3 个隔离变体目录，每个变体都包含完整的 6 个数据文件，只在指定维度刻意破坏：

- `future-version/`：`_meta.json` 的 `dataVersion = 999`，启动期高版本拦截；
- `corrupt-prompt-library/`：`promptLibrary.json` 被截断，读取入口显式报错；
- `corrupt-migrations/`：`_migrations.json` 被截断，启动期迁移状态解析失败。

可通过 `--custom-json '{"variant":"future-version"}'` 只生成指定变体；`variant` 为空或缺省时生成全部变体。

## custom-inject 规格

```json
{
  "prompts": [
    "追加到当前收藏夹的提示词",
    { "text": "追加到新建收藏夹的提示词", "folderName": "定向注入" },
    { "text": "追加到指定收藏夹的提示词", "folderId": "plf-b001-showcase-portrait" }
  ],
  "settings": { "debugMode": true, "promptHistoryLimit": 80 }
}
```

- `prompts` 与 `settings` 至少提供一个非空内容；
- 提示词条目可以是字符串，或只含 `text`、`folderId`、`folderName` 的对象；`folderId` 与 `folderName` 不能同时给出；
- `folderName` 不存在时自动创建收藏夹，重复追加同名收藏夹会复用既有收藏夹；
- `settings` 按「对象深合并、数组整体覆盖」语义合并，并立即按真实前端 schema 规范化；
- 非法规格一律显式报错并回滚本次新建目录。

## 数据契约来源

所有文件名、字段名与版本号均以真实源码为准，引擎不硬编码版本整数：

- `backend-go/migration_runner.go`：`aiDrawSchemaVersion`、`aiDrawDataVersion`、`_meta.json`、`_migrations.json`；
- `backend-go/service.go`：`settings.json`、`promptLibrary.json`、`taskHistory.json`、`refLibraryIndex.json`、`ref-images/`、`output-images/`；
- `backend-go/storage.go`、`backend-go/images.go`：JSON 落盘格式与图片文件名约束；
- `src/core/schema.ts`、`src/core/taskHistory.ts`：设置、收藏夹、参考图库索引与任务历史的精确形状。

`engine/paths.mjs` 在每次运行时从 Go 数据契约与前端 schema 动态解析全部版本常量，分支升级数据版本后生成器自动跟随。

## 输出结构

常规主题在 `fresh` / `reset` 批次写入：

```text
<outDir>/
  .testdata-manifest.json
  _meta.json
  _migrations.json
  settings.json
  promptLibrary.json
  taskHistory.json
  refLibraryIndex.json
  ref-images/            # studio-showcase 写入的 1×1 PNG 参考图
  output-images/         # studio-showcase 写入的 1×1 PNG 输出图
```

- `_meta.json`：`schemaVersion`、`dataVersion`、`createdAt`、`updatedAt`（取本批次的确定性基准时间）；
- `_migrations.json`：`schemaVersion`、`updatedAt`、`applied: []`；
- 四个分片字段与 `src/core/schema.ts`、`src/core/taskHistory.ts` 的规范化结果一致；
- 图片文件名只使用字母、数字与连字符，扩展名为 `.png`。

`append` 批次的 `base` 只核验上述基底文件存在、JSON 合法且版本与当前仓库一致，随后原样复用，绝不覆盖已有内容；其余主题按各自语义合并。

清单 `.testdata-manifest.json` 由本工具独占维护：

```json
{
  "tool": "ai-draw-testdata",
  "schemaVersion": 1,
  "dataSchemaVersion": 1,
  "dataVersion": 2,
  "batches": [
    {
      "batchIndex": 1,
      "batchPrefix": "b001",
      "mode": "fresh",
      "seed": 20261211,
      "preset": "showcase",
      "topics": ["base", "studio-showcase"],
      "counts": { "base": { "meta": 1 } }
    }
  ]
}
```

`counts` 按主题名分组，指标值均为非负整数。清单采用同目录临时文件 + 原子重命名落盘。

## 确定性

- 批次基准时间固定为 `Date.UTC(2026, 0, 1) + batchIndex * 86400000`，绝不读取当前时钟；
- 每个主题的伪随机源由 `(seed, batchIndex, topicName)` 经 FNV-1a 与 mulberry32 派生，相同输入产出逐位一致的序列；
- 相同 `--seed`、相同批次与主题组合，在两个目录生成的产物逐字节一致；
- PNG 由零依赖构造器现场生成，颜色与文本同样来自确定性输入。

## 安全守则

- 输出目录必须是仓库之外、文件系统根目录之外、当前用户主目录之外，且不能是当前工作目录、仓库根、仓库根的任意子路径或上级目录；
- 路径判定前先消解已存在父目录的符号链接；
- `fresh` 只接受不存在或为空的目录；
- `reset` 只接受空目录或带本工具合法清单的生成器目录；
- `clean` 只删除带本工具合法清单的目录，普通目录与外来清单一律拒绝；
- `append` 要求合法清单且数据契约版本一致，批次前缀递增保证 ID 与名称不冲突；
- `fresh` / `reset` 在新建目录后若主题失败，自动回滚删除，不留半成品；
- 生成的占位地址只使用本地回环地址，占位密钥使用 `td-` 测试前缀，绝不使用真实凭据格式或宿主机绝对路径。

## 目录与模块

```text
.dev-tools/eucli-testdata/
  cli.mjs                 CLI 入口：挂载全部主题与预设
  presets.mjs             自由叠层封装
  engine/
    errors.mjs            统一错误类型
    validation.mjs        共享值校验
    atomic-file.mjs       原子落盘
    paths.mjs             仓库根定位、契约版本解析、输出目录守卫
    prng.mjs              确定性伪随机源
    domain.mjs            数据契约常量、规范化与分片读写
    merge.mjs             深合并、并集与按 id 合并
    manifest.mjs          清单结构与读写
    lifecycle.mjs         fresh / reset / append / clean 生命周期
    png.mjs               零依赖 PNG 二进制构造
    runner.mjs            批次上下文与主题编排
  topics/
    base.mjs              必备基底主题
    studio-showcase.mjs   完整演示态主题
    bulk-prompts.mjs      批量压力态主题
    custom-inject.mjs     定向注入主题
    corrupt-and-legacy.mjs 冻结异常样本主题
  tests/                  node:test 单测
```

## 主题接口

```js
{
  name: 'topic-name',
  category: 'base' | 'curated' | 'synthetic' | 'custom' | 'legacy',
  description: '主题说明',
  standaloneRaw: false,
  generate(context) {
    return { counts: { metric: 1 }, notes: ['可选说明'] }
  },
}
```

- `generate` 返回对象可省略；`counts` 为可选的非负整数指标表，`notes` 为可选的字符串说明数组；
- `standaloneRaw: true` 的主题不前置 `base`，且禁止与常规主题混跑、禁止用于 `--append`；
- 常规主题自动前置 `base`；
- 预设对象为 `{ name, description, topics, defaults? }`，`defaults` 只允许字符串、数字或布尔值。

## 验证

```text
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

单测覆盖受保护路径守卫、完整生命周期、逐字节确定性、非生成器目录拒绝、版本不匹配拒绝、`standaloneRaw` 约束、预设展开与叠加去重、各主题产物合法性（含 PNG 头校验）与 CLI 退出码；`verify-testdata` 覆盖真实 `eucli-inst` 租约、真实本地侧车 RPC、冻结样本反证与 `clean` 安全回收。
