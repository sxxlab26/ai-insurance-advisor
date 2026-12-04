import { describe, it, expect } from 'vitest';
import { applyCoverageGapCheckOverride, parseExtractionResult } from '@/lib/extraction';

/**
 * M1 —— Requirement Extraction 回归测试。
 *
 * 只测试确定性纯函数 `parseExtractionResult`（`extractRequirement` 依赖 LLM / API Key，
 * 不在此测试）。这些用例验证「当前实际行为」，不重新定义行为。
 */

function json(obj: unknown): string {
  return JSON.stringify(obj);
}

describe('parseExtractionResult —— JSON 解析', () => {
  it('解析纯净 JSON 对象', () => {
    const raw = json({ intent: { kind: 'general_planning' } });
    const out = parseExtractionResult(raw);
    expect(out.intent).toEqual({ kind: 'general_planning' });
  });

  it('解析 ```json 代码块包裹的内容', () => {
    const raw = '```json\n' + json({ intent: { kind: 'general_planning' } }) + '\n```';
    const out = parseExtractionResult(raw);
    expect(out.intent).toEqual({ kind: 'general_planning' });
  });

  it('无法解析为 JSON 时返回空输出 + uncertainty', () => {
    const out = parseExtractionResult('这不是 JSON');
    expect(out.intent).toBeNull();
    expect(out.profile).toEqual({});
    expect(out.uncertainties).toEqual([
      { subject: 'requirement_extraction', kind: 'uncertain', description: 'LLM 返回内容无法解析为 JSON' },
    ]);
  });

  it('从含前后缀的文本中提取 JSON 子串', () => {
    const raw = '前置说明 ' + json({ intent: { kind: 'general_planning' } }) + ' 后置说明';
    const out = parseExtractionResult(raw);
    expect(out.intent).toEqual({ kind: 'general_planning' });
  });
});

describe('parseExtractionResult —— intent 规范化', () => {
  it('general_planning 原样保留', () => {
    const out = parseExtractionResult(json({ intent: { kind: 'general_planning' } }));
    expect(out.intent).toEqual({ kind: 'general_planning' });
  });

  it('insurance_type_selection 合法险种原样保留', () => {
    const out = parseExtractionResult(
      json({ intent: { kind: 'insurance_type_selection', insuranceType: '医疗险' } }),
    );
    expect(out.intent).toEqual({ kind: 'insurance_type_selection', insuranceType: '医疗险' });
  });

  it('insurance_type_selection 非法险种 → intent 为 null', () => {
    const out = parseExtractionResult(
      json({ intent: { kind: 'insurance_type_selection', insuranceType: '车险' } }),
    );
    expect(out.intent).toBeNull();
  });

  it('product_comparison 合法 productIds 原样保留', () => {
    const out = parseExtractionResult(
      json({ intent: { kind: 'product_comparison', productIds: ['a', 'b'] } }),
    );
    expect(out.intent).toEqual({ kind: 'product_comparison', productIds: ['a', 'b'] });
  });

  it('product_comparison 非字符串 id → intent 为 null', () => {
    const out = parseExtractionResult(
      json({ intent: { kind: 'product_comparison', productIds: [1, 2] } }),
    );
    expect(out.intent).toBeNull();
  });

  it('缺省 intent → null', () => {
    const out = parseExtractionResult(json({}));
    expect(out.intent).toBeNull();
  });
});

