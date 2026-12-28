/**
 * 步骤生效模型解析：步骤指定 > Agent 绑定 > 全局默认，以及 provider 未命中时的 label 回退。
 * 被测纯函数位于前端目录（web/src/components/task/task-time.ts），本测试不依赖 DOM / 网络。
 *
 * 后端 tsc 的 rootDir 是 src：若用顶层静态 import，会把 web/src 文件拉进后端编译图并报 TS6059。
 * 因此沿用 src/web/__tests__/session-defaults.test.ts 的约定：运行时直接 require 被测模块，
 * 这里用最小结构类型声明模块签名与 fixtures，仍由 ts-jest 对被测模块做类型检查与编译。
 */

interface StepFixture {
  agentId: string;
  modelConfigId: string | null;
  modelId: string | null;
}

interface AgentFixture {
  id: string;
  modelConfigId: string | null;
  modelId: string | null;
}

interface ProviderFixture {
  id: string;
  name: string;
}

interface DefaultModelRef {
  configId: string;
  modelId: string;
}

type EffectiveStepModelSource = '本步骤指定' | 'Agent 绑定' | '全局默认';

interface EffectiveStepModel {
  label: string;
  source: EffectiveStepModelSource;
}

interface TaskTimeModule {
  resolveEffectiveStepModel(
    step: StepFixture,
    agents: ReadonlyArray<AgentFixture> | null | undefined,
    providers: ReadonlyArray<ProviderFixture> | null | undefined,
    defaultModel: DefaultModelRef | null | undefined,
  ): EffectiveStepModel;
  providerModelLabel(
    providers: ReadonlyArray<ProviderFixture> | null | undefined,
    configId: string | null | undefined,
    modelId: string | null | undefined,
  ): string;
}

const { resolveEffectiveStepModel, providerModelLabel } = require('../../../web/src/components/task/task-time') as TaskTimeModule;

interface StepOverrides {
  agentId?: string;
  modelConfigId?: string | null;
  modelId?: string | null;
}

interface AgentOverrides {
  modelConfigId?: string | null;
  modelId?: string | null;
}

const makeStep = (over: StepOverrides = {}): StepFixture => ({
  agentId: over.agentId ?? 'agent-bound',
  modelConfigId: over.modelConfigId ?? null,
  modelId: over.modelId ?? null,
});

const makeAgent = (id: string, over: AgentOverrides = {}): AgentFixture => ({
  id,
  modelConfigId: over.modelConfigId ?? null,
  modelId: over.modelId ?? null,
});

const makeProvider = (id: string, name: string = `${id} 供应商`): ProviderFixture => ({ id, name });

const providers: ProviderFixture[] = [
  makeProvider('prov-step', '本步骤供应商'),
  makeProvider('prov-agent', 'Agent 供应商'),
  makeProvider('prov-global', '全局供应商'),
];

const boundAgent = makeAgent('agent-bound', { modelConfigId: 'prov-agent', modelId: 'agent-model' });
const unboundAgent = makeAgent('agent-unbound');
const defaultModel: DefaultModelRef = { configId: 'prov-global', modelId: 'global-model' };

describe('resolveEffectiveStepModel', () => {
  test('步骤指定优先于 Agent 绑定与全局默认', () => {
    const step = makeStep({ modelConfigId: 'prov-step', modelId: 'step-model' });
    expect(resolveEffectiveStepModel(step, [boundAgent], providers, defaultModel)).toEqual({
      label: '本步骤供应商 / step-model',
      source: '本步骤指定',
    });
  });

  test('无步骤指定时使用 Agent 绑定（优先于全局默认）', () => {
    const step = makeStep();
    expect(resolveEffectiveStepModel(step, [unboundAgent, boundAgent], providers, defaultModel)).toEqual({
      label: 'Agent 供应商 / agent-model',
      source: 'Agent 绑定',
    });
  });

  test('步骤与 Agent 均未指定模型时使用全局默认', () => {
    const step = makeStep({ agentId: 'agent-unbound' });
    expect(resolveEffectiveStepModel(step, [unboundAgent], providers, defaultModel)).toEqual({
      label: '全局供应商 / global-model',
      source: '全局默认',
    });
    // 找不到对应 Agent 时同样回退到全局默认。
    expect(resolveEffectiveStepModel(makeStep({ agentId: 'agent-missing' }), [unboundAgent], providers, defaultModel)).toEqual({
      label: '全局供应商 / global-model',
      source: '全局默认',
    });
  });

  test('无全局默认模型时返回「跟随全局默认模型」/「全局默认」', () => {
    const step = makeStep({ agentId: 'agent-unbound' });
    const expected = { label: '跟随全局默认模型', source: '全局默认' };
    expect(resolveEffectiveStepModel(step, [unboundAgent], providers, null)).toEqual(expected);
    expect(resolveEffectiveStepModel(step, [unboundAgent], providers, undefined)).toEqual(expected);
    // 空字符串字段视作未配置默认模型。
    expect(resolveEffectiveStepModel(step, [unboundAgent], providers, { configId: '', modelId: '' })).toEqual(expected);
  });

  test('provider 未命中时 label 降级为 configId / modelId', () => {
    const step = makeStep({ modelConfigId: 'prov-missing', modelId: 'step-model' });
    expect(resolveEffectiveStepModel(step, [boundAgent], providers, defaultModel)).toEqual({
      label: 'prov-missing / step-model',
      source: '本步骤指定',
    });

    const missingAgentProvider = makeAgent('agent-x', { modelConfigId: 'prov-missing-agent', modelId: 'agent-model' });
    expect(resolveEffectiveStepModel(makeStep({ agentId: 'agent-x' }), [missingAgentProvider], providers, defaultModel)).toEqual({
      label: 'prov-missing-agent / agent-model',
      source: 'Agent 绑定',
    });
    expect(resolveEffectiveStepModel(makeStep({ agentId: 'agent-unbound' }), [unboundAgent], providers, {
      configId: 'prov-missing-global',
      modelId: 'global-model',
    })).toEqual({
      label: 'prov-missing-global / global-model',
      source: '全局默认',
    });
  });

  test('步骤只填了一半模型配置时不视为步骤指定，继续向下回退', () => {
    const step = makeStep({ modelConfigId: 'prov-step', modelId: null });
    expect(resolveEffectiveStepModel(step, [boundAgent], providers, defaultModel)).toEqual({
      label: 'Agent 供应商 / agent-model',
      source: 'Agent 绑定',
    });
  });
});

describe('providerModelLabel', () => {
  test('命中 provider 使用供应商名，未命中退回 configId，缺项返回空串', () => {
    expect(providerModelLabel(providers, 'prov-step', 'step-model')).toBe('本步骤供应商 / step-model');
    expect(providerModelLabel(providers, 'prov-missing', 'step-model')).toBe('prov-missing / step-model');
    expect(providerModelLabel(null, 'prov-step', 'step-model')).toBe('prov-step / step-model');
    expect(providerModelLabel(providers, null, 'step-model')).toBe('');
    expect(providerModelLabel(providers, 'prov-step', '')).toBe('');
  });
});
