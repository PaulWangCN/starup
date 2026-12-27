/**
 * web_search / web_fetch 核心离线测试。
 * 不访问外网：引擎与页面均由注入的 fake transport 模拟；传输层用本机 127.0.0.1 HTTP 服务验证。
 * 不读写真实数据目录：设置存储为内存 Map，加密使用测试内 SecretBox。
 */
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import * as zlib from 'node:zlib';
import { SecretBox } from '../secrets';
import { BadRequestError } from '../types';
import {
  EXTERNAL_CONTENT_NOTICE,
  ProviderCircuitBreaker,
  WebSearchError,
  WebSearchSecretCipher,
  WebSearchService,
  WebTransport,
  WebTransportRequest,
  WebTransportResponse,
  classifyIp,
  createDefaultWebSearchRuntimeConfig,
  createNodeTransport,
  decodeHtmlEntities,
  decodeResponseText,
  dedupeResults,
  extractApiErrorDetail,
  fetchReadablePage,
  formatFetchedPage,
  htmlToPlainText,
  htmlToReadable,
  isAllowedHostname,
  normalizeProxyUrl,
  normalizeSearxngUrl,
  normalizeUrlForDedupe,
  parseBingRss,
  parseBraveResults,
  parseDuckDuckGoHtml,
  parseExaResults,
  parseSearxngResults,
  parseStoredWebSearchConfig,
  parseTavilyResults,
  parseWikipediaSearch,
  resolveProviderChain,
  safeFetch,
  sanitizeErrorMessage,
  toWebSearchConfigView,
  truncateText,
  unwrapResultUrl,
  validateUrlSyntax,
} from '../webSearch';

const PUBLIC_IP = '93.184.216.34';

type TransportHandler = (req: WebTransportRequest) => WebTransportResponse | Promise<WebTransportResponse>;

function resolveAll(map: Record<string, string | string[]> = {}): (hostname: string) => Promise<Array<{ address: string; family: number }>> {
  return async (hostname: string) => {
    const key = hostname.toLowerCase();
    const entry = key in map ? map[key] : PUBLIC_IP;
    const list = Array.isArray(entry) ? entry : [entry];
    if (!list.length) {
      const err: any = new Error(`ENOTFOUND ${hostname}`);
      err.code = 'ENOTFOUND';
      throw err;
    }
    return list.map((address) => ({ address, family: net.isIP(address) }));
  };
}

function makeTransport(handler: TransportHandler) {
  const calls: WebTransportRequest[] = [];
  const transport: WebTransport = {
    request: jest.fn(async (req: WebTransportRequest) => {
      calls.push(req);
      return handler(req);
    }),
  };
  return { transport, calls };
}

function response(status: number, body: string | Buffer, headers: Record<string, string> = {}): WebTransportResponse {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return {
    status,
    statusText: status === 200 ? 'OK' : status === 404 ? 'Not Found' : '',
    headers: { 'content-type': 'text/plain', ...headers },
    body: buf,
    truncated: false,
    bytesRead: buf.length,
  };
}

function jsonResponse(obj: unknown, status = 200): WebTransportResponse {
  return response(status, JSON.stringify(obj), { 'content-type': 'application/json' });
}

function xmlResponse(xml: string, status = 200): WebTransportResponse {
  return response(status, xml, { 'content-type': 'application/rss+xml' });
}

function makeService(handler: TransportHandler, opts: { resolver?: any; now?: () => number; breaker?: ProviderCircuitBreaker } = {}) {
  const settings = new Map<string, string>();
  const store = {
    getSetting: (key: string): string | null => settings.get(key) ?? null,
    setSetting: (key: string, value: string | null): void => {
      if (value === null) settings.delete(key);
      else settings.set(key, value);
    },
  };
  const box = new SecretBox(crypto.randomBytes(32), 'keyfile');
  const cipher: WebSearchSecretCipher = {
    encrypt: (plain: string) => box.encrypt(plain),
    decrypt: (stored: string, context?: string) => box.decrypt(stored, context),
  };
  const { transport, calls } = makeTransport(handler);
  const service = new WebSearchService({
    store,
    cipher,
    transport,
    resolver: opts.resolver ?? resolveAll(),
    now: opts.now,
    breaker: opts.breaker,
  });
  return { service, store, settings, box, cipher, calls, transport };
}

// ------------------------------------------------------------------ 夹具数据

const BING_XML = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Bing</title>
<item><title>Example &amp; Title</title><link>https://www.example.com/page?utm_source=bing&amp;x=1</link><description><![CDATA[<p>Hello <b>world</b> snippet</p>]]></description><pubDate>Tue, 01 Dec 2026 00:00:00 GMT</pubDate></item>
<item><title>Second</title><link>https://other.org/b</link><description>Desc &lt;em&gt;two&lt;/em&gt;</description></item>
</channel></rss>`;

const BING_OTHER_ONLY = `<rss><channel><item><title>Other</title><link>https://other.org/b</link><description>other</description></item></channel></rss>`;

const DDG_HTML = `<html><body>
<div class="result results_links result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example&amp;u=xyz">Sponsored ad</a></div>
<div class="result results_links"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc%3Fa%3D1%26utm_source%3Dddg&amp;rut=abc">Example <b>Doc</b></a>
<a class="result__snippet" href="https://duckduckgo.com/l/?uddg=x">An <b>example</b> snippet &amp; more</a></div>
<div class="result results_links"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsecond.test%2F">Second Result</a></h2>
<a class="result__snippet">Second snippet</a></div>
</body></html>`;

const DDG_LITE = `<table><tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example%2Fp" class='result-link'>Lite <b>One</b></a></td></tr>
<tr><td class='result-snippet'>Lite <b>snippet</b> here</td></tr>
<tr><td><a rel="nofollow" href="https://direct.example/path" class='result-link'>Direct Two</a></td></tr>
<tr><td class='result-snippet'>Other snippet</td></tr></table>`;

const WIKI_DATA = {
  query: {
    search: [
      { title: 'Rust (programming language)', snippet: 'Rust is a <span class="searchmatch">systems</span> language', timestamp: '2026-12-01T00:00:00Z' },
      { title: '中文 条目', snippet: '中文摘要' },
    ],
  },
};
const WIKI_JSON = JSON.stringify(WIKI_DATA);

const SEARX_DATA = {
  results: [
    { title: 'SX <b>1</b>', url: 'https://sx.example/a', content: 'SX <b>snippet</b> text', engine: 'google', publishedDate: '2026-11-01T00:00:00Z' },
    { title: 'Bad URL', url: 'ftp://sx.example/b', content: 'drop me' },
  ],
};

const TAVILY_DATA = {
  results: [
    { title: 'Tavily Result', url: 'https://tav.example/1', content: 'Tavily content', score: 0.9, published_date: '2026-12-20' },
  ],
};

const BRAVE_DATA = {
  web: {
    results: [{ title: 'Brave Result', url: 'https://brave.example/1', description: 'Brave description', page_age: '1 day ago' }],
  },
};

const EXA_DATA = {
  results: [
    { title: 'Exa Result', url: 'https://exa.example/1', text: 'Exa body text', highlights: ['h1'], publishedDate: '2026-12-20T00:00:00.000Z' },
    { url: 'https://notitle.example/x', summary: 'Summary only' },
  ],
};

const PAGE_HTML = `<!doctype html><html><head><title>Page One</title><meta name="description" content="desc one"></head>
<body><nav>NAV NOISE</nav><main><h1>Heading</h1><p>Para graph with <b>bold</b> &amp; entities.</p>
<script>alert('xss')</script><ul><li>first item</li><li>second item</li></ul></main><footer>FOOTER NOISE</footer></body></html>`;

// ================================================================== 1. IP / URL / 主机策略

describe('IP 分类与 URL 安全策略', () => {
  test('classifyIp 覆盖公网、私网、回环、链路本地、元数据、保留、文档、组播与 IPv4 映射/内嵌', () => {
    const cases: Array<[string, string]> = [
      ['8.8.8.8', 'public'],
      ['1.1.1.1', 'public'],
      ['93.184.216.34', 'public'],
      ['2606:4700:4700::1111', 'public'],
      ['2001:4860:4860::8888', 'public'],
      ['127.0.0.1', 'loopback'],
      ['127.1.2.3', 'loopback'],
      ['::1', 'loopback'],
      ['::ffff:127.0.0.1', 'loopback'],
      ['10.0.0.1', 'private'],
      ['172.16.0.1', 'private'],
      ['172.31.255.255', 'private'],
      ['192.168.1.1', 'private'],
      ['fd00::1', 'private'],
      ['fc00::1', 'private'],
      ['fec0::1', 'private'],
      ['169.254.0.1', 'link-local'],
      ['fe80::1', 'link-local'],
      ['fe80::1%eth0', 'link-local'],
      ['169.254.169.254', 'metadata'],
      ['169.254.170.2', 'metadata'],
      ['100.100.100.200', 'metadata'],
      ['100.64.0.1', 'carrier-nat'],
      ['0.0.0.0', 'unspecified'],
      ['::', 'unspecified'],
      ['224.0.0.1', 'multicast'],
      ['ff02::1', 'multicast'],
      ['255.255.255.255', 'reserved'],
      ['198.18.0.1', 'reserved'],
      ['192.0.2.1', 'documentation'],
      ['198.51.100.1', 'documentation'],
      ['203.0.113.1', 'documentation'],
      ['2001:db8::1', 'documentation'],
      ['::ffff:10.0.0.1', 'private'],
      ['::ffff:8.8.8.8', 'public'],
      ['64:ff9b::7f00:1', 'loopback'],
      ['64:ff9b::808:808', 'public'],
      ['2002:7f00:1::1', 'loopback'],
      ['2002:0808:0808::1', 'reserved'],
      ['2001::1', 'reserved'],
      ['not-an-ip', 'invalid'],
      ['', 'invalid'],
      ['999.1.1.1', 'invalid'],
      ['010.0.0.1', 'invalid'],
    ];
    for (const [ip, expected] of cases) {
      expect([ip, classifyIp(ip)]).toEqual([ip, expected]);
    }
  });

  test('validateUrlSyntax 仅允许无 userinfo 的 http/https，去除 fragment 并拒绝空白/控制字符', () => {
    expect(validateUrlSyntax(' https://example.com/a?b=1#frag ').toString()).toBe('https://example.com/a?b=1');
    expect(validateUrlSyntax('http://example.com').toString()).toBe('http://example.com/');
    expect(() => validateUrlSyntax('file:///etc/passwd')).toThrow(/仅支持 http\/https/);
    expect(() => validateUrlSyntax('ftp://example.com/')).toThrow(/仅支持 http\/https/);
    expect(() => validateUrlSyntax('javascript:alert(1)')).toThrow(/仅支持 http\/https/);
    expect(() => validateUrlSyntax('https://user:pass@example.com/')).toThrow(/用户名或密码/);
    expect(() => validateUrlSyntax('https://example.com/a b')).toThrow(/空白或控制字符/);
    expect(() => validateUrlSyntax('https://example.com/\u0000')).toThrow(/空白或控制字符/);
    expect(() => validateUrlSyntax('')).toThrow(/不能为空/);
    expect(() => validateUrlSyntax(123 as any)).toThrow(/必须是字符串/);
    expect(() => validateUrlSyntax(`https://example.com/${'a'.repeat(5000)}`)).toThrow(/过长/);
    expect(new WebSearchError('x', 'y')).toBeInstanceOf(Error);
  });

  test('isAllowedHostname 拒绝单标签、localhost/.local/.internal 与畸形域名', () => {
    expect(isAllowedHostname('example.com')).toBe(true);
    expect(isAllowedHostname('www.example.co.uk')).toBe(true);
    expect(isAllowedHostname('a-b.example.com')).toBe(true);
    expect(isAllowedHostname('example.com.')).toBe(true);
    expect(isAllowedHostname('xn--fiqs8s.com')).toBe(true);
    for (const bad of ['localhost', 'LOCALHOST.', 'foo.local', 'svc.internal', 'metadata.google.internal', 'redis', 'a..b.com', 'bad host.com', '']) {
      expect([bad, isAllowedHostname(bad)]).toEqual([bad, false]);
    }
  });

  test('代理与 SearXNG 地址规范化及非法形式校验', () => {
    expect(normalizeProxyUrl('')).toBe('');
    expect(normalizeProxyUrl(' http://127.0.0.1:7897/ ')).toBe('http://127.0.0.1:7897');
    expect(normalizeProxyUrl('http://proxy.example:8080')).toBe('http://proxy.example:8080');
    expect(normalizeProxyUrl('http://[::1]:7897')).toBe('http://[::1]:7897');
    expect(() => normalizeProxyUrl('socks5://127.0.0.1:1080')).toThrow(BadRequestError);
    expect(() => normalizeProxyUrl('https://127.0.0.1:7897')).toThrow(BadRequestError);
    expect(() => normalizeProxyUrl('http://user:pass@127.0.0.1:7897')).toThrow(/用户名/);
    expect(() => normalizeProxyUrl('http://127.0.0.1:7897/path')).toThrow(/路径/);
    expect(() => normalizeProxyUrl('http://127.0.0.1:7897/?a=1')).toThrow(/路径|查询/);
    expect(() => normalizeProxyUrl('http://127.0.0.1:7897/#x')).toThrow(BadRequestError);
    expect(() => normalizeProxyUrl(42 as any)).toThrow(BadRequestError);

    expect(normalizeSearxngUrl('')).toBe('');
    expect(normalizeSearxngUrl(' http://127.0.0.1:8888/searx/ ')).toBe('http://127.0.0.1:8888/searx');
    expect(normalizeSearxngUrl('https://searx.example.com/')).toBe('https://searx.example.com');
    expect(() => normalizeSearxngUrl('ftp://searx.example.com')).toThrow(BadRequestError);
    expect(() => normalizeSearxngUrl('http://u:p@searx.example.com')).toThrow(/用户名/);
    expect(() => normalizeSearxngUrl('http://searx.example.com/?q=1')).toThrow(/查询参数/);
    expect(() => normalizeSearxngUrl('http://searx.example.com/#frag')).toThrow(BadRequestError);
  });
});

