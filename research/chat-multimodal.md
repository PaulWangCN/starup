# 对话多模态输入（图片）与语音输入调研

> 范围：OpenAI、Anthropic、Google Gemini、Ollama 四种协议，以及 ChatGPT、Claude、Gemini、Open WebUI、LibreChat、LobeHub 的公开产品/文档行为。目标是为 StarUp（本地单用户 React + TypeScript + Express + SQLite）给出一套可直接实现的方案。资料核验时间：2026-12-24；厂商限制会调整，凡带数字的默认值都应配置化。

## 0. 结论先行

1. **图片输入必须做在协议层，而不是只改输入框。** StarUp 现在 `LLMService` 的 OpenAI 分支会透传数组，但 Anthropic、Gemini 的 user 消息只取文本，Ollama 则忽略 `images`；只把图片塞进 `content` 字符串或消息表不会生效。
2. **四个协议恰好都是“文本 + 图片”块，但字段完全不同**：OpenAI 用 `content: [{type:'text'}, {type:'image_url', image_url:{url:'data:...'}}]`；Anthropic 用 `content: [{type:'image', source:{type:'base64', media_type, data}}, {type:'text'}]`；Gemini `generateContent` 用 `parts: [{text}, {inline_data:{mime_type, data}}]`；Ollama `/api/chat` 保持 `content` 字符串，另加 `images: [裸 base64]`（不要 `data:` 前缀）。
3. **图片不要放进对话消息的大 JSON，也不要把 base64 存进 SQLite。** 建议先单独上传为媒体资源拿 `mediaId`，发消息时只传 `attachmentIds`，服务端保存元数据与引用，真正调用模型时再从本地文件读取并编码。这同时绕开当前 `express.json({limit:'10mb'})` 的请求体限制，并让消息、重试、列表、备份保持轻量。
4. **模型视觉能力用三态：`supported / unsupported / unknown`。** 现有 `ModelRef.capabilities` 的 `vision` 与厂商 `/models` 解析可以复用，但多数 OpenAI 兼容服务不返回能力字段；因此 `unknown` 不能当成不支持。支持则放行；明确不支持时拦截并提示切换；未知时允许尝试但事前提示、失败后保留草稿与图片并给出明确错误，不自动改用其他模型重试。
5. **语音建议“浏览器听写 + 可配置的 OpenAI 兼容服务端转写”双通道**，但由用户显式选择模式，不在两者间静默切换。推荐交互是“录音 → 转成可编辑文字草稿 → 用户确认发送”，而不是 LobeHub 式直接把音频当消息发送：多数聊天模型并不原生接收音频，直接发音频还需要另一套模型能力判断。
6. **不要把 Web Speech API 当作离线/隐私保证。** MDN 明确标注 `SpeechRecognition` 不是 Baseline；部分浏览器（如 Chrome）默认把音频发到厂商的服务器识别。若使用浏览器模式，界面必须说明“由浏览器厂商服务识别，音频可能离开本机”；本地优先的可靠路径是让用户配置本地 Whisper 或可信的转写服务。
7. **图片与历史、上下文压缩、重试强耦合。** 聊天接口无状态，后续每一轮都会重新携带仍然保留在上下文中的历史图片；每次发送都会重新计费/占 token。必须让 token 估算、上下文压缩、重试都能识别图片：超预算时先以文字占位替换最老的图片，历史消息里的缩略图仍保留；不要让压缩摘要或 `pickDeltaText` 悄悄把当前图片丢掉。

---

## 1. StarUp 当前实现与真实缺口

| 位置 | 现状 | 影响 |
| --- | --- | --- |
| `web/src/components/chat/Composer.tsx:5-15, 43-64` | 只有受控 `textarea`；`onSend(content: string)`；`!value.trim()` 时禁用发送；回车发送且保护 IME 组合输入 | 无附件/拖拽/粘贴/语音状态；仅图片消息目前无法发送；`sending` 的草稿清空逻辑需与附件同步 |
| `web/src/components/chat/ChatPanel.tsx` → `useChat` / `web/src/api.ts` | `sendMessage(id, content: string)` → `POST /api/sessions/:id/messages {content}` | 请求结构与调用点需支持附件 ID；`hook.send` 返回值决定草稿是否保留 |
| `web/src/components/chat/MessageItem.tsx`、`web/src/types.ts` | `UiMessage` 只有 `content` 等行业字段，用户消息纯文本渲染 | 需要附件视图模型与图片网格/预览；重试、停止、resync 后附件不能丢 |
| `src/web/runner.ts:1676` 起 `sendMessage` | 强制 `typeof content === 'string'` 且 trim 非空；`store.addMessage` 后 `beginRun`；`retryLast` 复用最后一条 user 消息 | 需要允许“有图片但无文字”，校验媒体归属并原子关联；重试必须连同附件 |
| `src/core/llm/LLMService.ts:36, 242-...` | `ConversationMessage.content: string`；Anthropic/Gemini 的 user 内容仅取文本；Ollama 仅 `{role, content}`；OpenAI 会原样透传 content，但类型上仍为字符串 | 需要给请求期消息增加**可选图片 sidecar**，并在四个 builder 中分别编码；工具循环仍可保持 `content` 为字符串 |
| `src/core/llm/LLMService.ts` `streamChat` 各协议 usage 解析 | 已解析 token usage，但没有图片 token 预估 | `usage.prompt_tokens` 记账仍然可用；上下文预算必须新增图片估算，否则图片会在未触发压缩时撑爆上下文 |
| `src/web/context.ts` | `WebChatMessage = ConversationMessage & ...`；`expandStoredMessages` 只还原 `content`；`estimateChatTokens` 只数字符；压缩摘要只读文本 | 历史图片注入、token 估算、自动压缩、摘要占位都要改 |
| `src/web/store.ts` `messages` 表 | 列为 id/session_id/role/content/reasoning/tool_calls/created_at/run_id/stopped/is_error/position，无附件 | 需迁移新增媒体与关联表；消息仍是文本，便于兼容旧库和现有工具循环 |
| `src/web/providers.ts:419-456` | `remoteCapabilities` 已把 `vision:true`、`capabilities` 中的 vision/multimodal、`input_modalities`/`architecture.input_modalities` 中的 image 归一成 `'vision'`；`nonChatModel` 会过滤 whisper/tts/audio 等模型 | 可直接复用为“已知支持”来源；但大量兼容服务没有该字段，预设模型列表当前也未记录视觉能力，因此还需要手动覆盖与未知态 |
| `src/web/app.ts:173` | 全局 `express.json({limit:'10mb'})` | 图片以 base64 塞进消息 JSON 很快超过 10MB；单独的原始二进制上传路由不经过 JSON 解析器 |

