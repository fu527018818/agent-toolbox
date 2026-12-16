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
const activity = z.object({ at: count, owner: text, round: count, step: count.optional() });
const row = activity.extend({ label: text, text, failed: z.boolean() });
const planStep = z.object({ title: text, state: z.enum(['pending', 'active', 'done']) });
const schema = z.object({
  id, name: text, calls: count, failures: count, round: count,
  files: count.nullable(), checks: z.object({ total: count, failed: count }).nullable(),
  started: count, elapsed: count, updated: count, activity: count, phase: text,
  status: z.enum(['running', ...terminalStatuses]),
  recent: z.array(row).max(12),
  // Snapshots from the previous version remain readable until they expire.
  notice: text.optional(),
  steps: z.array(z.object({ key: text, title: text, detail: text.optional(), active: text.optional(),
    plan: z.array(planStep).max(6).optional(),
    state: z.enum(['pending', 'active', 'done', 'waiting', 'blocked', 'stopped']) })).max(7).optional(),
  log: z.array(row.extend({ status: z.enum(['in_progress', 'completed', 'failed']).optional(),
    exitCode: z.int().optional() })).max(12).optional(),
  issues: z.array(activity.extend({ action: text, reason: text, impact: text, recovered: z.boolean() })).max(8).optional()
});
const config = {
  inputSchema: { id }, outputSchema: schema.shape,
  annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
};
function load({ id }) {
  try {
    const data = schema.parse(readProgress(id));
    return { structuredContent: data, content: [{ type: 'text',
      text: [data.name, data.phase, data.notice].filter(Boolean).join(' · ') }] };
  } catch {
    return { isError: true, content: [{ type: 'text', text: '当前进度不可用或已过期。请查看原工作流结果。' }] };
  }
}
registerAppTool(server, 'show_progress', {
  ...config, title: 'Gemini 任务进度', description: '仅在已启动的 Gemini 工作流返回 cardId 后调用一次。只读展示该任务，不会启动或续接任务。',
  _meta: { ui: { resourceUri } }
}, load);
registerAppTool(server, 'get_progress', {
  ...config, title: '读取任务进度', description: '供进度卡片读取当前任务的最新摘要。',
  _meta: { ui: { visibility: ['app'] } }
}, load);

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