describe('applyCoverageGapCheckOverride —— 查缺意图确定性识别（P3-T04 Step 1）', () => {
  /** 用指定 LLM 意图 + 原始用户输入，得到 override 后的最终 intent */
  function intentAfter(rawIntent: unknown, userInput: string) {
    const raw = rawIntent === undefined ? json({}) : json({ intent: rawIntent });
    return applyCoverageGapCheckOverride(parseExtractionResult(raw), userInput).intent;
  }

  it('A. 「帮我看看还缺什么」→ coverage_gap_check（从 general_planning 覆盖）', () => {
    expect(intentAfter({ kind: 'general_planning' }, '帮我看看还缺什么')).toEqual({
      kind: 'coverage_gap_check',
    });
  });

  it('「帮我看看还缺什么」且 LLM 未给 intent（null）→ coverage_gap_check', () => {
    expect(intentAfter(undefined, '帮我看看还缺什么')).toEqual({ kind: 'coverage_gap_check' });
  });

  it('B. 「看看我的保险还缺什么」→ coverage_gap_check', () => {
    expect(intentAfter({ kind: 'general_planning' }, '看看我的保险还缺什么')).toEqual({
      kind: 'coverage_gap_check',
    });
  });

  it('C. 「帮我查查保障缺口」→ coverage_gap_check', () => {
    expect(intentAfter({ kind: 'general_planning' }, '帮我查查保障缺口')).toEqual({
      kind: 'coverage_gap_check',
    });
  });

  it('D. 「我想买医疗险」→ 保持 insurance_type_selection（不覆盖）', () => {
    expect(
      intentAfter({ kind: 'insurance_type_selection', insuranceType: '医疗险' }, '我想买医疗险'),
    ).toEqual({ kind: 'insurance_type_selection', insuranceType: '医疗险' });
  });

  it('E. 「我想买保险，看看还缺什么」+ 已有 insurance_type_selection → 不覆盖', () => {
    expect(
      intentAfter(
        { kind: 'insurance_type_selection', insuranceType: '医疗险' },
        '我想买保险，看看还缺什么',
      ),
    ).toEqual({ kind: 'insurance_type_selection', insuranceType: '医疗险' });
  });

  it('E2. 「我想买保险，看看还缺什么」+ general_planning → coverage_gap_check', () => {
    expect(intentAfter({ kind: 'general_planning' }, '我想买保险，看看还缺什么')).toEqual({
      kind: 'coverage_gap_check',
    });
  });

  it('F. 「我缺钱」→ 不触发 coverage_gap_check', () => {
    expect(intentAfter(undefined, '我缺钱')).toBeNull();
    expect(intentAfter({ kind: 'general_planning' }, '我缺钱')).toEqual({ kind: 'general_planning' });
  });

  it('G. 「我缺时间」→ 不触发 coverage_gap_check', () => {
    expect(intentAfter(undefined, '我缺时间')).toBeNull();
  });

  it('「我缺经验」→ 不触发 coverage_gap_check', () => {
    expect(intentAfter(undefined, '我缺经验')).toBeNull();
  });
});

describe('parseExtractionResult —— intent 归一化（P1-1：快照往返不丢 coverage_gap_check）', () => {
  it('LLM 直接输出 coverage_gap_check → 保留（不再被归一化成 null）', () => {
    const out = parseExtractionResult(json({ intent: { kind: 'coverage_gap_check' } }));
    expect(out.intent).toEqual({ kind: 'coverage_gap_check' });
  });

  it('其余 intent 的归一化行为不变', () => {
    expect(parseExtractionResult(json({ intent: { kind: 'general_planning' } })).intent).toEqual({
      kind: 'general_planning',
    });
    expect(
      parseExtractionResult(json({ intent: { kind: 'insurance_type_selection', insuranceType: '医疗险' } }))
        .intent,
    ).toEqual({ kind: 'insurance_type_selection', insuranceType: '医疗险' });
    expect(
      parseExtractionResult(json({ intent: { kind: 'product_comparison', productIds: ['a'] } })).intent,
    ).toEqual({ kind: 'product_comparison', productIds: ['a'] });
    // 无法归类的意图仍降级为 null（不放宽既有约束）
    expect(
      parseExtractionResult(json({ intent: { kind: 'insurance_type_selection', insuranceType: '宠物险' } }))
        .intent,
    ).toBeNull();
    expect(parseExtractionResult(json({ intent: { kind: 'unknown_kind' } })).intent).toBeNull();
    expect(parseExtractionResult(json({})).intent).toBeNull();
  });
});