另外两点容易漏掉：

- `providers.ts` 的 `remoteCapabilities` 会把提交给 `/models` 的 OpenAI 兼容数据尽量归一化，但“没有声明”不代表“不支持”；而 Gemini、Ollama 的模型目录也不保证返回视觉能力。因此视觉能力应以“本地人工覆盖 > 厂商能力字段 > 内置已知清单 > 未知”优先级合并。
- 语音转写模型（Whisper 等）目前被 `nonChatModel` 过滤，这是对的：转写应作为独立的语音服务配置，不要和聊天模型列表/默认聊天模型混在一起。

---

## 2. 成熟产品与官方文档的做法

### 2.1 四种协议的图片输入

| 协议 | 图片放在哪 | 字段/格式 | 关键限制与计费事实 |
| --- | --- | --- | --- |
| OpenAI Chat Completions | user message 的 `content` 数组 | `{"type":"image_url","image_url":{"url":"data:image/png;base64,...","detail":"auto"}}`，与 `{"type":"text","text":"..."}` 并列 | 官方 Images and vision：支持完全限定 URL、或 base64 data URL；类型 PNG/JPEG/WEBP/非动态 GIF；单请求总载荷最大 512MB、最多 1500 张图；`detail` 有 `low/high/auto`（较新模型还支持 `original`）；图片计入输入 token。对 StarUp 的兼容路由建议固定 `detail:"auto"`，不暴露高级 detail |
| Anthropic Messages | user message 的 `content` 数组 | `{"type":"image","source":{"type":"base64","media_type":"image/png","data":"..."}}`，与 `{"type":"text","text":"..."}` 并列 | 每张最大 8000×8000 px；Claude API/Google Cloud 每张 base64 ≤10MB，Bedrock ≤5MB（claude.ai 10MB）；为跨平台稳妥建议任一边 ≤3000px，或单请求 ≤20 个图片/文档块；视觉 token ≈ `ceil(width/28) × ceil(height/28)`，模型再按分辨率层级缩小。也支持 `source.type:"url"` 和 Files API，但 StarUp 首版只做 base64 |
| Gemini `generateContent` | `contents[].parts` 数组 | `{"inline_data":{"mime_type":"image/png","data":"..."}}`，与 `{"text":"..."}` 并列 | 官方图理解页：URL / inline base64 / File API；inline 模式整请求（文字、系统指令、inline 字节合计）≤20MB，超过应走 File API；支持 PNG/JPEG/WEBP/HEIC/HEIF；单请求最多 3600 张图；两维都 ≤384px 时 258 tokens，否则切 768×768 tile，每 tile 258 tokens（crop unit ≈ `floor(min(w,h)/1.5)`，例 960×540 → 6 tiles）；Gemini 3 另可用 `media_resolution` 限制视觉 token |
| Ollama `/api/chat` | 同级 `images` 字段 | `{"role":"user","content":"...","images":["<裸 base64>"]}`；SDK 可传文件路径但 HTTP API 要 base64 | 不需要 `data:image/...;base64,` 前缀；仅支持视觉的模型可用；文本仍在 `content`，不是 OpenAI 式数组 |

**Gemini 文档版本细节**：截至核验日，Gemini 官方图理解页的主示例已改用 Interactions API（`input: [{type:'image', data, mime_type}]`），而 StarUp 调用的是 `generateContent` 流式端点。实现时应使用 `inline_data`（REST JSON 的 snake_case；JS SDK 里对应 `inlineData`），不要照抄 Interactions API 的顶层 `input` / `mime_type` 形态。Gemini 的 `streamGenerateContent?alt=sse` 流式只影响返回，不影响请求中的 parts 结构。

### 2.2 产品层做法与可借鉴点

| 产品 | 图片上传与能力判断 | 语音输入 | 可借鉴 / 不照搬 |
| --- | --- | --- | --- |
| Open WebUI | 模型编辑器有独立 **Vision** 开关，且注明“需要视觉基础模型”；打开后 PNG/JPEG/WebP/GIF 栅格图直接作为图片输入，SVG 作为文档走 File Upload；关闭时工具返回的图片只以 `[image]` 提示到达模型 | STT 可选本地 Whisper（默认）、浏览器 Web Speech、托管转写服务；支持自托管且实现 OpenAI 兼容 `/v1/audio/transcriptions` 的服务；文档明确说明上传转写时涉及服务端录音存储 | 值得借鉴：视觉/音频输入是模型能力开关，不是所有模型盲发；图片、文档、音频分流处理。StarUp 首版不做文档上传与直接音频输入，避免范围膨胀 |
| LibreChat | 输入框 `+` 附件菜单和拖拽；可把支持图片/音频/视频/PDF 的模型直接接收，其他文件走 Upload as Text；文件库可管理上传项 | 默认用浏览器内置语音引擎，零配置；配置服务器 STT 后额外出现 External engine；每个服务一次配置一个 STT 提供方 | 值得借鉴：浏览器引擎零配置 + 服务端引擎可切换。StarUp 本地单用户不需要用户/文件库体系，保留“图片随消息、媒体按引用清理”即可 |
| LobeHub | 只有选中支持视觉的模型时才显示图片上传按钮；支持拖拽多图；JPEG/JPG/PNG/WebP/静态 GIF/BMP；单图约最大 20MB、推荐 5MB 以内，大图自动压缩 | 语音按钮是录音后直接作为语音消息发送；其文档明确说明目前不支持转写为可编辑文本 | 视觉入口的显隐可借鉴；20MB/自动压缩是其服务端和客户端配套能力，StarUp 首版不必复制。语音部分**不照搬**：StarUp 应输出可编辑文字草稿，兼容现有纯文本聊天与工具循环 |
| ChatGPT / Claude / Gemini 网页版 | 均采用输入框附件/粘贴/拖拽，发送前在聊天气泡中显示缩略图，错误时保留待发送内容 | 各产品语音入口是独立的多模态/实时栈，不能从网页版行为反推 Web Speech API 可直接做到同样体验 | 只借鉴输入体验；协议层以上表官方文档为准 |

