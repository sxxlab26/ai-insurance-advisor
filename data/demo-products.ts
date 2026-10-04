import type { InsuranceType, Product } from '@/lib/types';

/**
 * M4 产品匹配用的 demo / mock 产品数据。
 *
 * 重要：本文件的产品是**虚构的演示数据**，仅用于测试 M4 的硬过滤 / 匹配逻辑，
 * 不是真实在售产品。数字（保费、年龄范围等）都是 demo 值，不代表任何真实产品。
 *
 * 真实产品目录见 `data/products.ts`（数字均标「待补充」）。M4 的 `matchProducts`
 * 接受 `Product[]` 参数，调用方可传入真实目录 `getAllProducts()` 或本 demo 数据。
 */

const DEMO_NOTE = 'M4 demo/mock 产品数据，仅用于演示与测试，非真实在售产品。';

function demoProduct(
  base: { id: string; name: string; insurer: string; insuranceType: InsuranceType } & Partial<Product>,
): Product {
  return {
    termOptions: '待补充（demo）',
    coverageAmount: '待补充（demo）',
    premiumRange: '待补充（demo）',
    coverageHighlights: [],
    targetProfile: '待补充（demo）',
    exclusions: [],
    differentiators: [],
    clauses: [],
    riskNotes: [],
    source: '',
    sourceVerified: false,
    note: DEMO_NOTE,
    active: true,
    ...base,
  };
}

export const demoProducts: Product[] = [
  demoProduct({
    id: 'demo-medical-a',
    name: '演示医疗险A',
    insurer: '演示健康',
    insuranceType: '医疗险',
    ageRange: { min: 18, max: 60 },
    premium: 3500,
    premiumType: 'annual',
    coverageHighlights: ['住院医疗费用', '门诊手术', '特定药品保障'],
  }),
  demoProduct({
    id: 'demo-medical-b',
    name: '演示医疗险B',
    insurer: '演示健康',
    insuranceType: '医疗险',
    ageRange: { min: 0, max: 70 },
    premium: 2000,
    premiumType: 'annual',
    coverageHighlights: ['住院医疗费用'],
  }),
  demoProduct({
    id: 'demo-critical-a',
    name: '演示重疾险A',
    insurer: '演示人寿',
    insuranceType: '重疾险',
    ageRange: { min: 18, max: 55 },
    occupationExclusions: ['高空作业'],
    premium: 6000,
    premiumType: 'annual',
    coverageHighlights: ['重疾单次赔付', '中症 / 轻症赔付'],
  }),
  demoProduct({
    id: 'demo-accident-a',
    name: '演示意外险A',
    insurer: '演示财险',
    insuranceType: '意外险',
    ageRange: { min: 18, max: 65 },
    occupationExclusions: ['高空作业', '井下作业'],
    premium: 300,
    premiumType: 'annual',
    coverageHighlights: ['意外身故 / 伤残', '意外医疗'],
  }),
  demoProduct({
    id: 'demo-life-a',
    name: '演示定期寿险A',
    insurer: '演示人寿',
    insuranceType: '寿险',
    ageRange: { min: 18, max: 60 },
    premium: 2500,
    premiumType: 'annual',
    coverageHighlights: ['身故 / 全残保障'],
  }),
  demoProduct({
    id: 'demo-annuity-a',
    name: '演示养老年金A',
    insurer: '演示养老',
    insuranceType: '年金险',
    ageRange: { min: 30, max: 70 },
    premium: 50000,
    premiumType: 'single',
    coverageHighlights: ['养老年金按月 / 年领取'],
  }),
  demoProduct({
    id: 'demo-medical-offline',
    name: '演示医疗险（已下架）',
    insurer: '演示健康',
    insuranceType: '医疗险',
    ageRange: { min: 18, max: 60 },
    premium: 3000,
    premiumType: 'annual',
    active: false,
  }),
];
