import { describe, it, expect } from 'vitest';
import { mergeExistingCoverageList, detectCorrectionUtterance } from '@/lib/coverage-merge';
import { parseExtractionResult } from '@/lib/extraction';
import { mergeAnswer } from '@/lib/clarification';
import type { ExistingCoverage, StructuredRequirement } from '@/lib/types';

/**
 * P4-S2 —— existingCoverage 增量合并回归测试。
 *
 * 缺陷背景：澄清回答里的保障数组会整表替换原数组，用户只补充一条信息，
 * 其它已确认的保障记录就被删掉，M3/M3.5/M4 因此基于残缺事实判断。
 */

const socialSecurity: ExistingCoverage = {
  insuranceType: '医疗险',
  coverageNature: 'social_security',
  coverageAmount: null,
  note: '社保',
};

/** 公司基本医疗保险（社保性质） */
const companyBasic: ExistingCoverage = {
  insuranceType: '医疗险',
  coverageNature: 'social_security',
  coverageAmount: null,
  note: '公司基本医疗保险',
};

/** 公司补充医疗保险（商业性质） */
const companySupplemental: ExistingCoverage = {
  insuranceType: '医疗险',
  coverageNature: 'commercial',
  coverageAmount: null,
  note: '公司补充医疗保险',
};

function repeat(count: number, item: ExistingCoverage): ExistingCoverage[] {
  return Array.from({ length: count }, () => ({ ...item }));
}

