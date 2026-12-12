# AI Insurance Advisor · 智能保险需求分析工具

一个面向个人用户的 **AI 保险决策辅助原型**：通过 LLM 进行需求理解与语义匹配，并用确定性规则完成澄清、保障缺口分析、产品匹配与安全边界控制。目标是从「自身保障需求」出发辅助决策，而不是替代保险顾问，也不构成购买建议。

- **在线 Demo**：<https://ai-insurance-advisor.vercel.app/>

本项目为研究生课程「人工智能与数据分析」期末作业，课程报告完整记录了问题定义、目标用户与产品设计、技术方案、风险控制与 Demo 验证过程；报告随课程作业单独提交，不包含在本仓库中。

---

## 1. 项目背景 / Problem

买保险常见的一个反直觉现状：大多数人从**产品/销售渠道**开始了解保险，而不是从**自己的保障需求**出发。

- 用户往往先被推销某款产品，而非先弄清楚「我到底缺什么保障」；
- 寿险、重疾、医疗、意外、年金等多个险种与海量产品之间信息复杂、难以对比；
- 用户很难独立判断「在哪些保障领域还有缺口」，也分不清社保与商业医疗险的区别。

因此，本项目设计了一个**从需求出发**的 AI 决策辅助流程：先理解用户、再做澄清、再判断保障缺口、最后给出候选产品方向。全程定位是 **decision support（决策辅助）**，不是「替你买保险」。

---

## 2. 核心产品流程

```mermaid
flowchart LR
  Input["用户自然语言输入"] --> M1["M1 需求提取<br/>(LLM + 确定性归一化)"]
  M1 --> M2["M2 澄清追问<br/>(确定性 + LLM)"]
  M2 --> M3["M3 保障缺口分析<br/>(纯确定性)"]
  M3 --> M35["M3.5 已有保障研究<br/>(LLM)"]
  M35 --> M4["M4 产品匹配<br/>(确定性硬过滤 + LLM 语义匹配)"]
  M4 --> M5["M5 报告装配<br/>(纯确定性)"]
  M5 --> UI["前端报告 / 候选产品展示"]
```

分层原则：

- **LLM 负责「理解与发现」**：自然语言需求理解、已有保障的结构化整理、产品与需求的语义匹配。
- **确定性规则负责「判断与边界」**：澄清问什么、缺口是否 confirmed、硬过滤、报告装配、以及「未知 ≠ 缺失」「无证据不推断风险」这类安全约束。

不是所有环节都交给 LLM，是因为确定性规则能保证**可解释、可测试、不编造**：金额、保额、推荐结论、评分排名等高风险输出都由代码约束，LLM 只输出结构化理解结果。

---

## 3. 核心能力

### M1 — Requirement Extraction

把自然语言输入转为结构化需求 `StructuredRequirement`（意图、画像、购买目的、偏好、开放式信号、不确定性、证据）。LLM 输出 JSON，再经**确定性归一化**校验字段、保留证据（evidence/source/confidence）、丢弃无证据的裸值，并做意图的确定性兜底识别。

### M2 — Clarification

针对关键缺失字段生成澄清问题（确定性判断「问什么、问几个」），支持 single / multi / boolean / text 控件；结构化回答做确定性写回，自由文本再走 LLM 提取后合并。

### M3 — Gap Analysis

基于明确证据判断保障缺口，状态分三档：

- **confirmed**：明确风险需求 + 明确没有对应保障；
- **potential**：有风险关注，但保障情况未知或不足以判断；
- **uncertain**：证据不足，仅弱映射到某领域。

不变量：**没有风险信号不制造缺口；未知信息不升格为 confirmed；confirmed 必须有证据**。不确定信息不会直接进入强推荐。

### M3.5 — Coverage Research

对用户已有保障做结构化整理与需求对照（matched / unmatched / unknownAreas）。当前实现是**基于 LLM 的领域级分析**，**没有接入互联网实时检索**；无法获得可靠资料时如实返回 `unavailable`，不编造产品条款。

### M4 — Product Matching

两层：

1. **确定性硬过滤**：在售状态、险种 → 剩余需求、年龄、职业、地区、预算软约束；
2. **LLM 语义匹配**：判断「用户需求」与「候选产品特点」的语义关系，输出 matched / partial / not_matched / uncertain。

在保障覆盖审计模式下，**只有 confirmed gap 才进入产品匹配**（详见第 4 节）。最终产出 candidate products，不产出评分、排名或「最佳产品」。

### M5 — Advisor Report

确定性装配生成结构化报告（内部模型包含）：

- overview（缺口计数、整体不确定性）
- 已有保障（existingCoverage）
- 保障缺口（gaps，含状态与理由）
- 信息不足 / 待确认（unknowns，供审计与流程控制，**不直接展示给用户**）
- 下一步了解方向（nextSteps）
- 候选产品方向（candidates）

> 内部模型仍保留 uncertainty / unknownAreas 用于审计与流程控制；但最终用户页面采用更简洁的四块：**已有保障 / 值得关注的保障方向 / 可以进一步了解 / 下一步**，不展示内部调试字段（matchStatus、evidence、unknownAreas、sourceVerified 等）。

