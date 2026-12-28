/**
 * 工具参数容错修复纯函数测试：规划阶段 submit_plan 参数的控制字符、尾逗号、
 * 代码围栏与输出截断恢复。
 */
import { PLAN_SUBMIT_ADVICE, repairToolArguments } from '../toolArgsRepair';

describe('repairToolArguments：合法 JSON 与轻量清洗', () => {
  test('合法 JSON 原样通过（不标记修复）', () => {
    const raw = '{"summary":"完整计划","steps":[{"title":"步骤一","instruction":"做一件事"}]}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(false);
    expect(res.notes).toEqual([]);
    expect((res.value as any).summary).toBe('完整计划');
    expect((res.value as any).steps).toHaveLength(1);
  });

  test('去掉 BOM、首尾空白与 ```json 代码围栏', () => {
    const raw = '\uFEFF  ```json\n{"summary":"围栏计划","steps":[{"title":"步骤","instruction":"做"}]}\n```  ';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect(res.notes.join('；')).toContain('代码围栏');
    expect((res.value as any).summary).toBe('围栏计划');
  });

  test('字符串内裸换行/制表符/控制字符被转义，恢复为合法对象', () => {
    const raw = '{"summary":"第一行\n第二行\t带制表符\u0001控制字符","steps":[{"title":"步骤","instruction":"做"}]}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    const v = res.value as any;
    expect(v.summary).toBe('第一行\n第二行\t带制表符\u0001控制字符');
    expect(v.steps).toHaveLength(1);
    expect(res.notes.join('；')).toMatch(/已转义字符串内 \d+ 个非法控制字符/);
  });

  test('保守去掉对象/数组尾逗号', () => {
    const raw = '{"summary":"尾逗号计划","steps":[{"title":"步骤","instruction":"做"},],}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect((res.value as any).steps).toHaveLength(1);
    expect(res.notes.join('；')).toContain('尾逗号');
  });

  test('字符串内部的逗号不被误当成尾逗号删除', () => {
    const raw = '{"summary":"a,} b","steps":[{"title":"t","instruction":"i"}]}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect((res.value as any).summary).toBe('a,} b');
  });
});

describe('repairToolArguments：截断恢复', () => {
  test('steps 第二个元素被截断：保留完整 summary 与第一个步骤，丢弃半截尾部并补全 JSON', () => {
    const raw =
      '{"summary":"完整总结内容","steps":[{"title":"步骤一","instruction":"执行第一步"},{"title":"步骤二","instr';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect(res.partial).toBe(true);
    const v = res.value as any;
    expect(v.summary).toBe('完整总结内容');
    expect(v.steps).toHaveLength(1);
    expect(v.steps[0].title).toBe('步骤一');
    expect(res.notes.join('；')).toMatch(/已自动丢弃 \d+ 个不完整步骤并补全 JSON/);
  });

  test('steps 数组已完整但最外层对象缺右括号：补全结尾', () => {
    const raw = '{"summary":"完整总结","steps":[{"title":"步骤一","instruction":"执行第一步"}]';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.partial).toBe(true);
    expect((res.value as any).steps).toHaveLength(1);
    expect(res.notes.join('；')).toMatch(/补全/);
  });

  test('在 summary 字符串中间截断：不可恢复，kind=truncated 且提示精简', () => {
    const raw = '{"summary":"这段总结还没写完就被截断了';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('truncated');
    expect(res.error).toContain('工具参数在输出中被截断');
    expect(res.error).toContain(PLAN_SUBMIT_ADVICE);
    expect(typeof res.position).toBe('number');
  });

  test('截断发生在 steps 中且没有任何完整步骤：不可恢复', () => {
    const raw = '{"summary":"完整总结","steps":[{"title":"步骤一","instr';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('truncated');
    expect(res.error).toContain('工具参数在输出中被截断');
  });

  test('截断在 summary 可见但 steps 尚未出现时：不可恢复', () => {
    const raw = '{"summary":"完整总结","steps":';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('truncated');
  });
});

describe('repairToolArguments：非截断的非法 JSON', () => {
  test('HTML/纯文本输出：kind=invalid，错误含明确说明与建议', () => {
    const res = repairToolArguments('<html><body>upstream gateway error</body></html>');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('invalid');
    expect(res.error).toContain('工具参数不是合法的 JSON');
    expect(res.error).toContain(PLAN_SUBMIT_ADVICE);
  });

  test('对象内部语法错误：给出位置（可用时）与字符片段、建议', () => {
    const res = repairToolArguments('{"summary": "ok", "steps": [{"title": "t",}] , "extra": ???}');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('invalid');
    expect(res.error).toContain('工具参数不是合法的 JSON');
    expect(res.error).toContain(PLAN_SUBMIT_ADVICE);
    expect(res.error).toMatch(/位置|无法定位/);
    if (res.position !== undefined) expect(typeof res.position).toBe('number');
  });

  test('空参数：按截断处理并给出建议', () => {
    const res = repairToolArguments('   ');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('truncated');
    expect(res.error).toContain(PLAN_SUBMIT_ADVICE);
  });
});