function requirementWith(coverage?: ExistingCoverage[]): StructuredRequirement {
  const profile: StructuredRequirement['profile'] = {};
  if (coverage !== undefined) profile.existingCoverage = { value: coverage, source: 'user_statement' };
  return {
    intent: null,
    profile,
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

/** 构造一条「本次回答」的需求（existingCoverage 为本次提到的条目） */
function answerWith(
  coverage: ExistingCoverage[],
  extra: Partial<StructuredRequirement['profile']> = {},
  evidence?: string,
): StructuredRequirement {
  return {
    intent: null,
    profile: {
      existingCoverage: { value: coverage, source: 'user_confirmed', ...(evidence ? { evidence } : {}) },
      ...extra,
    },
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

// ═══════════════════════════════════════════════════════════════
describe('T1. 补充一条记录的信息 → 其它记录不丢失', () => {
  it('公司基本医疗 + 公司补充医疗，补充补充医疗的承保公司 → 两条都保留，只改目标', () => {
    const merged = mergeExistingCoverageList(
      [companyBasic, companySupplemental],
      [{ ...companySupplemental, company: 'A公司' }],
    );

    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(companyBasic); // 未提及的条目一字不动
    expect(merged[1].note).toBe('公司补充医疗保险');
    expect(merged[1].company).toBe('A公司');
    // 两条不同性质的保障不会被合并成一条
    expect(merged.map((e) => e.coverageNature)).toEqual(['social_security', 'commercial']);
  });

  it('未提及的条目数量与顺序稳定（原记录在前，新记录追加在后）', () => {
    const merged = mergeExistingCoverageList([socialSecurity], [
      { insuranceType: '重疾险', coverageNature: 'commercial', coverageAmount: '30万' },
    ]);
    expect(merged.map((e) => e.insuranceType)).toEqual(['医疗险', '重疾险']);
    expect(merged[0]).toEqual(socialSecurity);
  });

  it('同一份补充重复合并是幂等的（不产生重复条目）', () => {
    const incoming = [{ ...companySupplemental, company: 'A公司' }];
    const once = mergeExistingCoverageList([companyBasic, companySupplemental], incoming);
    const twice = mergeExistingCoverageList(once, incoming);
    expect(twice).toHaveLength(2);
    expect(twice).toEqual(once);
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T2. 性质 / 险种不同 → 不合并', () => {
  it('社保与商业医疗险作为两条独立记录存在（即使险种都是医疗险）', () => {
    const merged = mergeExistingCoverageList([socialSecurity], [
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '200万', note: '百万医疗险' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(socialSecurity);
    expect(merged[1].coverageNature).toBe('commercial');
  });

  it('险种不同（医疗险 / 重疾险）即使性质都是 commercial 也不合并', () => {
    const merged = mergeExistingCoverageList(
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' }],
      [{ insuranceType: '重疾险', coverageNature: 'commercial', coverageAmount: '50万' }],
    );
    expect(merged).toHaveLength(2);
  });

  it('产品名不同 → 明确不是同一条（不再按险种兜底匹配）', () => {
    const merged = mergeExistingCoverageList(
      [
        {
          insuranceType: '医疗险',
          coverageNature: 'commercial',
          coverageAmount: null,
          productName: 'e生保',
        },
      ],
      [
        {
          insuranceType: '医疗险',
          coverageNature: 'commercial',
          coverageAmount: '300万',
          productName: '尊享e生',
        },
      ],
    );
    expect(merged).toHaveLength(2);
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T3. 普通补充不覆盖已确认事实', () => {
  const confirmed: ExistingCoverage = {
    insuranceType: '医疗险',
    coverageNature: 'commercial',
    coverageAmount: '200万',
    company: '平安',
    note: '百万医疗险',
  };

  it('补充时不覆盖已确认的承保公司与保额（只填空字段）', () => {
    const merged = mergeExistingCoverageList(
      [confirmed],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '300万', company: '众安', note: '百万医疗险' }],
      'supplement',
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].company).toBe('平安');
    expect(merged[0].coverageAmount).toBe('200万');
  });

  it('只补空字段：原本缺 company 时补上，已有 coverageAmount 保留', () => {
    const merged = mergeExistingCoverageList(
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '200万', note: '百万医疗险' }],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '300万', company: '众安', note: '百万医疗险' }],
      'supplement',
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].company).toBe('众安');
    expect(merged[0].coverageAmount).toBe('200万');
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T4. 明确更正可以修改对应字段', () => {
  const confirmed: ExistingCoverage = {
    insuranceType: '医疗险',
    coverageNature: 'commercial',
    coverageAmount: '200万',
    company: '平安',
    note: '百万医疗险',
  };

  it('更正承保公司 → 只改 company', () => {
    const merged = mergeExistingCoverageList(
      [confirmed],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, company: '众安', note: '百万医疗险' }],
      'correction',
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].company).toBe('众安');
  });

  it('更正一个字段不会清空同一记录的其它字段', () => {
    // 回答里只有保额（新值），公司 / 产品名 / 备注都没重说
    const merged = mergeExistingCoverageList(
      [confirmed],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '300万' }],
      'correction',
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      coverageAmount: '300万',
      company: '平安',
      note: '百万医疗险',
      insuranceType: '医疗险',
      coverageNature: 'commercial',
    });
  });

  it('更正不会删掉其它保障记录', () => {
    const merged = mergeExistingCoverageList(
      [companyBasic, companySupplemental],
      [{ ...companySupplemental, company: 'B公司' }],
      'correction',
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(companyBasic);
    expect(merged[1].company).toBe('B公司');
  });

  it('更正保额时保留原有更完整的 note（只是同一说法的长短写法）', () => {
    const merged = mergeExistingCoverageList(
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '20万', note: '公司补充医疗保险' }],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '30万', note: '公司补充医疗' }],
      'correction',
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].coverageAmount).toBe('30万');
    expect(merged[0].note).toBe('公司补充医疗保险');
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T5. 无法确认匹配对象 → 不误覆盖', () => {
  const millionMedical: ExistingCoverage = {
    insuranceType: '医疗险',
    coverageNature: 'commercial',
    coverageAmount: null,
    note: '百万医疗险',
  };
  const companyMedical: ExistingCoverage = {
    insuranceType: '医疗险',
    coverageNature: 'commercial',
    coverageAmount: null,
    note: '公司补充医疗',
  };

  it('两条同为商业医疗险且无名称线索 → 保留为独立记录，既有记录一条不改', () => {
    const merged = mergeExistingCoverageList(
      [millionMedical, companyMedical],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, company: 'A公司' }],
    );
    expect(merged).toHaveLength(3);
    expect(merged[0]).toEqual(millionMedical);
    expect(merged[1]).toEqual(companyMedical);
    expect(merged[2].company).toBe('A公司');
  });

  it('更正模式下同样不猜：多条候选时不动任何既有记录', () => {
    const merged = mergeExistingCoverageList(
      [millionMedical, companyMedical],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, company: 'A公司' }],
      'correction',
    );
    expect(merged).toHaveLength(3);
    expect(merged[0]).toEqual(millionMedical);
    expect(merged[1]).toEqual(companyMedical);
  });

  it('note 是关键线索：来源说明一致时才视为同一条', () => {
    const merged = mergeExistingCoverageList(
      [millionMedical, companyMedical],
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, company: 'A公司', note: '公司补充医疗' }],
    );
    expect(merged).toHaveLength(2);
    expect(merged[1].company).toBe('A公司');
    expect(merged[0]).toEqual(millionMedical);
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T6. 更正表达识别（仅用于选择合并模式）', () => {
  it('明确更正的说法 → true', () => {
    for (const text of [
      '我刚才说错了，之前说的承保公司不是A，而是B。',
      '公司补充医疗的保额不是20万，是30万。',
      '保额记错了，改成30万。',
      '更正一下：公司补充医疗是平安的。',
      '之前说的承保公司有误。',
    ]) {
      expect(detectCorrectionUtterance(text), text).toBe(true);
    }
  });

  it('普通补充 / 不确定表达 → false（不把猜测当更正）', () => {
    for (const text of [
      '我还有一份公司补充医疗。',
      '公司医疗险的保额是20万。',
      '承保公司是A公司。',
      '保额大概是30万左右。',
      '应该是200万吧。',
      '',
      undefined,
    ]) {
      expect(detectCorrectionUtterance(text), String(text)).toBe(false);
    }
  });

  it('未显式指定模式时，回答自带的 evidence 决定模式', () => {
    const base = requirementWith([{ ...companySupplemental, company: 'A公司' }]);
    const supplement = mergeAnswer(base, answerWith([{ ...companySupplemental, company: 'B公司' }], {}, '公司补充医疗是B公司的'));
    expect(supplement.profile.existingCoverage?.value?.[0].company).toBe('A公司');

    const correction = mergeAnswer(
      base,
      answerWith([{ ...companySupplemental, company: 'B公司' }], {}, '刚才说错了，不是A公司，是B公司'),
    );
    expect(correction.profile.existingCoverage?.value?.[0].company).toBe('B公司');
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T7. mergeAnswer 层：增量合并 + 家庭成员隔离', () => {  it('回答只补充一条 → 原有多条全部保留', () => {
    const base = requirementWith([companyBasic, companySupplemental]);
    const answer = answerWith([{ ...companySupplemental, company: 'A公司' }]);
    const merged = mergeAnswer(base, answer);

    const coverage = merged.profile.existingCoverage?.value ?? [];
    expect(coverage).toHaveLength(2);
    expect(coverage[0]).toEqual(companyBasic);
    expect(coverage[1].company).toBe('A公司');
  });

  it('家庭成员保障仍不混入本人保障（只进 extractedSignals）', () => {
    const base = requirementWith([socialSecurity]);
    const answer: StructuredRequirement = {
      intent: null,
      profile: {},
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [
        { content: '父母均有基本医疗保险', subject: 'family', relatedPerson: '父母', confidence: 'high' },
      ],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };
    const merged = mergeAnswer(base, answer);

    // 本人保障维持原样（一条社保），没有被「父母的保障」污染
    expect(merged.profile.existingCoverage?.value).toEqual([socialSecurity]);
    expect(merged.extractedSignals).toHaveLength(1);
    expect(merged.extractedSignals[0].subject).toBe('family');
  });

  it('空数组回答仍然保留原值（「这次没提」≠「没有保障」）', () => {
    const merged = mergeAnswer(requirementWith(repeat(2, socialSecurity)), answerWith([]));
    expect(merged.profile.existingCoverage?.value).toHaveLength(2);
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T8. 端到端：M2 LLM 输出（parseExtractionResult）→ mergeAnswer', () => {
  /** 直接喂 M2 的原始 JSON（与真实模型输出同形状），走归一化 + 合并全链路 */
  function llmAnswer(payload: unknown): StructuredRequirement {
    return parseExtractionResult(JSON.stringify(payload));
  }

  it('用户补充「公司补充医疗保险的承保公司是 A 公司」→ 只补这条，社保记录仍在', () => {
    const base = requirementWith([companyBasic, companySupplemental]);
    const answer = llmAnswer({
      profile: {
        existingCoverage: {
          value: [{ insuranceType: '医疗险', coverageAmount: null, note: '公司补充医疗保险', company: 'A公司' }],
          source: 'user_confirmed',
          evidence: '公司补充医疗保险的承保公司是A公司',
        },
      },
    });

    const merged = mergeAnswer(base, answer);
    const coverage = merged.profile.existingCoverage?.value ?? [];
    expect(coverage).toHaveLength(2);
    expect(coverage[0]).toEqual(companyBasic);
    expect(coverage[1].company).toBe('A公司');
    expect(coverage[1].coverageNature).toBe('commercial');
  });

  it('用户说「我说错了，不是A公司，而是B公司」→ evidence 触发更正模式，改写承保公司', () => {
    const base = requirementWith([{ ...companySupplemental, company: 'A公司' }]);
    const answer = llmAnswer({
      profile: {
        existingCoverage: {
          value: [{ insuranceType: '医疗险', coverageAmount: null, note: '公司补充医疗保险', company: 'B公司' }],
          source: 'user_confirmed',
          evidence: '我说错了，公司补充医疗保险不是A公司，而是B公司',
        },
      },
    });

    const merged = mergeAnswer(base, answer);
    const coverage = merged.profile.existingCoverage?.value ?? [];
    expect(coverage).toHaveLength(1);
    expect(coverage[0].company).toBe('B公司');
  });
});