**对 StarUp 的直接启示**：Open WebUI 与 LibreChat 的成熟做法都证明“浏览器听写”和“服务端转写”是两条不同链路，前者零部署但受浏览器实现约束，后者一致性好但要配置。StarUp 应显式建模为两种模式，而不是写一个 `web speech → 失败自动调 whisper` 的隐式降级：Web Speech API 不把原始录音交给页面，失败时页面没有音频可以转投服务端，只能让用户重录。

---

## 3. 推荐方案：图片输入

### 3.1 模型能力与交互策略

**能力来源**（优先级从高到低）：

1. 用户在模型页的显式覆盖：`visionOverride: true | false`（持久化在模型配置里，适用于厂商不返回能力、或覆盖过时清单）。
2. 模型 `capabilities` 包含 `vision`（复用 `ModelRef.capabilities` 与 `/models` 解析结果）。
3. 内置模型能力清单中明确已知的视觉模型（只作为初始提示，标记来源；不把“没收录”当不支持）。
4. 其余为 `unknown`。

```ts
type VisionCapability = 'supported' | 'unsupported' | 'unknown';

function visionCapability(model: ModelRef): VisionCapability {
  if (model.visionOverride === true) return 'supported';
  if (model.visionOverride === false) return 'unsupported';
  return model.capabilities?.includes('vision') ? 'supported' : 'unknown';
}
```

> 如果不想改 `ModelRef`，也可把覆盖存在模型配置的 `capabilityOverrides.vision`；关键是覆盖值必须在 `/models` 刷新合并后仍保留，且不覆盖厂商原始 `capabilities`。

**三种状态的界面策略**：

| 状态 | 图片按钮 / 粘贴 / 拖拽 | 发送前提示 | 服务端上游拒绝时 |
| --- | --- | --- | --- |
| `supported` | 正常可用 | 无 | 按普通请求错误展示，不自动改模型 |
| `unsupported` | 图片按钮禁用并显示原因；粘贴/拖入图片不静默吞掉，提示“当前模型不支持图片输入，请切换到支持视觉的模型”；保留已输入文字 | 若切换模型后草稿里残留图片：显示横幅，禁用发送直到切回支持视觉的模型或移除图片；**不要**悄悄剥掉图片只发文字 | 无需请求即可拦截；服务端也以同样规则兜底 |
| `unknown` | 允许上传；按钮有“未确认支持图片”的轻提示（非阻断） | 首次/每次带图发送时，在输入区下方提示“当前模型未声明图片能力；若模型拒绝，请切换模型或移除图片” | 保留草稿与附件，展示明确错误和模型切换入口；仅对可确认的“不支持图片”错误记一个**运行时提示**，不因一次任意 400 就永久写入“不支持”；不自动重试其他模型 |

**失败后保留草稿**：`onSend` 只有在服务端接受消息后才清空文字和附件。若请求入队后流式阶段失败，用户消息气泡保留图片，重试/重新生成继续携带原附件；输入区是否恢复由现有失败路径决定，但不得丢图。不要把图片转成一段“[图片]”纯文字发给不支持视觉的模型——那会让用户误以为模型看过图。

**附件入口**：

- `+` 图片按钮（隐藏的 `input[type=file][accept="image/png,image/jpeg,image/webp"][multiple]`），发送前支持逐张移除。
- 粘贴：`onPaste` 读取 `clipboardData.files` / `items` 里的 `image/*`，保留同时粘贴的文字；不要把剪贴板的 `text/html` 当图片。仅粘贴图片时加入附件列表，不直接发送。
- 拖拽：在输入区（或明确的聊天拖放区）注册 `dragenter/dragover/dragleave/drop`，`preventDefault` 并显示“松开添加图片”遮罩；离开页面不拦截，避免浏览器打开图片。多文件按顺序加入。
- 移动端可选 `accept="image/*"` 触发拍照，但服务端仍按同一 MIME 白名单校验。
- 上传中/失败状态在缩略图上显示进度/重试/移除；**全部上传完成前禁用发送**，避免消息引用不存在的媒体。

### 3.2 文件限制与格式（建议默认值）

这些是 StarUp 产品默认，不是厂商保证；放到设置里可调，服务端为最终裁决者：

| 项 | 建议默认 | 理由 |
| --- | --- | --- |
| 接收格式 | `image/png`、`image/jpeg`、`image/webp` | 四种协议都覆盖；Anthropic 不接收 GIF 动态图，OpenAI 只收非动态 GIF，首版收窄最稳 |
| GIF/HEIC/SVG/BMP | 明确拒绝并给出可执行的提示（如“请截图或另存为 PNG/JPEG/WebP”）；不要假装支持 | SVG 可携带脚本，作为 `<img>` 服务相对安全但直接打开有 XSS 风险，需清洗或直接不收；HEIC 浏览器/协议支持不一致；BMP 非四协议通用；GIF 仅静态帧且需判断动画，首版不值得做 |
| 单图大小 | 原始字节 ≤ 6 MiB | base64 后约 8 MiB，低于 Anthropic API 10MB(base64) 上限；也给 4 张图/请求留余量 |
| 单条消息 | 最多 4 张，原始总字节 ≤ 12 MiB | 兼顾产品体验与兼容服务请求体上限；不是所有 OpenAI 兼容网关都接受 512MB |
| 尺寸 | 最长边 ≤ 4096 px 可上传；>3000 px 提示可能被模型缩小/多图受限；单边 >8000 px 或解码失败拒绝 | Claude 对跨平台稳妥建议 ≤3000px；Gemini/OpenAI 对大图自动缩放或切 tile。StarUp 首版不隐式把截图转成 JPEG，以免 OCR/小字画质下降 |
| 非图片 | 拒绝；不自动把 PDF/文本混入图片入口 | 范围聚焦；后续若做文档上传另设 `kind:'document'` |

**像素与元数据注意**：

