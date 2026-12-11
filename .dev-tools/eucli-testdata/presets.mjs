import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// fresh-empty 已在 engine/registry.mjs 预注册，这里只登记其余两套。

registerPreset({
  name: 'showcase',
  description: '完整演示态：绘图设置、带标签提示词收藏、任务历史与参考图 PNG 资产',
  topics: ['studio-showcase'],
})

registerPreset({
  name: 'stress-gallery',
  description: '大规模提示词与历史压力态：演示基底之上叠加批量确定性样本',
  topics: ['studio-showcase', 'bulk-prompts'],
})
