/**
 * 工具参数容错修复纯函数测试：控制字符、尾逗号、代码围栏与非法 JSON 分类。
 */
import { repairToolArguments } from '../toolArgsRepair';

describe('repairToolArguments：合法 JSON 与轻量清洗', () => {
  test('合法 JSON 原样通过（不标记修复）', () => {
    const raw = '{"summary":"工作汇报","workerId":"w1","done":true}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(false);
    expect(res.notes).toEqual([]);
    expect((res.value as any).summary).toBe('工作汇报');
  });

  test('去掉 BOM、首尾空白与 ```json 代码围栏', () => {
    const raw = '\uFEFF  ```json\n{"summary":"围栏内容","workerId":"w1"}\n```  ';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect(res.notes.join('；')).toContain('代码围栏');
    expect((res.value as any).workerId).toBe('w1');
  });

  test('字符串内裸换行/制表符/控制字符被转义，恢复为合法对象', () => {
    const raw = '{"instruction":"第一行\n第二行\t带制表符\u0001控制字符"}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect((res.value as any).instruction).toBe('第一行\n第二行\t带制表符\u0001控制字符');
    expect(res.notes.join('；')).toMatch(/已转义字符串内 \d+ 个非法控制字符/);
  });

  test('保守去掉对象/数组尾逗号', () => {
    const raw = '{"workerId":"w1","notes":["a","b",],}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect((res.value as any).notes).toEqual(['a', 'b']);
    expect(res.notes.join('；')).toContain('尾逗号');
  });

  test('字符串内部的逗号不被误当成尾逗号删除', () => {
    const raw = '{"note":"a,} b"}';
    const res = repairToolArguments(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect((res.value as any).note).toBe('a,} b');
  });

  test('HTML/纯文本输出：kind=invalid，给出明确说明', () => {
    const res = repairToolArguments('<html><body>upstream gateway error</body></html>');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('invalid');
    expect(res.error).toContain('工具参数不是合法的 JSON');
  });

  test('对象内部语法错误：给出位置（可用时）与字符片段', () => {
    const res = repairToolArguments('{"workerId":"w1","extra": ???}');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('invalid');
    expect(res.error).toContain('工具参数不是合法的 JSON');
    expect(res.error).toMatch(/位置|无法定位/);
    if (res.position !== undefined) expect(typeof res.position).toBe('number');
  });

  test('空参数：按截断处理', () => {
    const res = repairToolArguments('   ');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe('truncated');
  });
});
