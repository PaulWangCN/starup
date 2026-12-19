// 测试专用：一个最小可用的 stdio MCP 服务（列出 echo 工具并把文本原样回显）。
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const server = new Server(
  { name: 'starup-echo-fixture', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'echo',
      description: 'Echo the provided text back to the caller',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: 'text to echo' } },
        required: ['text'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const text = String(request.params?.arguments?.text ?? '');
  return { content: [{ type: 'text', text: `echo:${text}` }] };
});

(async () => {
  await server.connect(new StdioServerTransport());
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
