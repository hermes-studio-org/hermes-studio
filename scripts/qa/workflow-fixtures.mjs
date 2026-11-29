/**
 * QA-only Agent工作流定义夹具：产品内置已精简为「快速体验 Demo」+「GitHub 研发流程」两个，
 * 但引擎仍要覆盖长流程（10 节点/3 门）的断线恢复、rerun、terminate、隔离等行为。
 * 这三个定义从旧 BUILTINS 原样搬来，测试里通过 saveDef / workflow-save-def 注册成
 * 普通（builtin=false）自定义模板后再起实例，从而既保住覆盖率又不在产品里内置长模板。
 * 只被 scripts/qa/workflow2-{engine.mts,e2e.mjs} 引用，生产代码不依赖此文件。
 */
export const QA_DEFS = [
  {
    id: "builtin.release", name: "研发 release 流程", builtin: false,
    description: "看 issue → 分析 → 定方案(人) → 写代码 → review → 测试 → 上 dev 测 → 成型 → 发 live(人) → 发 release(人)",
    backend: "mock", createdAt: 0, updatedAt: 0,
    nodes: [
      { id: "n1", kind: "agent", title: "看 issue", prompt: "读取本次 release 要处理的 issue，总结目标与验收标准。", output: "issue 目标与验收标准摘要", position: { x: 40, y: 120 } },
      { id: "n2", kind: "agent", title: "分析 issue", prompt: "基于上游结果，分析根因、影响面与依赖，给出实现难点。", output: "根因/影响面/难点分析", position: { x: 260, y: 120 } },
      { id: "n3", kind: "human", title: "定方案确认", prompt: "给出实现方案供人工确认。", output: "方案（待人确认）", position: { x: 480, y: 120 } },
      { id: "n4", kind: "agent", title: "写代码", prompt: "按已确认方案实现改动。", output: "改动说明", position: { x: 700, y: 120 } },
      { id: "n5", kind: "agent", title: "review", prompt: "自检上一节点的改动，列出问题与修复建议。", output: "review 结论", position: { x: 920, y: 120 } },
      { id: "n6", kind: "agent", title: "测试", prompt: "跑相关测试并汇总结果。", output: "测试结果", position: { x: 1140, y: 120 } },
      { id: "n7", kind: "agent", title: "上 dev 测", prompt: "把改动部署到 dev 并做验收，汇总结果。", output: "dev 验收结果", position: { x: 1360, y: 120 } },
      { id: "n8", kind: "agent", title: "成型", prompt: "整理变更、版本与发布说明草案。", output: "发布说明草案", position: { x: 1580, y: 120 } },
      { id: "n9", kind: "human", title: "发 live 确认", prompt: "汇总上线前检查项，供人工决定是否发 live。", output: "上线检查清单（待人确认）", position: { x: 1800, y: 120 } },
      { id: "n10", kind: "human", title: "发 release 确认", prompt: "汇总发布项，供人工决定是否发 release。", output: "发布清单（待人确认）", position: { x: 2020, y: 120 } },
    ],
    edges: [
      ["n1","n2"],["n2","n3"],["n3","n4"],["n4","n5"],["n5","n6"],
      ["n6","n7"],["n7","n8"],["n8","n9"],["n9","n10"],
    ].map(([source, target], i) => ({ id: `e${i + 1}`, source, target })),
  },
  {
    id: "builtin.issue-triage", name: "Issue 分诊", builtin: false,
    description: "拉 issue → 分类(agent 判断) → 定边界(人) → 实现 → 测试 → 关闭确认(人)",
    backend: "mock", createdAt: 0, updatedAt: 0,
    nodes: [
      { id: "n1", kind: "agent", title: "拉 issue", prompt: "取回待分诊的 issue 列表与详情。", output: "issue 列表", position: { x: 40, y: 120 } },
      { id: "n2", kind: "agent", title: "分类", prompt: "由你判断每个 issue 的类型/优先级/归属并给出理由。", output: "分类结论", position: { x: 260, y: 120 } },
      { id: "n3", kind: "human", title: "定边界确认", prompt: "给出建议的处理边界供人工确认。", output: "边界建议（待人确认）", position: { x: 480, y: 120 } },
      { id: "n4", kind: "agent", title: "实现", prompt: "按确认的边界实现。", output: "实现说明", position: { x: 700, y: 120 } },
      { id: "n5", kind: "agent", title: "测试", prompt: "验证实现并汇总。", output: "测试结果", position: { x: 920, y: 120 } },
      { id: "n6", kind: "human", title: "关闭确认", prompt: "汇总处理结果供人工确认关闭。", output: "关闭清单（待人确认）", position: { x: 1140, y: 120 } },
    ],
    edges: [["n1","n2"],["n2","n3"],["n3","n4"],["n4","n5"],["n5","n6"]].map(([source, target], i) => ({ id: `e${i + 1}`, source, target })),
  },
  {
    id: "builtin.news-holdings", name: "资讯 → 持仓影响", builtin: false,
    description: "抓新闻 → 定分析边界 → 人判断 → 出结论 → 归档",
    backend: "mock", createdAt: 0, updatedAt: 0,
    nodes: [
      { id: "n1", kind: "agent", title: "抓新闻", prompt: "抓取最新的相关资讯/政策电报并列出来源。", output: "资讯清单", position: { x: 40, y: 120 } },
      { id: "n2", kind: "agent", title: "定分析边界", prompt: "界定要分析的时间窗、标的与维度。", output: "分析边界", position: { x: 260, y: 120 } },
      { id: "n3", kind: "human", title: "人判断", prompt: "给出初步判断供人工确认。", output: "初步判断（待人确认）", position: { x: 480, y: 120 } },
      { id: "n4", kind: "agent", title: "出结论", prompt: "结合人的判断与边界，输出对持仓的影响结论。", output: "影响结论", position: { x: 700, y: 120 } },
      { id: "n5", kind: "agent", title: "归档", prompt: "把结论落到记录地并汇总。", output: "归档回执", position: { x: 920, y: 120 } },
    ],
    edges: [["n1","n2"],["n2","n3"],["n3","n4"],["n4","n5"]].map(([source, target], i) => ({ id: `e${i + 1}`, source, target })),
  },
];