// ================================================================== 2. 实体 / 文本抽取 / 解码

describe('实体、HTML 可读化与文本截断', () => {
  test('decodeHtmlEntities 解码命名/十进制/十六进制实体，保留未知实体并丢弃非法码点', () => {
    expect(decodeHtmlEntities('A &amp; B &lt;tag&gt; &quot;q&quot; &#39;x&#39; &nbsp; &#20013;&#x6587; &copy; &hellip;')).toBe(
      "A & B <tag> \"q\" 'x' \u00a0 中文 © …"
    );
    expect(decodeHtmlEntities('&unknownentity; &amp;lt; &#0; &#xD800; &#1114112;')).toBe('&unknownentity; &lt;   ');
  });

  test('htmlToReadable 去除脚本/样式/导航噪声，保留标题、段落与列表结构', () => {
    const parsed = htmlToReadable(PAGE_HTML);
    expect(parsed.title).toBe('Page One');
    expect(parsed.description).toBe('desc one');
    expect(parsed.text).toContain('Heading');
    expect(parsed.text).toContain('Para graph with bold & entities.');
    expect(parsed.text).toContain('- first item');
    expect(parsed.text).toContain('- second item');
    for (const noise of ['NAV NOISE', 'FOOTER NOISE', 'alert', 'xss', '<', '>']) {
      expect(parsed.text).not.toContain(noise);
    }
    // 清空标签后只有 description 可回退
    expect(htmlToReadable('<html><head><meta name="description" content="only meta"></head><body></body></html>').text).toBe('only meta');
    expect(htmlToReadable('<title>Only Title</title>').title).toBe('Only Title');
    expect(htmlToPlainText('<b>a</b><i>b</i> &amp; c')).toBe('a b & c');
  });

  test('detectCharset / decodeResponseText 处理 GBK meta、Content-Type、XML 声明与未知字符集回退', () => {
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
    const metaHtml = Buffer.concat([Buffer.from('<meta charset="gbk"><p>'), gbkBytes, Buffer.from('</p>')]);
    const dec1 = decodeResponseText(metaHtml, 'text/html');
    expect(dec1).toMatchObject({ charset: 'gbk' });
    expect(dec1.text).toContain('中文');

    const fromHeader = decodeResponseText(metaHtml, 'text/html; charset="GB2312"');
    expect(fromHeader.charset).toBe('gbk');
    expect(fromHeader.text).toContain('中文');

    const xmlDecl = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="gbk"?><r>'), gbkBytes, Buffer.from('</r>')]);
    expect(decodeResponseText(xmlDecl, 'application/xml').text).toContain('中文');

    const httpEquiv = Buffer.concat([
      Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk"><p>'),
      gbkBytes,
      Buffer.from('</p>'),
    ]);
    expect(decodeResponseText(httpEquiv, '').text).toContain('中文');

    const utf8 = Buffer.from('中文 UTF-8', 'utf8');
    expect(decodeResponseText(utf8, 'text/plain')).toEqual({ text: '中文 UTF-8', charset: 'utf-8' });
    const unknown = decodeResponseText(utf8, 'text/plain; charset=x-no-such-charset');
    expect(unknown.charset).toBe('utf-8');
    expect(unknown.text).toBe('中文 UTF-8');
    expect(decodeResponseText(Buffer.alloc(0), 'text/html')).toEqual({ text: '', charset: 'utf-8' });
    expect(decodeResponseText(Buffer.from('plain &amp; raw'), 'text/plain').text).toBe('plain &amp; raw');
  });

  test('truncateText 按字符数截断且不切坏代理对', () => {
    expect(truncateText('hello', 10)).toEqual({ text: 'hello', truncated: false });
    expect(truncateText('hello', 3)).toEqual({ text: 'hel', truncated: true });
    // '😀' 由两个 UTF-16 单元组成；上限 3 恰好切在代理对中间，应回退到 2 个单元
    expect(truncateText('ab😀cd', 3)).toEqual({ text: 'ab', truncated: true });
    expect(truncateText('ab😀cd', 4)).toEqual({ text: 'ab😀', truncated: true });
    expect(truncateText('abc   ', 6)).toEqual({ text: 'abc   ', truncated: false });
    expect(truncateText('abcdef   ', 6)).toEqual({ text: 'abcdef', truncated: true });
  });

  test('sanitizeErrorMessage 与 extractApiErrorDetail 不泄露密钥并限制长度', () => {
    const secret = 'tvly-SECRETVALUE12345';
    const msg = sanitizeErrorMessage(
      `Auth failed: Authorization: Bearer abc123def456 with ${secret} url https://x.test/a?api_key=mysecretkey&b=1 ${'x'.repeat(400)}`,
      [secret, 'abc123def456']
    );
    expect(msg).not.toContain(secret);
    expect(msg).not.toContain('abc123def456');
    expect(msg).not.toContain('mysecretkey');
    expect(msg).toContain('Bearer ••••');
    expect(msg).toContain('api_key=••••');
    expect(msg.length).toBeLessThanOrEqual(301);

    expect(extractApiErrorDetail('{"error":{"message":"Invalid key"}}')).toBe('Invalid key');
    expect(extractApiErrorDetail('{"detail":{"error":"bad request"}}')).toBe('bad request');
    expect(extractApiErrorDetail('{"message":"rate limited"}')).toBe('rate limited');
    expect(extractApiErrorDetail('<html><body><h1>Bad Gateway</h1></body></html>')).toBe('Bad Gateway');
    expect(extractApiErrorDetail('')).toBe('');
  });
});

// ================================================================== 3. 结果链接解包 / 去重 / 解析器

describe('结果链接解包、去重与各来源解析器', () => {
  test('unwrapResultUrl 解包 DDG / Bing / Google 跳转链接并拒绝非 http 协议', () => {
    expect(
      unwrapResultUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2F%3Fa%3D1%26b%3D2&amp;rut=x')
    ).toBe('https://example.net/?a=1&b=2');
    expect(unwrapResultUrl('/l/?uddg=https%3A%2F%2Frel.example%2Fp')).toBe('https://rel.example/p');
    expect(unwrapResultUrl('https://www.bing.com/ck/a?!&&p=abc&u=a1aHR0cHM6Ly9iaW5nLXRhcmdldC5leGFtcGxlL3A')).toBe(
      'https://bing-target.example/p'
    );
    expect(unwrapResultUrl('https://www.google.com/url?q=https://google-target.example/a&sa=U')).toBe(
      'https://google-target.example/a'
    );
    expect(unwrapResultUrl('https://direct.example/x#frag')).toBe('https://direct.example/x');
    expect(unwrapResultUrl('https://duckduckgo.com/y.js?ad_domain=ads.example')).toBe('');
    expect(unwrapResultUrl('https://www.bing.com/ck/a?u=notencoded')).toBe('');
    expect(unwrapResultUrl('javascript:alert(1)')).toBe('');
    expect(unwrapResultUrl('https://user:pw@example.com/')).toBe('');
    expect(unwrapResultUrl('')).toBe('');
  });

  test('normalizeUrlForDedupe 与 dedupeResults 合并跟踪参数/末尾斜杠/www/参数顺序差异', () => {
    expect(normalizeUrlForDedupe('https://www.Example.com/path/?utm_source=x&b=2&a=1#frag')).toBe(
      'https://example.com/path?a=1&b=2'
    );
    expect(normalizeUrlForDedupe('http://example.com')).toBe('http://example.com/');
    expect(normalizeUrlForDedupe('ftp://example.com/x')).toBe('');
    expect(normalizeUrlForDedupe('not a url')).toBe('');

    const items = [
      { title: 'First', url: 'https://www.example.com/a/?utm_source=bing&b=2&a=1', snippet: ' x   y ' },
      { title: 'Dup tracking', url: 'https://example.com/a?a=1&b=2#frag', snippet: 'dup' },
      { title: 'Dup slash', url: 'https://example.com/a/?b=2&a=1', snippet: 'dup2' },
      { title: '', url: 'https://sub.example.org/', snippet: '' },
      { title: 'Bad', url: 'mailto:a@b.com', snippet: '' },
    ];
    const out = dedupeResults(items, 10);
    expect(out.map((i) => i.url)).toEqual(['https://www.example.com/a/?utm_source=bing&b=2&a=1', 'https://sub.example.org/']);
    expect(out[0].title).toBe('First');
    expect(out[0].snippet).toBe('x y');
    expect(out[1].title).toBe('sub.example.org');
    expect(dedupeResults([...items, { title: 'More unique', url: 'https://more.example/', snippet: '' }], 2)).toHaveLength(2);
    expect(dedupeResults([{ title: 'bad', url: 'not-a-url', snippet: '' }], 5)).toEqual([]);
  });

  test('parseBingRss 解析条目、CDATA 描述与转义标题', () => {
    const items = parseBingRss(BING_XML);
    expect(items).toEqual([
      {
        title: 'Example & Title',
        url: 'https://www.example.com/page?utm_source=bing&x=1',
        snippet: 'Hello world snippet',
        publishedAt: 'Tue, 01 Dec 2026 00:00:00 GMT',
      },
      { title: 'Second', url: 'https://other.org/b', snippet: 'Desc two' },
    ]);
    expect(parseBingRss('<html><body>blocked</body></html>')).toEqual([]);
    expect(parseBingRss('<rss><channel><item><title></title><link>https://x.test/</link></item></channel></rss>')).toEqual([]);
  });

  test('parseDuckDuckGoHtml 同时支持 html 版式与 lite 版式并跳过广告', () => {
    const html = parseDuckDuckGoHtml(DDG_HTML);
    expect(html).toEqual([
      { title: 'Example Doc', url: 'https://example.org/doc?a=1&utm_source=ddg', snippet: 'An example snippet & more' },
      { title: 'Second Result', url: 'https://second.test/', snippet: 'Second snippet' },
    ]);
    const lite = parseDuckDuckGoHtml(DDG_LITE);
    expect(lite).toEqual([
      { title: 'Lite One', url: 'https://lite.example/p', snippet: 'Lite snippet here' },
      { title: 'Direct Two', url: 'https://direct.example/path', snippet: 'Other snippet' },
    ]);
    expect(parseDuckDuckGoHtml('<html><body>nothing</body></html>')).toEqual([]);
  });

  test('parseWikipediaSearch / parseSearxngResults / parseTavilyResults / parseBraveResults / parseExaResults', () => {
    expect(parseWikipediaSearch(WIKI_DATA, 'zh.wikipedia.org')).toEqual([
      {
        title: 'Rust (programming language)',
        url: 'https://zh.wikipedia.org/wiki/Rust_(programming_language)',
        snippet: 'Rust is a systems language',
        publishedAt: '2026-12-01T00:00:00Z',
      },
      {
        title: '中文 条目',
        url: 'https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87_%E6%9D%A1%E7%9B%AE',
        snippet: '中文摘要',
      },
    ]);
    expect(() => parseWikipediaSearch('not json', 'en.wikipedia.org')).toThrow(WebSearchError);
    expect(parseWikipediaSearch({ query: {} })).toEqual([]);

    expect(parseSearxngResults(JSON.stringify(SEARX_DATA))).toEqual([
      {
        title: 'SX 1',
        url: 'https://sx.example/a',
        snippet: 'SX snippet text',
        publishedAt: '2026-11-01T00:00:00Z',
      },
    ]);
    expect(parseSearxngResults({ results: 'nope' })).toEqual([]);

    expect(parseTavilyResults(JSON.stringify(TAVILY_DATA))).toEqual([
      { title: 'Tavily Result', url: 'https://tav.example/1', snippet: 'Tavily content', publishedAt: '2026-12-20' },
    ]);
    expect(parseBraveResults(BRAVE_DATA)).toHaveLength(1);
  });

  test('parseBraveResults 与 parseExaResults 的字段映射与标题回退', () => {
    expect(parseBraveResults(BRAVE_DATA)).toEqual([
      { title: 'Brave Result', url: 'https://brave.example/1', snippet: 'Brave description', publishedAt: '1 day ago' },
    ]);
    expect(parseExaResults(JSON.stringify(EXA_DATA))).toEqual([
      { title: 'Exa Result', url: 'https://exa.example/1', snippet: 'Exa body text', publishedAt: '2026-12-20T00:00:00.000Z' },
      { title: 'notitle.example', url: 'https://notitle.example/x', snippet: 'Summary only' },
    ]);
    expect(() => parseTavilyResults('oops')).toThrow(WebSearchError);
  });
});