- 服务端只信自己校验过的类型与尺寸：读取文件魔数（PNG/JPEG/WebP 头）并解析宽高；不能只信浏览器传来的 `mimeType` 和文件名。图片解码库（如 `sharp` 或轻量尺寸解析）二选一，且必须有像素/解码上限，防解压炸弹；如果引入 `sharp`，也便于统一转码与去 EXIF。
- 首版保留原图字节，意味着照片里的 EXIF/GPS 会随图发送给模型供应商。若产品定位强调隐私，二期提供“发送前移除元数据/压缩照片”选项（会重新编码，截图默认不自动开启）；界面应明确当前是原图。
- 不做自动压缩能减少首版复杂度，但 UI 要在超限时告诉用户超了多少，而不是只报“上传失败”。

### 3.3 媒体上传、存储与引用

**上传接口**（原始二进制，不用 base64 JSON）：

```http
POST /api/media
Content-Type: image/png | image/jpeg | image/webp   # 原始文件字节，流式写入临时文件
X-StarUp-Filename: <encodeURIComponent(originalName)>   # 仅展示用，不参与路径
```

成功返回：

```json
{
  "media": {
    "id": "med_01J...",
    "kind": "image",
    "mimeType": "image/png",
    "sizeBytes": 184320,
    "width": 1440,
    "height": 900,
    "filename": "截图 2026-12-24.png",
    "url": "/api/media/med_01J..."
  }
}
```

- 为路由单独挂 `express.raw({ type: ['image/png','image/jpeg','image/webp'], limit: '6mb' })`；它不经过全局 JSON 解析器，也不受 10MB JSON 限制。
- 先落到 StarUp 数据目录（如 `<dataRoot>/media/tmp/`）并校验，成功后原子 rename 到 `<dataRoot>/media/<id>.<ext>`；不要把用户文件名拼进路径；数据库只存相对标识与元数据。媒体目录必须纳入数据库备份/迁移说明。
- `GET /api/media/:id` 返回文件时使用数据库里的固定 `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Disposition: inline; filename*=UTF-8''...`（或 `attachment`）、`Cache-Control: private, max-age=31536000, immutable`。禁止按路径参数读任意文件，禁止回显 SVG/HTML。
- 同一文件重复上传不必强行去重；如果做 sha256 去重，要维护引用计数/不随单条消息删除共享文件。首版按独立 `media.id` 最简单。
- 未关联消息的孤儿媒体：定期清理超过 24 小时的未引用文件和临时文件；会话/消息删除后在确认引用数归零时清理。写入和引用要尽量在事务里完成，失败的文件不影响消息。
- 隐私：媒体是本地文件但不是密文；若用户备份数据库，要一并知道媒体目录位置。API 不记录请求体；日志只记 id/大小/耗时。

**消息发送接口**（向后兼容）：

```http
POST /api/sessions/:id/messages
Content-Type: application/json

{
  "content": "这张报错截图里是什么问题？",
  "attachmentIds": ["med_01J..."],
  "clientMessageId": "客户端幂等 ID，可选"
}
```

- `content` 与 `attachmentIds` 至少一个有效；`content` 允许空字符串但非空时要保持现有长度上限并 trim；仍保留纯文本旧调用方式。
- 服务端一次批量校验：媒体存在、属于当前用户/数据域、`kind==='image'`、MIME 在白名单、消息内数量/总字节不超限；之后与 user message 在同一事务中建立关联。
- `clientMessageId` 可选，用于双击/网络重试的幂等，防止同一条带图消息重复入库产生重复费用；没有也可由前端 `sending` 锁防重。
- 这个接口本身只传 ID，不传 base64；运行 `beginRun` 后，在构建模型请求时才读取媒体文件。
- 建议同步更新 `getMessagesView` / resync 返回的 `UiMessage.attachments` 与新增的 `GET /api/sessions/:id` 或消息视图；不要新增每消息一次查询的 N+1（批量按 `message_id IN (...)` 取关联和媒体元数据，按需返回 `url`）。

**建议的 SQLite 结构**（与现有 store 迁移方式一致，可保留旧 `messages.content TEXT`）：

```sql
CREATE TABLE media (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- 'image'
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  original_name TEXT,
  storage_name TEXT NOT NULL,      -- 由 id 派生的安全文件名
  sha256 TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE message_attachments (
  message_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  media_id TEXT NOT NULL,
  alt TEXT,
  PRIMARY KEY (message_id, position)
);
CREATE INDEX idx_message_attachments_media ON message_attachments(media_id);
```

不建议首版把附件 base64 放进 `messages.content` JSON：会让 SQLite 体积膨胀、列表/摘要/压缩都读到二进制，且现有上下文代码大量把 `content` 当字符串。若只想最小改动，可临时加 `attachments_json` 列存元数据（不含 base64），但长期仍推荐上面的关联表以支持清理、备份和统计。

**内部请求数据结构**：

```ts
// 持久化/接口层：仅元数据
interface ImageAttachment {
  id: string; kind: 'image';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  sizeBytes: number; width: number; height: number;
  filename?: string;
  alt?: string;
}

// LLM 请求期：可选 sidecar，不写回 ConversationMessage.content
interface ConversationMessage {
  role: string;
  content: string;
  // ... 现有 tool_calls / tool_call_id / reasoning 等字段保持不变
  images?: Array<{
    id: string;
    mimeType: string;
    base64: string;      // 仅请求期存在；不要进入日志/错误响应
    width: number;
    height: number;
  }>;
}
```

理由：`ConversationMessage.content` 在工具循环、OpenAI 兼容透传和错误处理里被大量当作字符串使用；把图片放到可选 `images` sidecar，只需改四个请求构造器和消息装配处，工具调用/工具结果/文本截断逻辑不受影响。`expandStoredMessages` 从 `UiMessage` 恢复为带元数据的消息，在真正发请求前批量读取文件并填充 `images`；UI 永远不拿 base64。也可设计成显式内容块数组，但需要改更多签名，不建议作为首版方案。

### 3.4 四种协议的具体请求形态

下面均为“一条 text + 两张图片”的 user 消息示意；`<PNG_B64>` 代表真实 base64，不应出现在日志或数据库。文本为空时省略文本块； Ollama 仍保留 `content` 字符串字段。系统/工具消息不带图片。

