import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { extractGitHabitSections, parseGitHabit, resolveGitHabit } from '../gitHabit';

let tmpRoot = '';
const dirs: string[] = [];

function mkDir(name: string): string {
  const d = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  dirs.push(d);
  return d;
}

function mkStore(): WebStore {
  return new WebStore(path.join(mkDir('data'), 'data'));
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-git-habit-'));
});
afterEach(() => {
  while (dirs.length) {
    try {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      /* ignore */
    }
  }
});
afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    /* ignore */
  }
});

describe('parseGitHabit', () => {
  test('否定优先：不要推送 → 未授权；可以合并 → 授权合并', () => {
    const h = parseGitHabit('不要推送，可以合并到基线', 'workspace');
    expect(h.allowsMerge).toBe(true);
    expect(h.allowsPush).toBe(false);
    expect(h.source).toBe('workspace');
    expect(h.text).toBe('不要推送，可以合并到基线');
  });

  test('显式授权才放行：可以推送 / 直接合并，且不牵连其他动作', () => {
    expect(parseGitHabit('可以推送', 'workspace').allowsPush).toBe(true);
    expect(parseGitHabit('完成后可以推送 origin', 'workspace').allowsPush).toBe(true);
    const m = parseGitHabit('直接合并到基线即可，不要自动推送', 'agents_md');
    expect(m.allowsMerge).toBe(true);
    expect(m.allowsPush).toBe(false);
    expect(m.source).toBe('agents_md');
  });

  test('只提到动作而无显式授权词不算授权（保守默认 false）', () => {
    // 纯陈述/步骤说明：不授权
    expect(parseGitHabit('推送 origin', 'workspace')).toMatchObject({ allowsPush: false, allowsMerge: false });
    expect(parseGitHabit('提交并合并到 master，然后推送', 'workspace').allowsPush).toBe(true);
    expect(parseGitHabit('分支保留，推送由我自己处理', 'workspace').allowsPush).toBe(false);
  });

  test('条件/询问/前置约束句不算授权（含 UI placeholder 与常见约定写法）', () => {
    const placeholder = '只提交到任务分支，不要自动合并；推送前先问我。';
    expect(parseGitHabit(placeholder, 'workspace')).toMatchObject({ allowsMerge: false, allowsPush: false });
    for (const text of [
      '推送前先问我',
      '推送前请先运行测试',
      '合并前需要先 rebase',
      '合并前要先更新主分支',
      '推送之前需要用户确认',
      '合并前必须确认基线无未提交改动',
      'ask me before push',
    ]) {
      const h = parseGitHabit(text, 'workspace');
      expect([h.allowsMerge, h.allowsPush]).toEqual([false, false]);
    }
    // 但显式授权 + 条件说明的分句互不干扰
    expect(parseGitHabit('可以直接合并到基线；推送前先问我', 'workspace')).toMatchObject({
      allowsMerge: true,
      allowsPush: false,
    });
  });

  test('条件/询问分句是否决位：另一分句的显式授权不能覆盖它', () => {
    // 用户明确要求推送前先询问 → 即使别处写了「可以推送」也不得跳过确认
    expect(parseGitHabit('可以推送，但推送前要先问我', 'workspace').allowsPush).toBe(false);
    expect(parseGitHabit('推送都可以；不过推送前请先确认', 'workspace').allowsPush).toBe(false);
    expect(parseGitHabit('可以直接合并；合并前需要先 rebase', 'workspace').allowsMerge).toBe(false);
    // 只否决被条件句修饰的那个动作，不影响另一动作的显式授权
    expect(parseGitHabit('可以合并到基线；推送前先问我', 'workspace')).toMatchObject({
      allowsMerge: true,
      allowsPush: false,
    });
    expect(parseGitHabit('可以推送 origin；合并前需要先 rebase', 'workspace')).toMatchObject({
      allowsMerge: false,
      allowsPush: true,
    });
  });

  test('不含动作词的询问/条件分句同样否决全部动作（如「动手前先问我」）', () => {
    for (const text of [
      '开发完可以自动推送；动手前先问我',
      '可以直接合并到基线，但执行前先征得我同意',
      '可以推送，不过需要我点头',
      '可以合并并推送，开始前先确认',
      '可以自动推送，先问我',
      '合并和推送都可以，动手前告诉我',
      '可以推送；不过做完前先让我确认',
    ]) {
      const h = parseGitHabit(text, 'workspace');
      expect([text, h.allowsMerge, h.allowsPush]).toEqual([text, false, false]);
    }
  });

  test('否定优先覆盖同一动作的肯定表述', () => {
    const h = parseGitHabit('可以推送，但不要推送 master', 'workspace');
    expect(h.allowsPush).toBe(false);
    expect(h.allowsMerge).toBe(false);
  });

  test('禁止合并 / 中文与英文表述', () => {
    expect(parseGitHabit('禁止合并到基线', 'workspace').allowsMerge).toBe(false);
    expect(parseGitHabit('do not push, merge is ok', 'workspace').allowsPush).toBe(false);
    expect(parseGitHabit('可以直接 merge 并 push', 'workspace')).toMatchObject({
      allowsMerge: true,
      allowsPush: true,
      requiresPush: false,
    });
  });

  test('约定明确要求推送：requiresPush=true（仅允许推送时为 false）', () => {
    expect(parseGitHabit('可以直接合并到基线，合并后必须推送', 'workspace')).toMatchObject({
      allowsMerge: true,
      allowsPush: true,
      requiresPush: true,
    });
    expect(parseGitHabit('可以直接 merge 并 push', 'workspace').requiresPush).toBe(false);
    // 未授权推送（否定/条件句）时即使出现强制词也不构成 requiresPush
    expect(parseGitHabit('不要推送，必须推送前先问我', 'workspace')).toMatchObject({
      allowsPush: false,
      requiresPush: false,
    });
  });

  test('空文本回退 source=none 且均未授权', () => {
    const h = parseGitHabit('   ', 'workspace');
    expect(h).toEqual({ source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false });
  });
});