// ================================================================== 4. safeFetch（fake transport）

describe('safeFetch：SSRF、重定向、代理与超时', () => {
  test('公网域名解析后固定地址交给传输层，并去掉 fragment', async () => {
    const { transport, calls } = makeTransport(() => response(200, 'ok'));
    const res = await safeFetch('https://example.com/path?q=1#frag', {
      transport,
      resolver: resolveAll({ 'example.com': PUBLIC_IP }),
    });
    expect(res).toMatchObject({ status: 200, finalUrl: 'https://example.com/path?q=1', redirects: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].addresses).toEqual([{ address: PUBLIC_IP, family: 4 }]);
    expect(calls[0].url.hostname).toBe('example.com');
  });

  test.each([
    ['10.0.0.5', 'private'],
    ['127.0.0.1', 'loopback'],
    ['169.254.169.254', 'metadata'],
    ['169.254.10.10', 'link-local'],
    ['100.64.0.9', 'carrier-nat'],
    ['192.168.1.20', 'private'],
    ['203.0.113.9', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['fc00::1', 'private'],
    ['::1', 'loopback'],
    ['fe80::1', 'link-local'],
    ['::ffff:127.0.0.1', 'loopback'],
  ])('拒绝解析到 %s（%s）的域名且不发起连接', async (ip) => {
    const { transport, calls } = makeTransport(() => response(200, 'should not happen'));
    await expect(
      safeFetch('https://evil.test/', { transport, resolver: resolveAll({ 'evil.test': ip }) })
    ).rejects.toMatchObject({ code: 'blocked_address' });
    expect(calls).toHaveLength(0);
  });

  test('多地址中混入私网任一地址即整体拒绝', async () => {
    const { transport, calls } = makeTransport(() => response(200, 'no'));
    await expect(
      safeFetch('https://dual.test/', {
        transport,
        resolver: resolveAll({ 'dual.test': [PUBLIC_IP, '10.0.0.1'] }),
      })
    ).rejects.toMatchObject({ code: 'blocked_address' });
    expect(calls).toHaveLength(0);
  });

  test('DNS 解析失败或返回无地址时报 dns_failed', async () => {
    const { transport } = makeTransport(() => response(200, 'no'));
    await expect(
      safeFetch('https://ghost.test/', { transport, resolver: resolveAll({ 'ghost.test': [] }) })
    ).rejects.toMatchObject({ code: 'dns_failed' });
    await expect(
      safeFetch('https://ghost.test/', {
        transport,
        resolver: async () => {
          throw new Error('boom');
        },
      })
    ).rejects.toMatchObject({ code: 'dns_failed' });
  });

  test.each([
    ['http://127.0.0.1:3200/api/health', 'blocked_address'],
    ['http://[::1]:3200/', 'blocked_address'],
    ['http://169.254.169.254/latest/meta-data/', 'blocked_address'],
    ['http://[::ffff:127.0.0.1]/', 'blocked_address'],
    ['http://2130706433/', 'blocked_address'],
    ['http://localhost:3200/', 'blocked_host'],
    ['http://localhost./', 'blocked_host'],
    ['http://service.local/', 'blocked_host'],
    ['http://metadata.google.internal/computeMetadata/v1/', 'blocked_host'],
    ['http://redis/', 'blocked_host'],
    ['http://user:pass@example.com/', 'userinfo_not_allowed'],
    ['file:///etc/passwd', 'unsupported_protocol'],
    ['gopher://example.com/', 'unsupported_protocol'],
  ])('URL %s → 拒绝（%s），不解析也不连接', async (url, code) => {
    let resolverCalls = 0;
    const { transport, calls } = makeTransport(() => response(200, 'no'));
    await expect(
      safeFetch(url, {
        transport,
        resolver: async (hostname) => {
          resolverCalls += 1;
          return resolveAll()(hostname);
        },
      })
    ).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(0);
    if (code === 'blocked_host') expect(resolverCalls).toBe(0);
  });

  test('trustedOrigin 仅对完全相同 origin 允许私网，其它私网目标仍拒绝', async () => {
    const { transport, calls } = makeTransport(() => response(200, '{}'));
    const resolver = resolveAll({});
    await safeFetch('http://127.0.0.1:8888/searx/search?q=x', {
      transport,
      resolver,
      trustedOrigin: 'http://127.0.0.1:8888',
    });
    expect(calls[0].addresses[0].address).toBe('127.0.0.1');

    await expect(
      safeFetch('http://127.0.0.1:9999/other', { transport, resolver, trustedOrigin: 'http://127.0.0.1:8888' })
    ).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(
      safeFetch('https://example.com/', {
        transport,
        resolver: resolveAll({ 'example.com': '10.1.2.3' }),
        trustedOrigin: 'http://127.0.0.1:8888',
      })
    ).rejects.toMatchObject({ code: 'blocked_address' });
    expect(calls).toHaveLength(1);
  });

  test('跟随 301/302 重定向，每跳重新解析校验并返回最终 URL', async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.hostname === 'first.test') return response(302, '', { location: 'https://second.test/final' });
      return response(200, 'done');
    });
    const res = await safeFetch('https://first.test/start', {
      transport,
      resolver: resolveAll({ 'first.test': '93.184.216.1', 'second.test': '93.184.216.2' }),
    });
    expect(res).toMatchObject({ status: 200, finalUrl: 'https://second.test/final', redirects: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[0].addresses[0].address).toBe('93.184.216.1');
    expect(calls[1].addresses[0].address).toBe('93.184.216.2');
  });

  test('重定向到私网 IP / 解析为私网的域名 / 非 http 协议 / 带 userinfo 均被拒绝', async () => {
    const cases: Array<[string, string, Record<string, string>]> = [
      ['http://127.0.0.1/admin', 'blocked_address', {}],
      ['https://internal.test/secret', 'blocked_address', { 'internal.test': '10.0.0.8' }],
      ['file:///etc/passwd', 'blocked_redirect', {}],
      ['https://user:pass@example.com/', 'blocked_redirect', {}],
    ];
    for (const [location, code, map] of cases) {
      const { transport, calls } = makeTransport((req) => {
        if (req.url.hostname === 'start.test') return response(301, '', { location });
        return response(200, 'must not reach');
      });
      await expect(
        safeFetch('https://start.test/', {
          transport,
          resolver: resolveAll({ 'start.test': PUBLIC_IP, ...map }),
        })
      ).rejects.toMatchObject({ code });
      expect(calls).toHaveLength(1);
    }
  });

  test('重定向缺少 Location 时原样返回 3xx；重定向次数超上限报错', async () => {
    const noLocation = makeTransport(() => response(302, ''));
    const res = await safeFetch('https://example.com/', { transport: noLocation.transport, resolver: resolveAll() });
    expect(res.status).toBe(302);
    expect(res.redirects).toBe(0);

    const loop = makeTransport((req) => response(302, '', { location: `${req.url.pathname}?again` }));
    await expect(
      safeFetch('https://example.com/loop', { transport: loop.transport, resolver: resolveAll(), maxRedirects: 2 })
    ).rejects.toMatchObject({ code: 'too_many_redirects' });
    expect(loop.calls).toHaveLength(3);
  });

  test('303 与 301/302 POST 改为 GET 并丢弃 body；307 保留方法与 body', async () => {
    const seeRequests: WebTransportRequest[] = [];
    const handler: TransportHandler = (req) => {
      seeRequests.push(req);
      if (req.url.pathname === '/start303') return response(303, '', { location: '/next1' });
      if (req.url.pathname === '/start302') return response(302, '', { location: '/next2' });
      if (req.url.pathname === '/start307') return response(307, '', { location: '/next3' });
      return response(200, 'ok');
    };
    const { transport } = makeTransport(handler);
    await safeFetch('https://example.com/start303', {
      transport,
      resolver: resolveAll(),
      method: 'POST',
      body: 'a=1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(seeRequests[1].method).toBe('GET');
    expect(seeRequests[1].body).toBeUndefined();
    expect(seeRequests[1].headers['content-type']).toBeUndefined();
    expect(seeRequests[1].headers['content-length']).toBeUndefined();

    await safeFetch('https://example.com/start302', { transport, resolver: resolveAll(), method: 'POST', body: 'b=2' });
    expect(seeRequests[3].method).toBe('GET');
    expect(seeRequests[3].body).toBeUndefined();

    await safeFetch('https://example.com/start307', { transport, resolver: resolveAll(), method: 'POST', body: 'c=3' });
    expect(seeRequests[5].method).toBe('POST');
    expect(seeRequests[5].body).toBe('c=3');
  });

  test('跨 origin 重定向剥离凭据头，同 origin 重定向保留', async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.pathname === '/cross') return response(302, '', { location: 'https://other.test/landing' });
      if (req.url.pathname === '/same') return response(302, '', { location: '/landing' });
      return response(200, 'ok');
    });
    const headers = {
      Authorization: 'Bearer secret-token',
      'X-API-Key': 'secret-key',
      Cookie: 'sid=1',
      Accept: 'application/json',
    };
    await safeFetch('https://example.com/cross', { transport, resolver: resolveAll(), headers });
    expect(calls[1].url.hostname).toBe('other.test');
    expect(calls[1].headers.authorization).toBeUndefined();
    expect(calls[1].headers['x-api-key']).toBeUndefined();
    expect(calls[1].headers.cookie).toBeUndefined();
    expect(calls[1].headers.accept).toBe('application/json');

    await safeFetch('https://example.com/same', { transport, resolver: resolveAll(), headers });
    expect(calls[3].headers.authorization).toBe('Bearer secret-token');
    expect(calls[3].headers['x-api-key']).toBe('secret-key');
  });

  test('配置代理时公网目标经代理出站，目标地址仍严格校验；可信私网 SearXNG 不走代理', async () => {
    const { transport, calls } = makeTransport(() => response(200, 'ok'));
    await safeFetch('https://example.com/', {
      transport,
      resolver: resolveAll({ 'proxy.mycorp.example': '10.9.9.9' }),
      proxyUrl: 'http://proxy.mycorp.example:7897',
    });
    expect(calls[0].proxy).toEqual({
      host: 'proxy.mycorp.example',
      port: 7897,
      addresses: [{ address: '10.9.9.9', family: 4 }],
    });

    // 配了代理也不能访问私网目标
    await expect(
      safeFetch('https://internal.test/', {
        transport,
        resolver: resolveAll({ 'internal.test': '10.0.0.5' }),
        proxyUrl: 'http://127.0.0.1:7897',
      })
    ).rejects.toMatchObject({ code: 'blocked_address' });

    // 可信私网 SearXNG 直连（跳过代理）
    await safeFetch('http://searx.lan.example:8080/search', {
      transport,
      resolver: resolveAll({ 'searx.lan.example': '10.2.3.4' }),
      proxyUrl: 'http://127.0.0.1:7897',
      trustedOrigin: 'http://searx.lan.example:8080',
    });
    expect(calls[1].url.hostname).toBe('searx.lan.example');
    expect(calls[1].proxy).toBeUndefined();
    expect(calls[1].addresses).toEqual([{ address: '10.2.3.4', family: 4 }]);

    // 可信公网 SearXNG 仍走代理
    await safeFetch('https://searx.example.com/search', {
      transport,
      resolver: resolveAll(),
      proxyUrl: 'http://127.0.0.1:7897',
      trustedOrigin: 'https://searx.example.com',
    });
    expect(calls[2].proxy?.port).toBe(7897);
  });

  test('代理地址必须是合法的 http:// 无凭据地址；错误信息脱敏', async () => {
    const { transport } = makeTransport(() => response(200, 'ok'));
    await expect(safeFetch('https://example.com/', { transport, resolver: resolveAll(), proxyUrl: 'socks5://127.0.0.1:1080' })).rejects.toMatchObject({
      code: 'invalid_proxy',
    });
    await expect(
      safeFetch('https://example.com/', { transport, resolver: resolveAll(), proxyUrl: 'http://u:p@127.0.0.1:7890' })
    ).rejects.toMatchObject({ code: 'invalid_proxy' });

    const failing = makeTransport(() => {
      throw new Error('connect failed: Bearer topsecret999 and api_key=leak123 https://api.test/?token=abc');
    });
    await expect(
      safeFetch('https://example.com/', { transport: failing.transport, resolver: resolveAll(), secrets: ['topsecret999'] })
    ).rejects.toMatchObject({ code: 'network_error' });
    const err = (await safeFetch('https://example.com/', {
      transport: failing.transport,
      resolver: resolveAll(),
      secrets: ['topsecret999'],
    }).catch((e: unknown) => e)) as WebSearchError;
    expect(err.message).not.toContain('topsecret999');
    expect(err.message).not.toContain('leak123');
    expect(err.message).not.toContain('abc');
  });

  test('超过总超时报 timeout；调用方中止报 aborted（即使传输层不响应 signal）', async () => {
    const hanging: TransportHandler = () => new Promise<WebTransportResponse>(() => {});
    const { transport } = makeTransport(hanging);
    await expect(
      safeFetch('https://example.com/', { transport, resolver: resolveAll(), timeoutMs: 30 })
    ).rejects.toMatchObject({ code: 'timeout' });

    const caller = new AbortController();
    const started = Date.now();
    const pending = safeFetch('https://example.com/', { transport, resolver: resolveAll(), timeoutMs: 5000, signal: caller.signal });
    setTimeout(() => caller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    expect(Date.now() - started).toBeLessThan(1000);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      safeFetch('https://example.com/', { transport, resolver: resolveAll(), signal: preAborted.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
  });
});

// ================================================================== 5. Node 传输层（本机 HTTP 服务）

describe('createNodeTransport 本地服务验证（pinned lookup / 解压 / 截断 / 代理 / 中止）', () => {
  let server: http.Server;
  let port = 0;
  let proxyServer: http.Server;
  let proxyPort = 0;
  let lastProxyUrl = '';
  let lastProxyHost = '';
  let connectStatus = 200;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const u = req.url || '/';
      if (u === '/gz') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(zlib.gzipSync(JSON.stringify({ hello: 'world', pad: 'x'.repeat(300) })));
      } else if (u === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('a'.repeat(1000));
      } else if (u === '/slow') {
        setTimeout(() => {
          try {
            res.end('late');
          } catch {
            /* ignore */
          }
        }, 300);
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`ok host=${req.headers.host} method=${req.method} url=${u}`);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as net.AddressInfo).port;

    proxyServer = http.createServer((req, res) => {
      lastProxyUrl = req.url || '';
      lastProxyHost = String(req.headers.host || '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('via-proxy');
    });
    proxyServer.on('connect', (req: http.IncomingMessage, socket: net.Socket) => {
      if (connectStatus === 200) {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      } else {
        socket.write(`HTTP/1.1 ${connectStatus} Forbidden\r\nContent-Length: 0\r\n\r\n`);
        socket.end();
      }
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    proxyPort = (proxyServer.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  });

  test('pinned lookup 直接用已校验 IP 连接不可解析主机名，并补默认请求头', async () => {
    const transport = createNodeTransport();
    const ctrl = new AbortController();
    const res = await transport.request({
      url: new URL(`http://pinned.invalid:${port}/echo?x=1`),
      method: 'GET',
      headers: {},
      signal: ctrl.signal,
      addresses: [{ address: '127.0.0.1', family: 4 }],
    });
    expect(res.status).toBe(200);
    expect(res.body.toString('utf8')).toBe(`ok host=pinned.invalid:${port} method=GET url=/echo?x=1`);
    expect(res.headers['content-type']).toBe('text/plain');
  });

  test('gzip 响应自动解压，超过 maxBytes 截断并标记 truncated', async () => {
    const transport = createNodeTransport();
    const ctrl = new AbortController();
    const gz = await transport.request({
      url: new URL(`http://pinned.invalid:${port}/gz`),
      method: 'GET',
      headers: { 'accept-encoding': 'gzip' },
      signal: ctrl.signal,
      addresses: [{ address: '127.0.0.1', family: 4 }],
    });
    const parsed = JSON.parse(gz.body.toString('utf8'));
    expect(parsed.hello).toBe('world');
    expect(parsed.pad).toHaveLength(300);
    expect(gz.truncated).toBe(false);

    const big = await transport.request({
      url: new URL(`http://pinned.invalid:${port}/big`),
      method: 'GET',
      headers: {},
      signal: ctrl.signal,
      addresses: [{ address: '127.0.0.1', family: 4 }],
      maxBytes: 100,
    });
    expect(big.truncated).toBe(true);
    expect(big.body.length).toBe(100);
    expect(big.bytesRead).toBe(100);
  });

  test('中止信号中断进行中的请求', async () => {
    const transport = createNodeTransport();
    const ctrl = new AbortController();
    const pending = transport.request({
      url: new URL(`http://pinned.invalid:${port}/slow`),
      method: 'GET',
      headers: {},
      signal: ctrl.signal,
      addresses: [{ address: '127.0.0.1', family: 4 }],
    });
    setTimeout(() => ctrl.abort(), 30);
    await expect(pending).rejects.toBeTruthy();
  });

  test('明文 HTTP 目标经代理发送绝对 URI 形式请求', async () => {
    const transport = createNodeTransport();
    const ctrl = new AbortController();
    const res = await transport.request({
      url: new URL('http://target.invalid:8080/abs?z=1'),
      method: 'GET',
      headers: { accept: 'text/plain' },
      signal: ctrl.signal,
      addresses: [{ address: PUBLIC_IP, family: 4 }],
      proxy: { host: '127.0.0.1', port: proxyPort, addresses: [{ address: '127.0.0.1', family: 4 }] },
    });
    expect(res.body.toString('utf8')).toBe('via-proxy');
    expect(lastProxyUrl).toBe('http://target.invalid:8080/abs?z=1');
    expect(lastProxyHost).toBe('target.invalid:8080');
  });

  test('HTTPS 目标经代理 CONNECT 失败时抛出带状态码的错误', async () => {
    const transport = createNodeTransport();
    const ctrl = new AbortController();
    connectStatus = 403;
    await expect(
      transport.request({
        url: new URL('https://secure.invalid/secure'),
        method: 'GET',
        headers: {},
        signal: ctrl.signal,
        addresses: [{ address: PUBLIC_IP, family: 4 }],
        proxy: { host: '127.0.0.1', port: proxyPort, addresses: [{ address: '127.0.0.1', family: 4 }] },
      })
    ).rejects.toMatchObject({ code: 'PROXY_CONNECT_FAILED', statusCode: 403 });
    connectStatus = 200;
  });
});

// ================================================================== 6. 配置解析、加密与熔断器

describe('配置存储、校验、掩码、加密与熔断器', () => {
  test('默认配置视图与更新校验/截断', () => {
    const { service, calls } = makeService(() => {
      throw new Error('transport should not be called');
    });
    const initial = service.getConfig();
    expect(initial).toMatchObject({
      mode: 'auto',
      maxResults: 6,
      fetchPages: 1,
      timeoutMs: 10000,
      proxyUrl: '',
      searxngUrl: '',
      configError: null,
      activeChain: ['bing-rss', 'duckduckgo', 'wikipedia'],
    });
    expect(initial.keys).toEqual({
      tavily: { configured: false, masked: '' },
      brave: { configured: false, masked: '' },
      exa: { configured: false, masked: '' },
    });

    const updated = service.updateConfig({
      mode: 'keyless',
      maxResults: 99,
      fetchPages: -5,
      timeoutMs: 999999,
      proxyUrl: ' http://127.0.0.1:7897/ ',
      searxngUrl: 'http://127.0.0.1:8888/searx/',
    });
    expect(updated).toMatchObject({
      mode: 'keyless',
      maxResults: 10,
      fetchPages: 0,
      timeoutMs: 30000,
      proxyUrl: 'http://127.0.0.1:7897',
      searxngUrl: 'http://127.0.0.1:8888/searx',
      activeChain: ['bing-rss', 'duckduckgo', 'wikipedia'],
    });
    expect(service.updateConfig({ maxResults: 0, timeoutMs: 1, fetchPages: 9 })).toMatchObject({
      maxResults: 1,
      timeoutMs: 1000,
      fetchPages: 3,
    });

    const invalidPatches: unknown[] = [
      null,
      [],
      { mode: 'google' },
      { proxyUrl: 'socks5://127.0.0.1:1080' },
      { proxyUrl: 'http://user:pass@127.0.0.1:7897' },
      { searxngUrl: 'http://127.0.0.1:8888/?q=1' },
      { searxngUrl: 'gopher://x' },
      { apiKeys: { tavily: 123 } },
      { apiKeys: { google: 'x' } },
      { apiKeys: ['x'] },
      { apiKeys: 'x' },
      { clearApiKeys: ['nope'] as any },
      { maxResults: '7' },
      { timeoutMs: Number.NaN },
    ];
    const before = service.getConfig();
    for (const patch of invalidPatches) {
      expect(() => service.updateConfig(patch)).toThrow(BadRequestError);
    }
    expect(service.getConfig()).toEqual(before);
    expect(calls).toHaveLength(0);
  });

  test('parseStoredWebSearchConfig 对损坏/越界/非法值宽容回退，不抛错', () => {
    expect(parseStoredWebSearchConfig('not json')).toEqual({
      mode: 'auto',
      maxResults: 6,
      fetchPages: 1,
      timeoutMs: 10000,
      proxyUrl: '',
      searxngUrl: '',
      apiKeys: { tavily: '', brave: '', exa: '' },
    });
    expect(parseStoredWebSearchConfig(undefined)).toMatchObject({ mode: 'auto' });
    expect(
      parseStoredWebSearchConfig(
        JSON.stringify({
          mode: 'evil',
          maxResults: 99,
          fetchPages: -2,
          timeoutMs: 'abc',
          proxyUrl: 'ftp://proxy',
          searxngUrl: 'http://x/?q=1',
          apiKeys: { tavily: ' enc ', brave: 5, exa: 'x'.repeat(5000) },
        })
      )
    ).toEqual({
      mode: 'auto',
      maxResults: 10,
      fetchPages: 0,
      timeoutMs: 10000,
      proxyUrl: '',
      searxngUrl: '',
      apiKeys: { tavily: 'enc', brave: '', exa: '' },
    });
    expect(
      parseStoredWebSearchConfig({ mode: 'brave', maxResults: 3, fetchPages: 2, timeoutMs: 5000, proxyUrl: 'http://127.0.0.1:7897', searxngUrl: 'https://sx.example' })
    ).toMatchObject({ mode: 'brave', maxResults: 3, fetchPages: 2, timeoutMs: 5000, proxyUrl: 'http://127.0.0.1:7897', searxngUrl: 'https://sx.example' });
  });

  test('API Key 落盘加密（enc:v1:）且视图/序列化只出现掩码；空值保持、clearApiKeys 清除', () => {
    const { service, settings, cipher, box } = makeService(() => {
      throw new Error('transport should not be called');
    });
    const rawKey = 'tvly-TOPSECRET-KEY-9f3a';
    const exaKey = 'exa-KEY-7777';
    const v1 = service.updateConfig({ apiKeys: { tavily: rawKey, brave: '   ', exa: exaKey } });
    expect(v1.keys.tavily).toEqual({ configured: true, masked: '••••9f3a' });
    expect(v1.keys.exa).toEqual({ configured: true, masked: '••••7777' });
    expect(v1.keys.brave).toEqual({ configured: false, masked: '' });
    const viewJson = JSON.stringify(v1);
    expect(viewJson).not.toContain(rawKey);
    expect(viewJson).not.toContain(exaKey);
    expect(v1.activeChain).toEqual(['tavily', 'exa', 'bing-rss', 'duckduckgo', 'wikipedia']);

    const storedRaw = settings.get('web_search_config') || '';
    expect(storedRaw).not.toContain(rawKey);
    expect(storedRaw).not.toContain(exaKey);
    const stored = JSON.parse(storedRaw);
    expect(stored.apiKeys.tavily.startsWith('enc:v1:')).toBe(true);
    expect(stored.apiKeys.exa.startsWith('enc:v1:')).toBe(true);
    expect(stored.apiKeys.brave).toBe('');
    expect(cipher.decrypt(stored.apiKeys.tavily, 'web_search.tavily')).toBe(rawKey);
    expect(box.decrypt(stored.apiKeys.exa)).toBe(exaKey);

    // 空串表示保持原 Key；同时更新其它字段
    const v2 = service.updateConfig({ apiKeys: { tavily: '' }, maxResults: 3 });
    expect(v2.keys.tavily.configured).toBe(true);
    expect(v2.keys.tavily.masked).toBe('••••9f3a');
    expect(v2.maxResults).toBe(3);
    expect(cipher.decrypt(JSON.parse(settings.get('web_search_config') as string).apiKeys.tavily)).toBe(rawKey);

    // clearApiKeys 清除指定 Key，其它保持不变
    const v3 = service.updateConfig({ clearApiKeys: ['tavily'] });
    expect(v3.keys.tavily).toEqual({ configured: false, masked: '' });
    expect(v3.keys.exa.configured).toBe(true);
    expect(JSON.parse(settings.get('web_search_config') as string).apiKeys.tavily).toBe('');

    const v4 = service.updateConfig({ clearApiKeys: ['exa'], apiKeys: { brave: 'BSA-key-4321' } });
    expect(v4.keys).toEqual({
      tavily: { configured: false, masked: '' },
      brave: { configured: true, masked: '••••4321' },
      exa: { configured: false, masked: '' },
    });
  });

  test('密文损坏时读取视为未配置（不崩溃、不回退明文）', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { service, settings } = makeService(() => {
        throw new Error('no');
      });
      service.updateConfig({ mode: 'brave', apiKeys: { brave: 'BSA-valid-key-1111' } });
      const stored = JSON.parse(settings.get('web_search_config') as string);
      stored.apiKeys.brave = 'enc:v1:AAAA:BBBB:CCCC';
      settings.set('web_search_config', JSON.stringify(stored));
      const view = service.getConfig();
      expect(view.keys.brave).toEqual({ configured: false, masked: '' });
      expect(view.activeChain).toEqual([]);
      expect(view.configError).toContain('Brave Search');
    } finally {
      warn.mockRestore();
    }
  });

  test('resolveProviderChain 覆盖 auto/显式/缺少配置等模式', () => {
    const base = createDefaultWebSearchRuntimeConfig();
    expect(resolveProviderChain('auto', base)).toEqual({ engines: ['bing-rss', 'duckduckgo', 'wikipedia'] });
    const withKeyAndSearx = { ...base, apiKeys: { tavily: 't', brave: '', exa: '' }, searxngUrl: 'http://127.0.0.1:8888' };
    expect(resolveProviderChain('auto', withKeyAndSearx).engines).toEqual(['tavily', 'searxng', 'bing-rss', 'duckduckgo', 'wikipedia']);
    expect(resolveProviderChain('auto', { ...base, apiKeys: { tavily: '', brave: 'b', exa: 'e' } }).engines).toEqual([
      'brave',
      'exa',
      'bing-rss',
      'duckduckgo',
      'wikipedia',
    ]);
    expect(resolveProviderChain('keyless', withKeyAndSearx).engines).toEqual(['bing-rss', 'duckduckgo', 'wikipedia']);
    expect(resolveProviderChain('bing-rss', base).engines).toEqual(['bing-rss', 'duckduckgo', 'wikipedia']);
    expect(resolveProviderChain('duckduckgo', base).engines).toEqual(['duckduckgo', 'bing-rss', 'wikipedia']);
    expect(resolveProviderChain('wikipedia', base).engines).toEqual(['wikipedia', 'bing-rss', 'duckduckgo']);
    expect(resolveProviderChain('brave', base)).toEqual({ engines: [], error: '尚未配置 Brave Search API Key' });
    expect(resolveProviderChain('brave', { ...base, apiKeys: { tavily: '', brave: 'b', exa: '' } }).engines).toEqual([
      'brave',
      'bing-rss',
      'duckduckgo',
      'wikipedia',
    ]);
    expect(resolveProviderChain('searxng', base)).toEqual({ engines: [], error: '尚未配置 SearXNG 地址' });
    expect(resolveProviderChain('searxng', { ...base, searxngUrl: 'http://127.0.0.1:8888' }).engines).toEqual([
      'searxng',
      'bing-rss',
      'duckduckgo',
      'wikipedia',
    ]);
    expect(resolveProviderChain('nope' as any, base).error).toBe('未知的联网搜索模式');
  });

  test('ProviderCircuitBreaker：连续 3 次失败熔断、冷却后半开、成功后清零', () => {
    const breaker = new ProviderCircuitBreaker();
    let now = 1000;
    expect(breaker.isOpen('bing-rss', now)).toBe(false);
    breaker.recordFailure('bing-rss', 'other', now);
    breaker.recordFailure('bing-rss', 'other', now);
    expect(breaker.isOpen('bing-rss', now)).toBe(false);
    breaker.recordFailure('bing-rss', 'other', now);
    expect(breaker.isOpen('bing-rss', now)).toBe(true);
    expect(breaker.isOpen('bing-rss', now + 59_999)).toBe(true);
    expect(breaker.isOpen('bing-rss', now + 60_000)).toBe(false);
    // 半开后失败从 1 开始计数（再失败两次仍不熔断，第三次才重新熔断）
    const reopenedAt = now + 60_000;
    breaker.recordFailure('bing-rss', 'other', reopenedAt);
    breaker.recordFailure('bing-rss', 'other', reopenedAt);
    expect(breaker.isOpen('bing-rss', reopenedAt)).toBe(false);
    breaker.recordFailure('bing-rss', 'other', reopenedAt);
    expect(breaker.isOpen('bing-rss', reopenedAt)).toBe(true);

    // 成功清零
    breaker.recordFailure('brave', 'other', now);
    breaker.recordFailure('brave', 'other', now);
    breaker.recordSuccess('brave');
    breaker.recordFailure('brave', 'other', now);
    breaker.recordFailure('brave', 'other', now);
    expect(breaker.isOpen('brave', now)).toBe(false);
    breaker.recordFailure('brave', 'other', now);
    expect(breaker.isOpen('brave', now)).toBe(true);

    // 不同失败类型的冷却窗口：auth 120s、rate_limit 300s
    const b2 = new ProviderCircuitBreaker();
    for (let i = 0; i < 3; i += 1) b2.recordFailure('auth', 'auth', now);
    expect(b2.isOpen('auth', now + 119_999)).toBe(true);
    expect(b2.isOpen('auth', now + 120_000)).toBe(false);
    for (let i = 0; i < 3; i += 1) b2.recordFailure('rl', 'rate_limit', now);
    expect(b2.snapshot(now)['rl'].open).toBe(true);
    expect(b2.isOpen('rl', now + 299_999)).toBe(true);
    expect(b2.isOpen('rl', now + 300_000)).toBe(false);
    b2.reset('rl');
    expect(b2.isOpen('rl', now)).toBe(false);
    b2.reset();
    expect(b2.snapshot(now)).toEqual({});
  });

  test('设置页视图形状可直接序列化，activeChain/configError 随模式与 Key 更新', () => {
    const base = createDefaultWebSearchRuntimeConfig();
    expect(toWebSearchConfigView(base)).toMatchObject({ activeChain: ['bing-rss', 'duckduckgo', 'wikipedia'], configError: null });
    const missing = toWebSearchConfigView({ ...base, mode: 'tavily' });
    expect(missing.activeChain).toEqual([]);
    expect(missing.configError).toBe('尚未配置 Tavily API Key');
  });
});