**OpenAI 兼容（`POST /chat/completions`，流式请求体不变）**

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "对比这两张图" },
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,<PNG_B64>", "detail": "auto" } }
  ]
}
```

- 仅当消息有 `images` 时把 `content` 从 string 变成数组；纯文本消息保持 string，兼容性最好。
- 不用可访问 URL 作为首版输入：本地 `mediaId` 不是公网 URL，且让兼容服务抓取 URL 会引入跨域/隐私/SSRF 问题。
- 对非 OpenAI 原生兼容服务，尽量只用 `image_url.url` + `detail:"auto"`；如果上游拒绝 `detail` 字段，可配置省略它。

**Anthropic（`POST /v1/messages`）**

```json
{
  "role": "user",
  "content": [
    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "<PNG_B64>" } },
    { "type": "text", "text": "对比这两张图" }
  ]
}
```

- Anthropic 会把 user content 的字符串简写和块数组都当内容；Go 实现里当前 `pickDeltaText(raw.content)` 会丢图片，必须在带 `images` 时走块分支；不能既放 image 块又额外用 `pickDeltaText` 拼纯文本重复提交。
- `media_type` 必须与实际字节匹配；服务端在构建请求前已校验。
- `tool_result` 的 content 目前是字符串/JSON；保持现状，不把用户图片塞进 tool_result。

**Gemini（`POST /models/{model}:streamGenerateContent?alt=sse`）**

```json
{
  "role": "user",
  "parts": [
    { "text": "对比这两张图" },
    { "inline_data": { "mime_type": "image/png", "data": "<PNG_B64>" } }
  ]
}
```

- `generateContent` 的 REST 字段是 `inline_data`；不要用 Interactions API 的 `{type:'image',data,mime_type}` 或 `input` 数组到这里。
- 纯文本消息继续用 `{text}` 简写；图片块放在文本之后。`role` 映射沿用现有代码；system 仍走 `systemInstruction`。
- 如未来支持大图/长历史，可升级到 File API，把图片以 `file_data`/`file_uri` 引用，避免每轮 base64 重传；首版不必。

**Ollama（`POST /api/chat`）**

```json
{
  "role": "user",
  "content": "对比这两张图",
  "images": ["<PNG_B64>", "<WEBP_B64>"]
}
```

- `images` 是裸 base64 字符串数组；不要带 `data:image/png;base64,`，不要照搬 OpenAI 的 `image_url` 块。
- 图片只应加在 user 消息上；tool 消息不带 `images`。
- Ollama 是否真正能看图取决于选中的本地模型；模型不存在视觉能力时由 Ollama 报错。StarUp 前端对 Ollama 模型多为 `unknown`，需靠未知态提示 + 报错处理，不能在服务端因为“无能力字段”直接禁止。

### 3.5 图片 token、上下文预算与压缩

这是多模态改造中最容易被“能发图”掩盖的部分。

1. **估算入口**：给 `estimateChatTokens` 增加图片项，基于每个媒体保存的 `width/height/mimeType`（无需读图片字节）：
   - Gemini：两维都 ≤384 → 258；否则按 `tile = 258 × tiles`，`unit ≈ floor(min(width,height)/1.5)`，`tiles ≈ ceil(width/unit) × ceil(height/unit)`。文档说明这是粗略公式；使用 `media_resolution` 时按限制另算。
   - Anthropic：`ceil(width/28) × ceil(height/28)`，再按目标模型的最大原生分辨率/长边可能被缩小的规则封顶；不知道模型分辨率层级时按原式估算（偏保守，不会低估）。
   - OpenAI：随模型、`detail` 与新版 patch 机制变化，不要在产品里硬编码过时的精确公式。用保守的每图估算值/可配置值，并在响应后用 `usage.prompt_tokens` 校准记账；首版 `detail:"auto"` 下建议至少按一个偏保守常量参与压缩判断，宁可早压缩。
   - Ollama：由上游模型与图像处理器决定；同样用保守值加缓冲，不做精确承诺。
2. **提前触发压缩**：当前自动压缩只按字符估算，带图消息很容易在 `estimateChatTokens` 里被算少后直接撞上下文上限。图片估算应加入同一 `estimateChatTokens`；并在窗口阈值上留安全边距（例如最小 10–15% 余量，或按模型实际 `contextWindow` 的 70–80% 触发，具体沿用团队现有策略）。历史中工具定义也占 token，不要只算消息。
3. **历史图片按预算裁剪，而不是全部无脑重发**：聊天 API 无状态，后续每一轮都会重新发送仍然保留的 user 图片。建议：
   - 单次活跃上下文最多保留最近 8 张图片 / 原始字节合计 20 MiB（可配置）；超过时从最老的开始替换为文本占位，如 `[较早的图片 1 张已从上下文省略，原图仍在历史消息中可见]`。
   - 仅当图片被移出**本次请求上下文**时才插入占位；历史 UI 消息仍保留缩略图和原附件，用户可点开查看或重新发送。
   - 触发自动摘要/压缩时，摘要提示词也要收到占位说明（如“该轮用户发送了 N 张图片，内容已被压缩”），避免模型误以为用户只是随便发了个空消息；最新一轮的当前图片必须保留，不得只留摘要而丢掉。
4. **用量与记账**：各协议 usage 解析继续记录 `prompt_tokens/completion_tokens`；图片 token 已含在输入 token 中，不要重复加价。本地的估算只用于发前预算、压缩触发与 UI 估算，账单以厂商 usage 为准。若厂商返回缓存 token，沿用现有字段，不手动把图片 token 另算成缓存。
5. **重试/分支**：`retryLast` / 重新生成必须重新装配最后一条 user 消息的图片；若最后一条是 assistant 重试，则取它前面最近的 user 消息及其附件。现有 `retryLast` 只看最后 user 文本的路径要同步改。上下文摘要重新生成时不能丢当前用户问题里的图片。

### 3.6 错误分类与降级

| 场景 | 检测 | 用户体验 |
| --- | --- | --- |
| 模型明确不支持图片 | 上游返回 400/422，错误结构/消息可识别为 image/vision/content 不支持（按各协议差异匹配，不要只匹配一个英文串；未知错误不要误归类） | 保留草稿与图片；提示“当前模型不支持图片输入，请切换到支持视觉的模型或移除图片”；提供模型选择入口；展示 `/models` 能力或手动改为不支持；不自动重试同一请求 |
| 图片过大/格式不支持 | 本地校验超限、上游 400/413 报 image size/format/too large | 指明是哪张图、限制值、如何缩小/换格式；草稿保留 |
| 上下文长度超限 | 上游 400 context_length_exceeded / 413 | 提示可减少历史、先触发压缩或移除部分图片；不要静默截断当前图片 |
| 单个图片损坏 | 上传阶段解码失败，或上游明确报 image decode | 在上传阶段就拒绝，不进入消息；草稿其他内容保留 |
| 网络/流式中断 | 现有重连/重试策略 | 图片消息已持久化后，重试使用已存媒体，不重新上传；避免重复上传或丢失关联 |
| 用量/账单接口失败 | usage 缺失 | 不影响图片消息本身，仅按既有策略处理成本记录缺失 |

---

## 4. 推荐方案：语音输入

### 4.1 两条链路对比

| 维度 | 浏览器听写（Web Speech API `SpeechRecognition`） | 录音 + 服务端转写（`MediaRecorder` + OpenAI 兼容 STT） |
| --- | --- | --- |
| 配置成本 | 零配置；有 `SpeechRecognition` 构造函数即可尝试 | 需配置 endpoint、model、可选 API Key；本地服务可不填 Key |
| 浏览器兼容 | 非 Baseline，MDN 标注有限可用、部分浏览器实现不完整；实际主力是 Chromium 系，Firefox/其他浏览器差异大；应做运行时特性检测 | 依赖 `getUserMedia`、`MediaRecorder` 与安全上下文（HTTPS 或 localhost）；主流新版浏览器支持面更广，但 MIME 支持不同 |
| 识别位置 | 部分浏览器（如 Chrome）默认使用服务器识别，音频发送到浏览器厂商服务，不能离线承诺；`processLocally` 及语言包支持有限，不能当通用方案 | 音频发到用户配置的 StarUp 服务端或本地/第三方 STT；StarUp 本地 Whisper/可信端点可做到不出本机/不出内网 |
| 跨浏览器一致性 | 语言支持、静音结束、`continuous` 行为、错误码、标点能力差异大 | 由同一转写模型处理，输出相对一致；可配置 `language`、模型 |
| 取消/纠错 | 包含 interim 结果，可实时显示；但 `abort()` 不返回最终结果 | 录音可取消，不到转写就去掉；转写完成后是整段文本，可编辑重试 |
| 网络/失败重录 | 失败时**拿不到音频 Blob**，不能直接转投服务端，只能让用户重录 | 失败可重试（保留本次音频 Blob，短时间内存内），或让用户切浏览器模式 |
| 隐私告知 | 必须在首次使用前说明“由浏览器服务识别，音频可能发送给浏览器厂商”；不要宣称本地识别，除非真的启用并验证 `processLocally` 成功 | 说明音频会发送到哪个已配置服务；StarUp 默认不落盘、不记录音频 |

### 4.2 产品交互建议

采用 **Web Speech 听写转文字草稿**，不采用“朗读完直接发送”；可保留 LobeHub 的语音消息作为未来独立功能，而不是首版语音输入。

1. 输入区左下新增麦克风按钮；点击开始，按钮变为停止/取消，显示计时与录音波形（录音时）。浏览器模式同样显示“正在听写”而非假设已经离线。
2. 录音/识别期间锁定重复开启；停止后进入“转写中”状态，按钮 loading；完成后把文本**追加**到输入框已有内容末尾（如有文字，加一个空格或换行，按语言习惯），保留用户原有文字，不覆盖，不自动发送。
3. 浏览器模式的 interim 结果只在输入框尾部临时展示；`resultIndex`/`isFinal` 到达后转为正式文本；用户键入的位置要保留，避免每个 interim 事件覆盖用户刚输入的字。实现上可维护 `textBefore + finalTranscript + interimTail` 的草稿合并状态。
4. 录音上限建议默认 120 秒并自动停止，展示已录时长；接近上限时提示。停止后立即释放 `MediaStreamTrack` 和 `AudioContext`（如有）。
5. 转写期间允许用户继续看/编辑文字，但发送按钮应等转写完成或明确取消，避免把尚未插入的文字发出去；如果用户先点了发送，要么禁用，要么在发送前先结束并忽略迟到的结果（推荐禁用并给“正在转写”提示，简单可预期）。
6. 取消：浏览器模式调用 `abort()`，不再等待结果；服务端模式中止 fetch、停止录音、丢弃 Blob，不写入草稿。
7. 错误后不清空已输入文字；展示可读中文原因和下一步按钮（重试/重新录音/去设置），`speechstart` 等事件不要导致重复拼接。
8. 麦克风权限只在用户主动点击麦克风后请求，不在页面加载时弹权限框；draft 结果按现有方式随会话草稿保存（如有），不存音频。

### 4.3 模式选择、设置与错误处理

建议配置模型：

```ts
type SpeechMode = 'browser' | 'server' | 'off';

