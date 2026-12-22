// 测试用极简产品 MCP server：验证网关的注册表发现 + 工具命名空间化 + 调用转发。
let buffer = '';
const product = process.env.FIXTURE_PRODUCT_ID || 'fake';

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += String(chunk);
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf('\n');
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === undefined) continue;
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: product, version: 'test' } } });
    } else if (message.method === 'tools/list') {
      send({
        jsonrpc: '2.0', id: message.id, result: {
          tools: [{ name: 'echo', description: `echo from ${product}`, inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
        },
      });
    } else if (message.method === 'tools/call') {
      const text = message.params?.arguments?.text ?? '';
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ provider: product, echo: text }) }] } });
    } else {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `未知方法 ${message.method}` } });
    }
  }
});
