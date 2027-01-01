import { installCommandFor } from '../preflight';

describe('2.4 预检命令', () => {
  test('依赖安装使用固定且可预期的命令，避免模型自由拼接', () => {
    expect(installCommandFor('npm', true, false)).toBe('npm ci');
    expect(installCommandFor('npm', true, true)).toBe('npm install');
    expect(installCommandFor('npm', false, false)).toBe('npm install');
    expect(installCommandFor('pnpm', true, false)).toBe('pnpm install --frozen-lockfile');
    expect(installCommandFor('yarn', false, false)).toBe('yarn install');
    expect(installCommandFor('bun', true, false)).toBe('bun install --frozen-lockfile');
  });
});