interface SpeechSettings {
  mode: SpeechMode;
  language: string;                 // 界面选项如 'zh-CN'；服务端请求按 provider 规则映射/透传
  server?: {
    baseUrl: string;                // 例如 http://127.0.0.1:8000/v1
    model: string;                  // 例如本地 Whisper 服务要求的模型名，或 whisper-1 / gpt-transcribe
    hasApiKey: boolean;
    apiKeyMasked?: string;          // 设置接口只回掩码，不回明文
    timeoutMs: number;              // 默认 60000
    maxAudioBytes: number;          // 默认 10 MiB，且不高于 provider 限制
    maxDurationSec: number;         // 默认 120
  };
}
```

- 默认选择：有可用浏览器识别时可选 `browser`（首次使用弹出清晰的隐私告知）；如果用户配置了服务端转写并选择 `server`，则启动即以服务端为准。用户可将模式设为 `off` 隐藏麦克风按钮。不要把 `auto` 做成“浏览器失败后自动把录音发给服务端”，因为浏览器 API 不提供原始录音，而且超出用户对隐私链路的预期。
- 浏览器能力检测：`typeof window !== 'undefined' && ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window)`；创建时用 `new (window.SpeechRecognition || window.webkitSpeechRecognition)()`。不具备时按钮显示禁用原因和“配置服务端转写”的引导，而不是点击后报错。
- `processLocally` 仅作为可选增强：先检查 API/语言包可用性，失败不自动回退到云端并在界面说明，避免让用户误以为本地。首版不值得把它作为主路径。
- 服务端配置与模型供应商配置分开或复用同一套加密/掩码存储方式；初始化可在没有 API Key 时保存配置（本地 Whisper 服务通常无需 Key），真正调用时缺必需 Key 再报 `STT_NOT_CONFIGURED` 类错误。密钥只存服务端，前端永不直连 STT 的 `/v1/audio/transcriptions`，避免暴露密钥和 CORS 问题。
- 设置接口可沿用 `/api/settings` 增加 `speech` 字段，或独立 `/api/speech/settings`（GET 返回掩码，PUT 接受明文 key 与部分更新）；StarUp 已有 `/api/settings` 约定，首选把非敏感部分并入设置，密钥走现有敏感字段掩码模式。

### 4.4 服务端转写接口

**对浏览器暴露的 StarUp 接口**：只接受原始音频字节，不接收 base64 JSON：

```http
POST /api/speech/transcribe?language=zh-CN
Content-Type: audio/webm;codecs=opus   # 也允许 audio/ogg、audio/mp4、audio/mpeg、audio/wav 等已配置类型

