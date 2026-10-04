import { describe, it, expect } from 'vitest';
import { applyStructuredAnswers, decideClarification, mergeAnswer } from '@/lib/clarification';
import type {
  ClarificationQuestion,
  ExistingCoverage,
  ExtractedField,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M2 —— Clarification 回归测试。
 * 只测试确定性纯函数 `decideClarification` / `mergeAnswer`。
 */

function field<T>(value: T, overrides: Partial<ExtractedField<T>> = {}): ExtractedField<T> {
  return { value, ...overrides };
}

function makeRequirement(overrides: Partial<StructuredRequirement> = {}): StructuredRequirement {
  return {
    intent: null,
    profile: {},
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
    ...overrides,
  };
}

describe('decideClarification —— 字段判定', () => {
  it('intent 为 null 时按通用关键字段追问缺失项（核心画像 + 职业/城市）', () => {
    const qs = decideClarification(makeRequirement());
    expect(qs.map((q) => q.field)).toEqual([
      'age', 'incomeBand', 'existingCoverage', 'annualPremiumBudget',
      'maritalStatus', 'childrenCount', 'hasDependents', 'hasDebt',
      'occupation', 'city',
    ]);
    expect(qs.every((q) => q.kind === 'missing')).toBe(true);
  });

  it('尊重 maxQuestions 上限', () => {
    const qs = decideClarification(makeRequirement(), [], 1);
    expect(qs).toHaveLength(1);
    expect(qs[0].field).toBe('age');
  });

  it('跳过 alreadyAsked 中已问过的字段', () => {
    const qs = decideClarification(makeRequirement(), ['age', 'incomeBand']);
    expect(qs.map((q) => q.field)).toEqual([
      'existingCoverage', 'annualPremiumBudget', 'maritalStatus', 'childrenCount',
      'hasDependents', 'hasDebt', 'occupation', 'city',
    ]);
  });

  it('已提供字段不再追问', () => {
    const req = makeRequirement({
      profile: { age: field(28, { confidence: 'high' }) },
    });
    const qs = decideClarification(req);
    expect(qs.map((q) => q.field)).not.toContain('age');
  });

  it('confidence 为 low 的字段按 confirm 追问', () => {
    const req = makeRequirement({
      profile: { age: field(28, { confidence: 'low' }) },
    });
    const qs = decideClarification(req);
    const ageQ = qs.find((q) => q.field === 'age');
    expect(ageQ?.kind).toBe('confirm');
  });

  it('confidence 为 uncertain 的字段按 confirm 追问', () => {
    const req = makeRequirement({
      profile: { age: field(28, { confidence: 'uncertain' }) },
    });
    const qs = decideClarification(req);
    const ageQ = qs.find((q) => q.field === 'age');
    expect(ageQ?.kind).toBe('confirm');
  });

  it('value 为 null 的字段按 missing 追问', () => {
    const req = makeRequirement({
      profile: { age: field(null as unknown as number) },
    });
    const qs = decideClarification(req);
    const ageQ = qs.find((q) => q.field === 'age');
    expect(ageQ?.kind).toBe('missing');
  });

  it('年金险选择意图 → 使用年金关键字段（含约束字段 startAge）', () => {
    const req = makeRequirement({
      intent: { kind: 'insurance_type_selection', insuranceType: '年金险' },
    });
    const qs = decideClarification(req, [], 9);
    expect(qs.map((q) => q.field)).toContain('startAge');
    // 年金路径不含通用字段 maritalStatus（区别于 general_planning）
    expect(qs.map((q) => q.field)).not.toContain('maritalStatus');
  });

  it('医疗险选择意图 → 使用基础字段（含职业/城市，不含约束字段）', () => {
    const req = makeRequirement({
      intent: { kind: 'insurance_type_selection', insuranceType: '医疗险' },
    });
    const qs = decideClarification(req);
    expect(qs.map((q) => q.field)).toEqual([
      'age', 'incomeBand', 'existingCoverage', 'annualPremiumBudget', 'occupation', 'city',
    ]);
  });

  it('product_comparison 意图 → 只追问 budget', () => {
    const req = makeRequirement({ intent: { kind: 'product_comparison', productIds: ['x'] } });
    const qs = decideClarification(req);
    expect(qs.map((q) => q.field)).toEqual(['budget']);
  });
});

describe('decideClarification —— coverage_gap_check 查缺意图（P3-T04 Step 2）', () => {
  it('existingCoverage 未知 → 优先询问 existingCoverage（非 BASE_FIELDS 顺序）', () => {
    const req = makeRequirement({ intent: { kind: 'coverage_gap_check' } });
    const qs = decideClarification(req);
    expect(qs[0].field).toBe('existingCoverage');
    expect(qs.map((q) => q.field)).toEqual([
      'existingCoverage', 'age', 'incomeBand', 'annualPremiumBudget',
      'maritalStatus', 'childrenCount', 'hasDependents', 'hasDebt',
      'occupation', 'city',
    ]);
  });

  it('existingCoverage 已提供（空数组 = 明确无保障）→ 不再询问 existingCoverage', () => {
    const req = makeRequirement({
      intent: { kind: 'coverage_gap_check' },
      profile: { existingCoverage: field<ExistingCoverage[]>([]) },
    });
    const qs = decideClarification(req);
    expect(qs.map((q) => q.field)).not.toContain('existingCoverage');
    expect(qs[0].field).toBe('age');
  });

  it('existingCoverage 已提供（有社保/医疗险）→ 不再询问 existingCoverage', () => {
    const req = makeRequirement({
      intent: { kind: 'coverage_gap_check' },
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
        ]),
      },
    });
    const qs = decideClarification(req);
    expect(qs.map((q) => q.field)).not.toContain('existingCoverage');
  });
});

