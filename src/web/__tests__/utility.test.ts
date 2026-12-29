/**
 * 辅助模型解析：绑定优先，缺失/无效配置或无 Key 时回退全局默认；都没有则返回 null。
 * 子代理模型解析：仅有效绑定才返回，未绑定/失效返回 null（由调用方回退继承逻辑）。
 */
import { WebStore } from '../store';
import { resolveSubagentModel, resolveUtilityModel } from '../providers';

function provider(id: string, overrides: Record<string, any> = {}): any {
  return {
    id,
    name: id,
    provider: 'deepseek',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    requiresApiKey: true,
    models: [{ id: 'chat', name: 'Chat' }],
    defaultModel: 'chat',
    temperature: 0.2,
    maxTokens: 1000,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function fakeStore(providers: any[], settings: Record<string, string> = {}): WebStore {
  const map = new Map(Object.entries(settings));
  return {
    getSetting: (k: string) => (map.has(k) ? map.get(k)! : null),
    setSetting: (k: string, v: string | null) => {
      if (v === null) map.delete(k);
      else map.set(k, v);
    },
    listProviderRecords: () => providers,
    getProviderRecord: (id: string) => providers.find((p) => p.id === id) ?? null,
  } as unknown as WebStore;
}

describe('辅助模型解析', () => {
  test('没有任何模型配置时返回 null', () => {
    expect(resolveUtilityModel(fakeStore([]))).toBeNull();
  });

  test('未绑定辅助模型时回退全局默认', () => {
    const store = fakeStore([provider('default-cfg')]);
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('default');
    expect(resolved?.configId).toBe('default-cfg');
    expect(resolved?.model).toBe('chat');
  });

  test('绑定了辅助模型时优先使用绑定（即使全局默认是另一个）', () => {
    const store = fakeStore(
      [provider('default-cfg'), provider('utility-cfg', { models: [{ id: 'mini', name: 'Mini' }], defaultModel: 'mini' })],
      {
        utility_model_config_id: 'utility-cfg',
        utility_model_id: 'mini',
        default_config_id: 'default-cfg',
        default_model: 'chat',
      }
    );
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('utility');
    expect(resolved?.configId).toBe('utility-cfg');
    expect(resolved?.model).toBe('mini');
  });

  test('绑定的配置已被删除时回退全局默认', () => {
    const store = fakeStore([provider('default-cfg')], {
      utility_model_config_id: 'gone-cfg',
      utility_model_id: 'mini',
      default_config_id: 'default-cfg',
      default_model: 'chat',
    });
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('default');
    expect(resolved?.configId).toBe('default-cfg');
  });

  test('绑定的配置需要 Key 但没有 Key 时回退全局默认', () => {
    const store = fakeStore(
      [provider('default-cfg'), provider('utility-cfg', { apiKey: '' })],
      {
        utility_model_config_id: 'utility-cfg',
        utility_model_id: 'chat',
        default_config_id: 'default-cfg',
        default_model: 'chat',
      }
    );
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('default');
    expect(resolved?.configId).toBe('default-cfg');
  });

  test('绑定配置里的模型被移除/替换后回退全局默认', () => {
    const store = fakeStore(
      [provider('default-cfg'), provider('utility-cfg', { models: [{ id: 'new-mini', name: 'New Mini' }], defaultModel: 'new-mini' })],
      {
        utility_model_config_id: 'utility-cfg',
        utility_model_id: 'removed-mini',
        default_config_id: 'default-cfg',
        default_model: 'chat',
      }
    );
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('default');
    expect(resolved?.configId).toBe('default-cfg');
    expect(resolved?.model).toBe('chat');
  });

  test('绑定配置的模型列表为空时回退全局默认', () => {
    const store = fakeStore(
      [provider('default-cfg'), provider('utility-cfg', { models: [], defaultModel: '' })],
      {
        utility_model_config_id: 'utility-cfg',
        utility_model_id: 'chat',
        default_config_id: 'default-cfg',
        default_model: 'chat',
      }
    );
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('default');
    expect(resolved?.configId).toBe('default-cfg');
  });

  test('仅填了配置或仅填了模型时视为未绑定', () => {
    expect(resolveUtilityModel(fakeStore([provider('default-cfg')], { utility_model_config_id: 'default-cfg', default_config_id: 'default-cfg', default_model: 'chat' }))?.source).toBe('default');
    expect(resolveUtilityModel(fakeStore([provider('default-cfg')], { utility_model_id: 'chat', default_config_id: 'default-cfg', default_model: 'chat' }))?.source).toBe('default');
  });

  test('绑定与默认都不可用（无 Key）时返回 null', () => {
    const store = fakeStore([provider('default-cfg', { apiKey: '' })]);
    expect(resolveUtilityModel(store)).toBeNull();
  });

  test('本地无需 Key 的配置可直接作为辅助模型', () => {
    const store = fakeStore([provider('local-cfg', { requiresApiKey: false, apiKey: '' })], {
      utility_model_config_id: 'local-cfg',
      utility_model_id: 'chat',
    });
    const resolved = resolveUtilityModel(store);
    expect(resolved?.source).toBe('utility');
    expect(resolved?.configId).toBe('local-cfg');
  });
});

describe('子代理模型解析', () => {
  test('未绑定子代理模型时返回 null', () => {
    const store = fakeStore([provider('default-cfg')], { default_config_id: 'default-cfg', default_model: 'chat' });
    expect(resolveSubagentModel(store)).toBeNull();
  });

  test('仅填了配置或仅填了模型时返回 null', () => {
    expect(resolveSubagentModel(fakeStore([provider('default-cfg')], { subagent_model_config_id: 'default-cfg' }))).toBeNull();
    expect(resolveSubagentModel(fakeStore([provider('default-cfg')], { subagent_model_id: 'chat' }))).toBeNull();
  });

  test('绑定有效时返回 source=subagent 与 configId/model', () => {
    const store = fakeStore([provider('sub-cfg')], {
      subagent_model_config_id: 'sub-cfg',
      subagent_model_id: 'chat',
    });
    const resolved = resolveSubagentModel(store);
    expect(resolved?.source).toBe('subagent');
    expect(resolved?.configId).toBe('sub-cfg');
    expect(resolved?.model).toBe('chat');
    expect(resolved?.record.id).toBe('sub-cfg');
  });

  test('绑定的配置不存在时返回 null', () => {
    const store = fakeStore([provider('default-cfg')], {
      subagent_model_config_id: 'gone-cfg',
      subagent_model_id: 'chat',
    });
    expect(resolveSubagentModel(store)).toBeNull();
  });

  test('绑定配置里的模型被移除后返回 null', () => {
    const store = fakeStore([provider('sub-cfg', { models: [{ id: 'new-model', name: 'New' }], defaultModel: 'new-model' })], {
      subagent_model_config_id: 'sub-cfg',
      subagent_model_id: 'removed-model',
    });
    expect(resolveSubagentModel(store)).toBeNull();
  });

  test('绑定配置需要 Key 但没有 Key 时返回 null', () => {
    const store = fakeStore([provider('sub-cfg', { apiKey: '' })], {
      subagent_model_config_id: 'sub-cfg',
      subagent_model_id: 'chat',
    });
    expect(resolveSubagentModel(store)).toBeNull();
  });

  test('本地无需 Key 的配置可绑定为子代理模型', () => {
    const store = fakeStore([provider('local-cfg', { requiresApiKey: false, apiKey: '' })], {
      subagent_model_config_id: 'local-cfg',
      subagent_model_id: 'chat',
    });
    const resolved = resolveSubagentModel(store);
    expect(resolved?.source).toBe('subagent');
    expect(resolved?.configId).toBe('local-cfg');
    expect(resolved?.model).toBe('chat');
  });
});