---

## 4. Coverage Audit（保障覆盖审计）

当用户明确表达「看看我的保障还缺什么 / 帮我查查保障缺口」时，系统进入 `coverage_gap_check` 审计流程：

1. **意图识别**：确定性规则识别「还缺什么 / 保障缺口 / 缺什么保险 / 保障够不够」等表达，只有当前意图是 `null` / `general_planning` 时才覆盖为审计意图，**不覆盖**已识别的 `insurance_type_selection` / `product_comparison`。
2. **澄清优先**：已有保障（existingCoverage）未知时，优先询问已有保障，而不是直接把未知当成「没有保障」。
3. **审计判定**（三态）：
   - 已有保障 → `covered`（不产生缺口）；
   - 明确风险 + 明确无保障 → `confirmed` gap；
   - 其余 → `uncertain`（信息不足，暂无法判断）。
4. **匹配门控**：只有 `confirmed` gap 进入产品匹配；`uncertain` / `potential` 不进入匹配，也不会被表述成「你缺某保险」。
5. **报告标记**：最终报告 `isCoverageAudit = true`，summary 明确「本次为保障覆盖审计，不判断保额是否充足，也不构成购买建议」。

这是一个重要的**产品安全边界**：审计「覆盖了什么、缺了什么、还有什么不知道」，而**不是**判断「保额够不够 / 该补多少钱 / 该买什么」。

### 保障状态三态（EXISTING / EXPLICITLY_MISSING / UNKNOWN）

系统区分用户对某险种的保障状态：

- **EXISTING**：用户明确已有的保障（`existingCoverage`）；
- **EXPLICITLY_MISSING**：用户明确表达「没有购买 / 没有配置」（`explicitlyMissingCoverage`）；
- **UNKNOWN**：用户没有说明，或明确表示「不清楚」（两者都不在）。

关键业务规则：**「未提及」不等于「没有」**。只有用户明确否定时才判定为明确缺失；「想买」「担心」不等于缺失，不确定表达保持 UNKNOWN；绝不会因为 `existingCoverage` 里没有某险种就自动推断为「没有」。

---

## 5. AI / Engineering Architecture

| 层 | 技术 |
|---|---|
| 前端 | Next.js 16.3.5（App Router）+ React 19.2.8 + TypeScript 5 + Tailwind CSS 4 |
| 后端 API | Next.js Route Handler（`/api/analyze`），Node.js runtime |
| LLM | kimi-k3（OpenAI-compatible Chat Completions API），原生 fetch 直连，不引入 SDK |
| 知识检索 | **minimal local keyword-based knowledge retrieval prototype**：加载本地 Markdown 知识文档，按 frontmatter 标签 + 关键词匹配（**非 embedding / vector RAG**） |
| 规则引擎 | 纯 TypeScript 确定性函数（澄清、缺口、硬过滤、报告装配、证据闸门） |
| 编排 | `lib/workflow.ts` 串联 M1 → M5，依赖可注入（测试替换为 mock） |
| 测试 | Vitest 3.2.7 |

---

## 6. Product Data

### Real Product Catalog（runtime 默认产品源）

`data/products.ts`：**15 个真实保险产品**（真实公司 + 真实产品名 + 五类险种），是运行时 `workflow` 的**默认产品源**（`deps.products ?? getAllProducts()`）。

数据真实性约定：

- 产品名称、承保公司、险种、结构性形态为公开来源一致确认的事实；
- **未经官方条款逐项核实的保额、保费、条款原文，一律标记「待补充」**；
- `sourceVerified`：15 个产品中 **2 个为 `true`（已根据公开来源核验关键资料）、13 个为 `false`（未逐项核验）**。

**边界**：这不是实时保险产品数据库，也不是实时全市场产品抓取；并非所有字段都经过官方来源核验；缺失的保费、地区、职业限制、条款等信息保持未知、不伪造；只有当某产品存在可靠 `productUrl` 时才向用户展示产品详情入口。

### Demo Products（仅测试 fixture）

`data/demo-products.ts`：7 个**结构完整的演示产品**，仅用于测试 M4 硬过滤 / 语义匹配 / 候选生成的**稳定 fixture**（产品名为「演示医疗险A」等虚构名），**不进入 runtime 默认路径**。

---

## 7. Frontend Demo

在线 Demo：<https://ai-insurance-advisor.vercel.app/>

### 使用流程

1. **输入需求**：用日常语言描述自身情况（已有保障、家庭责任、想了解的问题）。
2. **补充澄清信息**：信息不足时，系统一次提出少量关键问题（单选 / 多选 / 是或否 / 自由文本），用户作答即可。
3. **查看分析报告**：得到「已有保障 / 值得关注的保障方向 / 可以进一步了解 / 下一步」四个区块，每个方向都标明确认状态。
4. **查看候选产品**：在有限产品库内给出经过前置筛选的候选，不排序、不打分；只有存在可靠详情链接的产品才提供入口。