// ═══════════════════════════════════════════════════════════════
describe('T9. 险种级「再次确认」不产生重复记录（F1 修复）', () => {
  /** M2 multi 控件产出的记录形态：只有险种 + 性质，没有任何识别字段 */
  const typeOnly: ExistingCoverage = {
    insuranceType: '医疗险',
    coverageNature: 'commercial',
    coverageAmount: null,
  };

  it('已有两条商业医疗保障 → 再输入「医疗险 + commercial」不追加', () => {
    const merged = mergeExistingCoverageList(
      [companySupplemental, { ...companySupplemental, note: '百万医疗险' }],
      [{ ...typeOnly }],
    );

    expect(merged).toHaveLength(2);
    expect(merged.map((e) => e.note)).toEqual(['公司补充医疗保险', '百万医疗险']);
  });

  it('已有社保医疗 → 再输入商业医疗（仅险种级）不跳过，照常追加', () => {
    const merged = mergeExistingCoverageList([socialSecurity], [{ ...typeOnly }]);

    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(socialSecurity); // 社保性质未被改写
    expect(merged[1].coverageNature).toBe('commercial');
  });

  it('已有社保医疗 → 再输入社保医疗（仅险种级）视为确认，不重复', () => {
    const merged = mergeExistingCoverageList(
      [socialSecurity],
      [{ insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null }],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(socialSecurity);
  });

  it('incoming 带 company → 继续原有匹配逻辑（两条同类无法定位 → 追加，不吞）', () => {
    const merged = mergeExistingCoverageList(
      [companySupplemental, { ...companySupplemental, note: '百万医疗险' }],
      [{ ...typeOnly, company: 'A公司' }],
    );

    expect(merged).toHaveLength(3);
    expect(merged[2].company).toBe('A公司');
    expect(merged[2].note).toBeUndefined();
  });

  it('incoming 带 productName → 继续原有匹配逻辑（命中唯一 → 合并，不新增）', () => {
    const merged = mergeExistingCoverageList(
      [companySupplemental, { ...companySupplemental, note: '百万医疗险', productName: '尊享e生' }],
      [{ ...typeOnly, productName: '尊享e生' }],
    );

    expect(merged).toHaveLength(2);
    expect(merged[1].productName).toBe('尊享e生');
    expect(merged[1].note).toBe('百万医疗险');
  });

  it('incoming 带 note → 继续原有匹配逻辑（命中唯一 → 合并，不新增）', () => {
    const merged = mergeExistingCoverageList(
      [companySupplemental, { ...companySupplemental, note: '百万医疗险' }],
      [{ ...typeOnly, note: '百万医疗险' }],
    );

    expect(merged).toHaveLength(2);
    expect(merged[1].note).toBe('百万医疗险');
  });

  it('不同保障对象：家庭成员记录带识别信息时不被吞，也不被改写', () => {
    const family: ExistingCoverage[] = [
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '父亲的公司团险' },
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '孩子的学平险' },
    ];

    // 险种级确认：只说明「本人有医疗险」，不指向任何一条家庭成员记录 → 不追加空记录，也不动那两条
    const confirmed = mergeExistingCoverageList(family, [{ ...typeOnly }]);
    expect(confirmed).toHaveLength(2);
    expect(confirmed.map((e) => e.note)).toEqual(['父亲的公司团险', '孩子的学平险']);
    expect(confirmed[0]).toEqual(family[0]);
    expect(confirmed[1]).toEqual(family[1]);

    // 带家庭成员标识的 incoming 不属于「仅险种级」→ 走原有逻辑，追加为独立记录
    const appended = mergeExistingCoverageList(family, [
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '母亲的百万医疗险' },
    ]);
    expect(appended).toHaveLength(3);
    expect(appended[2].note).toBe('母亲的百万医疗险');
  });

  it('原有「明确更正」行为不变：只改被 note 命中的那一条', () => {
    const base: ExistingCoverage[] = [
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '公司补充医疗' },
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '20万', company: '平安', note: '百万医疗险' },
    ];
    const merged = mergeExistingCoverageList(
      base,
      [{ insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '30万', note: '百万医疗险' }],
      'correction',
    );

    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(base[0]);
    expect(merged[1].coverageAmount).toBe('30万');
    expect(merged[1].company).toBe('平安');
  });

  it('原有「普通补充」行为不变：只填空字段，不覆盖已确认值', () => {
    const merged = mergeExistingCoverageList(
      [{ ...companySupplemental, coverageAmount: '20万', company: '平安' }],
      [{ ...typeOnly, coverageAmount: '30万', company: '众安', note: '公司补充医疗保险' }],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].coverageAmount).toBe('20万');
    expect(merged[0].company).toBe('平安');
  });

  it('两条同质记录 + 无法唯一匹配的更正 → 仍不误改（原有行为）', () => {
    const base: ExistingCoverage[] = [
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '公司补充医疗' },
      { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: '20万', company: '平安', note: '百万医疗险' },
    ];
    const merged = mergeExistingCoverageList(base, [{ ...typeOnly, company: '众安' }], 'correction');

    // incoming 带 company，不属于「仅险种级」→ 走原逻辑：同级多个候选 → 追加，不改任何既有记录
    expect(merged).toHaveLength(3);
    expect(merged[0]).toEqual(base[0]);
    expect(merged[1]).toEqual(base[1]);
  });
});
