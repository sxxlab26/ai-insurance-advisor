/**
 * RAG V1 —— 本地知识库 + 最小确定性检索。
 *
 * 只加载 data/knowledge/*.md 的通用保险领域知识，不做 embedding / 向量库 / 第三方服务。
 * 知识只作为 M4 语义匹配的「参考知识」，绝不作为用户事实或产品事实。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GapType, InsuranceType, KnowledgeContext } from '@/lib/types';

/** 检索查询：由 M4 输入推导（relevantGaps 的领域 + 产品险种） */
export interface KnowledgeQuery {
  gapTypes: GapType[];
  insuranceType?: InsuranceType | null;
}

/** 可注入的知识检索接口（测试可注入固定结果） */
export interface KnowledgeRetriever {
  retrieve(query: KnowledgeQuery): KnowledgeContext[];
}

const GAP_TYPE_VALUES: readonly GapType[] = [
  'medical',
  'critical_illness',
  'accident',
  'life_family_responsibility',
  'retirement_long_term',
];

const INSURANCE_TYPE_VALUES: readonly InsuranceType[] = ['寿险', '重疾险', '医疗险', '意外险', '年金险'];

/** 最多返回的知识片段数（避免 prompt 过长） */
const MAX_CONTEXT = 3;
/** 单个知识片段最大字符数（截断保护） */
const MAX_CONTENT_CHARS = 2000;

interface KnowledgeDocument {
  title: string;
  gapTypes: GapType[];
  insuranceType: InsuranceType[];
  keywords: string[];
  content: string;
  source: string;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    return s
      .slice(1, -1)
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x.length > 0);
  }
  return s.length > 0 ? [s] : [];
}

/** 解析 markdown frontmatter（`---` 包裹的 key: value 行） */
function parseFrontmatter(text: string): { meta: Record<string, string>; content: string } {
  const meta: Record<string, string> = {};
  const lines = text.split('\n');
  let content = text;
  if (lines[0]?.trim() === '---') {
    let i = 1;
    while (i < lines.length && lines[i].trim() !== '---') {
      const idx = lines[i].indexOf(':');
      if (idx !== -1) {
        meta[lines[i].slice(0, idx).trim()] = lines[i].slice(idx + 1).trim();
      }
      i += 1;
    }
    content = lines.slice(i + 1).join('\n').trim();
  }
  return { meta, content };
}

function loadDocuments(): KnowledgeDocument[] {
  const dir = resolve(process.cwd(), 'data', 'knowledge');
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const docs: KnowledgeDocument[] = [];
  for (const file of files) {
    if (!file.endsWith('.md')) continue;
    const text = readFileSync(join(dir, file), 'utf8');
    const { meta, content } = parseFrontmatter(text);
    docs.push({
      title: meta.title ?? file,
      gapTypes: parseList(meta.gapTypes).filter((x) => GAP_TYPE_VALUES.includes(x as GapType)) as GapType[],
      insuranceType: parseList(meta.insuranceType).filter((x) =>
        INSURANCE_TYPE_VALUES.includes(x as InsuranceType),
      ) as InsuranceType[],
      keywords: parseList(meta.keywords),
      content,
      source: file,
    });
  }
  return docs;
}

/** 默认实现：从本地 data/knowledge/*.md 加载，按 gapTypes + insuranceType 标签匹配排序 */
export class LocalKnowledgeRetriever implements KnowledgeRetriever {
  private docs: KnowledgeDocument[] | null = null;

  private documents(): KnowledgeDocument[] {
    if (this.docs === null) this.docs = loadDocuments();
    return this.docs;
  }

  retrieve(query: KnowledgeQuery): KnowledgeContext[] {
    const gapSet = new Set<GapType>(query.gapTypes);
    const type = query.insuranceType ?? null;

    const scored: Array<{ doc: KnowledgeDocument; score: number }> = [];
    for (const doc of this.documents()) {
      const gapHits = doc.gapTypes.filter((g) => gapSet.has(g)).length;
      const typeHit = type !== null && doc.insuranceType.includes(type) ? 1 : 0;
      const score = gapHits + typeHit;
      if (score <= 0) continue;
      scored.push({ doc, score });
    }

    // 命中分高者优先；同分时更具体（gapTypes 更少）的文档优先
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.doc.gapTypes.length - b.doc.gapTypes.length;
    });

    return scored.slice(0, MAX_CONTEXT).map(({ doc }) => ({
      title: doc.title,
      gapTypes: doc.gapTypes,
      insuranceType: type ?? doc.insuranceType[0],
      content: doc.content.slice(0, MAX_CONTENT_CHARS),
      source: doc.source,
    }));
  }
}
