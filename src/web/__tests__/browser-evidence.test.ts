/**
 * 浏览器验收证据纯逻辑测试：URL 校验、截图路径防穿越、摘要生成。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  validateEvidenceUrl,
  readEvidenceScreenshot,
  evidenceSummary,
  BrowserEvidence,
} from '../browserEvidence';
import {
  CAPTURE_BROWSER_EVIDENCE_TOOL_DEF,
  DELEGATE_READONLY_TOOL_NAMES,
  isBuiltinToolName,
} from '../tools';
import { assessToolCall, DEFAULT_AUTONOMY_POLICY } from '../policy';

function ev(overrides: Partial<BrowserEvidence> = {}): BrowserEvidence {
  return {
    id: 'be-1',
    taskId: 'task-1',
    stepId: null,
    url: 'http://127.0.0.1:3217/',
    finalUrl: 'http://127.0.0.1:3217/',
    title: 'StarUp',
    status: 'passed',
    screenshotFile: null,
    consoleErrors: [],
    networkFailures: [],
    error: null,
    createdAt: 1000,
    ...overrides,
  };
}

describe('浏览器证据：URL 校验', () => {
  test('仅接受 http/https，规范化并裁剪空白', () => {
    expect(validateEvidenceUrl('  http://127.0.0.1:3217/tasks  ')).toBe('http://127.0.0.1:3217/tasks');
    expect(validateEvidenceUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
  });

  test('拒绝空值、超长、非法协议与畸形地址', () => {
    expect(() => validateEvidenceUrl('')).toThrow('缺少要验收的页面地址');
    expect(() => validateEvidenceUrl('   ')).toThrow('缺少要验收的页面地址');
    expect(() => validateEvidenceUrl(null)).toThrow('缺少要验收的页面地址');
    expect(() => validateEvidenceUrl('javascript:alert(1)')).toThrow('只支持 http/https');
    expect(() => validateEvidenceUrl('file:///C:/Windows/win.ini')).toThrow('只支持 http/https');
    expect(() => validateEvidenceUrl('data:text/html,<h1>x</h1>')).toThrow('只支持 http/https');
    expect(() => validateEvidenceUrl('not a url')).toThrow('不是合法 URL');
    expect(() => validateEvidenceUrl('https://example.com/' + 'a'.repeat(2100))).toThrow('页面地址过长');
  });
});

describe('浏览器证据：截图读取与摘要', () => {
  test('只读取数据目录内存在的截图，阻止路径穿越', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-evidence-test-'));
    try {
      fs.mkdirSync(path.join(dir, 'evidence', 'task-1'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'evidence', 'task-1', 'be-1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.writeFileSync(path.join(dir, 'secret.txt'), 'top-secret');
      expect(readEvidenceScreenshot(dir, ev({ screenshotFile: 'evidence/task-1/be-1.png' }))?.toString('hex')).toBe('89504e47');
      expect(readEvidenceScreenshot(dir, ev({ screenshotFile: '../secret.txt' }))).toBeNull();
      expect(readEvidenceScreenshot(dir, ev({ screenshotFile: 'secret.txt' }))).toBeNull();
      expect(readEvidenceScreenshot(dir, ev({ screenshotFile: 'evidence/task-1/missing.png' }))).toBeNull();
      expect(readEvidenceScreenshot(dir, ev({ screenshotFile: null }))).toBeNull();
      expect(readEvidenceScreenshot(dir, null)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('摘要区分通过、采集失败、控制台错误与网络失败', () => {
    expect(evidenceSummary(ev())).toContain('加载正常');
    expect(evidenceSummary(ev({ status: 'failed', error: '浏览器未找到' }))).toContain('采集失败：浏览器未找到');
    const failed = ev({
      status: 'failed',
      title: 'Dashboard',
      consoleErrors: ['ReferenceError: x is not defined'],
      networkFailures: [{ url: 'http://127.0.0.1:3217/api/x', status: 500 }],
    });
    const text = evidenceSummary(failed);
    expect(text).toContain('1 个控制台/运行时错误');
    expect(text).toContain('1 个网络失败或 4xx/5xx 响应');
  });
});

describe('浏览器证据：工具暴露与权限策略', () => {
  test('只读委派白名单不包含采集工具，内置工具登记且描述采集内容', () => {
    expect(isBuiltinToolName('capture_browser_evidence')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('capture_browser_evidence')).toBe(false);
    expect(CAPTURE_BROWSER_EVIDENCE_TOOL_DEF.function.name).toBe('capture_browser_evidence');
    expect(CAPTURE_BROWSER_EVIDENCE_TOOL_DEF.function.description).toContain('截图');
    expect(CAPTURE_BROWSER_EVIDENCE_TOOL_DEF.function.description).toContain('控制台错误');
    expect(CAPTURE_BROWSER_EVIDENCE_TOOL_DEF.function.parameters.required).toEqual(['url']);
  });

  test('仅执行/验收阶段允许，按网络策略授权并带稳定 actionKey', () => {
    const policy = { ...DEFAULT_AUTONOMY_POLICY, network: 'ask' as const };
    const step = assessToolCall('capture_browser_evidence', { url: 'http://127.0.0.1:3217/' }, 'step', policy);
    expect(step.category).toBe('network');
    expect(step.effect).toBe('ask');
    expect(step.actionKey).toBe('network:capture-browser-evidence');
    expect(step.hardDeny).toBeUndefined();
    const review = assessToolCall('capture_browser_evidence', { url: 'http://127.0.0.1:3217/' }, 'review', policy);
    expect(review.category).toBe('network');
    expect(review.effect).toBe('ask');
    const chat = assessToolCall('capture_browser_evidence', { url: 'http://127.0.0.1:3217/' }, 'chat', policy);
    expect(chat.effect).toBe('deny');
    expect(chat.hardDeny).toContain('执行（step）/验收（review）阶段');
    const delegate = assessToolCall('capture_browser_evidence', { url: 'http://127.0.0.1:3217/' }, 'delegate', policy);
    expect(delegate.hardDeny).toContain('只读子代理');
  });
});