describe('decideClarification —— 结构化 UI 元数据（inputType/options）', () => {
  function allQuestions() {
    // intent 为 null 时走 GENERAL_FIELDS，用足够大的 maxQuestions 拿到全部字段
    return decideClarification(makeRequirement(), [], 99);
  }

  it('incomeBand → single，且包含完整收入区间选项', () => {
    const q = allQuestions().find((x) => x.field === 'incomeBand')!;
    expect(q.inputType).toBe('single');
    expect(q.options).toEqual([
      '5万元以下', '5–10万元', '10–20万元', '20–30万元',
      '30–50万元', '50–100万元', '100万元以上', '暂不方便提供',
    ]);
  });

  it('annualPremiumBudget → single，且提供预算区间选项', () => {
    const q = allQuestions().find((x) => x.field === 'annualPremiumBudget')!;
    expect(q.inputType).toBe('single');
    expect(q.options).toEqual([
      '5000元以下', '5000–1万元', '1–2万元', '2–5万元', '5–10万元', '10万元以上', '暂不方便提供',
    ]);
  });

  it('maritalStatus → single', () => {
    const q = allQuestions().find((x) => x.field === 'maritalStatus')!;
    expect(q.inputType).toBe('single');
    expect(q.options).toEqual(['未婚', '已婚', '离异', '丧偶']);
  });

  it('hasDebt → boolean，不提供 options', () => {
    const q = allQuestions().find((x) => x.field === 'hasDebt')!;
    expect(q.inputType).toBe('boolean');
    expect(q.options).toBeUndefined();
  });

  it('hasDependents → boolean，不提供 options', () => {
    const q = allQuestions().find((x) => x.field === 'hasDependents')!;
    expect(q.inputType).toBe('boolean');
    expect(q.options).toBeUndefined();
  });

  it('existingCoverage → multi，选项来自当前合法险种（不新增险种）', () => {
    const q = allQuestions().find((x) => x.field === 'existingCoverage')!;
    expect(q.inputType).toBe('multi');
    expect(q.options).toEqual(['寿险', '重疾险', '医疗险', '意外险', '年金险']);
  });

  it('无可靠枚举的字段（age）→ text，不提供 options', () => {
    const q = allQuestions().find((x) => x.field === 'age')!;
    expect(q.inputType).toBe('text');
    expect(q.options).toBeUndefined();
  });

  it('product_comparison 的 budget（约束字段，无枚举）→ text', () => {
    const req = makeRequirement({ intent: { kind: 'product_comparison', productIds: ['x'] } });
    const q = decideClarification(req).find((x) => x.field === 'budget')!;
    expect(q.inputType).toBe('text');
    expect(q.options).toBeUndefined();
  });

  it('年金路径：paymentMethod/liquidityNeed → single，startAge → text', () => {
    const req = makeRequirement({ intent: { kind: 'insurance_type_selection', insuranceType: '年金险' } });
    const qs = decideClarification(req, [], 99);
    expect(qs.find((x) => x.field === 'paymentMethod')?.inputType).toBe('single');
    expect(qs.find((x) => x.field === 'paymentMethod')?.options).toEqual(['趸交', '期缴']);
    expect(qs.find((x) => x.field === 'liquidityNeed')?.inputType).toBe('single');
    expect(qs.find((x) => x.field === 'liquidityNeed')?.options).toEqual(['低', '中', '高']);
    expect(qs.find((x) => x.field === 'startAge')?.inputType).toBe('text');
  });

  it('kind 语义保持不变（missing / confirm）', () => {
    const qs = allQuestions();
    expect(qs.every((q) => q.kind === 'missing')).toBe(true);
    const confirmReq = makeRequirement({ profile: { age: field(28, { confidence: 'low' }) } });
    expect(decideClarification(confirmReq).find((q) => q.field === 'age')?.kind).toBe('confirm');
  });

  it('question 文案保持不变', () => {
    expect(allQuestions().find((x) => x.field === 'incomeBand')?.question).toBe('请提供您的收入区间。');
    expect(allQuestions().find((x) => x.field === 'hasDebt')?.question).toBe('请提供您的是否有房贷或大额负债。');
  });
});