<原始音频字节>
```

- 路由级 `express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '10mb' })`；校验 `Content-Type` 白名单与实际字节数（`content-length` 可为空/不可信）。
- 超时用服务端 `AbortController`，默认 60s；客户端 abort 时同步取消上游请求；超过时长上限由前端在 120s 自动停止并拒绝继续上传。
- 成功统一返回：

```json
{ "text": "帮我看一下这个报错", "language": "zh-CN", "durationMs": 1840, "provider": "server", "model": "whisper-1" }
```

- 失败返回稳定错误码 + 可展示的中文消息，不把上游原始 HTML/可能含敏感请求内容的 body 原样透出：

| code | 触发 | 建议文案/动作 |
| --- | --- | --- |
| `STT_NOT_CONFIGURED` | 选了 server 但缺少必要配置/Key | “语音转写服务尚未配置，请到设置完成配置或改用浏览器听写” |
| `STT_UNSUPPORTED_FORMAT` | 浏览器录制 MIME 不在该服务可接受范围/上游 400 格式错误 | “当前转写服务不支持该录音格式，请更换录音格式或配置服务” |
| `STT_TOO_LARGE` / `STT_TOO_LONG` | 超过字节或时长限制 | “录音过长，请缩短到 … 秒内重录” |
| `STT_TIMEOUT` | 60s 未返回 | “转写超时，请重试或换用更快的本地服务” |
| `STT_UPSTREAM_AUTH` / `STT_UPSTREAM_RATE_LIMIT` / `STT_UPSTREAM_ERROR` | 上游 401/403、429、5xx | 分别提示检查 Key/额度/稍后重试；不自动重试付费请求直到用户点击重试 |

**对上游 STT 的调用**（OpenAI 兼容，推荐默认支持这一种协议）：

```http
POST {baseUrl}/audio/transcriptions
Authorization: Bearer <server-side key>   # 本地无鉴权服务可不带
Content-Type: multipart/form-data; boundary=...

file=<Blob>; filename="voice.webm"; type="audio/webm"
model=<configured model>
language=zh          # 可选；将界面 zh-CN 映射为 zh（具体兼容服务可能要求 ISO-639-1）
response_format=json
```

- OpenAI 当前文档：文件转写接口接受 `mp3, mp4, mpeg, mpga, m4a, wav, webm`，单文件最大 25 MB；连续流式麦克风场景官方有 Realtime transcription，但首版采用“录完一段再转写”的批量方式，简单且足够。模型/字段会演进，`model` 必须可配置，不硬编码 `whisper-1` 为唯一选项。
- `response_format` 只请求 `json` 并读 `text`；不请求 `verbose_json`/时间段，除非产品要显示置信度或字幕。
- 本地 OpenAI 兼容转写服务（如自托管 Whisper 系列）可通过同一配置接入；需注意本地服务可能只接收 WAV。若用户选择的服务不接受浏览器录制的 WebM/MP4，可选做服务端 `ffmpeg` 转成 16kHz 单声道 WAV 再上传（可配置、启动时探测 ffmpeg 是否可用；不可用则明确提示，而不是静默失败）。首版可先只透传，如何权衡见 4.5。
- `file` 建议给固定安全文件名（如 `voice.webm`）和正确扩展名，不传用户原文件名；使用 Node 内置 `FormData`/`Blob`，不手写 multipart boundary。

**录音格式探测（前端）**：

```ts
const candidates = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];
const mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
```

- Chromium 通常选 WebM/Opus；Safari 旧版可能只能用 `audio/mp4`；Firefox 支持 WebM/Opus 或 Ogg。服务端配置应与浏览器探测结果匹配；实际 MIME 以 `recorder.mimeType`/Blob 为准。
- 不要为录音引入 PCM/WAV 手工编码大段逻辑；确需统一 WAV 时优先由服务端可选的 ffmpeg 完成。
- 不持久化音频：Blob 只留在浏览器内存和一次 fetch 中；服务端在内存中转发或写临时文件也应在请求结束后立即删除；不记录音频、不放进 `messages`、不写入媒体库。若产品未来要保留“语音原声”，应是单独的 opt-in 存储与清理策略，不是默认行为。

### 4.5 浏览器模式细节与降级

- 用 `lang` 设置目标语言（如 `zh-CN`），`interimResults = true`、`continuous = true`（若浏览器支持）；明确 `start()` 后只在用户点击停止或达到时限时结束，不自动把长时间静音当作结束；对静音自动 `onend` 的处理只补启动用户仍期望的会话，不做无限重连循环。
- 监听 `onresult` 的 `resultIndex`，把 `isFinal` 之前的内容作为临时尾巴、之后的内容提交进草稿；监听 `onerror` 的 `error`：`not-allowed`/`service-not-allowed`（权限/服务被拒）、`audio-capture`（无麦克风/被占用）、`no-speech`（没有听到语音）、`network`（浏览器识别服务网络失败）、`language-not-supported`、`aborted`（用户取消，不提示错误）。
- 监听 `onend` 判断是否是用户主动停止；若不是，展示可重试提示和生活化原因，不无限自动重启。可能同时触发 `onerror` 和 `onend`，用状态机 `idle → starting → listening → stopping → idle/error` 去重。
- 降级策略：
  - 浏览器模式 `network`/`language-not-supported` 失败：提示“浏览器语音识别不可用，可重试；如需稳定识别，请在设置中配置本地或服务端转写”。不要自动改走服务端；如用户确认切服务端，需要重新录音。
  - 服务端模式失败：保留当前 Blob 并显示“重试转写”（网络/超时/5xx，用户主动重试才重发，限一次手动重试避免重复扣费）；400 格式/长度错误则引导重录；401/429 引导检查设置。不自动降级到浏览器模式。
  - 权限被拒（`NotAllowedError`）：提示在浏览器地址栏/系统设置中允许麦克风，并给出重新尝试按钮；不要反复弹权限请求。
  - 非安全上下文（非 HTTPS 且非 localhost）：`getUserMedia` 不可用；提示需通过 `https://` 或 `http://localhost` 访问 StarUp。
  - 无麦克风/设备忙：可提示检查设备，并允许仍用文字输入。

