/**
 * web_search / web_fetch 核心离线测试。
 * 不访问外网：引擎与页面均由注入的 fake transport 模拟；传输层用本机 127.0.0.1 HTTP 服务验证。
 * 不读写真实数据目录：设置存储为内存 Map；无任何密钥/加密路径。
 */
import * as http from 'node:http';
import * as net from 'node:net';
import * as zlib from 'node:zlib';
import { BadRequestError } from '../types';
import {
  DEFAULT_ENGINE_ENABLED,
  ENGINE_MIN_INTERVAL_MS,
  EXTERNAL_CONTENT_NOTICE,
  EngineRateLimiter,
  ProviderCircuitBreaker,
  RRF_K,
  WEB_SEARCH_ENGINES,
  WebSearchEngineHealth,
  WebSearchError,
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
  fuseResultsByRrf,
  htmlToPlainText,
  htmlToReadable,
  isAllowedHostname,
  normalizeProxyUrl,
  normalizeUrlForDedupe,
  parseBingRss,
  parseBingHtml,
  parseBaiduHtml,
  parseBraveHtml,
  parseDuckDuckGoHtml,
  parseGoogleHtml,
  parseMarginaliaHtml,
  parseMojeekHtml,
  parseStoredWebSearchConfig,
  parseSo360Html,
  parseWikipediaSearch,
  queryRelevanceTerms,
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

interface MakeServiceOptions {
  resolver?: any;
  now?: () => number;
  breaker?: ProviderCircuitBreaker;
  cache?: any;
  browserFallback?: any;
  rateLimit?: any;
}

function makeService(handler: TransportHandler, opts: MakeServiceOptions = {}) {
  const settings = new Map<string, string>();
  const store = {
    getSetting: (key: string): string | null => settings.get(key) ?? null,
    setSetting: (key: string, value: string | null): void => {
      if (value === null) settings.delete(key);
      else settings.set(key, value);
    },
  };
  const { transport, calls } = makeTransport(handler);
  const service = new WebSearchService({
    store,
    transport,
    resolver: opts.resolver ?? resolveAll(),
    now: opts.now,
    breaker: opts.breaker,
    ...(opts.cache ? { cache: opts.cache } : {}),
    ...(opts.browserFallback ? { browserFallback: opts.browserFallback } : {}),
    // 默认关闭限频等待，避免测试因引擎最小间隔被跳过；限频行为单独用 EngineRateLimiter 用例覆盖
    rateLimit: opts.rateLimit ?? { enabled: false },
  });
  return { service, store, settings, calls, transport };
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

const BRAVE_HTML = `<html><body>
<div class="snippet" data-type="web">
  <a href="https://brave.example/1" class="heading-serpresult">Brave <strong>Result</strong></a>
  <div class="snippet-description">Brave description text</div>
</div>
<div class="snippet" data-type="web">
  <a href="https://search.brave.com/images?q=x" class="heading-serpresult">Brave 站内链接</a>
  <div class="snippet-description">should be dropped</div>
</div>
<div class="snippet" data-type="web">
  <a href="https://shared.example/doc" class="heading-serpresult">Shared Doc</a>
  <div class="snippet-description">From brave</div>
</div>
</body></html>`;

const MOJEEK_HTML = `<html><body><ul class="results-standard">
<li><h2><a href="https://mojeek.example/a" title="Mojeek One">Mojeek <b>One</b></a></h2><p class="s">Mojeek snippet one</p></li>
<li><h2><a href="https://www.mojeek.com/search?q=x">Mojeek 站内</a></h2><p class="s">should be dropped</p></li>
<li><h2><a href="https://shared.example/doc">Shared Doc</a></h2><p class="s">From mojeek</p></li>
</ul></body></html>`;

const MARGINALIA_HTML = `<html><body>
<h2 class="text-md sm:text-xl text-blue-950 dark:text-blue-50 font-serif mr-4 break-words hyphens-auto"><a href="https://marginal.example/page">Marginalia Page</a></h2>
<div class="text-sm mt-1 text-slate-500"><span><a href="https://marginal.example/page">https://marginal.example/page</a></span></div>
<p class="mt-2 text-sm text-black dark:text-white leading-relaxed break-words" dir="auto">Marginalia <b>snippet</b></p>
<h2 class="text-md sm:text-xl text-blue-950 dark:text-blue-50 font-serif mr-4 break-words hyphens-auto"><a href="https://marginalia-search.com/help">Help</a></h2>
<p class="mt-2 text-sm text-black dark:text-white leading-relaxed break-words" dir="auto">should be dropped</p>
</body></html>`;

const BING_HTML = `<html><body><ol id="b_results">
<li class="b_algo"><div class="b_tpcn"><a class="tilk" href="https://bing-one.example/">bing-one.example</a></div><h2><a href="https://bing-one.example/doc">Bing Html One</a></h2><p class="b_lineclamp2">Bing html snippet one</p></li>
<li class="b_algo"><div class="b_tpcn"><a class="tilk" href="https://shared.example/">shared.example</a></div><h2><a href="https://shared.example/doc">Shared Doc</a></h2><p class="b_lineclamp4">From bing html</p></li>
<li class="b_algo"><h2><a href="https://www.bing.com/search?q=noise">Bing 站内</a></h2><p class="b_lineclamp2">should be dropped</p></li>
</ol></body></html>`;

const BAIDU_HTML = `<html><body>
<div class="result c-container" mu="https://baidu-one.example/a"><h3 class="t"><a href="https://www.baidu.com/link?url=x">Baidu One</a></h3><div class="cos-row"><div class="cos-color-text-tiny summary-gap_68jXq"><div class="cos-line-clamp-2"><span class="summary-text_15QGa">Baidu <b>snippet</b> one</span></div></div></div></div>
<div class="result-op c-container" mu="https://shared.example/doc"><h3><a href="/link?url=y">Shared Doc</a></h3><span class="c-abstract">From baidu</span></div>
<div class="result c-container" mu="https://www.baidu.com/s?wd=x"><h3><a href="https://www.baidu.com/link?url=z">站内</a></h3><p>should be dropped</p></div>
</body></html>`;

const SO360_HTML = `<html><body><ul class="result">
<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://so-one.example/a">360 One</a></h3><p class="res-list-summary">360 <b>snippet</b> one</p></li>
<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=def" data-mdurl="https://shared.example/doc">Shared Doc</a></h3><span class="res-comm-con">From 360</span></li>
<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=ghi" data-mdurl="https://www.so.com/help">站内</a></h3><p class="res-list-summary">should be dropped</p></li>
</ul></body></html>`;

const GOOGLE_HTML = `<html><body>
<a href="/url?q=https%3A%2F%2Fgoogle-target.example%2Fa&amp;sa=U"><br><h3>Google Result A</h3></a>
<div class="VwiC3b">Google snippet A</div>
<a href="https://www.google.com/maps"><h3>站内链接</h3></a>
<div class="VwiC3b">should be dropped</div>
<a href="https://shared.example/doc"><h3>Shared Doc</h3></a>
<div class="VwiC3b">From google</div>
</body></html>`;

/** 标准夹具集合：按主机名返回各引擎的离线响应（未列出的主机视为「不应被请求」）。 */
function standardFixturesHandler(): TransportHandler {
  return (req) => {
    const host = req.url.hostname;
    if (host === 'www.bing.com') {
      return req.url.searchParams.has('format')
        ? xmlResponse(BING_XML)
        : response(200, BING_HTML, { 'content-type': 'text/html; charset=utf-8' });
    }
    if (host === 'www.baidu.com') return response(200, BAIDU_HTML, { 'content-type': 'text/html; charset=utf-8' });
    if (host === 'www.so.com') return response(200, SO360_HTML, { 'content-type': 'text/html; charset=utf-8' });
    if (host === 'html.duckduckgo.com') return response(200, DDG_HTML, { 'content-type': 'text/html; charset=utf-8' });
    if (host === 'lite.duckduckgo.com') return response(503, 'lite down');
    if (host === 'en.wikipedia.org' || host === 'zh.wikipedia.org') return jsonResponse({ query: { search: [] } });
    if (host === 'search.brave.com') return response(200, BRAVE_HTML, { 'content-type': 'text/html; charset=utf-8' });
    if (host === 'www.mojeek.com') return response(200, MOJEEK_HTML, { 'content-type': 'text/html; charset=utf-8' });
    if (host === 'www.google.com') return response(200, GOOGLE_HTML, { 'content-type': 'text/html; charset=utf-8' });
    if (host === 'marginalia-search.com') return response(200, MARGINALIA_HTML, { 'content-type': 'text/html; charset=utf-8' });
    throw new Error(`unexpected transport call: ${req.url.href}`);
  };
}

/** 语义化别名：调用方自行通过 updateConfig 限定启用的引擎，响应保持一致。 */
function standardHandlerFor(_engines: string[]): TransportHandler {
  return standardFixturesHandler();
}

function engineFlagsAllFalse(): Record<string, boolean> {
  return Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, false])) as Record<string, boolean>;
}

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

  test('代理地址规范化及非法形式校验', () => {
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

  test('parseWikipediaSearch 解析 MediaWiki 搜索响应并按标题生成 URL', () => {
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
  });

  test('parseBraveHtml 解析结果标题与摘要，并丢弃 Brave 站内链接', () => {
    const items = parseBraveHtml(BRAVE_HTML);
    expect(items).toEqual([
      { title: 'Brave Result', url: 'https://brave.example/1', snippet: 'Brave description text' },
      { title: 'Shared Doc', url: 'https://shared.example/doc', snippet: 'From brave' },
    ]);
    expect(parseBraveHtml('<html><body>no results</body></html>')).toEqual([]);
  });

  test('parseMojeekHtml 解析 <li> 块并按 <p class="s"> 取摘要，丢弃站内链接', () => {
    expect(parseMojeekHtml(MOJEEK_HTML)).toEqual([
      { title: 'Mojeek One', url: 'https://mojeek.example/a', snippet: 'Mojeek snippet one' },
      { title: 'Shared Doc', url: 'https://shared.example/doc', snippet: 'From mojeek' },
    ]);
    expect(parseMojeekHtml('<html><body><ul></ul></body></html>')).toEqual([]);
  });

  test('parseMarginaliaHtml 解析卡片块，丢弃站内链接', () => {
    expect(parseMarginaliaHtml(MARGINALIA_HTML)).toEqual([
      { title: 'Marginalia Page', url: 'https://marginal.example/page', snippet: 'Marginalia snippet' },
    ]);
    expect(parseMarginaliaHtml('<html><body>nothing</body></html>')).toEqual([]);
  });

  test('parseBingHtml 跳过 .tilk 站点锚点、只取 .b_algo 结果并丢弃 Bing 站内链接', () => {
    expect(parseBingHtml(BING_HTML)).toEqual([
      { title: 'Bing Html One', url: 'https://bing-one.example/doc', snippet: 'Bing html snippet one' },
      { title: 'Shared Doc', url: 'https://shared.example/doc', snippet: 'From bing html' },
    ]);
    expect(parseBingHtml('<html><body><div>no algo blocks</div></body></html>')).toEqual([]);
  });

  test('parseBaiduHtml 用 c-container 的 mu 取真实地址、标题取 h3 锚点、摘要完整不截断', () => {
    expect(parseBaiduHtml(BAIDU_HTML)).toEqual([
      { title: 'Baidu One', url: 'https://baidu-one.example/a', snippet: 'Baidu snippet one' },
      { title: 'Shared Doc', url: 'https://shared.example/doc', snippet: 'From baidu' },
    ]);
    // 无 mu 的百度结果（广告/聚合卡）不猜 URL，直接跳过
    expect(parseBaiduHtml('<div class="result c-container"><h3><a href="https://www.baidu.com/link?url=x">无 mu</a></h3></div>')).toEqual([]);
  });

  test('parseSo360Html 用 data-mdurl 取真实地址并丢弃 360 站内链接', () => {
    expect(parseSo360Html(SO360_HTML)).toEqual([
      { title: '360 One', url: 'https://so-one.example/a', snippet: '360 snippet one' },
      { title: 'Shared Doc', url: 'https://shared.example/doc', snippet: 'From 360' },
    ]);
    expect(parseSo360Html('<html><body><ul class="result"></ul></body></html>')).toEqual([]);
  });

  test('parseGoogleHtml 仅接受 <h3> 标题锚点、解包 /url?q= 并丢弃 Google 站内链接', () => {
    expect(parseGoogleHtml(GOOGLE_HTML)).toEqual([
      { title: 'Google Result A', url: 'https://google-target.example/a', snippet: 'Google snippet A' },
      { title: 'Shared Doc', url: 'https://shared.example/doc', snippet: 'From google' },
    ]);
    expect(parseGoogleHtml('<html><body><a href="https://x.example/">no h3</a></body></html>')).toEqual([]);
  });

  test('fuseResultsByRrf 按倒数排名融合多源结果：同 URL 合并分数、并集来源、高分来源优先', () => {
    const fused = fuseResultsByRrf(
      [
        { engine: 'bing-rss', items: [{ title: 'Bing title', url: 'https://shared.example/doc', snippet: '' }, { title: 'Only Bing', url: 'https://bing.example/1', snippet: 'b' }] },
        { engine: 'mojeek', items: [{ title: 'Mojeek title', url: 'https://mojeek.example/1', snippet: 'm' }, { title: 'Shared from mojeek', url: 'https://www.shared.example/doc/?utm_source=m', snippet: 'From mojeek' }] },
      ],
      5
    );
    expect(fused.map((r) => r.url)).toEqual([
      'https://shared.example/doc',
      'https://mojeek.example/1',
      'https://bing.example/1',
    ]);
    const shared = fused[0];
    // 两源分别排第 1 / 第 2 名：1/(60+1) + 1/(60+2)
    expect(shared.rrfScore).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 4);
    expect(shared.sources).toEqual(['bing-rss', 'mojeek']);
    // 名次更高的来源（bing-rss 第 1 名）接管标题与来源
    expect(shared.source).toBe('bing-rss');
    expect(shared.title).toBe('Bing title');
    // 缺摘要时用其它来源补全
    expect(shared.snippet).toBe('From mojeek');
    expect(fused[1]).toMatchObject({ source: 'mojeek', sources: ['mojeek'], title: 'Mojeek title' });
    expect(fused[2]).toMatchObject({ source: 'bing-rss', sources: ['bing-rss'], title: 'Only Bing' });
    // 结果数受 limit 限制；非 http 链接与非法 URL 被丢弃
    const limited = fuseResultsByRrf(
      [
        { engine: 'bing-rss', items: [{ title: 'a', url: 'https://a.example/', snippet: '' }, { title: 'bad', url: 'ftp://x.example/', snippet: '' }] },
        { engine: 'mojeek', items: [{ title: 'b', url: 'https://b.example/', snippet: '' }, { title: 'c', url: 'https://c.example/', snippet: '' }] },
      ],
      2
    );
    expect(limited).toHaveLength(2);
    expect(fuseResultsByRrf([], 5)).toEqual([]);
  });

  test('fuseResultsByRrf 传入 query 时对命中查询词的结果轻度加权，压过上游偶发的无关污染', () => {
    expect(queryRelevanceTerms('StarUp harness agent')).toEqual(['starup', 'harness', 'agent']);
    expect(queryRelevanceTerms('DeepSeek API 最新进展')).toEqual(['deepseek', 'api', '最新', '新进', '进展']);
    expect(queryRelevanceTerms('AI')).toEqual(['ai']);
    const lists = [
      {
        engine: 'bing-html' as const,
        items: [
          { title: '全面战争三国攻略', url: 'https://junk-a.example/twtk', snippet: '单机游戏' },
          { title: '无关聚合页', url: 'https://junk-b.example/list', snippet: '推荐阅读' },
        ],
      },
      {
        engine: 'so360' as const,
        items: [
          { title: '全面战争三国 mod', url: 'https://junk-c.example/mod', snippet: '无关' },
          { title: 'Harness Agent 框架解析', url: 'https://good.example/harness-agent', snippet: 'StarUp 解读' },
          { title: 'AI Agent 工程实践', url: 'https://good.example/agent-practice', snippet: 'harness 落地' },
        ],
      },
    ];
    // 纯 RRF：Bing 的第 1 名仍是第 1；传 query 后命中 starup/harness/agent 的结果被加权到前面
    const plain = fuseResultsByRrf(lists, 6);
    expect(plain[0].url).toBe('https://junk-a.example/twtk');
    const ranked = fuseResultsByRrf(lists, 6, RRF_K, 'StarUp harness agent');
    expect(ranked.slice(0, 2).map((r) => r.url)).toEqual([
      'https://good.example/harness-agent',
      'https://good.example/agent-practice',
    ]);
    // rrfScore 仍为纯 RRF 分，不因相关性加权改变
    expect(ranked.find((r) => r.url === 'https://good.example/harness-agent')!.rrfScore).toBeCloseTo(1 / (RRF_K + 2), 4);
    expect(ranked.find((r) => r.url === 'https://junk-a.example/twtk')!.rrfScore).toBeCloseTo(1 / (RRF_K + 1), 4);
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

  test('配置代理时公网目标经代理出站，目标地址仍严格校验（私网目标依旧拒绝）', async () => {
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

    // 任何解析到内网/回环的主机都不再允许（无「可信内网实例」例外）
    await expect(
      safeFetch('http://127.0.0.1:8888/search', {
        transport,
        resolver: resolveAll({ '127.0.0.1': '127.0.0.1' }),
        proxyUrl: 'http://127.0.0.1:7897',
      })
    ).rejects.toMatchObject({ code: 'blocked_address' });
    expect(calls).toHaveLength(1);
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

describe('配置存储、校验、引擎开关与熔断器（无密钥）', () => {
  const engineFlags = (on: string[]) =>
    Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, on.includes(e)])) as Record<string, boolean>;

  test('默认配置视图：无密钥、按默认开关给出 activeChain', () => {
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
      configError: null,
    });
    expect(initial.engines).toEqual(DEFAULT_ENGINE_ENABLED);
    expect(DEFAULT_ENGINE_ENABLED).toMatchObject({
      deepseek: true,
      'bing-html': true,
      baidu: false,
      so360: true,
      'bing-rss': false,
      duckduckgo: false,
      wikipedia: false,
      'brave-html': false,
      mojeek: false,
      'google-html': false,
      marginalia: false,
    });
    expect(initial.activeChain).toEqual(['bing-html', 'so360']);
    // 视图不再包含密钥或 SearXNG 字段
    const viewJson = JSON.stringify(initial);
    for (const gone of ['keys', 'searxng', 'apiKey', 'tavily']) {
      expect(viewJson.toLowerCase()).not.toContain(gone.toLowerCase());
    }
    expect(calls).toHaveLength(0);
  });

  test('更新校验与截断：数值越界钳制、非法枚举/开关被拒绝、旧字段被忽略不写回', () => {
    const { service, calls, settings } = makeService(() => {
      throw new Error('transport should not be called');
    });
    const updated = service.updateConfig({
      mode: 'keyless',
      maxResults: 99,
      fetchPages: -5,
      timeoutMs: 999999,
      proxyUrl: ' http://127.0.0.1:7897/ ',
      engines: { 'google-html': true, marginalia: true, mojeek: false },
    });
    expect(updated).toMatchObject({
      mode: 'keyless',
      maxResults: 10,
      fetchPages: 0,
      timeoutMs: 30000,
      proxyUrl: 'http://127.0.0.1:7897',
      activeChain: ['bing-html', 'so360'],
    });
    expect(updated.engines).toMatchObject({
      'google-html': true,
      marginalia: true,
      mojeek: false,
      'bing-html': true,
      baidu: false,
      so360: true,
      'bing-rss': false,
    });

    const autoAgain = service.updateConfig({ mode: 'auto' });
    expect(autoAgain.activeChain).toEqual(['bing-html', 'so360', 'google-html', 'marginalia']);
    expect(autoAgain.engines.mojeek).toBe(false);

    expect(service.updateConfig({ maxResults: 0, timeoutMs: 1, fetchPages: 9 })).toMatchObject({
      maxResults: 1,
      timeoutMs: 1000,
      fetchPages: 3,
    });

    const invalidPatches: unknown[] = [
      null,
      [],
      { mode: 'google' },
      { mode: 'searxng' },
      { mode: 'tavily' },
      { mode: 'brave' },
      { mode: 'exa' },
      { proxyUrl: 'socks5://127.0.0.1:1080' },
      { proxyUrl: 'http://user:pass@127.0.0.1:7897' },
      { engines: { nope: true } },
      { engines: { mojeek: 'yes' } },
      { engines: ['mojeek'] },
      { engines: null },
      { maxResults: '7' },
      { timeoutMs: Number.NaN },
    ];
    const before = service.getConfig();
    for (const patch of invalidPatches) {
      expect(() => service.updateConfig(patch)).toThrow(BadRequestError);
    }
    expect(service.getConfig()).toEqual(before);

    // 旧版本字段（apiKeys / searxngUrl / clearApiKeys）直接忽略，不报错也不落盘
    const legacy = service.updateConfig({
      apiKeys: { tavily: 'tvly-LEGACY', brave: 'BSA-x', exa: 'exa-y' },
      clearApiKeys: ['tavily'],
      searxngUrl: 'http://127.0.0.1:8888',
      engines: { 'google-html': false, marginalia: false, mojeek: true },
    });
    expect(legacy.mode).toBe('auto');
    const storedRaw = settings.get('web_search_config') as string;
    const stored = JSON.parse(storedRaw);
    expect(Object.keys(stored).sort()).toEqual(['engines', 'fetchPages', 'maxResults', 'mode', 'proxyUrl', 'revision', 'timeoutMs']);
    expect(stored.revision).toBe(2);
    expect(storedRaw).not.toContain('tvly-LEGACY');
    expect(storedRaw).not.toContain('searxng');
    expect(calls).toHaveLength(0);
  });

  test('parseStoredWebSearchConfig 对损坏/越界/旧字段宽容回退且不写回旧字段', () => {
    expect(parseStoredWebSearchConfig('not json')).toEqual({
      revision: 2,
      mode: 'auto',
      maxResults: 6,
      fetchPages: 1,
      timeoutMs: 10000,
      proxyUrl: '',
      engines: DEFAULT_ENGINE_ENABLED,
    });
    expect(parseStoredWebSearchConfig(undefined)).toMatchObject({ mode: 'auto' });

    // 旧配置里的 searxngUrl / apiKeys / 已下线的模式（tavily、searxng、brave、exa）被忽略
    for (const legacyMode of ['tavily', 'searxng', 'brave', 'exa', 'evil']) {
      const parsed = parseStoredWebSearchConfig(
        JSON.stringify({ mode: legacyMode, searxngUrl: 'http://127.0.0.1:8888', apiKeys: { tavily: 'enc:v1:x' } })
      );
      expect(parsed.mode).toBe('auto');
      expect(Object.keys(parsed).sort()).toEqual(['engines', 'fetchPages', 'maxResults', 'mode', 'proxyUrl', 'revision', 'timeoutMs']);
      expect(parsed.engines).toEqual(DEFAULT_ENGINE_ENABLED);
    }

    expect(
      parseStoredWebSearchConfig(
        JSON.stringify({
          mode: 'evil',
          maxResults: 99,
          fetchPages: -2,
          timeoutMs: 'abc',
          proxyUrl: 'ftp://proxy',
          engines: { mojeek: false, 'google-html': true, bogus: true, marginalia: 'yes' },
        })
      )
    ).toEqual({
      revision: 2,
      mode: 'auto',
      maxResults: 10,
      fetchPages: 0,
      timeoutMs: 10000,
      proxyUrl: '',
      engines: DEFAULT_ENGINE_ENABLED,
    });

    expect(
      parseStoredWebSearchConfig({
        revision: 2,
        mode: 'mojeek',
        maxResults: 3,
        fetchPages: 2,
        timeoutMs: 5000,
        proxyUrl: 'http://127.0.0.1:7897',
        engines: { marginalia: true },
      })
    ).toMatchObject({
      mode: 'mojeek',
      maxResults: 3,
      fetchPages: 2,
      timeoutMs: 5000,
      proxyUrl: 'http://127.0.0.1:7897',
      engines: { ...DEFAULT_ENGINE_ENABLED, marginalia: true },
    });

    // v1 配置迁移到新默认：旧公开源（含百度）全部关闭，免密钥默认只留 Bing 网页版 / 360
    const migrated = parseStoredWebSearchConfig(
      JSON.stringify({
        mode: 'auto',
        engines: {
          deepseek: true,
          'bing-rss': true,
          duckduckgo: true,
          wikipedia: true,
          'brave-html': true,
          mojeek: true,
          marginalia: false,
          'google-html': false,
        },
      })
    );
    expect(migrated.revision).toBe(2);
    expect(migrated.engines).toEqual(DEFAULT_ENGINE_ENABLED);

    // v1 旧源开关（包括用户曾显式打开过的 Google/Marginalia）整体重置为新默认，不在升级后继续拖慢自动搜索；
    // DeepSeek 开关保留用户选择（没 key 的用户可以继续关着）
    const explicitOld = parseStoredWebSearchConfig(
      JSON.stringify({
        mode: 'auto',
        engines: { deepseek: false, duckduckgo: false, 'google-html': true, marginalia: true },
      })
    );
    expect(explicitOld.engines).toEqual({ ...DEFAULT_ENGINE_ENABLED, deepseek: false });

    // 已是新版本（revision:2）的配置不再迁移，显式关闭的新默认引擎保持关闭
    const v2 = parseStoredWebSearchConfig(
      JSON.stringify({ revision: 2, mode: 'auto', engines: { baidu: false, 'bing-rss': true } })
    );
    expect(v2.engines).toMatchObject({ baidu: false, 'bing-rss': true, 'bing-html': true, so360: true });
  });

  test('resolveProviderChain 覆盖 auto/keyless/显式引擎/全部关闭/未知模式', () => {
    const base = createDefaultWebSearchRuntimeConfig();
    expect(resolveProviderChain('auto', base)).toEqual({ engines: ['bing-html', 'so360'] });
    expect(resolveProviderChain('auto')).toEqual({ engines: ['bing-html', 'so360'] });
    expect(resolveProviderChain('auto', { ...base, deepseekApiKey: 'sk-test' }).engines).toEqual([
      'deepseek',
      'bing-html',
      'so360',
    ]);
    expect(
      resolveProviderChain('auto', { engines: { ...DEFAULT_ENGINE_ENABLED, 'google-html': true, marginalia: true, mojeek: false } }).engines
    ).toEqual(['bing-html', 'so360', 'google-html', 'marginalia']);
    expect(resolveProviderChain('keyless', base).engines).toEqual(['bing-html', 'so360']);
    expect(resolveProviderChain('keyless', { engines: { ...DEFAULT_ENGINE_ENABLED, 'bing-html': false } }).engines).toEqual([
      'so360',
    ]);
    // 显式引擎：只查该引擎，不受开关影响
    expect(resolveProviderChain('mojeek', base)).toEqual({ engines: ['mojeek'] });
    expect(resolveProviderChain('marginalia', base)).toEqual({ engines: ['marginalia'] });
    expect(resolveProviderChain('google-html', base)).toEqual({ engines: ['google-html'] });
    // 全部关闭
    expect(resolveProviderChain('auto', { engines: engineFlagsAllFalse() })).toEqual({ engines: [], error: '没有启用任何搜索引擎' });
    expect(resolveProviderChain('keyless', { engines: engineFlagsAllFalse() }).error).toContain('免密钥网页来源');
    expect(resolveProviderChain('auto', { engines: { ...engineFlagsAllFalse(), deepseek: true } }).error).toContain(
      '未配置 DeepSeek API Key，且没有启用其他搜索引擎'
    );
    expect(resolveProviderChain('nope' as any, base).error).toBe('未知的联网搜索模式');
  });

  test('ProviderCircuitBreaker：连续 3 次失败熔断、冷却后半开、成功后清零', () => {
    const breaker = new ProviderCircuitBreaker();
    let now = 1000;
    expect(breaker.isOpen('mojeek', now)).toBe(false);
    breaker.recordFailure('mojeek', 'other', now);
    breaker.recordFailure('mojeek', 'other', now);
    expect(breaker.isOpen('mojeek', now)).toBe(false);
    breaker.recordFailure('mojeek', 'other', now);
    expect(breaker.isOpen('mojeek', now)).toBe(true);
    expect(breaker.isOpen('mojeek', now + 59_999)).toBe(true);
    expect(breaker.isOpen('mojeek', now + 60_000)).toBe(false);
    // 半开后失败从 1 开始计数（再失败两次仍不熔断，第三次才重新熔断）
    const reopenedAt = now + 60_000;
    breaker.recordFailure('mojeek', 'other', reopenedAt);
    breaker.recordFailure('mojeek', 'other', reopenedAt);
    expect(breaker.isOpen('mojeek', reopenedAt)).toBe(false);
    breaker.recordFailure('mojeek', 'other', reopenedAt);
    expect(breaker.isOpen('mojeek', reopenedAt)).toBe(true);

    // 成功清零
    breaker.recordFailure('bing-rss', 'other', now);
    breaker.recordFailure('bing-rss', 'other', now);
    breaker.recordSuccess('bing-rss');
    breaker.recordFailure('bing-rss', 'other', now);
    breaker.recordFailure('bing-rss', 'other', now);
    expect(breaker.isOpen('bing-rss', now)).toBe(false);
    breaker.recordFailure('bing-rss', 'other', now);
    expect(breaker.isOpen('bing-rss', now)).toBe(true);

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

  test('EngineRateLimiter：每引擎最小间隔预留槽位、超过最大等待则跳过、可关闭', () => {
    const sleeps: number[] = [];
    const limiter = new EngineRateLimiter({
      minIntervalMs: { mojeek: 1000 },
      maxWaitMs: 2000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(limiter.reserve('mojeek', 1000)).toEqual({ allowed: true, waitMs: 0 });
    expect(limiter.reserve('mojeek', 1000)).toEqual({ allowed: true, waitMs: 1000 });
    expect(limiter.reserve('mojeek', 1000)).toEqual({ allowed: true, waitMs: 2000 });
    // 需要等待 3000ms > maxWaitMs(2000) → 跳过且不占用槽位
    expect(limiter.reserve('mojeek', 1000)).toEqual({ allowed: false, waitMs: 3000 });
    // 其它引擎互不影响
    expect(limiter.reserve('bing-rss', 1000).waitMs).toBe(0);

    limiter.reset();
    expect(limiter.reserve('mojeek', 1000)).toEqual({ allowed: true, waitMs: 0 });

    const disabled = new EngineRateLimiter({ enabled: false });
    for (let i = 0; i < 5; i += 1) expect(disabled.reserve('mojeek', 1000)).toEqual({ allowed: true, waitMs: 0 });

    // 默认间隔是保守的正数
    for (const engine of WEB_SEARCH_ENGINES) {
      expect(ENGINE_MIN_INTERVAL_MS[engine]).toBeGreaterThan(0);
    }
    expect(new EngineRateLimiter().intervalsSnapshot().mojeek).toBe(ENGINE_MIN_INTERVAL_MS.mojeek);
  });

  test('设置页视图形状可直接序列化，activeChain/configError 随模式与开关更新', () => {
    const base = createDefaultWebSearchRuntimeConfig();
    const initialView = toWebSearchConfigView(base);
    expect(initialView).toMatchObject({ configError: null });
    expect(initialView.activeChain).toEqual(['bing-html', 'so360']);
    expect(initialView.engines).toEqual(DEFAULT_ENGINE_ENABLED);

    const explicit = toWebSearchConfigView({ ...base, mode: 'google-html' });
    expect(explicit.activeChain).toEqual(['google-html']);
    expect(explicit.configError).toBeNull();

    const noneEnabled = toWebSearchConfigView({
      ...base,
      engines: Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, false])) as any,
    });
    expect(noneEnabled.activeChain).toEqual([]);
    expect(noneEnabled.configError).toBe('没有启用任何搜索引擎');
    expect(() => JSON.stringify(noneEnabled)).not.toThrow();
  });
});

// ================================================================== 7. 服务搜索（并发多源 + RRF 融合 + 缓存 + 健康）

describe('WebSearchService 并发多源召回、RRF 融合与引擎健康', () => {
  function engineFlags(on: string[]): Record<string, boolean> {
    return Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, on.includes(e)])) as Record<string, boolean>;
  }

  function standardHandler(overrides: Partial<Record<string, () => WebTransportResponse>> = {}): TransportHandler {
    return (req) => {
      const host = req.url.hostname;
      const hit = overrides[host];
      if (hit) return hit();
      if (host === 'www.bing.com') {
        return req.url.searchParams.has('format')
          ? xmlResponse(BING_XML)
          : response(200, BING_HTML, { 'content-type': 'text/html; charset=utf-8' });
      }
      if (host === 'www.baidu.com') return response(200, BAIDU_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'www.so.com') return response(200, SO360_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'html.duckduckgo.com') return response(200, DDG_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'lite.duckduckgo.com') return response(503, 'lite down');
      if (host === 'en.wikipedia.org' || host === 'zh.wikipedia.org') return jsonResponse({ query: { search: [] } });
      if (host === 'search.brave.com') return response(200, BRAVE_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'www.mojeek.com') return response(200, MOJEEK_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'www.google.com') return response(200, GOOGLE_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'marginalia-search.com') return response(200, MARGINALIA_HTML, { 'content-type': 'text/html; charset=utf-8' });
      throw new Error(`unexpected transport call: ${req.url.href}`);
    };
  }

  test('auto 并发查询全部已启用引擎并 RRF 融合：多源共享结果排最前、来源并集、单源失败不影响整体', async () => {
    const { service, calls } = makeService(standardHandler());
    service.updateConfig({ engines: engineFlags(['bing-rss', 'duckduckgo', 'wikipedia', 'brave-html', 'mojeek']) });
    const res = await service.search({ query: '  starup   search  ', fetchPages: 0 });
    expect(res.query).toBe('starup search');
    expect(res.usedEngines).toEqual(['bing-rss', 'duckduckgo', 'brave-html', 'mojeek']);
    expect(res.provider).toBe('brave-html');
    expect(res.fallback).toBe(true);
    expect(res.cached).toBeUndefined();
    expect(res.attempts.map((a) => [a.engine, a.ok])).toEqual([
      ['bing-rss', true],
      ['duckduckgo', true],
      ['wikipedia', false],
      ['brave-html', true],
      ['mojeek', true],
    ]);
    expect(res.attempts[2].error).toContain('Wikipedia');
    // 5 个引擎并发：每个引擎只发各自请求（DDG 成功即止；Wikipedia 空结果算失败）
    expect(calls.map((c) => c.url.hostname).sort()).toEqual(
      ['www.bing.com', 'html.duckduckgo.com', 'en.wikipedia.org', 'search.brave.com', 'www.mojeek.com'].sort()
    );

    // 共享结果（Brave #2 + Mojeek #2）分数最高，排第 1
    expect(res.results.map((r) => r.url)).toEqual([
      'https://shared.example/doc',
      'https://www.example.com/page?utm_source=bing&x=1',
      'https://example.org/doc?a=1&utm_source=ddg',
      'https://brave.example/1',
      'https://mojeek.example/a',
      'https://other.org/b',
    ]);
    const shared = res.results[0];
    expect(shared).toMatchObject({ title: 'Shared Doc', snippet: 'From brave', source: 'brave-html' });
    expect(shared.sources).toEqual(['brave-html', 'mojeek']);
    expect(shared.rrfScore).toBeCloseTo(2 / (RRF_K + 2), 3);
    expect(res.results[1]).toMatchObject({
      title: 'Example & Title',
      snippet: 'Hello world snippet',
      publishedAt: 'Tue, 01 Dec 2026 00:00:00 GMT',
      source: 'bing-rss',
      sources: ['bing-rss'],
    });
    expect(res.results[4]).toMatchObject({ title: 'Mojeek One', source: 'mojeek', sources: ['mojeek'] });

    const tool = await service.searchTool({ query: 'starup search', fetchPages: 0 });
    expect(tool.success).toBe(true);
    expect(tool.result).toContain(EXTERNAL_CONTENT_NOTICE);
    expect(tool.result).toContain('采用来源：Bing RSS + DuckDuckGo + Brave Search（网页版） + Mojeek');
    expect(tool.result).toContain('部分来源未成功');
    expect(tool.result).toContain('Wikipedia失败');
    expect(tool.result).toContain('### [1] Shared Doc');
    expect(tool.result).toContain('链接：https://shared.example/doc');
    expect(tool.result).toContain('来源：Brave Search（网页版）、Mojeek');
    expect(tool.metadata).toMatchObject({
      provider: 'brave-html',
      providers: ['bing-rss', 'duckduckgo', 'brave-html', 'mojeek'],
      requestedMode: 'auto',
      resultCount: 6,
      fallback: true,
      fetchedPages: 0,
    });
  });

  test('引擎健康快照 engineHealth：每引擎 enabled/open/failures/最近失败原因/平均延迟', async () => {
    let now = 500_000;
    const breaker = new ProviderCircuitBreaker();
    const { service } = makeService(
      standardHandler({
        'www.bing.com': () => response(503, 'Bing down'),
      }),
      { breaker, now: () => now }
    );
    service.updateConfig({ engines: engineFlags(['bing-rss', 'duckduckgo', 'wikipedia', 'brave-html', 'mojeek']) });
    const before = service.engineHealth();
    expect(before.map((h) => h.engine)).toEqual(WEB_SEARCH_ENGINES);
    expect(before.find((h) => h.engine === 'bing-rss')).toMatchObject({
      enabled: true,
      open: false,
      status: 'unverified',
      failures: 0,
      lastError: null,
      calls: 0,
      avgLatencyMs: null,
    });
    // 默认关闭的引擎 enabled=false
    expect(before.find((h) => h.engine === 'google-html')).toMatchObject({ enabled: false });
    expect(before.find((h) => h.engine === 'marginalia')).toMatchObject({ enabled: false });

    await service.search({ query: 'health probe', fetchPages: 0 });
    now += 250;
    const health: WebSearchEngineHealth[] = service.engineHealth();
    const bing = health.find((h) => h.engine === 'bing-rss')!;
    expect(bing).toMatchObject({ enabled: true, open: false, status: 'failing', failures: 1, calls: 1 });
    expect(bing.lastError).toContain('Bing RSS 返回 HTTP 503');
    expect(bing.lastErrorAt).toBe(500_000);
    const ddg = health.find((h) => h.engine === 'duckduckgo')!;
    expect(ddg.failures).toBe(0);
    expect(ddg.status).toBe('healthy');
    expect(ddg.calls).toBe(1);
    expect(ddg.avgLatencyMs).toBe(0);
    expect(ddg.lastSuccessAt).toBe(500_000);
    expect(ddg.lastError).toBeNull();
    // 连续失败到阈值后 open=true
    for (let i = 0; i < 2; i += 1) {
      await service.search({ query: 'health probe', fetchPages: 0 });
    }
    const bingOpen = service.engineHealth().find((h) => h.engine === 'bing-rss')!;
    expect(bingOpen).toMatchObject({ open: true, status: 'open', failures: 3 });
    expect(bingOpen.lastError).toContain('Bing RSS 返回 HTTP 503');
  });

  test('所有引擎失败返回 all_failed（逐引擎原因，工具 error 友好）', async () => {
    const { service, calls } = makeService(() => response(503, 'down'));
    service.updateConfig({ engines: engineFlags(['bing-rss', 'duckduckgo', 'wikipedia', 'brave-html', 'mojeek']) });
    await expect(service.search({ query: 'anything', fetchPages: 0 })).rejects.toMatchObject({ code: 'all_failed' });
    calls.length = 0;
    const err = (await service.search({ query: 'anything', fetchPages: 0 }).catch((e: unknown) => e)) as WebSearchError;
    expect(err.message).toContain('所有联网搜索来源均未成功');
    for (const label of ['Bing RSS', 'DuckDuckGo', 'Wikipedia', 'Brave Search（网页版）', 'Mojeek']) {
      expect(err.message).toContain(label);
    }
    expect(calls.map((c) => c.url.hostname).sort()).toEqual(
      ['www.bing.com', 'html.duckduckgo.com', 'lite.duckduckgo.com', 'en.wikipedia.org', 'search.brave.com', 'www.mojeek.com'].sort()
    );
    const tool = await service.searchTool({ query: 'anything', fetchPages: 0 });
    expect(tool.success).toBe(false);
    expect(tool.error).toContain('所有联网搜索来源均未成功');
    expect(tool.result).toBeUndefined();
  });

  test('模式与引擎开关：显式引擎只查该引擎；keyless 只查免密钥网页双源；关闭的引擎不发请求', async () => {
    // 显式 mojeek
    const mojeek = makeService(standardHandler());
    mojeek.service.updateConfig({ mode: 'mojeek' });
    const r1 = await mojeek.service.search({ query: 'only mojeek', fetchPages: 0 });
    expect(r1.provider).toBe('mojeek');
    expect(r1.usedEngines).toEqual(['mojeek']);
    expect(r1.fallback).toBe(false);
    expect(mojeek.calls.map((c) => c.url.hostname)).toEqual(['www.mojeek.com']);
    expect(r1.results.map((r) => r.url)).toEqual([
      'https://mojeek.example/a',
      'https://shared.example/doc',
    ]);

    // keyless：只查 Bing 网页版 / 360
    const keyless = makeService(standardHandler());
    keyless.service.updateConfig({ mode: 'keyless' });
    const r2 = await keyless.service.search({ query: 'classic', fetchPages: 0 });
    expect(keyless.calls.map((c) => c.url.hostname).sort()).toEqual(
      ['www.bing.com', 'www.so.com'].sort()
    );
    expect(r2.usedEngines).toEqual(['bing-html', 'so360']);

    // auto + 只开启 google-html / marginalia
    const alt = makeService(standardHandler());
    alt.service.updateConfig({ engines: engineFlags(['google-html', 'marginalia']) });
    const view = alt.service.getConfig();
    expect(view.activeChain).toEqual(['google-html', 'marginalia']);
    const r3 = await alt.service.search({ query: 'alt engines', fetchPages: 0 });
    expect(alt.calls.map((c) => c.url.hostname).sort()).toEqual(['marginalia-search.com', 'www.google.com'].sort());
    expect(r3.usedEngines).toEqual(['google-html', 'marginalia']);
    expect(r3.results.map((r) => r.url)).toEqual([
      'https://google-target.example/a',
      'https://marginal.example/page',
      'https://shared.example/doc',
    ]);
    expect(r3.provider).toBe('google-html');

    // 已关闭的 bing 不发请求
    const noBing = makeService(standardHandler());
    noBing.service.updateConfig({ engines: engineFlags(['duckduckgo', 'mojeek']) });
    await noBing.service.search({ query: 'skip bing', fetchPages: 0 });
    expect(noBing.calls.some((c) => c.url.hostname === 'www.bing.com')).toBe(false);
  });

  test('新增引擎：Bing 网页版 / 百度 / 360 发出各自查询参数并正确解析', async () => {
    const bing = makeService(standardHandler());
    bing.service.updateConfig({ mode: 'bing-html' });
    const r1 = await bing.service.search({ query: 'bing q', freshness: 'week', maxResults: 4, fetchPages: 0 });
    expect(r1.provider).toBe('bing-html');
    expect(r1.usedEngines).toEqual(['bing-html']);
    expect(bing.calls).toHaveLength(1);
    const u1 = bing.calls[0].url;
    expect(u1.hostname).toBe('www.bing.com');
    expect(u1.searchParams.get('format')).toBeNull();
    expect(u1.searchParams.get('q')).toBe('bing q');
    expect(u1.searchParams.get('count')).toBe('10');
    expect(u1.searchParams.get('filters')).toBe('ex1:"ez2"');
    expect(r1.results.map((r) => r.url)).toEqual(['https://bing-one.example/doc', 'https://shared.example/doc']);

    const baidu = makeService(standardHandler());
    baidu.service.updateConfig({ mode: 'baidu' });
    const r2 = await baidu.service.search({ query: '百度 查询', maxResults: 5, fetchPages: 0 });
    expect(r2.provider).toBe('baidu');
    expect(r2.usedEngines).toEqual(['baidu']);
    const u2 = baidu.calls[0].url;
    expect(u2.hostname).toBe('www.baidu.com');
    expect(u2.searchParams.get('wd')).toBe('百度 查询');
    expect(u2.searchParams.get('rn')).toBe('10');
    expect(u2.searchParams.get('ie')).toBe('utf-8');
    expect(r2.results.map((r) => r.url)).toEqual(['https://baidu-one.example/a', 'https://shared.example/doc']);

    const so360 = makeService(standardHandler());
    so360.service.updateConfig({ mode: 'so360' });
    const r3 = await so360.service.search({ query: '360 查询', fetchPages: 0 });
    expect(r3.provider).toBe('so360');
    expect(r3.usedEngines).toEqual(['so360']);
    const u3 = so360.calls[0].url;
    expect(u3.hostname).toBe('www.so.com');
    expect(u3.searchParams.get('q')).toBe('360 查询');
    expect(r3.results.map((r) => r.url)).toEqual(['https://so-one.example/a', 'https://shared.example/doc']);
  });

  test('新引擎遇反爬/验证页时给出明确失败原因（不再误报“无可用结果”）', async () => {
    const blocked = makeService(() =>
      response(200, '<html><head><title>百度安全验证</title></head><body>请完成安全验证</body></html>', {
        'content-type': 'text/html; charset=utf-8',
      })
    );
    blocked.service.updateConfig({ mode: 'baidu' });
    const err = (await blocked.service.search({ query: 'q', fetchPages: 0 }).catch((e: unknown) => e)) as WebSearchError;
    expect(err.code).toBe('all_failed');
    expect(err.message).toContain('百度 返回了反爬/验证页面');

    const ok = makeService(standardHandler());
    ok.service.updateConfig({ mode: 'bing-html' });
    const res = await ok.service.search({ query: 'q', fetchPages: 0 });
    expect(res.results.length).toBeGreaterThan(0);
  });
});

