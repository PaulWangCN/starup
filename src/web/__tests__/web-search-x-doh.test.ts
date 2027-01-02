/**
 * X/Twitter 公开读取、代理 DoH 结果解析与反爬噪音过滤的离线回归测试。
 * 全部使用注入的 fake transport / resolver，不访问外网。
 */
import { WebTransport, WebTransportRequest, WebTransportResponse } from '../webSearch';
import {
  dedupeResults,
  fetchReadablePage,
  isXProfileUrl,
  isXStatusUrl,
  parseDohAddresses,
} from '../webSearch';

const PUBLIC_IP = '93.184.216.34';

function resolveAll(): (hostname: string) => Promise<Array<{ address: string; family: number }>> {
  return async () => [{ address: PUBLIC_IP, family: 4 }];
}

function response(status: number, body: string, contentType = 'application/json'): WebTransportResponse {
  const buf = Buffer.from(body, 'utf8');
  return { status, statusText: status === 200 ? 'OK' : 'Error', headers: { 'content-type': contentType }, body: buf, truncated: false, bytesRead: buf.length };
}

function makeTransport(handler: (req: WebTransportRequest) => WebTransportResponse) {
  const calls: WebTransportRequest[] = [];
  const transport: WebTransport = {
    request: jest.fn(async (req: WebTransportRequest) => {
      calls.push(req);
      return handler(req);
    }),
  };
  return { transport, calls };
}

describe('代理 DoH 结果解析', () => {
  test('A 记录按 IP 协议族 4 返回、AAAA 按 6 返回，忽略 CNAME 与不匹配类型', () => {
    const data = {
      Status: 0,
      Answer: [
        { name: 'publish.twitter.com', type: 1, data: '162.159.140.229' },
        { name: 'x.com', type: 5, data: 'wr.x.com.' },
        { name: 'publish.twitter.com', type: 1, data: '172.66.0.227' },
        { name: 'x.com', type: 28, data: '2a03:2880:f11c:8083:face:b00c:0:25de' },
        { name: 'x.com', type: 1, data: 'not-an-ip' },
      ],
    };
    expect(parseDohAddresses(data, 'A')).toEqual([
      { address: '162.159.140.229', family: 4 },
      { address: '172.66.0.227', family: 4 },
    ]);
    expect(parseDohAddresses(data, 'AAAA')).toEqual([{ address: '2a03:2880:f11c:8083:face:b00c:0:25de', family: 6 }]);
  });

  test('空响应与异常结构返回空数组', () => {
    expect(parseDohAddresses({}, 'A')).toEqual([]);
    expect(parseDohAddresses(null, 'AAAA')).toEqual([]);
  });
});

describe('X/Twitter 链接识别', () => {
  test('单帖与主页链接识别，保留路径/保留名不误判为主页', () => {
    expect(isXStatusUrl('https://x.com/jack/status/20')).toBe(true);
    expect(isXStatusUrl('https://twitter.com/OpenAI/status/2047376561205325845?s=20')).toBe(true);
    expect(isXStatusUrl('https://x.com/jack')).toBe(false);
    expect(isXProfileUrl('https://x.com/OpenAI')).toBe(true);
    expect(isXProfileUrl('https://www.twitter.com/openai/')).toBe(true);
    expect(isXProfileUrl('https://x.com/jack/status/20')).toBe(false);
    expect(isXProfileUrl('https://x.com/home')).toBe(false);
    expect(isXProfileUrl('https://x.com/i/flow/login')).toBe(false);
    expect(isXProfileUrl('https://example.com/OpenAI')).toBe(false);
  });
});

