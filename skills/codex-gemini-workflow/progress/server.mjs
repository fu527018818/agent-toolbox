import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { readProgress } from '../scripts/progress.mjs';
import { terminalStatuses } from '../scripts/events.mjs';

const server = new McpServer({ name: 'gemini-progress', version: '1.0.0' });
const resourceUri = 'ui://gemini-progress/task.html';
const id = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.int().nonnegative();
const text = z.string().max(256);
const row = z.object({ at: count, label: text, text, failed: z.boolean() });
const planStep = z.object({ title: text, state: z.enum(['pending', 'active', 'done']) });
// Only send task information to the card. Tool counters, logs and issues stay in the local snapshot.
const schema = z.object({
  id, name: text, round: count,
  files: count.nullable(), checks: z.object({ total: count, failed: count, gaps: count.optional() }).nullable(),
  started: count, elapsed: count, updated: count, activity: count, phase: text,
  status: z.enum(['running', ...terminalStatuses]),
  recent: z.array(row).max(12),
  // Snapshots from the previous version remain readable until they expire.
  notice: text.optional(),
  steps: z.array(z.object({ key: text, title: text, detail: text.optional(), active: text.optional(),
    plan: z.array(planStep).max(6).optional(),
    state: z.enum(['pending', 'active', 'done', 'waiting', 'blocked', 'stopped']) })).max(7).optional()
});
const config = {
  inputSchema: { id },
  annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
};
// Older snapshots also contain tool failures and generic invocations in recent activity.
const generic = /^(?:已发起|已|正在)?(?:调用工具|调用 MCP 工具|运行终端命令|更新任务计划)(?:，|$)/;
function load({ id }, show = false) {
  try {
    const data = schema.parse(readProgress(id));
    if (show) return {
      content: [{ type: 'text', text: 'Gemini 进度卡片已创建。' }],
      _meta: { progressId: id }
    };
    data.recent = data.recent.filter(row => (!row.failed || row.label === '检查' || row.label === '结果') &&
      !generic.test(row.text));
    for (const step of data.steps ?? []) {
      if (step.active && generic.test(step.active)) delete step.active;
    }
    return { structuredContent: data, content: [] };
  } catch {
    return { isError: true, content: [{ type: 'text', text: '当前进度不可用或已过期。请查看原工作流结果。' }] };
  }
}
registerAppTool(server, 'show_progress', {
  ...config, title: 'Gemini 任务进度', description: '仅在已启动的 Gemini 工作流返回 cardId 后调用一次。只读展示该任务，不会启动或续接任务。',
  _meta: { ui: { resourceUri } }
}, args => load(args, true));
registerAppTool(server, 'get_progress', {
  ...config, outputSchema: schema.shape, title: '读取任务进度', description: '供进度卡片读取当前任务的最新摘要。',
  _meta: { ui: { visibility: ['app'] } }
}, args => load(args));

async function renderHtml() {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('widget.mjs', import.meta.url))],
    bundle: true, minify: true, write: false, platform: 'browser', format: 'iife', target: 'es2022'
  });
  const page = await readFile(new URL('card.html', import.meta.url), 'utf8');
  return page.replace('/* bundle */', () => outputFiles[0].text.replaceAll('</script', '<\\/script'));
}
let html;
registerAppResource(server, 'Gemini 任务进度', resourceUri, {}, async () => ({
  contents: [{ uri: resourceUri, mimeType: RESOURCE_MIME_TYPE, text: html ??= await renderHtml(),
    _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } } }]
}));
await server.connect(new StdioServerTransport());
