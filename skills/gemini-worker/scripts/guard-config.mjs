import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainEntry } from '../../../shared/worker/cli.mjs';

const exampleFile = new URL('../guard.example.json', import.meta.url);
const hookFile = new URL('./codex-guard-hook.mjs', import.meta.url);

export function quotePowerShell(value) {
  if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) {
    throw new Error('Expected a single-line path.');
  }
  return "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&') + "'";
}

export function guardCommand({
  nodePath = process.execPath,
  scriptPath = fs.realpathSync(fileURLToPath(hookFile))
} = {}) {
  return [
    "if (-not (($env:PATHEXT -split ';') -contains '.EXE')) { $env:PATHEXT = if ($env:PATHEXT) { $env:PATHEXT + ';.EXE' } else { '.EXE' } }",
    '$global:LASTEXITCODE = $null',
    `& ${quotePowerShell(nodePath)} ${quotePowerShell(scriptPath)}`,
    'if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }',
    'if ($?) { exit 0 } else { exit 1 }'
  ].join('; ');
}

export function buildGuardConfig(options) {
  const command = guardCommand(options);
  const config = JSON.parse(fs.readFileSync(exampleFile, 'utf8'));
  for (const groups of Object.values(config.hooks ?? {})) {
    for (const group of groups) {
      for (const entry of group.hooks ?? []) {
        if (entry?.type === 'command') entry.command = command;
      }
    }
  }
  return config;
}

if (isMainEntry(import.meta.url)) {
  process.stdout.write(JSON.stringify(buildGuardConfig(), null, 2) + '\n');
}