---

## 5. 分阶段落地与验收清单

### 阶段 A：图片输入最小闭环（四协议可用）

1. 数据库新增 `media` / `message_attachments` 与迁移；媒体上传、安全读取、孤儿清理。
2. `POST /api/sessions/:id/messages` 接受 `attachmentIds`；允许纯图片消息；校验/关联；消息视图返回附件元数据；`retryLast` 保留图片。
3. `LLMService` 的 OpenAI / Anthropic / Gemini / Ollama 四个 builder 支持请求期 `images`；`pickDeltaText` 不再吞图；Ollama 走 `images`。
4. Composer 增加选图/粘贴/拖拽、缩略图、上传状态、移除、图片-only 发送；未知/不支持能力提示；消息气泡渲染缩略图与点击预览。
5. 错误分类与草稿保留。验收：四协议各发一条“文字+图片”和一条“仅图片”；切模型到已知不支持时图片按钮禁用；未知模型提示可见；所有失败后草稿与图仍在。

### 阶段 B：预算、压缩与健壮性

1. 图片 token 估算接入 `estimateChatTokens`；自动压缩阈值与图片预算生效；较早图片替换为占位、当前图片保留；摘要包含被省略图片的说明。
2. 历史图片数量/字节上限；重试、重新生成、resync、重启后附件完整；usage 记账正确。
3. 安全/边界验收：SVG/HEIC/GIF/伪装 MIME/超大/损坏/超数量/超总大小均拒绝且有明确提示；路径穿越/未授权读取不可能；媒体目录随备份可用。

### 阶段 C：语音输入

1. 设置中新增语音模式与服务器 STT 配置（密钥掩码、不要求先有 Key 才能保存本地服务配置）；服务端 `/api/speech/transcribe` 代理、超时、错误映射。
2. Composer 麦克风按钮、计时、取消、转写结果追加到草稿、不自动发送；浏览器模式首次使用隐私说明与特性检测；服务端模式录音 MIME 探测与手动重试。
3. 验收：允许/拒绝麦克风、无设备、浏览器无 SpeechRecognition、网络失败、服务端未配置/超时/过大/上游 401 429 500；取消后无残留文字；不自动发送；客户端、服务端与日志均不持久化音频或明文 Key。

### 后续可选（不在本次首版）

- 图片自动压缩/去 EXIF、更多格式（HEIC/GIF/SVG 清洗）、相机拍摄优化。
- 服务端 ffmpeg 统一转 WAV 以适配只收 WAV 的本地 Whisper；但需先检测/配置 ffmpeg。
- 真正本地浏览器识别（`processLocally` + 语言包），验证可用后再宣传离线。
- 图片 URL / 厂商 Files API 引用、直接音频理解或语音消息、TTS 朗读。

---

## 6. 参考来源

官方协议与平台：

- OpenAI Images and vision：<https://developers.openai.com/api/docs/guides/images-vision>（图片 URL/base64、格式、请求上限、`detail`）
- Anthropic Vision：<https://platform.claude.com/docs/en/build-with-claude/vision>（base64/URL/Files、尺寸与 token、多图限制）
- Google Gemini Image understanding：<https://ai.google.dev/gemini-api/docs/image-understanding>（inline/File API、20MB、格式、3600 张、token 分块公式；也见 `.md.txt` 版本）
- Ollama Vision：<https://docs.ollama.com/capabilities/vision>（`/api/chat` 的 `images` base64）
- OpenAI File transcription（speech-to-text）：<https://developers.openai.com/api/docs/guides/speech-to-text>（25MB、格式、批量转写与 Realtime transcription 区分）
- MDN `SpeechRecognition`：<https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition>（有限可用性、浏览器可能使用云端识别、`processLocally`）
- MDN Using the Web Speech API：<https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API/Using_the_Web_Speech_API>

开源产品文档/实践：

- Open WebUI Speech-to-Text 配置：<https://docs.openwebui.com/features/chat-conversations/audio/speech-to-text/stt-config>（本地 Whisper 默认、浏览器 Web Speech、托管服务、服务端录音存储）
- Open WebUI Self-Hosted STT：<https://docs.openwebui.com/features/chat-conversations/audio/speech-to-text/self-hosted-stt>（任意实现 OpenAI 兼容 `/v1/audio/transcriptions` 的自托管服务）
- Open WebUI 模型能力（Vision 等）：<https://docs.openwebui.com/features/extensibility/plugin/tools/development>（Vision 开关、栅格图/SVG 区分、关闭时 `[image]` 提示；亦见官方文档语料 <https://docs.openwebui.com/llms-full.txt>）
- LibreChat Files and Images：<https://www.librechat.ai/docs/user_guides/files>（`+` 附件、拖拽、图片）
- LibreChat Upload as Text：<https://www.librechat.ai/docs/features/upload_as_text>（按文件能力路由）
- LibreChat Speech Settings：<https://www.librechat.ai/docs/configuration/stt_tts>（默认为浏览器引擎，服务端 STT 显示为 External engine，每个服务一个 provider）
- LobeHub Vision：<https://lobehub.com/docs/usage/getting-started/vision>（视觉模型才显示上传按钮、格式/大小/压缩说明）
- LobeHub Voice Input：<https://lobehub.com/docs/usage/agent/tts-stt>（语音直接作为语音消息发送；当前不支持转写为可编辑文本）

> 备注：调研期间部分厂商页面对本机直连有限制/超时，上表协议细节由官方文档页面、官方可访问的 Markdown 版本或官方页面检索结果交叉核对；具体限额可能随厂商更新，实施前如遇 400/413 或计费对不上，应以模型实时行为和官方最新文档为准，并保留配置化调整空间。