describe('extractGitHabitSections', () => {
  test('只抽取标题含 git/提交/合并/推送/交付/分支等关键词的小节（含子节）', () => {
    const md = [
      '# 项目约定',
      '',
      '## 代码风格',
      '- 使用 2 空格缩进',
      '',
      '## 提交与交付',
      '- 可以合并到基线',
      '### 推送规则',
      '- 不要推送主分支',
      '',
      '## 其他',
      '- 无关内容',
    ].join('\n');
    const sec = extractGitHabitSections(md);
    expect(sec).toContain('提交与交付');
    expect(sec).toContain('可以合并到基线');
    expect(sec).toContain('推送规则');
    expect(sec).toContain('不要推送主分支');
    expect(sec).not.toContain('代码风格');
    expect(sec).not.toContain('无关内容');
  });

  test('无关键词小节返回空字符串', () => {
    expect(extractGitHabitSections('# 说明\n## 其他\n内容')).toBe('');
  });
});

describe('resolveGitHabit', () => {
  test('工作区设置优先于 AGENTS.md', async () => {
    const store = mkStore();
    const repo = mkDir('repo');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '## git\n不要推送\n', 'utf8');
    store.insertWorkspace({
      id: 'ws-1',
      name: 'ws',
      path: repo,
      baseBranch: null,
      color: null,
      gitHabit: '可以合并，可以推送',
      createdAt: 1,
      updatedAt: 1,
    });
    const h = await resolveGitHabit(store, 'ws-1', repo);
    expect(h.source).toBe('workspace');
    expect(h.allowsMerge).toBe(true);
    expect(h.allowsPush).toBe(true);
    store.close();
  });

  test('无工作区设置时读 AGENTS.md 的 git 小节', async () => {
    const store = mkStore();
    const repo = mkDir('repo-agents');
    fs.writeFileSync(
      path.join(repo, 'AGENTS.md'),
      '# 约定\n\n## 提交与合并\n- 可以直接合并到基线\n- 不要推送\n\n## 样式\n- 空\n',
      'utf8'
    );
    const h = await resolveGitHabit(store, null, repo);
    expect(h.source).toBe('agents_md');
    expect(h.allowsMerge).toBe(true);
    expect(h.allowsPush).toBe(false);
    store.close();
  });

  test('AGENTS.md 不存在时回退 CLAUDE.md', async () => {
    const store = mkStore();
    const repo = mkDir('repo-claude');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '## Git 交付\n可以推送\n', 'utf8');
    const h = await resolveGitHabit(store, 'no-such-ws', repo);
    expect(h.source).toBe('agents_md');
    expect(h.allowsPush).toBe(true);
    store.close();
  });

  test('没有任何约定时返回 none', async () => {
    const store = mkStore();
    const repo = mkDir('repo-none');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# 说明\n只有普通说明，没有相关小节\n', 'utf8');
    const h = await resolveGitHabit(store, null, repo);
    expect(h).toEqual({ source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false });
    store.close();
  });
});