当前 UI 支持完整交互闭环：

- 用户输入自然语言描述；
- 需要时展示澄清问题（单选 / 多选 / 是或否 / 自由文本）；
- 最终展示报告，面向用户的四个区块：**已有保障、值得关注的保障方向、可以进一步了解、下一步**。

候选产品卡片展示：**产品名称、保险公司、保险类型、该险种主要用途、核心保障、产品特点、风险提示、可靠产品详情链接（仅当存在 `productUrl`）**。

> 前端不展示内部字段（matchStatus、matchedNeeds、evidence、unknownAreas、sourceVerified、missingInformation、uncertainty 等），也不展示缺失的保费 / 年龄 / 职业 / 地区等未经核验的信息。

> 候选方向仅作决策参考，不构成购买建议。

---

## 8. Testing

- 测试框架：Vitest 3.2.7
- 测试文件：**27** 个（`lib/*.test.ts`，与实现同目录）
- 测试用例：**595** 个
- 结果：**595 passed**
- TypeScript 检查：`npx tsc --noEmit` 通过
- 生产构建：`npm run build` 通过

测试覆盖各模块确定性逻辑（提取归一化、澄清、缺口引擎、硬过滤、报告装配、知识检索、主体识别与事实合并）以及 M1→M5 的集成数据流；真实 LLM 路径通过依赖注入替换为 mock，不依赖 API Key。

---

## 9. Project Structure

```
.
├── app/
│   ├── api/analyze/route.ts      # POST /api/analyze，调用 workflow
│   ├── layout.tsx
│   └── page.tsx
├── components/
│   └── advisor-app.tsx           # 前端交互与报告展示
├── data/
│   ├── demo-products.ts          # 仅测试 fixture
│   ├── products.ts               # 真实产品目录（数据层原型）
│   └── knowledge/                # 本地知识文档（关键词检索语料）
├── lib/
│   ├── types.ts                  # 领域类型与常量
│   ├── llm.ts                    # LLM 传输层（kimi-k3）
│   ├── extraction.ts             # M1 需求提取
│   ├── clarification.ts          # M2 澄清
│   ├── gap.ts                    # M3 保障缺口分析
│   ├── coverage-research.ts      # M3.5 已有保障研究
│   ├── product-matching.ts       # M4 产品匹配
│   ├── product-advisor.ts        # M5 候选装配
│   ├── advisor-report.ts         # M5 报告装配
│   ├── llm-providers.ts          # 真实 LLM provider 实现
│   ├── knowledge-base.ts         # 本地关键词知识检索
│   ├── catalog.ts                # 产品目录读取接口
│   ├── signal-subject.ts         # 信号主体识别：判断信号说的是「谁」的保障
│   ├── requirement-snapshot.ts   # 需求快照校验：澄清轮沿用首轮 M1 结果，不重复抽取
│   ├── coverage-merge.ts         # 已有保障增量合并：补充信息不覆盖既有记录
│   ├── analyze-payload.ts        # /api/analyze 请求体组装（纯函数，便于测试）
│   ├── workflow.ts               # M1→M5 编排
│   └── *.test.ts                 # 27 个测试文件（与实现同目录）
├── package.json
├── vitest.config.ts
└── next.config.ts
```

---

## 10. How to Run

环境要求：Node.js 22（开发与验证使用 v22.22.2）、npm 10.9.7。

```bash
npm install
```

配置环境变量（`.env.local`，已由 `.gitignore` 忽略）：

```bash
XINYUN_API_KEY=<your-key>
```

启动开发服务器：

```bash
npm run dev
```

其他命令：

```bash
npm run test    # 运行 Vitest 测试
npm run build   # 生产构建
```

> 说明：M1 / M2 / M3.5 / M4 依赖真实 LLM，需要有效的 `XINYUN_API_KEY`；测试与构建不依赖 API Key。

---

## 11. Current Scope / Limitations

诚实说明当前边界：

- **RAG 是最小本地关键词检索原型**，不是 embedding / vector DB 语义检索。
- **真实产品目录仍有部分字段未逐项核验**（保额 / 保费 / 条款原文标记「待补充」；15 个产品中 2 个 `sourceVerified = true`、13 个为 `false`）。
- **runtime 默认使用真实产品目录**（`data/products.ts`），`demo-products.ts` 仅作测试 fixture。
- **没有互联网实时检索**：M3.5 为 LLM 领域级分析，不联网、不抓取实时产品信息。
- **定位是 decision-support prototype**：辅助梳理需求与候选方向，不是实际投保 / 购买系统，不构成任何购买建议。

---

## 12. Future Improvements

后续合理方向（均尚未实现）：

- 语义 / 向量检索（embedding-based retrieval）替代关键词检索；
- 真实产品数据的逐项核验管线（verified product data pipeline）；
- 产品信息实时更新；
- 更强的评估数据集与回归基准；
- 前端审计模式的展示细化。

---

*本项目为个人学习与作品集演示用途，所有分析结果仅供参考，不构成保险购买建议。*