describe('parseExtractionResult —— profile 字段规范化', () => {
  it('带完整 source/evidence/confidence 的字段被保留', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          age: { value: 28, source: 'user_statement', evidence: '我今年28岁', confidence: 'high' },
        },
      }),
    );
    expect(out.profile.age).toEqual({
      value: 28,
      source: 'user_statement',
      evidence: '我今年28岁',
      confidence: 'high',
    });
  });

  it('value 为 null 但带 evidence 的字段被保留，confidence 默认 uncertain', () => {
    const out = parseExtractionResult(
      json({ profile: { age: { value: null, evidence: '没说我多大' } } }),
    );
    expect(out.profile.age?.value).toBeNull();
    expect(out.profile.age?.evidence).toBe('没说我多大');
    expect(out.profile.age?.confidence).toBe('uncertain');
    expect(out.profile.age?.source).toBeUndefined();
  });

  it('裸 value（无 source/evidence）→ 降级为 null，防止幻觉', () => {
    const out = parseExtractionResult(json({ profile: { age: { value: 28 } } }));
    expect(out.profile.age?.value).toBeNull();
    expect(out.profile.age?.confidence).toBe('uncertain');
  });

  it('类型不合法 → value 为 null，但保留 source/evidence', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          age: { value: '二十八', source: 'user_statement', evidence: '二十八岁', confidence: 'high' },
        },
      }),
    );
    expect(out.profile.age?.value).toBeNull();
    expect(out.profile.age?.source).toBe('user_statement');
    expect(out.profile.age?.evidence).toBe('二十八岁');
  });

  it('布尔字段明确 false 被保留（未知 ≠ false）', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          hasDependents: {
            value: false,
            source: 'user_statement',
            evidence: '我没有需要赡养的老人',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.hasDependents?.value).toBe(false);
  });

  it('布尔字段 value 为 null 且无 evidence → 被丢弃（未知）', () => {
    const out = parseExtractionResult(json({ profile: { hasDebt: { value: null } } }));
    expect(out.profile.hasDebt).toBeUndefined();
  });

  it('goals 含非字符串元素时整体降级为 null（整体校验，不逐项过滤）', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          goals: { value: ['保障家人', 123, '养老'], source: 'user_statement', evidence: '目标' },
        },
      }),
    );
    expect(out.profile.goals?.value).toBeNull();
  });

  // existingCoverage 支持「裸数组」与「{value:[...]} 包裹」两种形式，逐项归一化。
  it('existingCoverage 以裸数组给出时被归一化保留', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          existingCoverage: [{ insuranceType: '医疗险', coverageAmount: '50万' }],
        },
      }),
    );
    expect(out.profile.existingCoverage?.value).toEqual([
      { insuranceType: '医疗险', coverageAmount: '50万', coverageNature: 'commercial' },
    ]);
  });

  it('existingCoverage 以 {value:[...]} 包裹时被保留', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          existingCoverage: {
            value: [{ insuranceType: '医疗险', coverageAmount: '50万' }],
            source: 'user_statement',
            evidence: '我有百万医疗险',
          },
        },
      }),
    );
    expect(out.profile.existingCoverage?.value).toEqual([
      { insuranceType: '医疗险', coverageAmount: '50万', coverageNature: 'commercial' },
    ]);
  });
});

describe('parseExtractionResult —— hasDependents 边界（P2-1）', () => {
  function hasDependentsOf(evidence: string): boolean | null | undefined {
    const out = parseExtractionResult(
      json({
        profile: {
          hasDependents: { value: true, source: 'ai_inferred', evidence, confidence: 'high' },
        },
      }),
    );
    return out.profile.hasDependents?.value;
  }

  it('「有孩子」→ 不确认为 true（降为 null）', () => {
    expect(hasDependentsOf('有孩子')).toBeNull();
  });

  it('「有两个孩子」→ 不确认为 true', () => {
    expect(hasDependentsOf('有两个孩子')).toBeNull();
  });

  it('「有房贷」→ 不确认为 true', () => {
    expect(hasDependentsOf('有房贷')).toBeNull();
  });

  it('「已婚，有两个孩子」→ 不确认为 true', () => {
    expect(hasDependentsOf('已婚，有两个孩子')).toBeNull();
  });

  it('「需要赡养老人」→ 确认为 true', () => {
    expect(hasDependentsOf('需要赡养老人')).toBe(true);
  });

  it('「父母主要由我供养」→ 确认为 true', () => {
    expect(hasDependentsOf('父母主要由我供养')).toBe(true);
  });

  it('「父母需要我的经济支持」→ 确认为 true', () => {
    expect(hasDependentsOf('父母需要我的经济支持')).toBe(true);
  });

  it('「我是家庭主要经济支柱」→ 确认为 true', () => {
    expect(hasDependentsOf('我是家庭主要经济支柱')).toBe(true);
  });

  it('T01 混合 evidence（含「需要赡养老人」）→ 仍确认为 true', () => {
    expect(hasDependentsOf('有一个3岁的孩子，有房贷，需要赡养老人')).toBe(true);
  });
});

