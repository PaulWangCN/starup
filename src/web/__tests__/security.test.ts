/**
 * 安全底座测试：
 * 1) 受控命令执行：环境清洗/透传拒绝敏感变量、运行时清洗、Docker 参数组装与后端选择（失败关闭 / auto 回退）、超时与截断；
 * 2) SecretBox（AES-256-GCM）与 Provider 密钥静态加密：落盘 enc:v1:、透明解密、历史明文迁移、换密钥容错；
 * 3) 执行审计与 /api/security/* 路由、设置项校验；
 * 4) MCP stdio 子进程环境清洗；
 * 5) 审批默认值：交互式风险驱动直接推进，无人值守（定时任务/夜航）默认不自动批准计划。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import Database from '../../core/persistence/sqlite';
import { WebStore } from '../store';
import { McpManager, stdioEnv } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import {
  DEFAULT_DOCKER_IMAGE,
  buildDockerArgs,
  dockerMountPath,
  parseEnvPassthrough,
  runControlledExec,
  sanitizeHostEnv,
} from '../sandbox';
import { ENCRYPTED_PREFIX, KEY_FILE_NAME, SecretBox, createSecretBox } from '../secrets';
import { createProvider, maskApiKey, toPublicProvider, updateProvider } from '../providers';
import { createDefaultBoard } from '../boards';
import { ScheduleService } from '../scheduler';
import { NightShiftService } from '../nightShift';
import { executeBuiltinTool } from '../tools';

jest.setTimeout(90000);

const tmpDirs: string[] = [];

function mkTmp(prefix = 'starup-security-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(dir: string, name: string, content: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function rawApiKey(dataDir: string, providerId: string): string {
  const db = new Database(path.join(dataDir, 'web.db'));
  try {
    const row = db.prepare('SELECT api_key FROM provider_configs WHERE id = ?').get(providerId) as any;
    return row?.api_key ?? '';
  } finally {
    db.close();
  }
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ------------------------------------------------------------------ A. 环境清洗

describe('受控命令执行：环境清洗', () => {
  const sampleEnv: Record<string, string | undefined> = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    SystemRoot: 'C:\\Windows',
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'C.UTF-8',
    CI: '1',
    OPENAI_API_KEY: 'sk-host-secret',
    GITHUB_TOKEN: 'ghp_hostsecret',
    DB_PASSWORD: 'p@ss',
    MY_SECRET: 's3cr3t',
    npm_config__auth: 'auth-token',
    DATABASE_URL: 'postgres://u:p@host/db',
    REDIS_URL: 'redis://host:6379',
    SENTRY_DSN: 'https://abc@sentry.example/1',
    AWS_COOKIE: 'cookie-value',
    RANDOM_FLAG: '1',
    STARUP_PUBLIC_FLAG: 'yes',
    STARUP_UNDEFINED: undefined,
  };

  it('默认剥离疑似敏感变量，保留运行必需变量，并剔除未声明透传的普通变量', () => {
    const r = sanitizeHostEnv(sampleEnv, []);
    expect(r.env.PATH).toBe('/usr/bin:/bin');
    expect(r.env.HOME).toBe('/home/dev');
    expect(r.env.SystemRoot).toBe('C:\\Windows');
    expect(r.env.LANG).toBe('zh_CN.UTF-8');
    expect(r.env.LC_ALL).toBe('C.UTF-8');
    expect(r.env.CI).toBe('1');
    for (const name of [
      'OPENAI_API_KEY',
      'GITHUB_TOKEN',
      'DB_PASSWORD',
      'MY_SECRET',
      'npm_config__auth',
      'DATABASE_URL',
      'REDIS_URL',
      'SENTRY_DSN',
      'AWS_COOKIE',
    ]) {
      expect(r.env[name]).toBeUndefined();
      expect(r.strippedSensitive).toContain(name);
    }
    expect(r.env.RANDOM_FLAG).toBeUndefined();
    expect(r.strippedOther).toContain('RANDOM_FLAG');
    expect(r.env.STARUP_PUBLIC_FLAG).toBeUndefined();
    expect(r.strippedOther).toContain('STARUP_PUBLIC_FLAG');
    expect(r.env.STARUP_UNDEFINED).toBeUndefined();
    // 结果不共享引用，调用方可安全叠加显式变量
    r.env.PATH = '/mutated';
    expect(sampleEnv.PATH).toBe('/usr/bin:/bin');
  });

  it('exec_env_passthrough 允许额外非敏感变量，但敏感变量永远被拒绝', () => {
    const parsed = parseEnvPassthrough(['STARUP_PUBLIC_FLAG', 'OPENAI_API_KEY', 'GITHUB_TOKEN', '9BAD', 'DATABASE_URL', 'GOOD_2', '']);
    expect(parsed.names).toEqual(['STARUP_PUBLIC_FLAG', 'GOOD_2']);
    expect(parsed.rejected).toEqual(expect.arrayContaining(['OPENAI_API_KEY', 'GITHUB_TOKEN', 'DATABASE_URL']));
    expect(parsed.invalid).toEqual(expect.arrayContaining(['9BAD', '']));
    expect(parseEnvPassthrough('not-json').names).toEqual([]);
    expect(parseEnvPassthrough(JSON.stringify(['STARUP_PUBLIC_FLAG'])).names).toEqual(['STARUP_PUBLIC_FLAG']);

    const r = sanitizeHostEnv(sampleEnv, JSON.stringify(['STARUP_PUBLIC_FLAG', 'OPENAI_API_KEY', 'CUSTOM_MISSING']));
    expect(r.env.STARUP_PUBLIC_FLAG).toBe('yes');
    expect(r.env.OPENAI_API_KEY).toBeUndefined();
    expect(r.rejectedPassthrough).toContain('OPENAI_API_KEY');
    expect(r.passthrough).toContain('STARUP_PUBLIC_FLAG');
    expect(r.passthrough).not.toContain('OPENAI_API_KEY');
    expect(r.env.RANDOM_FLAG).toBeUndefined();
  });
});

// ------------------------------------------------------------------ A. Docker 后端与受控执行

describe('受控命令执行：Docker 组装与后端选择', () => {
  it('buildDockerArgs 生成受限 docker run 命令（无网络/限额/bind mount/参数数组防注入）', () => {
    const cwd = process.cwd();
    const args = buildDockerArgs({ cwd, image: 'node:22-bookworm-slim', command: 'npm test && echo "a b"' });
    expect(args.slice(0, 15)).toEqual([
      'run',
      '--rm',
      '--init',
      '--network',
      'none',
      '--memory',
      '2g',
      '--cpus',
      '2',
      '--pids-limit',
      '512',
      '-v',
      `${dockerMountPath(cwd)}:/workspace`,
      '-w',
      '/workspace',
    ]);
    expect(args.slice(15)).toEqual(['node:22-bookworm-slim', 'sh', '-lc', 'npm test && echo "a b"']);
    expect(args).not.toContain('--privileged');
    expect(args).not.toContain('--net=host');
    // 自定义镜像生效；非法镜像名（可能注入额外 docker 参数）回退默认镜像
    expect(buildDockerArgs({ cwd, image: 'node:20-alpine', command: 'id' })).toContain('node:20-alpine');
    const bad = buildDockerArgs({ cwd, image: '--privileged', command: 'id' });
    expect(bad).toContain(DEFAULT_DOCKER_IMAGE);
    expect(bad).not.toContain('--privileged');
  });

  it('显式 docker 不可用：失败关闭，返回清晰错误，命令不执行', async () => {
    const dir = mkTmp();
    writeFile(dir, 'mark.js', "require('fs').writeFileSync('ran.txt','x');");
    const res = await runControlledExec({
      command: 'node mark.js',
      cwd: dir,
      timeoutMs: 5000,
      policy: { backend: 'docker', dockerImage: 'node:22-bookworm-slim' },
      probeDocker: async () => ({ available: false, error: 'daemon not running' }),
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Docker 不可用/);
    expect(res.error).toMatch(/daemon not running/);
    expect(res.metadata.backend).toBe('docker');
    expect(res.metadata.backendSetting).toBe('docker');
    expect(res.metadata.dockerImage).toBe('node:22-bookworm-slim');
    expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(false);
  });

  it('auto 在 Docker 不可用时回退受控本地执行，并在 metadata 记录实际 backend 与原因', async () => {
    const dir = mkTmp();
    // 用父进程真实环境 + 额外注入密钥：验证运行时真正剥离，且 passthrough 中的敏感变量被拒绝
    writeFile(
      dir,
      'envprobe.js',
      "console.log(JSON.stringify({ secret: process.env.STARUP_FAKE_API_KEY ?? null, token: process.env.GITHUB_TOKEN ?? null, flag: process.env.STARUP_PUBLIC_FLAG ?? null, path: !!process.env.PATH }));"
    );
    const res = await runControlledExec({
      command: 'node envprobe.js',
      cwd: dir,
      timeoutMs: 15000,
      env: { ...process.env, STARUP_FAKE_API_KEY: 'sk-host-secret', GITHUB_TOKEN: 'ghp_hostsecret', STARUP_PUBLIC_FLAG: 'visible' },
      policy: { backend: 'auto', envPassthrough: ['STARUP_PUBLIC_FLAG', 'STARUP_FAKE_API_KEY', 'GITHUB_TOKEN'] },
      probeDocker: async () => ({ available: false, error: 'no docker daemon' }),
    });
    expect(res.success).toBe(true);
    expect(res.metadata.backend).toBe('local');
    expect(res.metadata.backendSetting).toBe('auto');
    expect(res.metadata.fallbackReason).toMatch(/Docker 不可用/);
    expect(res.metadata.exitCode).toBe(0);
    const out = JSON.parse(String(res.result).trim());
    expect(out).toEqual({ secret: null, token: null, flag: 'visible', path: true });
    expect(String(res.result)).not.toContain('sk-host-secret');
  });

  it('输出截断保留 30k 语义（此处用小上限验证 metadata.truncated）', async () => {
    const dir = mkTmp();
    writeFile(dir, 'big.js', "for (let i = 0; i < 400; i++) console.log('line-' + i + '-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');");
    const res = await runControlledExec({
      command: 'node big.js',
      cwd: dir,
      timeoutMs: 15000,
      maxOutput: 200,
      policy: { backend: 'local' },
    });
    expect(res.success).toBe(true);
    expect(res.metadata.truncated).toBe(true);
    expect(res.result).toContain('已截断');
    expect(String(res.result).length).toBeLessThan(2000);
  });

  it('超时终止并返回 timedOut=true（原有超时语义）', async () => {
    const dir = mkTmp();
    writeFile(dir, 'hang.js', 'setInterval(() => {}, 1000);');
    const res = await runControlledExec({
      command: 'node hang.js',
      cwd: dir,
      timeoutMs: 1000,
      policy: { backend: 'local' },
    });
    expect(res.success).toBe(false);
    expect(res.metadata.timedOut).toBe(true);
    expect(res.error).toMatch(/超时/);
  });

  it('doExec 走受控执行：返回 metadata.backend 并通过 onAudit 上报完整审计事件', async () => {
    const dir = mkTmp();
    writeFile(dir, 'envprobe.js', "console.log(JSON.stringify({ secret: process.env.STARUP_FAKE_API_KEY ?? null, flag: process.env.STARUP_PUBLIC_FLAG ?? null, path: !!process.env.PATH }));");
    const prev = process.env.STARUP_FAKE_API_KEY;
    process.env.STARUP_FAKE_API_KEY = 'sk-host-should-not-leak';
    const events: any[] = [];
    try {
      const res = await executeBuiltinTool(
        'exec_command',
        { command: 'node envprobe.js', timeout_ms: 15000 },
        {
          cwd: dir,
          signal: new AbortController().signal,
          exec: {
            policy: { backend: 'local', dockerImage: DEFAULT_DOCKER_IMAGE, envPassthrough: [] },
            onAudit: (e: any) => events.push(e),
          },
        } as any
      );
      expect(res.success).toBe(true);
      expect(res.metadata?.backend).toBe('local');
      const out = JSON.parse(String(res.result).trim());
      expect(out).toEqual({ secret: null, flag: null, path: true });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ command: 'node envprobe.js', backend: 'local', exitCode: 0, timedOut: false });
      expect(typeof events[0].durationMs).toBe('number');
    } finally {
      if (prev === undefined) delete process.env.STARUP_FAKE_API_KEY;
      else process.env.STARUP_FAKE_API_KEY = prev;
    }
  });
});

// ------------------------------------------------------------------ B. SecretBox 与 Provider 密钥静态加密

describe('SecretBox（AES-256-GCM）', () => {
  it('密文带 enc:v1: 前缀、随机 IV、可解密，且不会二次加密', () => {
    const box = new SecretBox(crypto.randomBytes(32), 'keyfile');
    const secret = 'sk-live-abcdef1234567890';
    const c1 = box.encrypt(secret);
    const c2 = box.encrypt(secret);
    expect(c1.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(c2.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(c1).not.toBe(c2);
    expect(c1).not.toContain(secret);
    expect(box.isEncrypted(c1)).toBe(true);
    expect(SecretBox.isEncrypted('plain-text')).toBe(false);
    expect(box.decrypt(c1)).toBe(secret);
    expect(box.encrypt(c1)).toBe(c1);
    expect(box.encrypt('')).toBe('');
    expect(box.decrypt('')).toBe('');
  });

  it('自动生成 .secret.key（0600 尽力）、密文可跨实例解密', () => {
    const dir = mkTmp();
    const b1 = createSecretBox(dir);
    expect(b1.keySource).toBe('keyfile');
    const enc = b1.encrypt('sk-original-value');
    expect(enc.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    const keyPath = path.join(dir, KEY_FILE_NAME);
    expect(fs.existsSync(keyPath)).toBe(true);
    expect(fs.readFileSync(keyPath, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
    const b2 = createSecretBox(dir);
    expect(b2.decrypt(enc)).toBe('sk-original-value');
  });

  it('密钥不匹配 / 密文被篡改 / 格式损坏：返回空串、不抛出、告警', () => {
    const dir = mkTmp();
    const b1 = createSecretBox(dir);
    const enc = b1.encrypt('sk-original-value');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wrong = new SecretBox(crypto.randomBytes(32), 'masterKey');
      expect(wrong.decrypt(enc)).toBe('');
      expect(b1.decrypt(`${ENCRYPTED_PREFIX}bad:format`)).toBe('');
      const parts = enc.slice(ENCRYPTED_PREFIX.length).split(':');
      const tampered = `${ENCRYPTED_PREFIX}${parts[0]}:${parts[1]}:${Buffer.from('tampered').toString('base64')}`;
      expect(b1.decrypt(tampered)).toBe('');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('masterKey 支持 hex 与 base64（32 字节），优先级高于 keyfile；无效 masterKey 回退 keyfile 并告警', () => {
    const dir = mkTmp();
    const raw = crypto.randomBytes(32);
    const hexBox = createSecretBox(dir, { masterKey: raw.toString('hex') });
    expect(hexBox.keySource).toBe('masterKey');
    expect(fs.existsSync(path.join(dir, KEY_FILE_NAME))).toBe(false);
    expect(hexBox.decrypt(hexBox.encrypt('same-key-secret'))).toBe('same-key-secret');

    const b64Box = createSecretBox(dir, { masterKey: raw.toString('base64'), masterKeySource: 'safeStorage' });
    expect(b64Box.keySource).toBe('safeStorage');
    expect(b64Box.decrypt(hexBox.encrypt('cross-format'))).toBe('cross-format');

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fallback = createSecretBox(dir, { masterKey: 'not-a-valid-key' });
      expect(fallback.keySource).toBe('keyfile');
      expect(fallback.keyWarning).toMatch(/已回退/);
      expect(fs.existsSync(path.join(dir, KEY_FILE_NAME))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Provider 密钥静态加密（WebStore 透明加解密 + 历史明文迁移）', () => {
  const NEW_KEY = 'sk-new-9876543210zzzz';

  function makeProvider(store: WebStore, apiKey: string) {
    return createProvider(store, {
      name: '加密测试',
      provider: 'openai',
      apiKey,
      baseUrl: 'https://api.example.invalid/v1',
      models: [{ id: 'gpt-test', name: 'Test' }],
      defaultModel: 'gpt-test',
    });
  }

  it('createProvider/updateProvider 落盘为 enc:v1: 密文；读回明文；公开视图仅给掩码；更新不清空且不二次加密', () => {
    const dir = mkTmp();
    const secret = 'sk-test-0123456789abcdef';
    const store = new WebStore(dir);
    let created: ReturnType<typeof makeProvider>;
    try {
      created = makeProvider(store, secret);
      expect(created.hasApiKey).toBe(true);
      expect(created.apiKeyMasked).toBe(maskApiKey(secret));
      expect(created.apiKeyMasked).not.toContain(secret);
      expect((created as any).apiKey).toBeUndefined();

      const raw1 = rawApiKey(dir, created.id);
      expect(raw1.startsWith(ENCRYPTED_PREFIX)).toBe(true);
      expect(raw1).not.toContain(secret);
      expect(store.getProviderRecord(created.id)!.apiKey).toBe(secret);
      expect(store.listProviderRecords().map((r) => r.apiKey)).toEqual([secret]);
      expect(toPublicProvider(store.getProviderRecord(created.id)!).hasApiKey).toBe(true);

      // 更新不带 apiKey：保留原密钥（随机 IV 会生成新密文，但明文语义不变、不二次加密、不清空）
      updateProvider(store, created.id, { name: '改名' });
      const raw2 = rawApiKey(dir, created.id);
      expect(raw2.startsWith(ENCRYPTED_PREFIX)).toBe(true);
      expect(raw2.split(ENCRYPTED_PREFIX).length).toBe(2);
      expect(raw2).not.toContain(secret);
      expect(raw2).not.toContain(ENCRYPTED_PREFIX + ENCRYPTED_PREFIX);
      expect(store.getProviderRecord(created.id)!.apiKey).toBe(secret);

      // 更新带新 apiKey：新密文可解
      updateProvider(store, created.id, { apiKey: NEW_KEY });
      const raw3 = rawApiKey(dir, created.id);
      expect(raw3.startsWith(ENCRYPTED_PREFIX)).toBe(true);
      expect(raw3).not.toBe(raw2);
      expect(raw3).not.toContain(NEW_KEY);
      expect(store.getProviderRecord(created.id)!.apiKey).toBe(NEW_KEY);
    } finally {
      store.close();
    }
    // 重开：keyfile 持久，仍能解密
    const reopened = new WebStore(dir);
    try {
      expect(reopened.getProviderRecord(created.id)!.apiKey).toBe(NEW_KEY);
      expect(reopened.getSecretStatus()).toEqual({ atRest: 'aes-256-gcm', keySource: 'keyfile' });
    } finally {
      reopened.close();
    }
  });

  it('启动时把历史明文迁移为密文，迁移幂等（再次启动密文不变、仍可解密）', () => {
    const dir = mkTmp();
    const legacy = 'sk-legacy-plaintext-123456';
    let store = new WebStore(dir);
    const created = makeProvider(store, legacy);
    store.close();

    // 直接写回明文，模拟旧版本数据库
    const raw = new Database(path.join(dir, 'web.db'));
    raw.prepare('UPDATE provider_configs SET api_key = ? WHERE id = ?').run(legacy, created.id);
    raw.close();
    expect(rawApiKey(dir, created.id)).toBe(legacy);

    store = new WebStore(dir);
    const migrated = rawApiKey(dir, created.id);
    expect(migrated.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(migrated).not.toContain(legacy);
    expect(store.getProviderRecord(created.id)!.apiKey).toBe(legacy);
    store.close();

    store = new WebStore(dir);
    expect(rawApiKey(dir, created.id)).toBe(migrated);
    expect(store.getProviderRecord(created.id)!.apiKey).toBe(legacy);
    store.close();
  });

  it('主密钥不匹配：解密返回空、密文原样保留、不崩服务并告警', () => {
    const dir = mkTmp();
    const secret = 'sk-wrong-key-secret-value';
    let store = new WebStore(dir, { masterKey: crypto.randomBytes(32).toString('hex') });
    const created = makeProvider(store, secret);
    const encBefore = rawApiKey(dir, created.id);
    expect(encBefore.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    store.close();

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      store = new WebStore(dir, { masterKey: crypto.randomBytes(32).toString('hex') });
      const recs = store.listProviderRecords();
      expect(recs).toHaveLength(1);
      expect(recs[0].apiKey).toBe('');
      const pub = toPublicProvider(recs[0]);
      expect(pub.hasApiKey).toBe(false);
      expect(pub.apiKeyMasked).toBe('');
      expect(store.getSecretStatus().keySource).toBe('masterKey');
      expect(warn).toHaveBeenCalled();
      store.close();
      expect(rawApiKey(dir, created.id)).toBe(encBefore);
    } finally {
      warn.mockRestore();
    }
  });
});

// ------------------------------------------------------------------ MCP stdio 环境清洗

describe('MCP stdio 子进程环境清洗', () => {
  it('默认不透传宿主密钥/连接串/无关变量，只叠加 server 显式声明的 env 与 exec_env_passthrough', () => {
    const host = {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      SystemRoot: 'C:\\Windows',
      OPENAI_API_KEY: 'sk-host',
      GITHUB_TOKEN: 'ghp-host',
      DATABASE_URL: 'postgres://u:p@host/db',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      RANDOM_FLAG: 'r',
      EXTRA_PUBLIC_FLAG: '1',
      UNLISTED_FLAG: 'u',
      LC_CTYPE: 'C.UTF-8',
    };
    const plain = stdioEnv({}, null, host);
    expect(plain).toEqual({ PATH: '/usr/bin', HOME: '/home/dev', SystemRoot: 'C:\\Windows', LC_CTYPE: 'C.UTF-8' });

    const env = stdioEnv(
      { GITHUB_TOKEN: 'mcp-explicit-token', MCP_MODE: 'ro' },
      ['EXTRA_PUBLIC_FLAG', 'OPENAI_API_KEY', 'RANDOM_FLAG'],
      host
    );
    expect(env.PATH).toBe('/usr/bin');
    expect(env.MCP_MODE).toBe('ro');
    // server 配置里显式声明的 env 属于用户主动配置，允许下发
    expect(env.GITHUB_TOKEN).toBe('mcp-explicit-token');
    expect(env.EXTRA_PUBLIC_FLAG).toBe('1');
    // 声明在 exec_env_passthrough 里的非敏感变量可透传
    expect(env.RANDOM_FLAG).toBe('r');
    // passthrough 中的敏感变量被拒绝；既未在 server.env 声明也未列入 passthrough 的变量不透传
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.UNLISTED_FLAG).toBeUndefined();
    expect(env.LC_CTYPE).toBe('C.UTF-8');
  });
});

// ------------------------------------------------------------------ 安全路由、审计与审批默认值

describe('安全路由、执行审计与审批默认值', () => {
  let tmpBase = '';
  let dataDir = '';
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base = '';
  const prevDefaultRoot = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;

  async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
    const res = await fetch(base + urlPath, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  beforeAll(async () => {
    tmpBase = mkTmp('starup-security-api-');
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpBase, 'default-workspace-root');
    dataDir = path.join(tmpBase, 'data');
    store = new WebStore(dataDir);
    mcp = new McpManager(store);
    runner = new WebRunner(store, mcp);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  });

  afterAll(async () => {
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await runner.shutdown();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    try {
      store.close();
    } catch {
      /* ignore */
    }
    if (prevDefaultRoot === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = prevDefaultRoot;
  });

  it('GET /api/security/status 返回执行后端、静态加密与审计视图', async () => {
    const r = await api('GET', '/security/status');
    expect(r.status).toBe(200);
    expect(r.data.exec.backendSetting).toBe('local');
    expect(r.data.exec.effectiveBackend).toBe('local');
    expect(typeof r.data.exec.dockerAvailable).toBe('boolean');
    expect(typeof r.data.exec.failClosed).toBe('boolean');
    expect(r.data.exec.dockerImage).toBe('node:22-bookworm-slim');
    expect(r.data.secrets.atRest).toBe('aes-256-gcm');
    expect(r.data.secrets.keySource).toBe('keyfile');
    expect(r.data.audit).toEqual({ count: 0, recent: [] });
  });

  it('设置项 exec_backend / exec_docker_image / exec_env_passthrough：校验并持久化，拒绝敏感变量透传', async () => {
    const put = await api('PUT', '/settings', {
      execBackend: 'docker',
      execDockerImage: 'node:20-alpine',
      execEnvPassthrough: ['STARUP_PUBLIC_FLAG', 'CUSTOM_VAR'],
    });
    expect(put.status).toBe(200);
    expect(put.data.execBackend).toBe('docker');
    expect(put.data.execDockerImage).toBe('node:20-alpine');
    expect(put.data.execEnvPassthrough).toEqual(['STARUP_PUBLIC_FLAG', 'CUSTOM_VAR']);

    const st = await api('GET', '/security/status');
    expect(st.data.exec.backendSetting).toBe('docker');
    expect(st.data.exec.dockerImage).toBe('node:20-alpine');
    // 显式 docker：effectiveBackend 始终为 docker，是否 failClosed 取决于真实探测结果
    expect(st.data.exec.effectiveBackend).toBe('docker');
    expect(st.data.exec.failClosed).toBe(!st.data.exec.dockerAvailable);

    // 敏感变量写进 passthrough → 400，且不落库
    const rejected = await api('PUT', '/settings', { execEnvPassthrough: ['GITHUB_TOKEN', 'STARUP_PUBLIC_FLAG'] });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(rejected.data)).toMatch(/敏感/);
    const afterReject = await api('GET', '/settings');
    expect(afterReject.data.execEnvPassthrough).toEqual(['STARUP_PUBLIC_FLAG', 'CUSTOM_VAR']);

    expect((await api('PUT', '/settings', { execBackend: 'bogus' })).status).toBe(400);
    expect((await api('PUT', '/settings', { execDockerImage: '--privileged' })).status).toBe(400);
    expect((await api('PUT', '/settings', { execEnvPassthrough: 'PATH' })).status).toBe(400);

    const reset = await api('PUT', '/settings', { execBackend: 'local', execDockerImage: 'node:22-bookworm-slim', execEnvPassthrough: [] });
    expect(reset.status).toBe(200);
    expect(reset.data.execBackend).toBe('local');
    expect(reset.data.execEnvPassthrough).toEqual([]);
  });

  it('执行审计写入 exec_audit（命令截断 500 字符），GET /api/security/audit 按时间倒序返回最近记录', async () => {
    const longCommand = `echo ${'x'.repeat(700)}`;
    const first = store.insertExecAudit({
      command: longCommand,
      backend: 'local',
      exitCode: 0,
      durationMs: 12,
      timedOut: false,
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      taskId: 'task-1',
    });
    expect(first.command.length).toBe(500);
    expect(first.command.startsWith('echo ')).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    store.insertExecAudit({ command: 'npm test', backend: 'docker', exitCode: 1, durationMs: 3456, timedOut: false, sessionId: 'sess-1' });
    await new Promise((r) => setTimeout(r, 5));
    store.insertExecAudit({ command: 'sleep 9', backend: 'local', exitCode: null, durationMs: 120000, timedOut: true, taskId: 'task-2' });

    const status = await api('GET', '/security/status');
    expect(status.status).toBe(200);
    expect(status.data.audit.count).toBe(3);
    expect(status.data.audit.recent).toHaveLength(3);
    expect(status.data.audit.recent[0]).toMatchObject({ command: 'sleep 9', backend: 'local', exitCode: null, timedOut: true, taskId: 'task-2' });
    expect(status.data.audit.recent[1]).toMatchObject({ command: 'npm test', backend: 'docker', exitCode: 1, durationMs: 3456, timedOut: false });
    expect(status.data.audit.recent[2].command).toBe(longCommand.slice(0, 500));
    expect(status.data.audit.recent[2]).toMatchObject({ workspaceId: 'ws-1', sessionId: 'sess-1', taskId: 'task-1' });

    const limited = await api('GET', '/security/audit?limit=2');
    expect(limited.status).toBe(200);
    expect(limited.data.count).toBe(3);
    expect(limited.data.records).toHaveLength(2);
    expect(limited.data.records[0].command).toBe('sleep 9');
    expect(limited.data.records[1].command).toBe('npm test');

    const all = await api('GET', '/security/audit');
    expect(all.data.records).toHaveLength(3);

    // doExec 返回的审计事件可直接落库并出现在查询中
    store.insertExecAudit({ command: 'node envprobe.js', backend: 'local', exitCode: 0, durationMs: 50, timedOut: false });
    const latest = await api('GET', '/security/audit?limit=1');
    expect(latest.data.records[0]).toMatchObject({ command: 'node envprobe.js', backend: 'local', exitCode: 0 });
  });

  it('审批默认值：交互式默认风险驱动直接推进（planApproval=auto / planApprovalDefault=auto），仍可显式要求先审计划', async () => {
    const board = createDefaultBoard([], 1000);
    expect(board.planApproval).toBe('auto');

    const settings = await api('GET', '/settings');
    expect(settings.status).toBe(200);
    expect(settings.data.planApprovalDefault).toBe('auto');

    const boards = await api('GET', '/boards');
    expect(boards.status).toBe(200);
    const list: any[] = Array.isArray(boards.data) ? boards.data : boards.data.boards ?? [];
    const def = list.find((b: any) => b.id === 'board-default');
    expect(def).toBeTruthy();
    expect(def.planApproval).toBe('auto');

    const strict = await api('PUT', '/settings', { planApprovalDefault: 'always' });
    expect(strict.status).toBe(200);
    expect(strict.data.planApprovalDefault).toBe('always');
    const back = await api('PUT', '/settings', { planApprovalDefault: 'auto' });
    expect(back.status).toBe(200);
    expect(back.data.planApprovalDefault).toBe('auto');
  });

  it('审批默认值：无人值守（定时任务 / 夜航）默认不自动批准计划，必须显式开启 autoApprovePlan', async () => {
    const scheduleSvc = new ScheduleService(store, {} as any, {} as any);
    const runAt = Date.now() + 3600_000;
    const sDefault = await scheduleSvc.createSchedule({ name: '定时默认', prompt: '检查依赖更新', triggerType: 'once', runAt, target: 'chat' });
    expect(sDefault.autoApprovePlan).toBe(false);
    const sExplicit = await scheduleSvc.createSchedule({ name: '定时显式', prompt: '检查依赖更新', triggerType: 'once', runAt, target: 'chat', autoApprovePlan: true });
    expect(sExplicit.autoApprovePlan).toBe(true);
    // 未显式开启时，即使全局/看板默认是 auto 也不自动批准
    expect(sDefault.target).toBe('chat');

    const nightSvc = new NightShiftService(store, {} as any, {} as any);
    const jDefault = nightSvc.createJob({ prompt: '夜间巡检仓库' });
    expect(jDefault.autoApprovePlan).toBe(false);
    const jExplicit = nightSvc.createJob({ prompt: '夜间巡检仓库', autoApprovePlan: true });
    expect(jExplicit.autoApprovePlan).toBe(true);
  });
});