// ================================================================== 7. 服务搜索链（fake transport）

describe('WebSearchService 搜索回退与引擎适配', () => {
  test('auto 无密钥：Bing RSS 成功，结果与工具输出带来源/链接/摘要与不可信声明', async () => {
    const { service, calls } = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
      throw new Error(`unexpected transport call: ${req.url.href}`);
    });
    const res = await service.search({ query: '  starup   search  ', fetchPages: 0 });
    expect(res.provider).toBe('bing-rss');
    expect(res.query).toBe('starup search');
    expect(res.fallback).toBe(false);
    expect(res.attempts.map((a) => [a.engine, a.ok])).toEqual([['bing-rss', true]]);
    expect(res.results).toEqual([
      {
        title: 'Example & Title',
        url: 'https://www.example.com/page?utm_source=bing&x=1',
        snippet: 'Hello world snippet',
        publishedAt: 'Tue, 01 Dec 2026 00:00:00 GMT',
        source: 'bing-rss',
      },
      { title: 'Second', url: 'https://other.org/b', snippet: 'Desc two', source: 'bing-rss' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.hostname).toBe('www.bing.com');
    expect(calls[0].url.searchParams.get('q')).toBe('starup search');
    expect(calls[0].url.searchParams.get('format')).toBe('rss');
    expect(calls[0].url.searchParams.get('count')).toBe('10');
    expect(calls[0].headers.accept).toContain('rss');

    const tool = await service.searchTool({ query: 'starup search', fetchPages: 0 });
    expect(tool.success).toBe(true);
    expect(tool.result).toContain(EXTERNAL_CONTENT_NOTICE);
    expect(tool.result).toContain('采用来源：Bing RSS');
    expect(tool.result).toContain('### [1] Example & Title');
    expect(tool.result).toContain('### [2] Second');
    expect(tool.result).toContain('链接：https://www.example.com/page?utm_source=bing&x=1');
    expect(tool.result).toContain('摘要：Hello world snippet');
    expect(tool.metadata).toMatchObject({
      provider: 'bing-rss',
      requestedMode: 'auto',
      resultCount: 2,
      fallback: false,
      fetchedPages: 0,
    });
    expect(service.getConfig().configError).toBeNull();
  });

  test('Bing 失败自动回退 DuckDuckGo（html 版式）并记录失败原因', async () => {
    const { service, calls } = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return response(503, 'Bing down');
      if (req.url.hostname === 'html.duckduckgo.com') return response(200, DDG_HTML, { 'content-type': 'text/html; charset=utf-8' });
      throw new Error(`unexpected transport call: ${req.url.href}`);
    });
    const res = await service.search({ query: 'example search', fetchPages: 0 });
    expect(res.provider).toBe('duckduckgo');
    expect(res.fallback).toBe(true);
    expect(res.attempts.map((a) => [a.engine, a.ok])).toEqual([
      ['bing-rss', false],
      ['duckduckgo', true],
    ]);
    expect(res.attempts[0].error).toContain('Bing RSS 返回 HTTP 503');
    expect(res.results.map((r) => r.url)).toEqual(['https://example.org/doc?a=1&utm_source=ddg', 'https://second.test/']);
    expect(res.results[0]).toMatchObject({ title: 'Example Doc', snippet: 'An example snippet & more', source: 'duckduckgo' });
    expect(calls.map((c) => c.url.hostname)).toEqual(['www.bing.com', 'html.duckduckgo.com']);
    expect(calls[1].method).toBe('POST');
    expect(calls[1].body).toBe('q=example%20search');
    expect(calls[1].headers['content-type']).toBe('application/x-www-form-urlencoded');

    const tool = await service.searchTool({ query: 'example search', fetchPages: 0 });
    expect(tool.result).toContain('自动回退');
    expect(tool.result).toContain('Bing RSS');
    expect(tool.result).toContain('采用来源：DuckDuckGo');
  });

  test('DuckDuckGo html 空结果 → lite 失败 → 回退 Wikipedia（中文查询走 zh 站点）', async () => {
    const { service, calls } = makeService((req) => {
      const host = req.url.hostname;
      if (host === 'www.bing.com') return xmlResponse('<rss><channel><title>Empty</title></channel></rss>');
      if (host === 'html.duckduckgo.com') return response(200, '<html><body>no results</body></html>', { 'content-type': 'text/html' });
      if (host === 'lite.duckduckgo.com') return response(503, 'lite down');
      if (host === 'zh.wikipedia.org') return jsonResponse(WIKI_DATA);
      throw new Error(`unexpected transport call: ${req.url.href}`);
    });
    const res = await service.search({ query: 'Rust 编程', fetchPages: 0 });
    expect(res.provider).toBe('wikipedia');
    expect(res.fallback).toBe(true);
    expect(res.attempts.map((a) => [a.engine, a.ok])).toEqual([
      ['bing-rss', false],
      ['duckduckgo', false],
      ['wikipedia', true],
    ]);
    expect(res.attempts[0].error).toContain('Bing RSS');
    expect(res.attempts[1].error).toContain('DuckDuckGo');
    expect(calls.map((c) => c.url.hostname)).toEqual([
      'www.bing.com',
      'html.duckduckgo.com',
      'lite.duckduckgo.com',
      'zh.wikipedia.org',
    ]);
    expect(calls[3].url.searchParams.get('srsearch')).toBe('Rust 编程');
    expect(calls[3].url.searchParams.get('srlimit')).toBe('10');
    expect(res.results).toEqual([
      {
        title: 'Rust (programming language)',
        url: 'https://zh.wikipedia.org/wiki/Rust_(programming_language)',
        snippet: 'Rust is a systems language',
        publishedAt: '2026-12-01T00:00:00Z',
        source: 'wikipedia',
      },
      {
        title: '中文 条目',
        url: 'https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87_%E6%9D%A1%E7%9B%AE',
        snippet: '中文摘要',
        source: 'wikipedia',
      },
    ]);
  });

  test('所有引擎失败返回 all_failed（逐引擎原因，工具 error 友好）', async () => {
    const { service, calls } = makeService(() => response(503, 'down'));
    await expect(service.search({ query: 'anything', fetchPages: 0 })).rejects.toMatchObject({ code: 'all_failed' });
    calls.length = 0;
    const err = (await service.search({ query: 'anything', fetchPages: 0 }).catch((e: unknown) => e)) as WebSearchError;
    expect(err.message).toContain('所有联网搜索来源均未成功');
    expect(err.message).toContain('Bing RSS');
    expect(err.message).toContain('DuckDuckGo');
    expect(err.message).toContain('Wikipedia');
    expect(calls.map((c) => c.url.hostname)).toEqual([
      'www.bing.com',
      'html.duckduckgo.com',
      'lite.duckduckgo.com',
      'en.wikipedia.org',
    ]);
    const tool = await service.searchTool({ query: 'anything', fetchPages: 0 });
    expect(tool.success).toBe(false);
    expect(tool.error).toContain('所有联网搜索来源均未成功');
    expect(tool.result).toBeUndefined();
  });

  test('auto 已配置 Tavily/Brave/Exa：优先 Tavily 并携带鉴权头；401 时回退 Brave 且错误脱敏', async () => {
    const tavilyKey = 'tvly-SECRET-ABC-1234';
    const braveKey = 'BSA-SECRET-BRAVE-9876';
    const exaKey = 'exa-SECRET-EXA-5555';
    let tavilyStatus = 200;
    const { service, calls } = makeService((req) => {
      if (req.url.hostname === 'api.tavily.com') {
        if (tavilyStatus === 200) return jsonResponse(TAVILY_DATA);
        return jsonResponse({ detail: { error: `Invalid API key ${tavilyKey}` } }, 401);
      }
      if (req.url.hostname === 'api.search.brave.com') return jsonResponse(BRAVE_DATA);
      throw new Error(`unexpected transport call: ${req.url.href}`);
    });
    const view = service.updateConfig({ apiKeys: { tavily: tavilyKey, brave: braveKey, exa: exaKey } });
    expect(view.activeChain).toEqual(['tavily', 'brave', 'exa', 'bing-rss', 'duckduckgo', 'wikipedia']);
    expect(view.keys.tavily).toEqual({ configured: true, masked: '••••1234' });
    expect(view.keys.brave).toEqual({ configured: true, masked: '••••9876' });
    expect(view.keys.exa).toEqual({ configured: true, masked: '••••5555' });
    expect(JSON.stringify(view)).not.toContain(tavilyKey);
    expect(JSON.stringify(view)).not.toContain(braveKey);

    const first = await service.search({ query: 'fresh query', maxResults: 5, freshness: 'month', fetchPages: 0 });
    expect(first.provider).toBe('tavily');
    expect(first.fallback).toBe(false);
    expect(first.results).toEqual([
      {
        title: 'Tavily Result',
        url: 'https://tav.example/1',
        snippet: 'Tavily content',
        publishedAt: '2026-12-20',
        source: 'tavily',
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.hostname).toBe('api.tavily.com');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers.authorization).toBe(`Bearer ${tavilyKey}`);
    const tavilyBody = JSON.parse(calls[0].body as string);
    expect(tavilyBody).toMatchObject({
      query: 'fresh query',
      max_results: 9,
      search_depth: 'basic',
      topic: 'general',
      include_answer: false,
      include_raw_content: false,
      time_range: 'month',
    });

    tavilyStatus = 401;
    const second = await service.search({ query: 'fresh query', fetchPages: 0 });
    expect(second.provider).toBe('brave');
    expect(second.fallback).toBe(true);
    expect(second.attempts.map((a) => [a.engine, a.ok])).toEqual([
      ['tavily', false],
      ['brave', true],
    ]);
    expect(second.attempts[0].error).toContain('鉴权失败');
    expect(second.attempts[0].error).not.toContain(tavilyKey);
    expect(second.results[0]).toMatchObject({ title: 'Brave Result', snippet: 'Brave description', source: 'brave' });
    const tool = await service.searchTool({ query: 'fresh query', fetchPages: 0 });
    expect(tool.success).toBe(true);
    expect(tool.result).not.toContain(tavilyKey);
    expect(tool.result).not.toContain(braveKey);
    expect(JSON.stringify(tool.metadata)).not.toContain(tavilyKey);
    // calls: [tavily(ok), tavily(401), brave(ok), tavily(401), brave(ok)]
    expect(calls.map((c) => c.url.hostname)).toEqual([
      'api.tavily.com',
      'api.tavily.com',
      'api.search.brave.com',
      'api.tavily.com',
      'api.search.brave.com',
    ]);
    expect(calls[2].headers['x-subscription-token']).toBe(braveKey);
    expect(calls[2].url.searchParams.get('q')).toBe('fresh query');
    expect(calls[2].url.searchParams.get('count')).toBe('10');

    // 显式选择未配置 Key 的 Brave：不发起请求，返回配置错误
    service.updateConfig({ mode: 'brave', clearApiKeys: ['brave'] });
    const before = calls.length;
    const blocked = await service.searchTool({ query: 'x' });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('Brave Search');
    expect(blocked.error).toContain('尚未配置');
    expect(calls.length).toBe(before);
  });

  test('各引擎的 freshness 映射：DDG df / Brave freshness / SearXNG time_range', async () => {
    // DDG：Bing 失败后 df=w
    const ddg = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return response(503, 'down');
      if (req.url.hostname === 'html.duckduckgo.com') return response(200, DDG_HTML, { 'content-type': 'text/html' });
      throw new Error(`unexpected ${req.url.href}`);
    });
    const r1 = await ddg.service.search({ query: 'fresh', freshness: 'week', fetchPages: 0 });
    expect(r1.provider).toBe('duckduckgo');
    expect(ddg.calls[0].url.searchParams.has('df')).toBe(false);
    expect(ddg.calls[1].body).toBe('q=fresh&df=w');

    // Brave：freshness=pd
    const brave = makeService((req) => {
      if (req.url.hostname === 'api.search.brave.com') return jsonResponse(BRAVE_DATA);
      throw new Error(`unexpected ${req.url.href}`);
    });
    brave.service.updateConfig({ mode: 'brave', apiKeys: { brave: 'brave-key-12345' } });
    const r2 = await brave.service.search({ query: 'fresh', freshness: 'day', fetchPages: 0 });
    expect(r2.provider).toBe('brave');
    expect(brave.calls[0].url.searchParams.get('freshness')).toBe('pd');

    // SearXNG：day→day；week→month（SearXNG 仅支持 day/month/year）
    const searx = makeService((req) => {
      if (req.url.hostname === '127.0.0.1' && req.url.pathname === '/searx/search') return jsonResponse(SEARX_DATA);
      throw new Error(`unexpected ${req.url.href}`);
    });
    searx.service.updateConfig({ mode: 'searxng', searxngUrl: 'http://127.0.0.1:8888/searx' });
    await searx.service.search({ query: 'fresh', freshness: 'day', fetchPages: 0 });
    await searx.service.search({ query: 'fresh', freshness: 'week', fetchPages: 0 });
    expect(searx.calls[0].url.searchParams.get('time_range')).toBe('day');
    expect(searx.calls[1].url.searchParams.get('time_range')).toBe('month');
  });

  test('Exa：使用注入时钟计算 startPublishedDate，x-api-key 头与结果字段', async () => {
    const now = Date.UTC(2026, 11, 27, 0, 0, 0);
    const { service, calls } = makeService(
      (req) => {
        if (req.url.hostname === 'api.exa.ai') return jsonResponse(EXA_DATA);
        throw new Error(`unexpected ${req.url.href}`);
      },
      { now: () => now }
    );
    service.updateConfig({ mode: 'exa', apiKeys: { exa: 'exa-key-abc' } });
    const res = await service.search({ query: 'fresh', freshness: 'week', maxResults: 4, fetchPages: 0 });
    expect(res.provider).toBe('exa');
    expect(calls).toHaveLength(1);
    expect(calls[0].url.hostname).toBe('api.exa.ai');
    expect(calls[0].headers['x-api-key']).toBe('exa-key-abc');
    const body = JSON.parse(calls[0].body as string);
    expect(body).toEqual({
      query: 'fresh',
      numResults: 8,
      type: 'auto',
      contents: { text: true },
      startPublishedDate: new Date(now - 7 * 86400000).toISOString(),
    });
    expect(res.results.map((r) => r.title)).toEqual(['Exa Result', 'notitle.example']);
    expect(res.results[1].snippet).toBe('Summary only');
  });

  test('SearXNG：可信私网实例直连不走代理，403 文案提示启用 json，重定向到其它私网 origin 被拒后回退', async () => {
    // (a) 私网域名实例 + 代理配置 → 跳过代理
    const a = makeService(
      (req) => {
        if (req.url.hostname === 'searx.lan.example' && req.url.pathname === '/searx/search') return jsonResponse(SEARX_DATA);
        throw new Error(`unexpected ${req.url.href}`);
      },
      { resolver: resolveAll({ 'searx.lan.example': '10.0.0.9' }) }
    );
    const view = a.service.updateConfig({
      mode: 'auto',
      searxngUrl: 'http://searx.lan.example:8080/searx/',
      proxyUrl: 'http://127.0.0.1:7897',
    });
    expect(view.activeChain).toEqual(['searxng', 'bing-rss', 'duckduckgo', 'wikipedia']);
    expect(view.searxngUrl).toBe('http://searx.lan.example:8080/searx');
    const r1 = await a.service.search({ query: 'local thing', fetchPages: 0 });
    expect(r1.provider).toBe('searxng');
    expect(r1.fallback).toBe(false);
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0].url.origin).toBe('http://searx.lan.example:8080');
    expect(a.calls[0].url.pathname).toBe('/searx/search');
    expect(a.calls[0].url.searchParams.get('q')).toBe('local thing');
    expect(a.calls[0].url.searchParams.get('format')).toBe('json');
    expect(a.calls[0].proxy).toBeUndefined();
    expect(a.calls[0].addresses).toEqual([{ address: '10.0.0.9', family: 4 }]);
    expect(r1.results).toEqual([
      { title: 'SX 1', url: 'https://sx.example/a', snippet: 'SX snippet text', publishedAt: '2026-11-01T00:00:00Z', source: 'searxng' },
    ]);

    // (b) 403 → 提示 search.formats；随后回退 Bing
    const b = makeService(
      (req) => {
        if (req.url.hostname === '127.0.0.1') return response(403, '<html>forbidden</html>', { 'content-type': 'text/html' });
        if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
        throw new Error(`unexpected ${req.url.href}`);
      },
      { resolver: resolveAll({ '127.0.0.1': '127.0.0.1' }) }
    );
    b.service.updateConfig({ searxngUrl: 'http://127.0.0.1:8888', proxyUrl: 'http://127.0.0.1:7897' });
    const r2 = await b.service.search({ query: 'local', fetchPages: 0 });
    expect(r2.provider).toBe('bing-rss');
    expect(r2.fallback).toBe(true);
    expect(r2.attempts[0].error).toContain('HTTP 403');
    expect(r2.attempts[0].error).toContain('search.formats');
    expect(b.calls[0].url.hostname).toBe('127.0.0.1');
    expect(b.calls[0].proxy).toBeUndefined();
    expect(b.calls[1].url.hostname).toBe('www.bing.com');
    expect(b.calls[1].proxy).toBeDefined();

    // (c) SearXNG 重定向到同主机不同端口（不同 origin）的私网地址 → 被拒（不会访问 9999），随后回退 Bing
    const c = makeService(
      (req) => {
        if (req.url.hostname === '127.0.0.1' && req.url.port === '8888') {
          return response(302, '', { location: 'http://127.0.0.1:9999/other' });
        }
        if (req.url.hostname === '127.0.0.1' && req.url.port === '9999') return response(200, 'must not reach');
        if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
        throw new Error(`unexpected ${req.url.href}`);
      },
      { resolver: resolveAll({ '127.0.0.1': '127.0.0.1' }) }
    );
    c.service.updateConfig({ searxngUrl: 'http://127.0.0.1:8888' });
    const r3 = await c.service.search({ query: 'local', fetchPages: 0 });
    expect(r3.provider).toBe('bing-rss');
    expect(r3.attempts[0].engine).toBe('searxng');
    expect(r3.attempts[0].error).toContain('已拒绝访问');
    expect(c.calls.some((call) => call.url.port === '9999')).toBe(false);
    expect(c.calls.map((call) => call.url.hostname)).toEqual(['127.0.0.1', 'www.bing.com']);
  });

  test('站点过滤：追加 site: 查询；过滤后为空视为该引擎失败并回退，保留子域名并排除后缀伪装', async () => {
    const { service, calls } = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_OTHER_ONLY);
      if (req.url.hostname === 'html.duckduckgo.com') {
        return response(
          200,
          `<html><body><a class="result__a" href="https://www.example.com/hit">Hit</a><a class="result__snippet">hit snippet</a>
          <a class="result__a" href="https://ample.com.evil/fake">Fake</a><a class="result__snippet">fake snippet</a>
          <a class="result__a" href="https://example.com.evil.test/nope">Fake2</a></body></html>`,
          { 'content-type': 'text/html' }
        );
      }
      throw new Error(`unexpected ${req.url.href}`);
    });
    const res = await service.search({ query: 'needle', site: '*.Example.COM', maxResults: 5, fetchPages: 0 });
    expect(res.provider).toBe('duckduckgo');
    expect(res.fallback).toBe(true);
    expect(calls[0].url.searchParams.get('q')).toBe('needle site:example.com');
    expect(calls[1].body).toBe('q=needle%20site%3Aexample.com');
    expect(res.results).toEqual([
      {
        title: 'Hit',
        url: 'https://www.example.com/hit',
        snippet: 'hit snippet',
        source: 'duckduckgo',
      },
    ]);
    expect(res.attempts[0].error).toContain('没有来自 example.com 的结果');

    // 已含 site: 的查询不重复追加
    const again = await service.search({ query: 'needle site:example.com', site: 'example.com', fetchPages: 0 });
    expect(again.query).toBe('needle site:example.com');
    expect(calls[2].url.searchParams.get('q')).toBe('needle site:example.com');

    for (const bad of ['https://example.com/path', 'example.com/path', 'exa mple.com', 'localhost']) {
      const tool = await service.searchTool({ query: 'x', site: bad });
      expect(tool.success).toBe(false);
      expect(tool.error).toContain('site 必须是合法域名');
    }
  });

  test('查询/参数校验：空 query、超长 query 截断、非法数字与 freshness', async () => {
    const { service, calls } = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
      throw new Error(`unexpected ${req.url.href}`);
    });
    for (const args of [{}, { query: '   ' }, { query: 123 }, { query: '\u0000\u0001' }]) {
      const tool = await service.searchTool(args as any);
      expect(tool.success).toBe(false);
      expect(tool.error).toContain('搜索关键词');
    }
    const longQ = 'a'.repeat(450);
    const ok = await service.searchTool({ query: longQ, fetchPages: 0 });
    expect(ok.success).toBe(true);
    expect(calls[0].url.searchParams.get('q')).toHaveLength(400);

    for (const [args, hint] of [
      [{ query: 'x', maxResults: 'many' }, 'maxResults 必须是 1-10 的数字'],
      [{ query: 'x', fetchPages: {} }, 'fetchPages 必须是 0-3 的数字'],
      [{ query: 'x', freshness: 'hour' }, 'freshness 只能是 day、week、month 或 year'],
    ] as Array<[Record<string, unknown>, string]>) {
      const tool = await service.searchTool(args as any);
      expect(tool.success).toBe(false);
      expect(tool.error).toContain(hint);
    }
    // 数字字符串可被接受并截断
    const clamped = await service.search({ query: 'x', maxResults: '99', fetchPages: '0' });
    expect(clamped.results.length).toBeLessThanOrEqual(10);
    await expect(service.searchTool({ query: 'x', maxResults: 0, fetchPages: 0 })).resolves.toMatchObject({ success: true });
  });

  test('自动正文抓取：fetchPages=1 仅抓首条，结果附摘录并标注不可信；抓取失败不拖垮搜索', async () => {
    const { service, calls } = makeService((req) => {
      const host = req.url.hostname;
      if (host === 'www.bing.com') return xmlResponse(BING_XML);
      if (host === 'www.example.com') return response(200, PAGE_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'other.org') return response(404, '<html>missing</html>', { 'content-type': 'text/html' });
      throw new Error(`unexpected ${req.url.href}`);
    });
    const one = await service.search({ query: 'example', fetchPages: 1 });
    expect(one.results[0].pageText).toContain('Heading');
    expect(one.results[0].pageText).toContain('Para graph with bold & entities.');
    expect(one.results[0].pageText).toContain('- first item');
    expect(one.results[0].pageTitle).toBe('Page One');
    expect(one.results[0].pageTruncated).toBe(false);
    expect(typeof one.results[0].pageTotalChars).toBe('number');
    expect(one.results[0].pageText).not.toContain('NAV NOISE');
    expect(one.results[0].pageText).not.toContain('FOOTER NOISE');
    expect(one.results[0].pageText).not.toContain('alert');
    expect(one.results[1].pageText).toBeUndefined();
    expect(one.results[1].pageError).toBeUndefined();
    // 仅抓首条：第 2 条 other.org 不应被抓取
    expect(calls.map((c) => c.url.hostname)).toEqual(['www.bing.com', 'www.example.com']);
    expect(calls[1].url.toString()).toBe('https://www.example.com/page?utm_source=bing&x=1');

    const tool = await service.searchTool({ query: 'example', fetchPages: 2 });
    expect(tool.success).toBe(true);
    expect(tool.result).toContain('自动抓取的正文摘录');
    expect(tool.result).toContain('> Heading');
    expect(tool.result).toContain(EXTERNAL_CONTENT_NOTICE);
    expect(tool.result).toContain('正文自动抓取失败：目标页面返回 HTTP 404');
    expect(tool.result).toContain('### [2] Second');
    expect(tool.result).not.toContain('NAV NOISE');
    expect(tool.result).not.toContain('FOOTER NOISE');
    expect(tool.metadata).toMatchObject({ fetchedPages: 1, resultCount: 2 });
  });

  test('单引擎超时后回退下一个引擎；全部超报 timeout/all_failed；外部中止及时返回 aborted', async () => {
    const timeoutService = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return new Promise<WebTransportResponse>(() => {});
      if (req.url.hostname === 'html.duckduckgo.com') return response(200, DDG_HTML, { 'content-type': 'text/html' });
      throw new Error(`unexpected ${req.url.href}`);
    });
    timeoutService.service.updateConfig({ timeoutMs: 1000 });
    const started = Date.now();
    const res = await timeoutService.service.search({ query: 'slow', fetchPages: 0 });
    expect(res.provider).toBe('duckduckgo');
    expect(res.fallback).toBe(true);
    expect(res.attempts[0].engine).toBe('bing-rss');
    expect(res.attempts[0].ok).toBe(false);
    expect(res.attempts[0].error).toContain('请求超时（1.0 秒）');
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(5000);

    // 外部中止：等待中的搜索迅速以 aborted 结束
    const hanging = makeService((req) => new Promise<WebTransportResponse>(() => {}));
    hanging.service.updateConfig({ timeoutMs: 30000 });
    const caller = new AbortController();
    const pending = hanging.service.search({ query: 'hang', fetchPages: 0, signal: caller.signal });
    setTimeout(() => caller.abort(), 40);
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    const preAborted = new AbortController();
    preAborted.abort();
    const tool = await hanging.service.searchTool({ query: 'hang' }, preAborted.signal);
    expect(tool.success).toBe(false);
    expect(tool.error).toContain('操作已取消');
  });

  test('熔断：连续失败达到阈值后跳过该引擎（不发请求），冷却后恢复；testConnection 绕过熔断', async () => {
    let now = 1_000_000;
    const breaker = new ProviderCircuitBreaker();
    let healthy = false;
    const { service, calls } = makeService(
      (req) => {
        if (!healthy) return response(503, 'down');
        if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
        return response(503, 'down');
      },
      { now: () => now, breaker }
    );
    for (let i = 0; i < 3; i += 1) {
      await expect(service.search({ query: 'q', fetchPages: 0 })).rejects.toMatchObject({ code: 'all_failed' });
    }
    // 3 轮 × 每轮 4 个请求（bing / ddg html / ddg lite / wiki）
    expect(calls.length).toBe(12);
    expect(breaker.isOpen('bing-rss', now)).toBe(true);
    expect(breaker.isOpen('duckduckgo', now)).toBe(true);
    expect(breaker.isOpen('wikipedia', now)).toBe(true);

    const skipped = (await service.search({ query: 'q', fetchPages: 0 }).catch((e: unknown) => e)) as WebSearchError;
    expect(skipped.code).toBe('all_failed');
    expect(skipped.message).toContain('熔断');
    expect(calls.length).toBe(12);
    const skippedTool = await service.searchTool({ query: 'q', fetchPages: 0 });
    expect(skippedTool.success).toBe(false);
    expect(skippedTool.error).toContain('熔断');
    expect(calls.length).toBe(12);

    // testConnection 绕过熔断仍会真实请求（这里全部 503 → ok:false，但调用数增加）
    const tcFail = await service.testConnection({ query: 'probe' });
    expect(tcFail.ok).toBe(false);
    expect(tcFail.error).toContain('所有联网搜索来源均未成功');
    expect(tcFail.provider).toBeNull();
    expect(calls.length).toBe(16);

    // 冷却 60 秒后恢复；Bing 健康 → 成功并清零
    now += 60_000;
    healthy = true;
    const callsBefore = calls.length;
    const res = await service.search({ query: 'q', fetchPages: 0 });
    expect(res.provider).toBe('bing-rss');
    expect(res.fallback).toBe(false);
    expect(res.attempts.map((a) => a.engine)).toEqual(['bing-rss']);
    expect(calls.length).toBe(callsBefore + 1);
    expect(breaker.isOpen('bing-rss', now)).toBe(false);
    // 单个引擎成功只清零自身，其他引擎仍处熔断
    expect(breaker.isOpen('duckduckgo', now - 1)).toBe(true);

    // testConnection 成功样例
    const tcOk = await service.testConnection();
    expect(tcOk).toMatchObject({
      ok: true,
      provider: 'bing-rss',
      requestedMode: 'auto',
      resultCount: 2,
      sample: [
        { title: 'Example & Title', url: 'https://www.example.com/page?utm_source=bing&x=1' },
        { title: 'Second', url: 'https://other.org/b' },
      ],
    });
  });
});

