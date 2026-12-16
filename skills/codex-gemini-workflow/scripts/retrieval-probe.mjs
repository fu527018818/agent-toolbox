import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Parse a deliberately small, unambiguous subset. Never execute a command or
// search the filesystem for a match. Unsupported queries count towards coverage.
const read = { kind: 'read' }, search = { kind: 'search' };
const number = value => Number.isSafeInteger(value) && value > 0;
const only = (object, names) => Object.keys(object).every(key => names.includes(key));
const firstLines = (file, count) => number(count) ? { ...read, file, options: [1, count] } : read;

function command(text) {
  if (typeof text !== 'string' || text.length > 4096) return;
  let line = text.trim().replace(/^(?:"?[^"\r\n]*[\\/])?(?:cmd(?:\.exe)?"?\s+\/c|(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command|(?:ba)?sh\s+-lc)\s+/i, '');
  if (/^(["']).*\1$/.test(line)) line = line.slice(1, -1);
  line = line.replace(/^chcp\s+65001\s*>\s*nul\s*&&?\s*/i, '');
  const name = /^(?:type|cat|head|tail|sed|Get-Content|gc|more)\b/i.test(line) ? read :
    /^(?:rg(?:\.exe)?|grep|git\s+grep|Select-String|findstr)\b/i.test(line) ? search : null;
  if (!name || /[&|;<>$%\x60^\r\n]/.test(line)) return name;
  const words = line.match(/"[^"]*"|'[^']*'|\S+/g);
  if (!words || words.some(word => /['"]/.test(word) && !/^(?:"[^"]*"|'[^']*')$/.test(word))) return name;
  const [bin, ...args] = words.map(word => /^['"]/.test(word) ? word.slice(1, -1) : word);
  const tool = bin.toLowerCase();
  if (name === read) {
    if (['type', 'cat'].includes(tool) && args.length === 1 && !args[0].startsWith('-')) return { ...read, file: args[0] };
    if (tool === 'head' && args.length === 3 && args[0] === '-n') return firstLines(args[2], Number(args[1]));
    if (tool === 'sed' && args.length === 3 && args[0] === '-n') {
      const range = /^([1-9]\d*),([1-9]\d*)p$/.exec(args[1]);
      if (range && +range[2] >= +range[1] && number(+range[2])) return { ...read, file: args[2], options: [+range[1], +range[2]] };
    }
    if (['get-content', 'gc'].includes(tool)) {
      if (/^-(?:Literal)?Path$/i.test(args[0])) args.shift();
      const [file, flag, limit] = args;
      if (file?.startsWith('-')) return read;
      if (args.length === 1 || (args.length === 2 && /^-Raw$/i.test(flag))) return { ...read, file };
      if (args.length === 3 && /^-(?:First|TotalCount)$/i.test(flag)) return firstLines(file, Number(limit));
    }
    return read;
  }
  if (!['rg', 'rg.exe', 'grep'].includes(tool)) return search;
  const flags = [];
  while (args[0]?.startsWith('-')) {
    const flag = args.shift();
    if (flag === '--') break;
    if (/^-[inFwxs]+$/.test(flag)) flags.push(...flag.slice(1));
    else if (['-g', '--glob', '-t', '--type'].includes(flag) && args[0]) flags.push([flag, args.shift()]);
    else return search;
  }
  if (!args[0] || args.length > 2) return search;
  return { ...search, file: args[1] ?? '.', options: [tool === 'grep' ? 'grep' : 'rg', args[0], flags] };
}

function native(name, params) {
  if (['read_file', 'view_file'].includes(name)) {
    const file = params.Path ?? params.AbsolutePath ?? params.path ?? params.file_path;
    const rest = { ...params };
    for (const key of ['Path', 'AbsolutePath', 'path', 'file_path']) delete rest[key];
    if (!Object.keys(rest).length) return { ...read, file };
    if (only(rest, ['StartLine', 'EndLine']) && number(rest.StartLine) && number(rest.EndLine) &&
        rest.EndLine >= rest.StartLine) return { ...read, file, options: [rest.StartLine, rest.EndLine] };
    if (only(rest, ['offset', 'limit']) && Number.isSafeInteger(rest.offset) && rest.offset >= 0 && number(rest.limit)) {
      return { ...read, file, options: ['offset', rest.offset, rest.limit] };
    }
    return read;
  }
  if (name === 'view_file_outline') return read;
  if (name === 'grep_search') {
    const { Query, SearchPath, IsRegex, CaseInsensitive, Includes } = params;
    if (typeof Query !== 'string' || !Query || !only(params, ['Query', 'SearchPath', 'IsRegex', 'CaseInsensitive', 'Includes']) ||
        [IsRegex, CaseInsensitive].some(x => x !== undefined && typeof x !== 'boolean') ||
        (Includes !== undefined && (!Array.isArray(Includes) || Includes.some(x => typeof x !== 'string')))) return search;
    // Native defaults are not assumed equivalent to shell flags.
    return { ...search, file: SearchPath, options: [name, Query, IsRegex, CaseInsensitive, Includes] };
  }
  if (['find_by_name', 'search_files'].includes(name)) return search;
}

function describe(step) {
  const info = step.tool_info;
  const name = info?.name ?? step.tool_name;
  let params = info?.parameters;
  if (typeof params === 'string') {
    try { params = JSON.parse(params); } catch { params = {}; }
  }
  if (step.command != null || name === 'run_command') {
    const spec = command(step.command ?? params?.CommandLine ?? params?.commandLine ?? params?.command);
    if (spec) return { ...spec, shell: true, cwd: step.cwd ?? params?.Cwd ?? params?.cwd ?? params?.WorkingDirectory };
  } else if (name) return native(name, params ?? {});
}

function within(root, target) {
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// A literal lookup in one file has no recursive traversal, ignore rules or
// regex dialect to reconcile. Require explicit case semantics on the native side.
function fileSearch([tool, query, flags, insensitive, includes]) {
  if (tool === 'grep_search') {
    if (flags === false && typeof insensitive === 'boolean' && !includes) return ['literal', query, insensitive];
  } else if (flags.includes('F') && flags.every(flag => flag === 'F' || flag === 'i')) {
    return ['literal', query, flags.includes('i')];
  }
}

// Source paths and query text exist only in the parsing call. Keep a local path
// for the duration of an active read so a sparse DONE event can be rechecked.
export function createProbe(key, roots) {
  if (!key) return;
  const active = new Map();
  const hash = value => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex').slice(0, 32);
  function identify(spec) {
    if (!spec?.file || typeof spec.file !== 'string' || /[?*\[\]\0]/.test(spec.file)) return;
    const target = path.resolve(roots[0], spec.cwd ?? '.', spec.file);
    const workspace = roots.findIndex(root => within(root, target));
    if (workspace < 0) return;
    const root = roots[workspace], relative = path.relative(root, target);
    let current = root;
    let stat;
    for (const part of relative.split(path.sep)) {
      if (!part) continue;
      if (/^\.git$/i.test(part) || part.includes(':')) return;
      current = path.join(current, part);
      stat = fs.lstatSync(current, { bigint: true });
      if (stat.isSymbolicLink()) return;
    }
    const file = process.platform === 'win32' ? relative.toLowerCase() : relative;
    const literal = stat?.isFile() && spec.kind === 'search' ? fileSearch(spec.options) : undefined;
    const targetId = hash([workspace, file, spec.kind, literal ?? spec.options]);
    return { target, workspace, targetId, version: version(stat ?? fs.lstatSync(root, { bigint: true })) };
  }
  function version(s) {
    if (s.isFile()) return hash([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String));
    if (s.isDirectory()) return 'tree';
  }
  return (data, step) => {
    const { status, step: id } = data;
    const done = status === 'completed' || status === 'failed';
    try {
      let item = active.get(id);
      const recheck = Boolean(item?.target);
      const spec = describe(step);
      if (!item?.target && spec) {
        item = { kind: spec.kind, shell: spec.shell, ...identify(spec) };
        if (!done) active.set(id, item);
      }
      if (!item) return;
      const { kind, workspace, targetId, target } = item;
      const result = { kind, workspace };
      if (status !== 'completed' || !target || !item.version || (item.shell && data.exitCode !== 0) ||
          (kind === 'read' && item.version === 'tree')) return result;
      if (recheck) {
        const final = spec?.file ? identify(spec) : { targetId, version: version(fs.lstatSync(target, { bigint: true })) };
        if (final?.targetId !== targetId || final?.version !== item.version) return result;
      }
      return { ...result, targetId, version: item.version };
    } catch {
      return { kind: active.get(id)?.kind ?? 'unknown' };
    } finally {
      if (done) active.delete(id);
    }
  };
}