describe('applyStructuredAnswers —— 结构化澄清答案确定性写回（P0 回归）', () => {
  const incomeOptions = ['5万元以下', '5–10万元', '10–20万元', '20–30万元', '30–50万元', '50–100万元', '100万元以上', '暂不方便提供'];
  const budgetOptions = ['5000元以下', '5000–1万元', '1–2万元', '2–5万元', '5–10万元', '10万元以上', '暂不方便提供'];
  const coverageOptions = ['寿险', '重疾险', '医疗险', '意外险', '年金险'];

  function q(field: string, inputType: ClarificationQuestion['inputType'], options?: string[]): ClarificationQuestion {
    return { field, question: `请提供您的${field}。`, kind: 'missing', inputType, options };
  }

  it('incomeBand → single 写回 profile.incomeBand', () => {
    const { patch } = applyStructuredAnswers([q('incomeBand', 'single', incomeOptions)], '收入区间：20–30万元');
    expect(patch?.profile.incomeBand?.value).toBe('20–30万元');
    expect(patch?.profile.incomeBand?.source).toBe('user_confirmed');
  });

  it('annualPremiumBudget → single 写回 profile.annualPremiumBudget', () => {
    const { patch } = applyStructuredAnswers([q('annualPremiumBudget', 'single', budgetOptions)], '年度保费预算：1–2万元');
    expect(patch?.profile.annualPremiumBudget?.value).toBe('1–2万元');
  });

  it('existingCoverage → multi 写回数组（按答案出现顺序）', () => {
    const { patch } = applyStructuredAnswers([q('existingCoverage', 'multi', coverageOptions)], '已有保险：医疗险、重疾险');
    expect(patch?.profile.existingCoverage?.value).toEqual([
      { insuranceType: '医疗险', coverageAmount: null, coverageNature: 'commercial' },
      { insuranceType: '重疾险', coverageAmount: null, coverageNature: 'commercial' },
    ]);
  });

  it('boolean → hasDebt 写回 true / false', () => {
    const yes = applyStructuredAnswers([q('hasDebt', 'boolean')], '是否有房贷：是');
    expect(yes.patch?.profile.hasDebt?.value).toBe(true);
    const no = applyStructuredAnswers([q('hasDebt', 'boolean')], '是否有房贷：否');
    expect(no.patch?.profile.hasDebt?.value).toBe(false);
  });

  it('多字段同时写回（single + multi + boolean）', () => {
    const questions = [
      q('incomeBand', 'single', incomeOptions),
      q('existingCoverage', 'multi', coverageOptions),
      q('hasDebt', 'boolean'),
    ];
    const { patch } = applyStructuredAnswers(
      questions,
      '收入区间：20–30万元；已有保险：医疗险；是否有房贷：否',
    );
    expect(patch?.profile.incomeBand?.value).toBe('20–30万元');
    expect(patch?.profile.existingCoverage?.value).toEqual([{ insuranceType: '医疗险', coverageAmount: null, coverageNature: 'commercial' }]);
    expect(patch?.profile.hasDebt?.value).toBe(false);
  });

  it('text 类型不处理，patch 为 null', () => {
    const { patch } = applyStructuredAnswers([q('age', 'text')], '我30岁');
    expect(patch).toBeNull();
  });

  it('未选择 / 无匹配 → patch 为 null，不凭空填充', () => {
    const { patch } = applyStructuredAnswers([q('incomeBand', 'single', incomeOptions)], '随便说点什么');
    expect(patch).toBeNull();
  });

  it('residualText 剔除结构化选项，保留自由文本', () => {
    const { residualText } = applyStructuredAnswers(
      [q('incomeBand', 'single', incomeOptions)],
      '收入区间：20–30万元；其他情况/补充说明：我在互联网公司工作',
    );
    expect(residualText).not.toContain('20–30万元');
    expect(residualText).toContain('其他情况/补充说明：我在互联网公司工作');
  });
});