describe('parseExtractionResult —— childrenCount 边界（P3-T05）', () => {
  /** 构造 LLM 输出 childrenCount 字段并归一化，返回归一化后的 value */
  function childrenCountOf(evidence: string, value = 1): number | null | undefined {
    const out = parseExtractionResult(
      json({
        profile: {
          childrenCount: { value, source: 'user_statement', evidence, confidence: 'high' },
        },
      }),
    );
    return out.profile.childrenCount?.value;
  }

  it('A. 「我有孩子」→ 降为 null（存在性不写数量，绝不默认映射为 1）', () => {
    expect(childrenCountOf('我有孩子')).toBeNull();
  });

  it('「我有娃」→ 降为 null', () => {
    expect(childrenCountOf('我有娃')).toBeNull();
  });

  it('B. 「我有一个孩子」→ 保留 1', () => {
    expect(childrenCountOf('我有一个孩子', 1)).toBe(1);
  });

  it('C. 「我有两个孩子」→ 保留 2', () => {
    expect(childrenCountOf('我有两个孩子', 2)).toBe(2);
  });

  it('D. 「我有2个孩子」→ 保留 2', () => {
    expect(childrenCountOf('我有2个孩子', 2)).toBe(2);
  });

  it('「没有孩子」→ childrenCount=0 保留（明确的无子女，非未知）', () => {
    expect(childrenCountOf('没有孩子', 0)).toBe(0);
  });

  it('「无子女」→ childrenCount=0 保留', () => {
    expect(childrenCountOf('无子女', 0)).toBe(0);
  });

  it('E. hasDependents 边界与 childrenCount 边界互不干扰', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          childrenCount: { value: 1, source: 'user_statement', evidence: '我有孩子', confidence: 'high' },
          hasDependents: { value: true, source: 'ai_inferred', evidence: '有孩子', confidence: 'high' },
        },
      }),
    );
    // 「有孩子」既不写 childrenCount 数字，也不支撑 hasDependents=true
    expect(out.profile.childrenCount?.value).toBeNull();
    expect(out.profile.hasDependents?.value).toBeNull();
  });
});

describe('parseExtractionResult —— 未知 profile key 降级为 signal', () => {
  it('未知字段被降级为 schema_extension signal', () => {
    const out = parseExtractionResult(
      json({ profile: { hobby: { value: '滑雪', evidence: '我喜欢滑雪' } } }),
    );
    expect(out.extractedSignals).toContainEqual({
      content: 'hobby: 滑雪',
      category: 'schema_extension',
      evidence: '我喜欢滑雪',
    });
  });
});

describe('parseExtractionResult —— purchaseGoal / preferences / constraints', () => {
  it('purchaseGoal 合法值被保留', () => {
    const out = parseExtractionResult(
      json({
        purchaseGoal: {
          value: '医疗费用保障',
          source: 'user_statement',
          evidence: '担心住院花钱',
          confidence: 'high',
        },
      }),
    );
    expect(out.purchaseGoal?.value).toBe('医疗费用保障');
  });

  it('purchaseGoal 非法值 → value 为 null', () => {
    const out = parseExtractionResult(json({ purchaseGoal: { value: '买彩票', source: 'x' } }));
    expect(out.purchaseGoal?.value).toBeNull();
  });

  it('userPreferences 合法档位被保留，notes 过滤空串', () => {
    const out = parseExtractionResult(
      json({
        userPreferences: {
          coveragePriority: { value: '高', source: 'user_statement', evidence: '我要保障够' },
          notes: ['偏好性价比', '', '  '],
        },
      }),
    );
    expect(out.userPreferences.coveragePriority?.value).toBe('高');
    expect(out.userPreferences.notes).toEqual(['偏好性价比']);
  });

  it('decisionConstraints 合法字段被保留', () => {
    const out = parseExtractionResult(
      json({ decisionConstraints: { paymentMethod: '期缴', startAge: 60 } }),
    );
    expect(out.decisionConstraints).toEqual({ paymentMethod: '期缴', startAge: 60 });
  });
});

describe('parseExtractionResult —— evidence 汇总去重', () => {
  it('providedEvidence 与 profile 字段 evidence 去重', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          age: { value: 28, source: 'user_statement', evidence: '我今年28岁' },
        },
        providedEvidence: ['我今年28岁', '我担心住院'],
      }),
    );
    expect(out.providedEvidence).toEqual(['我今年28岁', '我担心住院']);
  });
});

describe('parseExtractionResult —— signals / uncertainties 规范化', () => {
  it('extractedSignals 跳过空 content', () => {
    const out = parseExtractionResult(
      json({ extractedSignals: [{ content: '' }, { content: '未来可能出国' }] }),
    );
    expect(out.extractedSignals).toEqual([{ content: '未来可能出国' }]);
  });

  it('uncertainties 跳过空 subject，非法 kind 回退为 uncertain', () => {
    const out = parseExtractionResult(
      json({
        uncertainties: [
          { subject: '', kind: 'missing', description: '空' },
          { subject: '已有保障', kind: 'not-a-kind', description: 'd' },
        ],
      }),
    );
    expect(out.uncertainties).toEqual([
      { subject: '已有保障', kind: 'uncertain', description: 'd' },
    ]);
  });
});

