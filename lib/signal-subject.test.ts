import { describe, it, expect } from 'vitest';
import { isFamilySignal, resolveSignalSubject } from '@/lib/signal-subject';

/**
 * M3 前置 —— 保障主体判定回归测试（P2）。
 *
 * 这一层是 P2 修复的地基：`gap.ts` 只信任这里给出的 subject，
 * 因此「家庭成员保障 ≠ 本人风险」必须在本模块被直接钉住，
 * 而不能只靠上层 gap 测试间接覆盖。
 */

const subjectOf = (content: string, evidence?: string) =>
  resolveSignalSubject(evidence === undefined ? { content } : { content, evidence });

describe('resolveSignalSubject —— 家庭成员保障不构成本人信号（P2）', () => {
  it('S1. 父母有医保 → family，且没有 selfText', () => {
    const r = subjectOf('父母目前都有基本医疗保险');
    expect(r.subject).toBe('family');
    expect(r.selfText).toBeNull();
    expect(r.familyText).toContain('父母');
  });

  it('S2. 配偶 / 子女的保障同样判为 family', () => {
    expect(subjectOf('配偶有医保').subject).toBe('family');
    expect(subjectOf('孩子有学平险').subject).toBe('family');
    expect(subjectOf('女儿在公司买了团险').subject).toBe('family');
  });

  it('S3. 口语化的「老人 / 长辈」也属于家庭成员（不得当作本人信号）', () => {
    expect(subjectOf('家里老人身体不好').subject).toBe('family');
    expect(subjectOf('老人有基本医保').subject).toBe('family');
    expect(subjectOf('长辈的商业保险情况不清楚').subject).toBe('family');
  });
});

describe('resolveSignalSubject —— 本人信号正常识别（P2）', () => {
  it('S4. 本人风险表达 → self', () => {
    const r = subjectOf('我很担心住院和手术的自费部分');
    expect(r.subject).toBe('self');
    expect(r.selfText).toBe('我很担心住院和手术的自费部分');
  });

  it('S5. 「赡养老人」是本人的家庭责任 → self，不被「老人」劫持', () => {
    expect(subjectOf('我需要赡养老人').subject).toBe('self');
    expect(subjectOf('既要赡养老人，也要考虑自己的养老').subject).toBe('self');
    expect(subjectOf('不需要赡养老人').subject).toBe('self');
  });

  it('S6. 家庭成员有房贷 → family，不被「房贷」这一本人责任词劫持', () => {
    expect(subjectOf('父母有房贷').subject).toBe('family');
    expect(subjectOf('父母主要靠我赡养').subject).toBe('family');
  });

  it('S7. 未出现任何主语的本人化表达 → unknown（仍可参与本人判断，保召回）', () => {
    for (const text of ['怕以后住院花钱', '关注退休后的养老收入', '担心万一生大病']) {
      const r = subjectOf(text);
      expect(r.subject).toBe('unknown');
      expect(r.selfText).toBe(text);
    }
  });
});

describe('resolveSignalSubject —— 混合与从句继承（P2）', () => {
  it('S8. 同句同时含本人与父母 → mixed，selfText 剔除家庭成员从句', () => {
    const r = subjectOf('我担心住院费用，父母都有基本医疗保险');
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toBe('我担心住院费用');
    expect(r.selfText).not.toContain('父母');
    expect(r.familyText).toContain('父母都有基本医疗保险');
  });

  it('S9. 无主语从句继承上一从句主体（父母…，但没有详细了解…）', () => {
    const r = subjectOf('父母都有医保，但没有详细了解他们是否配置了商业保险');
    expect(r.subject).toBe('family');
    expect(r.selfText).toBeNull();
  });

  it('S10. 家庭成员作定语（孩子的医疗费）→ family，不作为本人缺口', () => {
    expect(subjectOf('我担心孩子的医疗费').subject).toBe('family');
  });
});

