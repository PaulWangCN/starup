// Jest 的 CJS 运行时无法直接加载 ESM-only 的 uuid@13；测试环境用 Node 内置 randomUUID 等价替代。
import { randomUUID } from 'crypto';

export function v4(): string {
  return randomUUID();
}

export default { v4 };
