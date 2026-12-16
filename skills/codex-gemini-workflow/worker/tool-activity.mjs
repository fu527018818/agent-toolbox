import path from 'node:path';

// Only inspect known fields. Neither shell arguments nor tool output leave the Worker.
function filename(parameters, cwd) {
  const file = parameters?.Path ?? parameters?.TargetFile ?? parameters?.AbsolutePath ??
    parameters?.FilePath ?? parameters?.File ?? parameters?.path ?? parameters?.file_path;
  if (typeof file !== 'string' || !file || !cwd) return;
  const relative = path.relative(cwd, path.resolve(cwd, file));
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(p => p.startsWith('.'))) return;
  const name = path.basename(relative);
  if (/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,75}\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|mdx?|py|rs|go|c|cpp|h|java|cs|rb|swift|kt|dart|sql|sh|ps1|mjs)$/iu.test(name) &&
      !/(?:secret|password|token|credential|private[-_]?key)/i.test(name)) return name;
}

function commandKind(text) {
  if (typeof text !== 'string') return 'command';
  if (/^\s*(?:rg(?:\.exe)?|git\s+grep|select-string)(?:\s|$)/i.test(text)) return 'search';
  if (/^\s*(?:node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w-]+)?|(?:(?:npx|pnpm\s+exec)\s+)?(?:vitest|jest|pytest)|go\s+test|cargo\s+test)(?:\s|$)/i.test(text)) return 'test';
  return 'command';
}

export function toolActivity(step, cwd) {
  const info = step.tool_info;
  const params = info?.parameters;
  const name = step.tool_name ?? info?.name;
  const exit = info?.exit_code ?? info?.exitCode;
  const failed = Boolean(info?.error) || step.state === 'ERROR' || (Number.isInteger(exit) && exit !== 0);
  const status = failed ? 'failed' : step.state === 'ACTIVE' ? 'in_progress' : step.state === 'DONE' ? 'completed' : undefined;
  let tool;
  switch (name) {
    case 'read_file': case 'view_file': case 'view_file_outline': tool = 'read'; break;
    case 'write_file': case 'edit_file': case 'write_to_file': case 'replace_file_content':
    case 'multi_replace_file_content': tool = 'edit'; break;
    case 'grep_search': case 'find_by_name': case 'search_files': case 'list_dir': tool = 'search'; break;
    case 'run_command': tool = commandKind(params?.CommandLine ?? params?.command); break;
    case 'update_steps': tool = 'steps'; break;
    default: tool = 'other';
  }
  const file = ['read', 'edit'].includes(tool) ? filename(params, cwd) : undefined;
  return { tool, status, file, step: step.step_index };
}