describe('mergeAnswer —— 合并澄清回答', () => {
  it('answer 为空时保留原 requirement', () => {
    const req = makeRequirement({
      intent: { kind: 'general_planning' },
      profile: { age: field(28, { evidence: '我28' }) },
    });
    const merged = mergeAnswer(req, makeRequirement());
    expect(merged.intent).toEqual({ kind: 'general_planning' });
    expect(merged.profile.age?.value).toBe(28);
  });

  it('answer 提供新 intent 时覆盖', () => {
    const req = makeRequirement({ intent: { kind: 'general_planning' } });
    const merged = mergeAnswer(
      req,
      makeRequirement({ intent: { kind: 'insurance_type_selection', insuranceType: '医疗险' } }),
    );
    expect(merged.intent).toEqual({ kind: 'insurance_type_selection', insuranceType: '医疗险' });
  });

  it('profile：answer 非 null 值覆盖原值', () => {
    const req = makeRequirement({ profile: { age: field(28) } });
    const merged = mergeAnswer(req, makeRequirement({ profile: { age: field(30) } }));
    expect(merged.profile.age?.value).toBe(30);
  });

  it('profile：answer value 为 null 不覆盖', () => {
    const req = makeRequirement({ profile: { age: field(28) } });
    const merged = mergeAnswer(
      req,
      makeRequirement({ profile: { age: field(null as unknown as number) } }),
    );
    expect(merged.profile.age?.value).toBe(28);
  });

  it('purchaseGoal：answer 明确给出时设置', () => {
    const merged = mergeAnswer(
      makeRequirement(),
      makeRequirement({ purchaseGoal: field('医疗费用保障' as const) }),
    );
    expect(merged.purchaseGoal?.value).toBe('医疗费用保障');
  });

  it('purchaseGoal：澄清回答未提及时保留原值（修复）', () => {
    const req = makeRequirement({ purchaseGoal: field('医疗费用保障' as const, { evidence: '担心住院' }) });
    const answer = makeRequirement({ profile: { age: field(24) } });
    const merged = mergeAnswer(req, answer);
    expect(merged.purchaseGoal?.value).toBe('医疗费用保障');
    expect(merged.profile.age?.value).toBe(24);
  });

  it('purchaseGoal：用户明确修改时使用新值', () => {
    const req = makeRequirement({ purchaseGoal: field('医疗费用保障' as const) });
    const answer = makeRequirement({ purchaseGoal: field('养老现金流' as const) });
    const merged = mergeAnswer(req, answer);
    expect(merged.purchaseGoal?.value).toBe('养老现金流');
  });

  it('purchaseGoal：原来没有时不凭空创建', () => {
    const req = makeRequirement();
    const merged = mergeAnswer(req, makeRequirement({ profile: { age: field(24) } }));
    expect(merged.purchaseGoal).toBeUndefined();
  });

  it('decisionConstraints：answer 非 undefined 字段覆盖', () => {
    const req = makeRequirement({ decisionConstraints: { startAge: 55 } });
    const merged = mergeAnswer(req, makeRequirement({ decisionConstraints: { startAge: 60 } }));
    expect(merged.decisionConstraints.startAge).toBe(60);
  });

  it('userPreferences：answer 非 null 覆盖，notes 追加', () => {
    const req = makeRequirement({ userPreferences: { notes: ['旧备注'] } });
    const merged = mergeAnswer(
      req,
      makeRequirement({
        userPreferences: {
          coveragePriority: field('高' as const),
          notes: ['新备注'],
        },
      }),
    );
    expect(merged.userPreferences.coveragePriority?.value).toBe('高');
    expect(merged.userPreferences.notes).toEqual(['旧备注', '新备注']);
  });

  it('extractedSignals / uncertainties 追加', () => {
    const req = makeRequirement({
      extractedSignals: [{ content: '旧信号' }],
      uncertainties: [{ subject: '旧', kind: 'missing', description: 'd' }],
    });
    const merged = mergeAnswer(
      req,
      makeRequirement({
        extractedSignals: [{ content: '新信号' }],
        uncertainties: [{ subject: '新', kind: 'missing', description: 'd2' }],
      }),
    );
    expect(merged.extractedSignals).toEqual([{ content: '旧信号' }, { content: '新信号' }]);
    expect(merged.uncertainties).toHaveLength(2);
  });

  it('providedEvidence 去重合并', () => {
    const req = makeRequirement({ providedEvidence: ['证据A'] });
    const merged = mergeAnswer(
      req,
      makeRequirement({ providedEvidence: ['证据A', '证据B'] }),
    );
    expect(merged.providedEvidence).toEqual(['证据A', '证据B']);
  });

  it('missingCritical 保留原 requirement 的值（不合并 answer）', () => {
    const req = makeRequirement({ missingCritical: ['age'] });
    const merged = mergeAnswer(req, makeRequirement({ missingCritical: ['incomeBand'] }));
    expect(merged.missingCritical).toEqual(['age']);
  });
});

