import { products } from '@/data/products';
import type { InsuranceType, Product } from '@/lib/types';
import { INSURANCE_TYPES } from '@/lib/types';

/**
 * 产品目录读取接口。
 *
 * 当前实现直接读取 `data/products.ts` 中的样本数据。
 * 将来若切换为 JSON 文件 / 数据库 / 向量库，只需修改本文件，
 * 上层调用方（检索层、API、产品页）无需改动。
 */

/** 返回全部样本产品 */
export function getAllProducts(): Product[] {
  return products;
}

/** 按 id 查询单个产品 */
export function getProductById(id: string): Product | undefined {
  return products.find((product) => product.id === id);
}

/** 按险种查询 */
export function getProductsByType(type: InsuranceType): Product[] {
  return products.filter((product) => product.insuranceType === type);
}

/** 按承保公司查询 */
export function getProductsByInsurer(insurer: string): Product[] {
  return products.filter((product) => product.insurer === insurer);
}

/** 返回全部险种（顺序稳定） */
export function getInsuranceTypes(): InsuranceType[] {
  return [...INSURANCE_TYPES];
}

/** 返回全部承保公司（去重） */
export function getInsurers(): string[] {
  return [...new Set(products.map((product) => product.insurer))];
}
