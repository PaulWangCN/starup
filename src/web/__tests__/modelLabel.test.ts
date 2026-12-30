/**
 * 会话实际生效模型显示名称测试：验证 ModelSwitcher 抽取出的纯函数 resolveEffectiveModelLabel：
 * 配置项 name 与 id 不同时用 name，name===id / 缺省 name 用 id，配置或模型缺失时回退 effective.model / configName，
 * effective 为空返回「无可用模型」。被测模块在 web/src，按运行时 require 加载，不写顶层 import。
 */
interface ModelLabelModule {
  NO_MODEL_LABEL: string;
  resolveEffectiveModelLabel(
    providers:
      | { providers?: Array<{ id: string; models?: Array<{ id: string; name?: string }> }> | null }
      | null
      | undefined,
    effective: { configId: string; configName: string; model: string } | null | undefined,
  ): string;
}

const { NO_MODEL_LABEL, resolveEffectiveModelLabel } = require('../../../web/src/components/chat/modelLabel') as ModelLabelModule;

const providers = {
  providers: [
    {
      id: 'cfg-1',
      models: [
        { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
        { id: 'gpt-4.1', name: 'gpt-4.1' },
        { id: 'no-name-model' },
      ],
    },
    { id: 'cfg-empty', models: [] },
  ],
};

describe('resolveEffectiveModelLabel：命中供应商配置与模型', () => {
  test('name 与 id 不同时返回配置项名称', () => {
    expect(
      resolveEffectiveModelLabel(providers, {
        configId: 'cfg-1',
        configName: '我的供应商',
        model: 'claude-sonnet-4-5',
      }),
    ).toBe('Claude Sonnet 4.5');
  });

  test('name === id 时返回 id', () => {
    expect(resolveEffectiveModelLabel(providers, { configId: 'cfg-1', configName: '我的供应商', model: 'gpt-4.1' })).toBe(
      'gpt-4.1',
    );
  });

  test('配置项没有 name 时返回 id', () => {
    expect(
      resolveEffectiveModelLabel(providers, { configId: 'cfg-1', configName: '我的供应商', model: 'no-name-model' }),
    ).toBe('no-name-model');
  });
});

describe('resolveEffectiveModelLabel：找不到模型或配置时的回退', () => {
  test('配置存在但模型不在列表中：回退 effective.model', () => {
    expect(
      resolveEffectiveModelLabel(providers, {
        configId: 'cfg-1',
        configName: '我的供应商',
        model: 'removed-model',
      }),
    ).toBe('removed-model');
  });

  test('配置不存在：回退 effective.model', () => {
    expect(
      resolveEffectiveModelLabel(providers, {
        configId: 'cfg-missing',
        configName: '已删除供应商',
        model: 'some-model',
      }),
    ).toBe('some-model');
  });

  test('providers 为 null / undefined 或结构缺失时仍回退 effective.model', () => {
    const effective = { configId: 'cfg-1', configName: '我的供应商', model: 'claude-sonnet-4-5' };
    expect(resolveEffectiveModelLabel(null, effective)).toBe('claude-sonnet-4-5');
    expect(resolveEffectiveModelLabel(undefined, effective)).toBe('claude-sonnet-4-5');
    expect(resolveEffectiveModelLabel({}, effective)).toBe('claude-sonnet-4-5');
  });

  test('配置存在但 models 缺失：回退 effective.model', () => {
    expect(resolveEffectiveModelLabel(providers, { configId: 'cfg-empty', configName: '空配置', model: 'm1' })).toBe('m1');
    expect(
      resolveEffectiveModelLabel({ providers: [{ id: 'cfg-no-models' }] }, {
        configId: 'cfg-no-models',
        configName: '无模型配置',
        model: 'm2',
      }),
    ).toBe('m2');
  });

  test('effective.model 为空时回退 effective.configName', () => {
    expect(resolveEffectiveModelLabel(providers, { configId: 'cfg-missing', configName: '供应商兜底', model: '' })).toBe(
      '供应商兜底',
    );
  });

  test('model 与 configName 都为空时返回「无可用模型」', () => {
    expect(resolveEffectiveModelLabel(providers, { configId: 'cfg-missing', configName: '', model: '' })).toBe(
      NO_MODEL_LABEL,
    );
    expect(NO_MODEL_LABEL).toBe('无可用模型');
  });
});

describe('resolveEffectiveModelLabel：effective 为空', () => {
  test('effective 为 null / undefined 返回「无可用模型」（无论 providers 是否存在）', () => {
    expect(resolveEffectiveModelLabel(providers, null)).toBe('无可用模型');
    expect(resolveEffectiveModelLabel(providers, undefined)).toBe('无可用模型');
    expect(resolveEffectiveModelLabel(null, null)).toBe('无可用模型');
  });
});