describe('decideClarification —— 新增字段（occupation / city / 已有保障公司保额）', () => {
  it('occupation → single_other，且提供常见职业选项', () => {
    const q = decideClarification(makeRequirement(), [], 99).find((x) => x.field === 'occupation')!;
    expect(q.inputType).toBe('single_other');
    expect(q.options).toEqual([
      '产品经理', '程序员', '金融从业者', '教师', '医护人员', '公务员/事业单位', '个体经营/自由职业',
    ]);
  });

  it('city → single_other，且提供城市选项', () => {
    const q = decideClarification(makeRequirement(), [], 99).find((x) => x.field === 'city')!;
    expect(q.inputType).toBe('single_other');
    expect(q.options).toEqual(['北京', '上海', '广州', '深圳', '杭州', '成都']);
  });

  it('缺少职业/城市 → 会询问；已提供 → 不再询问', () => {
    const missing = decideClarification(makeRequirement(), [], 99).map((q) => q.field);
    expect(missing).toContain('occupation');
    expect(missing).toContain('city');

    const provided = decideClarification(
      makeRequirement({ profile: { occupation: field('程序员'), city: field('上海') } }),
      [],
      99,
    ).map((q) => q.field);
    expect(provided).not.toContain('occupation');
    expect(provided).not.toContain('city');
  });

  it('已有商业保障缺公司/保额 → 询问公司与保额', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
        ]),
      },
    });
    const fields = decideClarification(req, [], 99).map((q) => q.field);
    expect(fields).toContain('existingCoverageCompany');
    expect(fields).toContain('existingCoverageAmount');
  });

  it('已有商业保障已含公司/保额 → 不再询问', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '200万', company: '平安', note: '百万医疗险' },
        ]),
      },
    });
    const fields = decideClarification(req, [], 99).map((q) => q.field);
    expect(fields).not.toContain('existingCoverageCompany');
    expect(fields).not.toContain('existingCoverageAmount');
  });

  it('只有社保 → 不询问公司/保额', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
        ]),
      },
    });
    const fields = decideClarification(req, [], 99).map((q) => q.field);
    expect(fields).not.toContain('existingCoverageCompany');
    expect(fields).not.toContain('existingCoverageAmount');
  });

  it('已有商业保障已含公司但缺保额 → 只问保额，不问公司', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, company: '平安' },
        ]),
      },
    });
    const fields = decideClarification(req, [], 99).map((q) => q.field);
    expect(fields).not.toContain('existingCoverageCompany');
    expect(fields).toContain('existingCoverageAmount');
  });
});