describe('fetchReadablePage 读取 X/Twitter 公开内容', () => {
  test('单帖：官方 oEmbed 失败时回退 FxTwitter 公开 JSON 并标注恢复方式', async () => {
    const { transport, calls } = makeTransport((req) => {
      const host = req.url.hostname;
      if (host === 'publish.twitter.com') return response(503, 'unavailable', 'text/plain');
      if (host === 'api.fxtwitter.com') {
        return response(
          200,
          JSON.stringify({
            code: 200,
            message: 'OK',
            tweet: {
              id: '2047376561205325845',
              text: 'Introducing GPT-5.5\n\nA new class of intelligence.',
              created_at: 'Thu Oct 30 18:00:00 +0000 2025',
              likes: 12345,
              reposts: 678,
              replies: 90,
              views: 100000,
              author: { name: 'OpenAI', screen_name: 'OpenAI' },
              quote: { text: 'quoted text', author: { screen_name: 'someone' } },
            },
          })
        );
      }
      return response(404, 'not found', 'text/plain');
    });
    const page = await fetchReadablePage('https://x.com/OpenAI/status/2047376561205325845', {
      resolver: resolveAll(),
      transport,
      maxChars: 2000,
    });
    expect(page.status).toBe(200);
    expect(page.recoveredBy).toBe('x-fx');
    expect(page.title).toContain('OpenAI (@OpenAI)');
    expect(page.text).toContain('Introducing GPT-5.5');
    expect(page.text).toContain('https://x.com/OpenAI/status/2047376561205325845');
    expect(page.text).toContain('喜欢 12,345');
    expect(page.text).toContain('引用 @someone：quoted text');
    expect(calls[0].url.hostname).toBe('publish.twitter.com');
    expect(calls.some((c) => c.url.hostname === 'api.fxtwitter.com' && c.url.pathname === '/OpenAI/status/2047376561205325845')).toBe(true);
  });

  test('单帖：官方 oEmbed 成功时直接返回正文并标注 x-oembed', async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.hostname === 'publish.twitter.com') {
        return response(
          200,
          JSON.stringify({
            author_name: 'jack',
            author_url: 'https://x.com/jack',
            html: '<blockquote class="twitter-tweet"><p lang="en">just setting up my twttr</p>&mdash; jack (@jack) <a href="https://x.com/jack/status/20">March 21, 2006</a></blockquote>',
          })
        );
      }
      return response(500, 'unexpected', 'text/plain');
    });
    const page = await fetchReadablePage('https://x.com/jack/status/20', { resolver: resolveAll(), transport });
    expect(page.recoveredBy).toBe('x-oembed');
    expect(page.title).toBe('jack（X）');
    expect(page.text).toContain('just setting up my twttr');
    expect(calls.every((c) => c.url.hostname === 'publish.twitter.com')).toBe(true);
  });

  test('主页：读取 FxTwitter 公开资料（无需登录），注明不含时间线', async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.hostname === 'api.fxtwitter.com' && req.url.pathname === '/OpenAI') {
        return response(
          200,
          JSON.stringify({
            code: 200,
            user: {
              screen_name: 'OpenAI',
              name: 'OpenAI',
              description: 'OpenAI’s mission is to ensure that artificial general intelligence benefits all of humanity.',
              followers: 5809669,
              following: 4,
              tweets: 2363,
              joined: 'Sun Dec 06 22:51:08 +0000 2015',
              website: { url: 'https://openai.com' },
            },
          })
        );
      }
      return response(404, 'not found', 'text/plain');
    });
    const page = await fetchReadablePage('https://x.com/OpenAI', { resolver: resolveAll(), transport });
    expect(page.status).toBe(200);
    expect(page.recoveredBy).toBe('x-fx');
    expect(page.title).toBe('OpenAI (@OpenAI) / X');
    expect(page.text).toContain('artificial general intelligence');
    expect(page.text).toContain('关注者：5,809,669');
    expect(page.text).toContain('不含登录后的时间线');
    expect(calls).toHaveLength(1);
    expect(calls[0].url.hostname).toBe('api.fxtwitter.com');
  });
});

describe('dedupeResults 过滤反爬挑战页噪音', () => {
  test('挑战页链接与提示文本被丢弃，正常结果保留', () => {
    const out = dedupeResults([
      { title: 'Newsletter', url: 'https://buttondown.email/Mojeek', snippet: 'JavaScript is required to complete this challenge. Please enable it and reload the page.' },
      { title: 'Real result', url: 'https://example.com/a', snippet: 'Useful content' },
      { title: 'Verify', url: 'https://example.com/b', snippet: 'Verify you are human to continue' },
    ]);
    expect(out.map((r) => r.url)).toEqual(['https://example.com/a']);
  });
});
