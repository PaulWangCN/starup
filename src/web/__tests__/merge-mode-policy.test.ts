/**
 * merge 运行模式（合并冲突自动处理）的策略与工具定义单测：
 * - WorkflowToolMode 新增 'merge'，workflowToolDefs('merge') 返回空；
 * - merge 非 consult、非只读：write/edit 走 policy.write，bash 按现有分类，ask_user 自动放行；
 * - 不提供 submit_plan / report_review / delegate_task / capture_browser_evidence。
 */
import { assessToolCall, normalizePolicy } from '../policy';
import { workflowToolDefs } from '../tools';

describe('merge 运行模式 — 策略与工具定义', () => {
  const policy = normalizePolicy({ read: 'auto', write: 'ask', exec: 'ask', network: 'auto', publish: 'ask', secrets: 'ask', delete: 'auto' });

  test('workflowToolDefs(merge) 返回空，不暴露任何编排工具', () => {
    expect(workflowToolDefs('merge')).toEqual([]);
  });

  test('merge 非 consult、非只读：write/edit 按 policy.write 生效', () => {
    for (const tool of ['write', 'edit']) {
      const asked = assessToolCall(tool, { file_path: 'src/a.ts', content: 'x', old_string: 'a', new_string: 'b' }, 'merge', policy);
      expect(asked.category).toBe('write');
      expect(asked.effect).toBe('ask');
      expect(asked.hardDeny).toBeUndefined();

      const auto = assessToolCall(tool, { file_path: 'src/a.ts', content: 'x', old_string: 'a', new_string: 'b' }, 'merge', { ...policy, write: 'auto' });
      expect(auto.category).toBe('write');
      expect(auto.effect).toBe('auto');
      expect(auto.hardDeny).toBeUndefined();
    }
  });

  test('merge 下 read 按 policy.read，bash 按现有分类（发布/删除走各自策略，不做只读硬拒绝）', () => {
    const read = assessToolCall('read', { file_path: 'src/a.ts' }, 'merge', { ...policy, read: 'ask' });
    expect(read.category).toBe('read');
    expect(read.effect).toBe('ask');

    const testCmd = assessToolCall('bash', { command: 'npm test' }, 'merge', policy);
    expect(testCmd.category).toBe('exec');
    expect(testCmd.effect).toBe(policy.exec);
    expect(testCmd.hardDeny).toBeUndefined();

    const push = assessToolCall('bash', { command: 'git push origin my-branch' }, 'merge', { ...policy, publish: 'ask' });
    expect(push.category).toBe('publish');
    expect(push.effect).toBe('ask');
    expect(push.hardDeny).toBeUndefined();

    const del = assessToolCall('bash', { command: 'rm -rf build' }, 'merge', policy);
    expect(del.category).toBe('delete');
    expect(del.effect).toBe('auto');
    expect(del.hardDeny).toBeUndefined();
  });

  test('merge 下 ask_user 自动放行；编排/委派/浏览器证据工具不可用', () => {
    const ask = assessToolCall('ask_user', { title: '两处改动冲突，采用哪一方？', detail: '说明' }, 'merge', policy);
    expect(ask.category).toBe('exec');
    expect(ask.effect).toBe('auto');
    expect(ask.hardDeny).toBeUndefined();

    const forbidden: Array<[string, Record<string, any>]> = [
      ['submit_plan', { summary: 'x', steps: [] }],
      ['report_review', { passed: true, summary: 'x', grades: [] }],
      ['delegate_task', { label: '调研', task: '只读检查' }],
      ['capture_browser_evidence', { url: 'https://example.com' }],
    ];
    for (const [name, args] of forbidden) {
      const a = assessToolCall(name, args, 'merge', policy);
      expect(a.effect).toBe('deny');
      expect(a.hardDeny).toBeTruthy();
    }
  });
});