describe('resolveSignalSubject —— 模型标注与文本的优先级（P2）', () => {
  it('S11. 模型标注 family → 直接采信', () => {
    const r = resolveSignalSubject({ content: '家里人都有医疗保障', subject: 'family' });
    expect(r.subject).toBe('family');
    expect(r.selfText).toBeNull();
  });

  it('S12. 模型错标 self、但文本只讲父母 → 以文本为准判 family', () => {
    const r = resolveSignalSubject({ content: '父母目前都有基本医疗保险', subject: 'self' });
    expect(r.subject).toBe('family');
  });

  it('S13. 模型标注 self 且文本未指向家庭 → 保持 self', () => {
    const r = resolveSignalSubject({ content: '我担心住院自费部分', subject: 'self' });
    expect(r.subject).toBe('self');
    expect(r.selfText).toContain('我担心住院自费部分');
  });

  it('S14. 未标注 subject 时完全由文本判定（历史信号兜底）', () => {
    expect(subjectOf('父母都有基本医疗保险').subject).toBe('family');
    expect(subjectOf('我没有商业保险').subject).toBe('self');
  });
});

describe('resolveSignalSubject —— 证据与边界（P2）', () => {
  it('S15. content 中性、evidence 提到父母 → 仍判为 family', () => {
    const r = subjectOf('商业保险配置情况不明', '父母是否配置了商业保险不清楚');
    expect(r.subject).toBe('family');
    expect(r.selfText).toBeNull();
  });

  it('S16. content 与 evidence 分属本人和父母 → mixed，两侧文本分离', () => {
    const r = subjectOf('我没有商业医疗险', '父母目前都有基本医疗保险');
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toContain('我没有商业医疗险');
    expect(r.familyText).toContain('父母目前都有基本医疗保险');
  });

  it('S17. 空文本 → unknown，selfText 为 null（不产生空证据）', () => {
    const r = resolveSignalSubject({ content: '' });
    expect(r.subject).toBe('unknown');
    expect(r.selfText).toBeNull();
  });

  it('S18. isFamilySignal 只对 family 为真，mixed 不整条丢弃', () => {
    expect(isFamilySignal({ content: '父母都有医保' })).toBe(true);
    expect(isFamilySignal({ content: '我担心住院，父母都有医保' })).toBe(false);
    expect(isFamilySignal({ content: '我担心住院' })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
// P2.1 修复回归：亲属称谓补全（目标 A）
//
// 真实复测缺陷：岳父 / 继母 / 公公婆婆 / 外婆 / 侄子 均被判为 unknown，
// 进而按本人处理 —— 「岳父有医保，但他医疗费压力大」生成了用户本人的医疗缺口，
// 证据是岳父的原话。
// ═══════════════════════════════════════════════════════════════

describe('resolveSignalSubject —— 亲属称谓覆盖（P2.1 目标 A）', () => {
  it('A1. 新增姻亲 / 祖辈 / 旁系 / 晚辈称谓 → family', () => {
    const cases = [
      '岳父有医保',
      '继母购买了商业保险',
      '公公婆婆都有医保',
      '外婆有基本医疗保险',
      '侄子有医保',
    ];
    for (const content of cases) {
      const r = subjectOf(content);
      expect(r.subject, content).toBe('family');
      expect(r.selfText, content).toBeNull();
    }
  });

  it('A2. 其余新增称谓抽样（祖辈 / 平辈 / 孙辈 / 泛称）→ family', () => {
    for (const content of [
      '爷爷有医保',
      '奶奶有退休金和医保',
      '外婆有基本医疗保险',
      '外公身体不好',
      '嫂子有商业保险',
      '兄弟姐妹都有社保',
      '孙子有医保',
      '外孙女有学平险',
      '岳父母都有医保',
    ]) {
      expect(subjectOf(content).subject, content).toBe('family');
    }
  });

  it('A3. 「我需要赡养岳父」→ self，不被姻亲称谓劫持', () => {
    for (const content of ['我需要赡养岳父', '我需要赡养父母', '我要供养岳母']) {
      const r = subjectOf(content);
      expect(r.subject, content).toBe('self');
      expect(r.selfText, content).toBe(content);
    }
  });

  it('A4. 「我和岳父都有医保」→ mixed，本人部分不含姻亲称谓', () => {
    const r = subjectOf('我和岳父都有医保');
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toBe('我有医保');
    expect(r.selfText).not.toContain('岳父');
    expect(r.familyText).toContain('岳父');
  });

  it('A5. 并列主语的其它语序同样识别为 mixed', () => {
    for (const content of ['岳父和我都有医保', '父母、我都有医保', '我和公公婆婆都有医保']) {
      const r = subjectOf(content);
      expect(r.subject, content).toBe('mixed');
      expect(r.selfText ?? '', content).not.toMatch(/岳父|父母|公公|婆婆/);
    }
  });

  it('A6. 「我和岳父关系很好」不因出现「我 + 岳父」就判 mixed（谓语守卫）', () => {
    const r = subjectOf('我和岳父关系很好');
    expect(r.subject).not.toBe('mixed');
  });

  it('A7. 「关注父母养老」「担心父母健康」不作为本人风险信号', () => {
    for (const content of ['关注父母养老', '担心父母健康']) {
      const r = subjectOf(content);
      expect(r.subject, content).toBe('family');
      expect(r.selfText, content).toBeNull();
    }
  });

  it('A8. 「我岳父有医保」无连接词 → family（不误判为 mixed）', () => {
    expect(subjectOf('我岳父有医保').subject).toBe('family');
  });

  it('A9. 「我担心父母的医疗费用」→ 归为父母保障语境，不进入本人判断', () => {
    const r = subjectOf('我担心父母的医疗费用');
    expect(r.subject).toBe('family');
    expect(r.selfText).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════
// P2.1 修复回归：模型标注 family 不得吞掉本人从句（目标 B）
// ═══════════════════════════════════════════════════════════════

describe('resolveSignalSubject —— family 标注必须复核文本（P2.1 目标 B）', () => {
  it('B1. 标 family，但文本只有本人信号 → 改判 self', () => {
    const r = resolveSignalSubject({ content: '我担心住院自费部分', subject: 'family' });
    expect(r.subject).toBe('self');
    expect(r.selfText).toBe('我担心住院自费部分');
  });

  it('B2. 标 family，文本含本人从句 + 父母保障 → 降级 mixed，本人部分保留', () => {
    const r = resolveSignalSubject({ content: '我担心住院费用，父母都有医保', subject: 'family' });
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toBe('我担心住院费用');
    expect(r.selfText).not.toContain('父母');
  });

  it('B3. 标 family，文本只有父母保障 → 保持 family', () => {
    const r = resolveSignalSubject({ content: '父母都有基本医疗保险', subject: 'family' });
    expect(r.subject).toBe('family');
    expect(r.selfText).toBeNull();
  });

  it('B4. 标 family，文本是并列主语 → 降级 mixed', () => {
    const r = resolveSignalSubject({ content: '我和岳父都有医保', subject: 'family' });
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toBe('我有医保');
  });

  it('B5. content 与 evidence 分别参与判断：一方家庭、一方本人 → mixed', () => {
    const r = subjectOf('我没有商业医疗险', '父母都有基本医疗保险');
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toContain('我没有商业医疗险');
    expect(r.familyText).toContain('父母都有基本医疗保险');
  });

  it('B6. 标 family 且 evidence 才是本人原话时，同样降级 mixed', () => {
    const r = resolveSignalSubject({ content: '父母保障情况', evidence: '我担心住院费用，父母都有医保', subject: 'family' });
    expect(r.subject).toBe('mixed');
    expect(r.selfText).toContain('我担心住院费用');
  });
});
