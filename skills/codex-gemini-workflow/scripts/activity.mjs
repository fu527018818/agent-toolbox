import { createHash } from 'node:crypto';

// Only short, single-line plan titles can supplement the fixed operation labels.
// Discard paths, commands, identifiers resembling credentials, and free-form descriptions.
export function planTitle(value) {
  if (typeof value !== 'string' || value.length > 64) return;
  const title = value.trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _、，。·（）()：-]*$/u.test(title)) return;
  if (/secret|password|token|credential|private|api[ _-]?key|bearer|密钥|口令|密码|凭据|令牌|[a-z0-9_-]{24}|\d{7}/i.test(title)) return;
  if (/^(?:git|node|npm|pnpm|npx|yarn|cmd|powershell|pwsh|bash|python|curl|rg)\s/i.test(title)) return;
  return title;
}

export const operations = {
  status: '查看 Git 工作区状态', diff: '检查 Git 差异', history: '查看 Git 提交记录',
  show: '查看 Git 提交内容', files: '查找文件', directory: '查看目录内容', outline: '查看文件结构',
  references: '查找代码引用', definitions: '查找符号定义', tests: '查找测试用例',
  defaults: '查找默认值', search: '搜索源码', read: '读取文件', edit: '修改文件',
  typecheck: '运行类型检查', lint: '运行代码规范检查', build: '构建项目',
  test: '运行测试', nodeTest: '运行 Node.js 测试', vitest: '运行 Vitest 测试', jest: '运行 Jest 测试',
  pytest: '运行 pytest 测试', goTest: '运行 Go 测试', cargoTest: '运行 Rust 测试',
  investigate: '分析源码', trace: '追踪调用链', regression: '编写回归测试', implement: '实现修改',
  writeTests: '编写测试', fix: '修复问题', diagnose: '定位问题根因', testTypes: '运行测试与类型检查',
  review: '复核代码变更', plan: '制定实现方案', verify: '验证修改'
};

export const causes = {
  denied: '访问被拒绝', missing: '找不到文件或目录', timeout: '操作超时',
  unavailable: '找不到可执行程序', invalid: '工具参数无效', conflict: '文件内容与预期不符',
  network: '网络连接失败', noMatch: '没有匹配结果'
};

export function sourceName(name) {
  return typeof name === 'string' &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,75}\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|mdx?|py|rs|go|c|cpp|h|java|cs|rb|swift|kt|dart|sql|sh|ps1)$/iu.test(name) &&
    !/(?:secret|password|token|credential|private[-_]?key)/i.test(name);
}

export function failureCause(error) {
  const message = typeof error === 'string' ? error : [error?.code, error?.type, error?.message].join(' ');
  if (/EACCES|EPERM|permission.denied|access.denied|not.allowed|拒绝访问|权限不足/i.test(message)) return 'denied';
  if (/ETIMEDOUT|time[ _-]?out|timed out|超时/i.test(message)) return 'timeout';
  if (/command not found|not recognized|找不到命令/i.test(message)) return 'unavailable';
  if (/ENOENT|no such file|file.not.found|file does not exist|cannot find (?:the )?path|文件不存在/i.test(message)) return 'missing';
  if (/invalid.(?:argument|parameter)|参数无效/i.test(message)) return 'invalid';
  if (/target content not found|content mismatch|内容不匹配/i.test(message)) return 'conflict';
  if (/ECONN(?:RESET|REFUSED)|ENOTFOUND|network error/i.test(message)) return 'network';
}

export function searchFocus(query) {
  if (typeof query !== 'string') return 'search';
  if (/default|默认值/i.test(query)) return 'defaults';
  if (/\b(?:function|class|interface|type|const|def|struct)\b/.test(query)) return 'definitions';
  if (/\b(?:test|spec|describe|it)\b/.test(query)) return 'tests';
  if (/^[a-z_$][\w$.]*$/i.test(query)) return 'references';
  return 'search';
}

// Inspect command prefixes locally. No arguments, snippets, paths or free-form descriptions.
export function commandOperation(command) {
  if (typeof command !== 'string') return;
  const text = command.trim().replace(/^(?:"?(?:[^\r\n]*[\\/])?)(?:cmd(?:\.exe)?"?\s+\/c|(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command|(?:ba)?sh\s+-lc)\s+["']?/i, '');
  const git = /^git(?:\.exe)?\s+(status|diff|log|show|ls-files|grep)\b/i.exec(text);
  if (git) return ({ log: 'history', 'ls-files': 'files', grep: 'search' })[git[1].toLowerCase()] ?? git[1].toLowerCase();
  if (/^rg(?:\.exe)?\s+--files\b/i.test(text)) return 'files';
  const search = /^(?:rg(?:\.exe)?|grep|select-string)\s+(?:-[niwFS]+\s+)*["']?([^\s"']+)/i.exec(text);
  if (search) return searchFocus(search[1]);
  if (/^(?:get-content|cat|type)\s/i.test(text)) return 'read';
  if (/^(?:get-childitem|dir|ls)\b/i.test(text)) return 'directory';
  if (/^node\s+--test\b/i.test(text)) return 'nodeTest';
  if (/^go\s+test\b/i.test(text)) return 'goTest';
  if (/^cargo\s+test\b/i.test(text)) return 'cargoTest';
  const script = text.replace(/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:(?:run|exec)\s+)?|npx\s+|python\s+-m\s+)/i, '');
  if (/^(?:vue-tsc|tsc|type[-:]?check)\b/i.test(script)) return 'typecheck';
  if (/^(?:eslint|lint)\b/i.test(script)) return 'lint';
  if (/^(?:vite\s+)?build\b/i.test(script)) return 'build';
  return /^(vitest|jest|pytest|test)\b/i.exec(script)?.[1].toLowerCase();
}

// Correlate only a subsequent success for identical inputs in the same provider turn.
// The keys stay in memory and never appear in a progress event.
export function trackRetries() {
  const inputs = new Map(), failed = new Map();
  return (activity, key, command = false) => {
    const { step, status } = activity;
    if (typeof key === 'string' && key) inputs.set(step, { digest: createHash('sha256').update(key).digest('hex'), command });
    const input = inputs.get(step);
    if (!input || (input.command && status === 'completed' && activity.exitCode !== 0)) return;
    const { digest } = input;
    if (status === 'failed') {
      const attempts = failed.get(digest) ?? new Set();
      attempts.add(step);
      failed.set(digest, attempts);
    } else if (status === 'completed' && failed.has(digest) && !failed.get(digest).has(step)) {
      const earlier = [...failed.get(digest)].filter(id => id < step);
      if (!earlier.length) return;
      activity.recovered = earlier.slice(-8);
      failed.delete(digest);
    }
  };
}