describe('applyStructuredAnswers —— single_other 确定性写回', () => {
  function soq(fieldName: string, options: string[]): ClarificationQuestion {
    return { field: fieldName, question: `请提供您的${fieldName}。`, kind: 'missing', inputType: 'single_other', options };
  }

  it('具体选项 → 写回 profile', () => {
    const { patch } = applyStructuredAnswers(
      [soq('occupation', ['产品经理', '程序员', '金融从业者'])],
      '职业：程序员',
    );
    expect(patch?.profile.occupation?.value).toBe('程序员');
  });

  it('「其他」自由输入 → 按 label 捕获写回', () => {
    const { patch } = applyStructuredAnswers(
      [soq('occupation', ['产品经理', '程序员', '金融从业者'])],
      '职业：自由职业',
    );
    expect(patch?.profile.occupation?.value).toBe('自由职业');
  });

  it('「不清楚」→ 不写回（跳过）', () => {
    const { patch } = applyStructuredAnswers(
      [soq('existingCoverageCompany', ['平安', '众安', '太平洋', '不清楚'])],
      '已有保险所属公司：不清楚',
    );
    expect(patch).toBeNull();
  });

  it('「其他」空值 → 不写回', () => {
    const { patch } = applyStructuredAnswers(
      [soq('existingCoverageCompany', ['平安', '众安', '太平洋', '不清楚'])],
      '已有保险所属公司：其他',
    );
    expect(patch).toBeNull();
  });

  it('「不清楚」出现在选项列表也不会被匹配写回', () => {
    const { patch } = applyStructuredAnswers(
      [soq('existingCoverageCompany', ['平安', '众安', '太平洋', '中国人保', '泰康', '不清楚'])],
      '已有保险所属公司：平安',
    );
    expect(patch?.profile.existingCoverageCompany?.value).toBe('平安');
  });
});

describe('mergeAnswer —— 已有保障公司/保额回填', () => {
  it('answer 提供公司/保额 → 回填到第一条商业已有保障', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
        ]),
      },
    });
    const answer = makeRequirement({
      profile: {
        existingCoverageCompany: field('平安', { source: 'user_confirmed' }),
        existingCoverageAmount: field('200万', { source: 'user_confirmed' }),
      },
    });
    const merged = mergeAnswer(req, answer);
    expect(merged.profile.existingCoverage?.value?.[0].company).toBe('平安');
    expect(merged.profile.existingCoverage?.value?.[0].coverageAmount).toBe('200万');
    expect(merged.profile.existingCoverage?.value?.[0].note).toBe('百万医疗险');
  });

  it('只有社保 → 公司/保额不回填到社保条目', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
        ]),
      },
    });
    const answer = makeRequirement({
      profile: {
        existingCoverageCompany: field('平安'),
        existingCoverageAmount: field('200万'),
      },
    });
    const merged = mergeAnswer(req, answer);
    expect(merged.profile.existingCoverage?.value?.[0].company).toBeUndefined();
    expect(merged.profile.existingCoverage?.value?.[0].coverageAmount).toBeNull();
  });

  it('answer 不提供公司/保额 → 原条目不变', () => {
    const req = makeRequirement({
      profile: {
        existingCoverage: field<ExistingCoverage[]>([
          { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null },
        ]),
      },
    });
    const merged = mergeAnswer(req, makeRequirement({ profile: { age: field(24) } }));
    expect(merged.profile.existingCoverage?.value?.[0].company).toBeUndefined();
    expect(merged.profile.existingCoverage?.value?.[0].coverageAmount).toBeNull();
  });
});
