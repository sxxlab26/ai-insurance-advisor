import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * 最小 Vitest 配置。
 * - `@/` 别名映射到项目根目录（与 tsconfig 的 paths 一致），供测试文件与后续 M3/M4 复用。
 * - 只收集 lib/ 下的 *.test.ts，避免扫到 .next 等构建产物。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(process.cwd(), '.'),
    },
  },
  test: {
    environment: 'node',
    include: ['lib/**/*.test.ts'],
  },
});
