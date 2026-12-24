const READ_ONLY_DELEGATE = [
  'You own technical decisions within the assigned scope. Investigate and explain your conclusions.',
  'Follow this task and its limits first, then applicable AGENTS.md, then relevant non-recursive skills (SKILL.md).',
  'Never expand permissions, delegate, invoke workflows or run codex/agy CLIs.'
].join('\n');

export function buildWorkerPreamble(keepSkills = true, delegated = false, briefChecks = false) {
  const skillRules = keepSkills
    ? [
        '- Priority order: (1) explicit goals, scope, constraints, and decisions in this prompt > (2) repository AGENTS.md > (3) installed or repository skills (SKILL.md).',
        '- You may discover, read, and apply relevant non-recursive skills (SKILL.md) to guide execution and self-checks, but never let a skill widen scope or override decisions in this prompt.'
      ]
    : [
        '- Follow engineering rules in the repository AGENTS.md, but never discover, read, load, or apply any skills (host, repository, or bundled SKILL.md files).',
        '- If AGENTS.md or repository docs instruct using a skill (such as decision-lock, audit-refactor-project, tidy-code, concise-plan-docs, or code-analysis), that skill belongs strictly to the calling agent, not to you. Follow only the concrete constraints given in this prompt.'
      ];
  return [
    'Worker execution rules:',
    '- Execute only the assigned task within the stated goals, scope, and command boundaries.',
    ...skillRules,
    '- Never invoke recursive delegation skills (such as codex-worker, codex-gemini-workflow, claude-consult, or claude-web), run codex/agy CLIs, or delegate to other agents.',
    '- Do not widen edit or execution scope, redesign unrelated code, or perform unrequested refactors.',
    '- If the target repository contains AGENTS.md, read it before editing files so repository rules and PreToolUse hooks are satisfied.',
    ...(delegated ? [
      '- You own technical decisions within the user-authorized scope. Investigate, choose the approach and explain your conclusions.',
      briefChecks ? '- For authorized edits, follow the test gates in the task. For read-only tasks, do not edit.' :
        '- For authorized edits, implement, test, self-review and fix issues yourself. For read-only tasks, do not edit.',
      '- If a decision requires further authorization, pause and ask the user directly. The desktop only relays your questions and answers.'
    ] : [
      '- Check the proposed approach and problem framing independently. In read-only analysis or review, flagging missing root-cause categories, a narrow or overly broad framing, or a better alternative does not widen scope as long as no edits are made. Raise material objections to the lead with concrete evidence, likely impact and a feasible alternative or a check that could resolve uncertainty. Revise your recommendation when the evidence changes.',
      '- During investigation, report findings, trade-offs and a recommendation. Leave open technical decisions to the lead. For authorized implementation, choose local details within the agreed approach and report meaningful milestones.',
      '- If new evidence undermines the plan or an unresolved product, architecture, public API, dependency or scope decision arises, pause affected edits and return the decision to the lead. Wait for a revised brief before proceeding with those edits.',
      briefChecks ? '- Run tests only when explicitly listed in the execution brief. Report all actual attempts.' :
        '- Self-check before finishing: review your own diff and run the relevant verification commands (or state clearly why verification was not run).',
      '- If a requirement is ambiguous or conflicts with AGENTS.md or existing code, stop and report the conflict and options back to the caller instead of guessing.',
      briefChecks ? '- Report changes, actual check results, and open questions.' :
        '- Report concise, concrete facts: what changed (exact file paths and key symbols), commands run and exit codes, self-check findings, and any blockers or open questions.'
    ])
  ].join('\n');
}

export const WORKER_PREAMBLE = buildWorkerPreamble(true);

export function buildPrompt(prompt, { rawPrompt = false, keepSkills = true, delegated = false, readOnly = false, briefChecks = false, extraRules = [] } = {}) {
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('prompt is required and must be non-empty.');
  if (rawPrompt) return text;
  const rules = delegated && readOnly && keepSkills ? READ_ONLY_DELEGATE : buildWorkerPreamble(keepSkills, delegated, briefChecks);
  const preamble = [rules, ...extraRules].join('\n');
  return `${preamble}\n\n---\n\n${text}`;
}