describe('WebSearchService 参数映射、站点过滤、正文抓取、并发超时与熔断', () => {
  function engineFlags(on: string[]): Record<string, boolean> {
    return Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, on.includes(e)])) as Record<string, boolean>;
  }

  test('freshness 映射：DDG df / Brave 网页版 tf / Google tbs；Mojeek 不传时间过滤', async () => {
    const ddg = makeService(standardHandlerFor(['duckduckgo']));
    ddg.service.updateConfig({ engines: engineFlags(['duckduckgo']) });
    const r1 = await ddg.service.search({ query: 'fresh', freshness: 'week', fetchPages: 0 });
    expect(r1.provider).toBe('duckduckgo');
    expect(ddg.calls).toHaveLength(1);
    expect(ddg.calls[0].url.searchParams.has('df')).toBe(false);
    expect(ddg.calls[0].body).toBe('q=fresh&df=w');
    expect(ddg.calls[0].method).toBe('POST');

    const brave = makeService(standardHandlerFor(['brave-html']));
    brave.service.updateConfig({ engines: engineFlags(['brave-html']) });
    const r2 = await brave.service.search({ query: 'fresh', freshness: 'day', fetchPages: 0 });
    expect(r2.provider).toBe('brave-html');
    expect(brave.calls[0].url.hostname).toBe('search.brave.com');
    expect(brave.calls[0].url.searchParams.get('q')).toBe('fresh');
    expect(brave.calls[0].url.searchParams.get('tf')).toBe('pd');

    const google = makeService(standardHandlerFor(['google-html']));
    google.service.updateConfig({ engines: engineFlags(['google-html']) });
    const r3 = await google.service.search({ query: 'fresh', freshness: 'week', maxResults: 4, fetchPages: 0 });
    expect(r3.provider).toBe('google-html');
    expect(google.calls[0].url.searchParams.get('tbs')).toBe('qdr:w');
    expect(google.calls[0].url.searchParams.get('num')).toBe('10');

    const mojeek = makeService(standardHandlerFor(['mojeek']));
    mojeek.service.updateConfig({ engines: engineFlags(['mojeek']) });
    await mojeek.service.search({ query: 'fresh', freshness: 'year', fetchPages: 0 });
    expect(mojeek.calls[0].url.searchParams.get('q')).toBe('fresh');
    expect([...mojeek.calls[0].url.searchParams.keys()].sort()).toEqual(['q']);
  });

  test('站点过滤：追加 site: 查询；过滤后为空的来源算失败，其它来源仍可用并保留子域名排除后缀伪装', async () => {
    const { service, calls } = makeService((req) => {
      const host = req.url.hostname;
      if (host === 'www.bing.com') return xmlResponse(BING_OTHER_ONLY);
      if (host === 'html.duckduckgo.com') {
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
    service.updateConfig({ engines: engineFlags(['bing-rss', 'duckduckgo']) });
    const res = await service.search({ query: 'needle', site: '*.Example.COM', maxResults: 5, fetchPages: 0 });
    expect(res.provider).toBe('duckduckgo');
    expect(res.usedEngines).toEqual(['duckduckgo']);
    expect(res.fallback).toBe(true);
    const bingCall = calls.find((c) => c.url.hostname === 'www.bing.com')!;
    expect(bingCall.url.searchParams.get('q')).toBe('needle site:example.com');
    const ddgCall = calls.find((c) => c.url.hostname === 'html.duckduckgo.com')!;
    expect(ddgCall.body).toBe('q=needle%20site%3Aexample.com');
    expect(res.results).toEqual([
      {
        title: 'Hit',
        url: 'https://www.example.com/hit',
        snippet: 'hit snippet',
        source: 'duckduckgo',
        sources: ['duckduckgo'],
        rrfScore: expect.any(Number),
      },
    ]);
    expect(res.attempts[0].engine).toBe('bing-rss');
    expect(res.attempts[0].error).toContain('没有来自 example.com 的结果');

    // 已含 site: 的查询不重复追加
    const callsBefore = calls.length;
    const again = await service.search({ query: 'needle site:example.com', site: 'example.com', fetchPages: 0 });
    expect(again.query).toBe('needle site:example.com');
    expect(calls[callsBefore].url.searchParams.get('q')).toBe('needle site:example.com');

    for (const bad of ['https://example.com/path', 'example.com/path', 'exa mple.com', 'localhost']) {
      const tool = await service.searchTool({ query: 'x', site: bad });
      expect(tool.success).toBe(false);
      expect(tool.error).toContain('site 必须是合法域名');
    }
  });

  test('查询/参数校验：空 query、超长 query 截断、非法数字与 freshness', async () => {
    const { service, calls } = makeService(standardHandlerFor(['bing-rss']));
    service.updateConfig({ engines: engineFlags(['bing-rss']) });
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

  test('自动正文抓取：fetchPages=1 只抓首条，结果附摘录并标注不可信；抓取失败不拖垮搜索', async () => {
    const { service, calls } = makeService((req) => {
      const host = req.url.hostname;
      if (host === 'www.bing.com') return xmlResponse(BING_XML);
      if (host === 'www.example.com') return response(200, PAGE_HTML, { 'content-type': 'text/html; charset=utf-8' });
      if (host === 'other.org') return response(404, '<html>missing</html>', { 'content-type': 'text/html' });
      throw new Error(`unexpected ${req.url.href}`);
    });
    service.updateConfig({ engines: engineFlags(['bing-rss']) });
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
    expect(tool.metadata).toMatchObject({ fetchedPages: 1, resultCount: 2 });
  });

  test('多源并发执行：单个源超时不拖慢其它源；全部超时报 all_failed；外部中止迅速返回 aborted', async () => {
    const timeoutService = makeService((req) => {
      if (req.url.hostname === 'www.bing.com') return new Promise<WebTransportResponse>(() => {});
      if (req.url.hostname === 'html.duckduckgo.com') return response(200, DDG_HTML, { 'content-type': 'text/html' });
      throw new Error(`unexpected ${req.url.href}`);
    });
    timeoutService.service.updateConfig({ timeoutMs: 1000, engines: engineFlags(['bing-rss', 'duckduckgo']) });
    const started = Date.now();
    const res = await timeoutService.service.search({ query: 'slow', fetchPages: 0 });
    const elapsed = Date.now() - started;
    expect(res.usedEngines).toEqual(['duckduckgo']);
    expect(res.fallback).toBe(true);
    expect(res.attempts[0]).toMatchObject({ engine: 'bing-rss', ok: false });
    expect(res.attempts[0].error).toContain('请求超时（1.0 秒）');
    // 并发：两个源同时在跑，总耗时应接近单源超时（而不是 2 倍）
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(1800);

    // 两个源都挂起：整体 all_failed，且同样只等一个超时窗口
    const allHang = makeService(() => new Promise<WebTransportResponse>(() => {}));
    allHang.service.updateConfig({ timeoutMs: 1000, engines: engineFlags(['bing-rss', 'mojeek']) });
    const startedAll = Date.now();
    await expect(allHang.service.search({ query: 'hang', fetchPages: 0 })).rejects.toMatchObject({ code: 'all_failed' });
    expect(Date.now() - startedAll).toBeLessThan(1800);

    // 外部中止：等待中的搜索迅速以 aborted 结束
    const hanging = makeService(() => new Promise<WebTransportResponse>(() => {}));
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

  test('熔断：连续失败达到阈值后跳过该引擎（不发请求），冷却后恢复；testConnection 绕过熔断与缓存', async () => {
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
    service.updateConfig({ engines: engineFlags(['bing-rss', 'duckduckgo', 'wikipedia', 'brave-html', 'mojeek']) });
    for (let i = 0; i < 3; i += 1) {
      await expect(service.search({ query: 'q', fetchPages: 0 })).rejects.toMatchObject({ code: 'all_failed' });
    }
    // 3 轮 × 每轮 6 个请求（bing 1 + ddg 2 + wiki 1 + brave 1 + mojeek 1）
    expect(calls.length).toBe(18);
    for (const engine of ['bing-rss', 'duckduckgo', 'wikipedia', 'brave-html', 'mojeek']) {
      expect(breaker.isOpen(engine, now)).toBe(true);
    }

    const skipped = (await service.search({ query: 'q', fetchPages: 0 }).catch((e: unknown) => e)) as WebSearchError;
    expect(skipped.code).toBe('all_failed');
    expect(skipped.message).toContain('熔断');
    expect(calls.length).toBe(18);
    const skippedTool = await service.searchTool({ query: 'q', fetchPages: 0 });
    expect(skippedTool.success).toBe(false);
    expect(skippedTool.error).toContain('熔断');
    expect(calls.length).toBe(18);

    // testConnection 绕过熔断仍会真实请求（全部 503 → ok:false，但调用数增加 6）
    const tcFail = await service.testConnection({ query: 'probe' });
    expect(tcFail.ok).toBe(false);
    expect(tcFail.error).toContain('所有联网搜索来源均未成功');
    expect(tcFail.provider).toBeNull();
    expect(calls.length).toBe(24);

    // 冷却 60 秒后恢复；Bing 健康 → 成功并清零自身熔断
    now += 60_000;
    healthy = true;
    const callsBefore = calls.length;
    const res = await service.search({ query: 'q', fetchPages: 0 });
    expect(res.provider).toBe('bing-rss');
    expect(res.usedEngines).toEqual(['bing-rss']);
    expect(res.attempts.map((a) => [a.engine, a.ok])).toEqual([
      ['bing-rss', true],
      ['duckduckgo', false],
      ['wikipedia', false],
      ['brave-html', false],
      ['mojeek', false],
    ]);
    expect(calls.length).toBe(callsBefore + 6);
    expect(breaker.isOpen('bing-rss', now)).toBe(false);
    const health = service.engineHealth();
    expect(health.find((h) => h.engine === 'bing-rss')).toMatchObject({ open: false, failures: 0, lastError: null });
    expect(health.find((h) => h.engine === 'duckduckgo')).toMatchObject({ open: false, failures: 1 });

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

describe('WebSearchService 知识库缓存（可注入 SearchCacheBackend）', () => {
  interface CacheEntry {
    entryId: string;
    createdAt: number;
    lastVerifiedAt: number | null;
    results: any[];
  }

  function makeCacheBackend() {
    const map = new Map<string, CacheEntry>();
    let seq = 0;
    const keyOf = (input: { query: string; site?: string; freshness?: string }) =>
      `${input.query}|${input.site ?? ''}|${input.freshness ?? ''}`;
    const backend = {
      lookupCache: jest.fn((input: { query: string; site?: string; freshness?: string }, _nowMs: number) => {
        return map.get(keyOf(input)) ?? null;
      }),
      saveCache: jest.fn(
        (input: { query: string; site?: string; freshness?: string; provider: string; results: any[] }, nowMs: number) => {
          const entryId = `entry-${++seq}`;
          map.set(keyOf(input), { entryId, createdAt: nowMs, lastVerifiedAt: null, results: input.results });
          return entryId;
        }
      ),
      markCacheHit: jest.fn(),
    };
    return { backend, map, keyOf };
  }

  function makeCachedService(nowRef: { value: number }) {
    const cache = makeCacheBackend();
    const { service, calls } = makeService(
      (req) => {
        if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
        throw new Error(`unexpected ${req.url.href}`);
      },
      { cache: cache.backend, now: () => nowRef.value, resolver: resolveAll() }
    );
    service.updateConfig({
      engines: Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, e === 'bing-rss'])) as any,
    });
    return { service, calls, cache };
  }

  test('首次在线搜索后写入缓存；再次搜索命中缓存直接返回并标注 cached/cacheAgeDays，不再发请求', async () => {
    const nowRef = { value: 1_700_000_000_000 };
    const { service, calls, cache } = makeCachedService(nowRef);
    const first = await service.search({ query: 'cache me', fetchPages: 0 });
    expect(first.cached).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(cache.backend.saveCache).toHaveBeenCalledTimes(1);
    const saved = cache.backend.saveCache.mock.calls[0][0];
    expect(saved).toMatchObject({ query: 'cache me', provider: 'bing-rss' });
    expect(saved.freshness).toBeUndefined();
    expect(saved.results.map((r: any) => r.url)).toEqual([
      'https://www.example.com/page?utm_source=bing&x=1',
      'https://other.org/b',
    ]);

    const second = await service.search({ query: 'cache me', fetchPages: 0 });
    expect(second.cached).toBe(true);
    expect(second.cacheAgeDays).toBe(0);
    expect(second.results.map((r) => r.url)).toEqual([
      'https://www.example.com/page?utm_source=bing&x=1',
      'https://other.org/b',
    ]);
    expect(second.usedEngines).toEqual(['bing-rss']);
    expect(second.provider).toBe('bing-rss');
    expect(second.attempts).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(cache.backend.lookupCache).toHaveBeenCalled();
    expect(cache.backend.markCacheHit).toHaveBeenCalledWith('entry-1', nowRef.value);

    const tool = await service.searchTool({ query: 'cache me', fetchPages: 0 });
    expect(tool.success).toBe(true);
    expect(tool.result).toContain('命中知识库缓存');
    expect(tool.metadata).toMatchObject({ cached: true, cacheAgeDays: 0 });
  });

  test('freshness=day/week 强制在线；useCache=false 也跳过缓存；site 参与缓存键', async () => {
    const nowRef = { value: 1_700_000_000_000 };
    const { service, calls, cache } = makeCachedService(nowRef);
    await service.search({ query: 'cache me', fetchPages: 0 });
    expect(calls).toHaveLength(1);

    const day = await service.search({ query: 'cache me', freshness: 'day', fetchPages: 0 });
    expect(day.cached).toBeUndefined();
    expect(calls).toHaveLength(2);
    const week = await service.search({ query: 'cache me', freshness: 'week', fetchPages: 0 });
    expect(week.cached).toBeUndefined();
    expect(calls).toHaveLength(3);

    const noCache = await service.search({ query: 'cache me', fetchPages: 0, useCache: false });
    expect(noCache.cached).toBeUndefined();
    expect(calls).toHaveLength(4);

    // 工具入口同样尊重 useCache=false（web_search schema 已暴露该参数）
    const toolNoCache = await service.searchTool({ query: 'cache me', fetchPages: 0, useCache: false });
    expect(toolNoCache.success).toBe(true);
    expect(toolNoCache.metadata?.cached).toBeUndefined();
    expect(calls).toHaveLength(5);

    // 未命中 site 维度缓存 → 在线；写入后同一 site 组合可命中
    const siteFirst = await service.search({ query: 'cache me', site: 'other.org', fetchPages: 0 });
    expect(siteFirst.cached).toBeUndefined();
    expect(cache.backend.saveCache.mock.calls[cache.backend.saveCache.mock.calls.length - 1][0]).toMatchObject({
      query: 'cache me',
      site: 'other.org',
    });
    // site 过滤后只有 other.org/b（example.com 被过滤），该结果无 site 冲突可再次命中
    const siteSecond = await service.search({ query: 'cache me', site: 'other.org', fetchPages: 0 });
    expect(siteSecond.cached).toBe(true);
    expect(siteSecond.results.map((r) => r.url)).toEqual(['https://other.org/b']);
  });

  test('cacheAgeDays 由 createdAt/lastVerifiedAt 计算；缓存后端异常按未命中处理且不影响搜索', async () => {
    const nowRef = { value: 1_700_000_000_000 };
    const { service, calls, cache } = makeCachedService(nowRef);
    cache.map.set('seeded||', {
      entryId: 'seeded',
      createdAt: nowRef.value - 5 * 86_400_000,
      lastVerifiedAt: null,
      results: [
        { title: 'Seeded', url: 'https://seeded.example/a', snippet: 'from cache', source: 'bing-rss', sources: ['bing-rss'] },
      ],
    });
    const fromCreated = await service.search({ query: 'seeded', fetchPages: 0 });
    expect(fromCreated.cached).toBe(true);
    expect(fromCreated.cacheAgeDays).toBe(5);
    expect(fromCreated.results[0]).toMatchObject({ title: 'Seeded', source: 'bing-rss', sources: ['bing-rss'] });

    cache.map.set('reverified||', {
      entryId: 'reverified',
      createdAt: nowRef.value - 9 * 86_400_000,
      lastVerifiedAt: nowRef.value - 2 * 86_400_000,
      results: [{ title: 'Re', url: 'https://re.example/a', snippet: '', source: 'bing-rss' }],
    });
    const fromVerified = await service.search({ query: 'reverified', fetchPages: 0 });
    expect(fromVerified.cacheAgeDays).toBe(2);

    // 后端抛错：lookupCache 失败按未命中在线搜索；saveCache / markCacheHit 失败不影响返回
    const broken = {
      lookupCache: jest.fn(() => {
        throw new Error('db down');
      }),
      saveCache: jest.fn(() => {
        throw new Error('db down');
      }),
      markCacheHit: jest.fn(() => {
        throw new Error('db down');
      }),
    };
    const { service: s2, calls: c2 } = makeService(
      (req) => {
        if (req.url.hostname === 'www.bing.com') return xmlResponse(BING_XML);
        throw new Error(`unexpected ${req.url.href}`);
      },
      { cache: broken, now: () => nowRef.value }
    );
    s2.updateConfig({ engines: Object.fromEntries(WEB_SEARCH_ENGINES.map((e) => [e, e === 'bing-rss'])) as any });
    const res = await s2.search({ query: 'broken cache', fetchPages: 0 });
    expect(res.cached).toBeUndefined();
    expect(res.results).toHaveLength(2);
    expect(c2).toHaveLength(1);

    // service 的两次搜索都命中缓存，未发任何真实请求
    expect(calls).toHaveLength(0);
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

  test('分级恢复：429/5xx 有限退避重试后成功并记录重试次数；404 不重试', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const transport: WebTransport = {
      request: jest.fn(async () => {
        attempts += 1;
        if (attempts === 1) return response(429, 'slow down');
        if (attempts === 2) return response(503, 'down');
        return response(200, '<html><body><p>Recovered content</p></body></html>', { 'content-type': 'text/html' });
      }),
    };
    const page = await fetchReadablePage('https://example.com/retry', {
      transport,
      resolver: resolveAll(),
      timeoutMs: 5000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(page.retries).toBe(2);
    expect(page.text).toContain('Recovered content');
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([300, 600]);

    // 404 不重试：只请求一次
    const notFound = makeTransport(() => response(404, 'missing'));
    const err404 = (await fetchReadablePage('https://example.com/none', {
      transport: notFound.transport,
      resolver: resolveAll(),
      sleep: async () => {},
    }).catch((e: unknown) => e)) as WebSearchError;
    expect(err404.code).toBe('http_error');
    expect(notFound.calls).toHaveLength(1);
    expect(err404.meta).toMatchObject({ stage: 'fetch', status: 404, retryable: false });
  });

  test('分级恢复：重试耗尽给出结构化降级错误（code/meta/重试次数/建议）', async () => {
    const sleeps: number[] = [];
    const broken = makeTransport(() => response(503, 'down'));
    const err = (await fetchReadablePage('https://example.com/down', {
      transport: broken.transport,
      resolver: resolveAll(),
      timeoutMs: 5000,
      maxRetries: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }).catch((e: unknown) => e)) as WebSearchError;
    expect(err).toBeInstanceOf(WebSearchError);
    expect(err.code).toBe('http_error');
    expect(err.message).toContain('目标页面返回 HTTP 503');
    expect(err.message).toContain('已重试 2 次');
    expect(err.meta).toMatchObject({ stage: 'retry', status: 503, attempts: 3, retryable: true });
    expect(err.meta?.hint).toBeTruthy();
    expect(broken.calls).toHaveLength(3);
    expect(sleeps).toEqual([300, 600]);

    // 超时同样重试并结构化（hanging 传输；timeoutMs 下限 1000ms）
    const hanging = makeTransport(() => new Promise<WebTransportResponse>(() => {}));
    const to = (await fetchReadablePage('https://example.com/slow', {
      transport: hanging.transport,
      resolver: resolveAll(),
      timeoutMs: 1000,
      maxRetries: 1,
      sleep: async () => {},
    }).catch((e: unknown) => e)) as WebSearchError;
    expect(to.code).toBe('timeout');
    expect(to.meta).toMatchObject({ stage: 'retry', retryable: true });
    expect(to.message).toContain('已尝试 2 次');
    expect(hanging.calls).toHaveLength(2);
  });

  test('分级恢复：空正文/JS 渲染页面走可注入 browserFallback，成功则标注 recoveredBy', async () => {
    const emptyBody = () => response(200, '<html><body><script>app()</script><div id="root"></div></body></html>', { 'content-type': 'text/html' });
    const empty = makeTransport(emptyBody);
    const fallback = jest.fn(async (_url: string, _opts?: any) => ({
      text: 'Rendered by browser',
      title: 'SPA Title',
      finalUrl: 'https://example.com/app',
    }));
    const page = await fetchReadablePage('https://example.com/app', {
      transport: empty.transport,
      resolver: resolveAll(),
      browserFallback: fallback,
      sleep: async () => {},
    });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback.mock.calls[0][0]).toBe('https://example.com/app');
    expect(page).toMatchObject({
      recoveredBy: 'browser',
      text: 'Rendered by browser',
      title: 'SPA Title',
      url: 'https://example.com/app',
    });
    expect(formatFetchedPage(page)).toContain('浏览器兜底渲染恢复');

    // 兜底抛错 → 结构化降级错误（说明尝试过浏览器兜底）
    const failing = jest.fn(async (_url: string): Promise<never> => {
      throw new Error('cdp connect refused');
    });
    const err = (await fetchReadablePage('https://example.com/app', {
      transport: empty.transport,
      resolver: resolveAll(),
      browserFallback: failing,
      sleep: async () => {},
    }).catch((e: unknown) => e)) as WebSearchError;
    expect(err.code).toBe('empty_page');
    expect(err.message).toContain('浏览器兜底也未取到正文');
    expect(err.message).toContain('cdp connect refused');
    expect(err.meta).toMatchObject({ stage: 'browser' });
    expect(err.meta?.hint).toBeTruthy();

    // 未注入兜底：结构化错误并提示改用其它来源
    const noFallback = (await fetchReadablePage('https://example.com/app', {
      transport: empty.transport,
      resolver: resolveAll(),
      sleep: async () => {},
    }).catch((e: unknown) => e)) as WebSearchError;
    expect(noFallback.code).toBe('empty_page');
    expect(noFallback.message).toContain('页面没有可读的文本内容');
    expect(noFallback.meta).toMatchObject({ stage: 'parse', attempts: 1 });
    expect(noFallback.meta?.hint).toContain('改用其他来源');
  });

  test('分级恢复：JS 骨架页保留少量原文，有兜底时优先兜底；安全边界不因兜底放宽', async () => {
    const shellBody = () =>
      response(
        200,
        '<html><head><title>Shell</title></head><body><div id="app"></div><script src="/a.js"></script>Enable JavaScript to continue.</body></html>',
        { 'content-type': 'text/html' }
      );
    const t1 = makeTransport(shellBody);
    const plain = await fetchReadablePage('https://example.com/shell', {
      transport: t1.transport,
      resolver: resolveAll(),
      sleep: async () => {},
    });
    expect(plain.text).toContain('Enable JavaScript to continue.');
    expect(plain.recoveredBy).toBeUndefined();

    const t2 = makeTransport(shellBody);
    const fb = jest.fn(async (_url: string) => ({ text: 'Full rendered body', title: 'Shell', finalUrl: 'https://example.com/shell' }));
    const recovered = await fetchReadablePage('https://example.com/shell', {
      transport: t2.transport,
      resolver: resolveAll(),
      browserFallback: fb,
      sleep: async () => {},
    });
    expect(recovered).toMatchObject({ text: 'Full rendered body', recoveredBy: 'browser' });

    // 安全边界：内网/metadata 目标在进入直连前就被拒绝，兜底函数不会被调用
    const blockedFb = jest.fn(async (_url: string) => ({ text: 'should not happen', title: '', finalUrl: '' }));
    const { transport: nothing } = makeTransport(() => response(200, 'never'));
    await expect(
      fetchReadablePage('http://169.254.169.254/latest/meta-data/', {
        transport: nothing,
        resolver: resolveAll(),
        browserFallback: blockedFb,
        sleep: async () => {},
      })
    ).rejects.toMatchObject({ code: 'blocked_address' });
    expect(blockedFb).not.toHaveBeenCalled();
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