// ================================================================== 8. 页面抓取（web_fetch）

describe('fetchReadablePage / fetchTool 页面抓取与安全边界', () => {
  const GBK_BODY = Buffer.concat([
    Buffer.from('<html><head><title>', 'ascii'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]), // 中文标题
    Buffer.from('</title></head><body><p>', 'ascii'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xda, 0xc8, 0xdd]), // 中文内容
    Buffer.from('</p></body></html>', 'ascii'),
  ]);
  const LONG_HTML = `<html><head><title>Long Page</title></head><body><p>${'A'.repeat(800)}</p></body></html>`;

  function makePageService() {
    return makeService((req) => {
      const host = req.url.hostname;
      const path = req.url.pathname;
      if (path === '/article') return response(200, LONG_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (path === '/missing') return response(404, '<html>missing</html>', { 'content-type': 'text/html' });
      if (path === '/binary') return response(200, Buffer.from('%PDF-1.4 fake'), { 'content-type': 'application/pdf' });
      if (path === '/empty') return response(200, '<html><body><script>only()</script></body></html>', { 'content-type': 'text/html' });
      if (path === '/gbk') return response(200, GBK_BODY, { 'content-type': 'text/html; charset=gbk' });
      if (path === '/data.json') return response(200, '{"answer": 42}', { 'content-type': 'application/json' });
      if (path === '/start') return response(302, '', { location: 'https://final.example/landing' });
      if (host === 'final.example') {
        return response(200, '<html><head><title>Final</title></head><body><p>Landed content</p></body></html>', {
          'content-type': 'text/html',
        });
      }
      if (path === '/to-metadata') return response(302, '', { location: 'http://169.254.169.254/latest/meta-data/' });
      if (path === '/no-location') return response(302, '');
      if (path === '/to-file') return response(302, '', { location: 'file:///etc/passwd' });
      throw new Error(`unexpected page request: ${req.url.href}`);
    });
  }

  test('HTML 抓取：标题/正文抽取、maxChars 截断与提示、默认 8000 不截断', async () => {
    const { service, calls } = makePageService();
    const cut = await service.fetchTool({ url: 'https://example.com/article', maxChars: 10 });
    expect(cut.success).toBe(true);
    // maxChars 下限钳制到 500
    expect(cut.metadata).toMatchObject({
      url: 'https://example.com/article',
      status: 200,
      contentType: 'text/html; charset=utf-8',
      charset: 'utf-8',
      truncated: true,
      totalChars: 800,
      redirects: 0,
    });
    expect(cut.result).toContain('网页抓取结果（外部不可信内容）');
    expect(cut.result).toContain(EXTERNAL_CONTENT_NOTICE);
    expect(cut.result).toContain('标题：Long Page');
    expect(cut.result).toContain('已截断为 500 字符');
    expect(cut.result).toContain('[内容已截断：完整正文约 800 字符，可提高 maxChars（最多 20000）获取更多内容]');
    expect(cut.result).toContain('A');
    expect(cut.result).not.toContain('A'.repeat(501));

    const full = await service.fetchTool({ url: 'https://example.com/article' });
    expect(full.success).toBe(true);
    expect(full.metadata).toMatchObject({ truncated: false, totalChars: 800, status: 200 });
    expect(full.result).not.toContain('内容已截断');
    expect(calls).toHaveLength(2);
    expect(calls[0].headers.accept).toContain('text/html');
    expect(calls[0].headers['accept-language']).toContain('zh-CN');
  });

  test('JSON 页面按纯文本返回；错误状态、二进制、空 HTML 分别给出明确失败原因', async () => {
    const { service } = makePageService();
    const json = await service.fetchTool({ url: 'https://example.com/data.json' });
    expect(json.success).toBe(true);
    expect(json.metadata).toMatchObject({ contentType: 'application/json', charset: 'utf-8', truncated: false });
    expect(json.result).toContain('{"answer": 42}');

    const missing = await service.fetchTool({ url: 'https://example.com/missing' });
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('HTTP 404');
    expect(missing.error).toContain('无法读取内容');

    const binary = await service.fetchTool({ url: 'https://example.com/binary' });
    expect(binary.success).toBe(false);
    expect(binary.error).toContain('不支持的内容类型：application/pdf');

    const empty = await service.fetchTool({ url: 'https://example.com/empty' });
    expect(empty.success).toBe(false);
    expect(empty.error).toContain('页面没有可读的文本内容');

    const missingUrl = await service.fetchTool({});
    expect(missingUrl.success).toBe(false);
    expect(missingUrl.error).toContain('URL 不能为空');

    const badChars = await service.fetchTool({ url: 'https://example.com/article', maxChars: 'lots' });
    expect(badChars.success).toBe(false);
    expect(badChars.error).toContain('maxChars 必须是 500-20000 的数字');
  });

  test('GBK 页面按 Content-Type 字符集解码（标题与正文）', async () => {
    const { service } = makePageService();
    const res = await service.fetchTool({ url: 'https://example.com/gbk' });
    expect(res.success).toBe(true);
    expect(res.metadata).toMatchObject({ charset: 'gbk', status: 200 });
    expect(res.result).toContain('标题：中文标题');
    expect(res.result).toContain('中文内容');
  });

  test('重定向：跟随并给出最终/原始 URL；到元数据地址/非 http 协议被拒；缺少 Location 报错', async () => {
    const { service, calls } = makePageService();
    const redirected = await service.fetchTool({ url: 'https://example.com/start' });
    expect(redirected.success).toBe(true);
    expect(redirected.metadata).toMatchObject({ url: 'https://final.example/landing', redirects: 1, status: 200 });
    expect(redirected.result).toContain('最终 URL：https://final.example/landing');
    expect(redirected.result).toContain('原始 URL：https://example.com/start（重定向 1 次）');
    expect(redirected.result).toContain('Landed content');
    expect(calls.map((c) => c.url.hostname)).toEqual(['example.com', 'final.example']);

    const callsBefore = calls.length;
    const meta = await service.fetchTool({ url: 'https://example.com/to-metadata' });
    expect(meta.success).toBe(false);
    expect(meta.error).toContain('已拒绝访问');
    expect(calls.length).toBe(callsBefore + 1);
    expect(calls.some((c) => c.url.hostname === '169.254.169.254')).toBe(false);

    const fileRedir = await service.fetchTool({ url: 'https://example.com/to-file' });
    expect(fileRedir.success).toBe(false);
    expect(fileRedir.error).toContain('重定向目标协议不受支持');

    const noLoc = await service.fetchTool({ url: 'https://example.com/no-location' });
    expect(noLoc.success).toBe(false);
    expect(noLoc.error).toContain('重定向');
  });

  test('fetchTool 入口同样执行协议/userinfo/主机/内网校验且不发起连接', async () => {
    const { service, calls } = makePageService();
    const cases: Array<[string, string]> = [
      ['file:///etc/passwd', '仅支持 http/https 链接'],
      ['https://user:pass@example.com/a', '用户名或密码'],
      ['http://localhost:3200/api/health', '主机名被安全策略拒绝'],
      ['http://127.0.0.1:3200/api/health', '已拒绝访问'],
      ['http://169.254.169.254/latest/meta-data/', '已拒绝访问'],
      ['http://[::1]:3200/', '已拒绝访问'],
    ];
    for (const [url, hint] of cases) {
      const res = await service.fetchTool({ url });
      expect(res.success).toBe(false);
      expect(res.error).toContain(hint);
    }
    expect(calls).toHaveLength(0);
    expect((await service.fetchTool(null)).success).toBe(false);
  });

  test('抓取受到全局超时与中止约束（fetchReadablePage 直接调用）', async () => {
    const { transport } = makeTransport(() => new Promise<WebTransportResponse>(() => {}));
    await expect(
      fetchReadablePage('https://example.com/slow', { transport, resolver: resolveAll(), timeoutMs: 500 })
    ).rejects.toMatchObject({ code: 'timeout' });

    const caller = new AbortController();
    const pending = fetchReadablePage('https://example.com/slow', {
      transport,
      resolver: resolveAll(),
      timeoutMs: 5000,
      signal: caller.signal,
    });
    setTimeout(() => caller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });

  test('formatFetchedPage 输出带不可信声明与截断说明，纯函数可独立使用', () => {
    const out = formatFetchedPage({
      url: 'https://example.com/a',
      requestedUrl: 'https://example.com/a',
      status: 200,
      title: 'T',
      contentType: 'text/html',
      charset: 'utf-8',
      text: 'line1\nline2',
      truncated: true,
      totalChars: 9999,
      bytesRead: 100,
      redirects: 0,
    });
    expect(out).toContain(EXTERNAL_CONTENT_NOTICE);
    expect(out).toContain('标题：T');
    expect(out).toContain('line1\nline2');
    expect(out).toContain('完整正文约 9999 字符');
  });
});