describe('parseExtractionResult —— explicitlyMissingCoverage（T07 Step 2）', () => {
  it('Test1. 有医疗险 + 明确没有重疾险 → existingCoverage 含医疗险，explicitlyMissingCoverage 含重疾险', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          existingCoverage: {
            value: [{ insuranceType: '医疗险', coverageAmount: '200万' }],
            source: 'user_statement',
            evidence: '我有百万医疗险',
            confidence: 'high',
          },
          explicitlyMissingCoverage: {
            value: ['重疾险'],
            source: 'user_statement',
            evidence: '我没有重疾险',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.existingCoverage?.value?.[0]?.insuranceType).toBe('医疗险');
    expect(out.profile.explicitlyMissingCoverage?.value).toEqual(['重疾险']);
    expect(out.profile.explicitlyMissingCoverage?.evidence).toBe('我没有重疾险');
  });

  it('Test2. 重疾险不太清楚 → 不进入 explicitlyMissingCoverage', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          explicitlyMissingCoverage: {
            value: ['重疾险'],
            source: 'user_statement',
            evidence: '重疾险我不太清楚',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });

  it('Test3. 「想买重疾险」不是明确缺失', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          explicitlyMissingCoverage: {
            value: ['重疾险'],
            source: 'user_statement',
            evidence: '我想买重疾险',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });

  it('Test4. 「担心重大疾病」不是明确缺失', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          explicitlyMissingCoverage: {
            value: ['重疾险'],
            source: 'user_statement',
            evidence: '我主要担心重大疾病导致收入中断',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });

  it('Test5. 「从来没买过寿险」→ 明确缺失', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          explicitlyMissingCoverage: {
            value: ['寿险'],
            source: 'user_statement',
            evidence: '我从来没买过寿险',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.explicitlyMissingCoverage?.value).toEqual(['寿险']);
  });

  it('Test6. 非法险种被过滤，不进入 explicitlyMissingCoverage', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          explicitlyMissingCoverage: {
            value: ['车险', '重疾险'],
            source: 'user_statement',
            evidence: '我没有车险和重疾险',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.explicitlyMissingCoverage?.value).toEqual(['重疾险']);
  });

  it('边界：没有商业医疗险但有社保 → 医疗险不被标记为明确缺失', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          existingCoverage: {
            value: [{ insuranceType: '医疗险', coverageAmount: null, note: '社保' }],
            source: 'user_statement',
            evidence: '我有社保',
            confidence: 'high',
          },
          explicitlyMissingCoverage: {
            value: ['医疗险'],
            source: 'user_statement',
            evidence: '我没有商业医疗险，但有社保',
            confidence: 'high',
          },
        },
      }),
    );
    expect(out.profile.existingCoverage?.value?.[0]?.insuranceType).toBe('医疗险');
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });
});

describe('parseExtractionResult —— M2 明确缺失保障（P2-1）', () => {
  /**
   * M2（澄清回答）与 M1 共用同一份解析 / 归一化实现，这里固定 M2 的 JSON 形状
   * （source 一律 user_confirmed）。测试只能证明「给了正确 JSON 会被正确保留 / 拒绝」，
   * 不能证明真实模型一定按提示词输出。
   */
  function answer(patch: Record<string, unknown>) {
    return parseExtractionResult(json({ profile: patch }));
  }

  it('M2-1. 「我没有商业重疾险」→ 明确缺失重疾险，证据为用户原话', () => {
    const out = answer({
      explicitlyMissingCoverage: {
        value: ['重疾险'],
        source: 'user_confirmed',
        evidence: '我没有商业重疾险',
        confidence: 'high',
      },
    });
    expect(out.profile.explicitlyMissingCoverage?.value).toEqual(['重疾险']);
    expect(out.profile.explicitlyMissingCoverage?.evidence).toBe('我没有商业重疾险');
    expect(out.profile.explicitlyMissingCoverage?.source).toBe('user_confirmed');
  });

  it('M2-2. 「我没有意外险」→ 明确缺失意外险；两类同时说 → 两条都保留', () => {
    const one = answer({
      explicitlyMissingCoverage: {
        value: ['意外险'],
        source: 'user_confirmed',
        evidence: '我没有意外险',
        confidence: 'high',
      },
    });
    expect(one.profile.explicitlyMissingCoverage?.value).toEqual(['意外险']);

    const both = answer({
      explicitlyMissingCoverage: {
        value: ['重疾险', '意外险'],
        source: 'user_confirmed',
        evidence: '我没有商业重疾险，也没有意外险',
        confidence: 'high',
      },
    });
    expect(both.profile.explicitlyMissingCoverage?.value).toEqual(['重疾险', '意外险']);
  });

  it('M2-3. 「我不清楚有没有重疾险」→ 不写入（不确定 ≠ 明确没有）', () => {
    const out = answer({
      explicitlyMissingCoverage: {
        value: ['重疾险'],
        source: 'user_confirmed',
        evidence: '我不清楚有没有重疾险',
        confidence: 'high',
      },
    });
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });

  it('M2-4. 用户没有提及意外险（输出里没有该字段）→ 不写入', () => {
    const out = answer({ age: { value: 30, source: 'user_confirmed', confidence: 'high' } });
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
    expect(out.profile.age?.value).toBe(30);
  });

  it('M2-5. 「孩子没有重疾险」→ 不写成本人的明确缺失，家庭信息仍留在 signal', () => {
    const out = parseExtractionResult(
      json({
        profile: {
          explicitlyMissingCoverage: {
            value: ['重疾险'],
            source: 'user_confirmed',
            evidence: '孩子没有重疾险',
            confidence: 'high',
          },
        },
        extractedSignals: [
          {
            content: '孩子没有重疾险',
            category: 'family_situation',
            subject: 'family',
            relatedPerson: '孩子',
            evidence: '孩子没有重疾险',
            confidence: 'high',
          },
        ],
      }),
    );
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
    expect(out.extractedSignals[0]?.subject).toBe('family');
    expect(out.extractedSignals[0]?.content).toBe('孩子没有重疾险');
  });

  it('M2-6. 混合表述「我没有重疾险，家人也没有」→ 仍保留本人缺失（不扩大拦截范围）', () => {
    const out = answer({
      explicitlyMissingCoverage: {
        value: ['重疾险'],
        source: 'user_confirmed',
        evidence: '我没有重疾险，家人也没有',
        confidence: 'high',
      },
    });
    expect(out.profile.explicitlyMissingCoverage?.value).toEqual(['重疾险']);
  });

  it('M2-7. 「我好像没有意外险」→ 不写入（模糊表达）', () => {
    const out = answer({
      explicitlyMissingCoverage: {
        value: ['意外险'],
        source: 'user_confirmed',
        evidence: '我好像没有意外险',
        confidence: 'medium',
      },
    });
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });
});

describe('parseExtractionResult —— extractedSignals 主体标注（P2 回归）', () => {
  it('P2-1. 合法 subject / relatedPerson 被保留', () => {
    const out = parseExtractionResult(
      json({
        extractedSignals: [
          {
            content: '父母均有基本医疗保险',
            category: 'family_situation',
            subject: 'family',
            relatedPerson: '父母',
            evidence: '父母目前都有基本医疗保险',
            confidence: 'high',
          },
        ],
      }),
    );
    expect(out.extractedSignals).toEqual([
      {
        content: '父母均有基本医疗保险',
        category: 'family_situation',
        subject: 'family',
        relatedPerson: '父母',
        evidence: '父母目前都有基本医疗保险',
        confidence: 'high',
      },
    ]);
  });

  it('P2-2. 非法 subject 被丢弃（不写入未知枚举，也不默认成 self）', () => {
    const out = parseExtractionResult(
      json({ extractedSignals: [{ content: '父母有医保', subject: 'parents' }] }),
    );
    expect(out.extractedSignals).toEqual([{ content: '父母有医保' }]);
  });

  it('P2-3. 未标注 subject 时不补值（缺省由 M3 按文本判定）', () => {
    const out = parseExtractionResult(json({ extractedSignals: [{ content: '未来可能出国' }] }));
    expect(out.extractedSignals).toEqual([{ content: '未来可能出国' }]);
  });

  it('P2-4. 家庭成员保障不写入 profile.existingCoverage 时保持为空（不臆造本人保障）', () => {
    const out = parseExtractionResult(
      json({
        profile: {},
        extractedSignals: [
          {
            content: '父母均有基本医疗保险',
            subject: 'family',
            relatedPerson: '父母',
            evidence: '父母目前都有基本医疗保险',
          },
        ],
      }),
    );
    expect(out.profile.existingCoverage).toBeUndefined();
  });
});
