import { join } from 'node:path';

export const BOOTSTRAP_GUIDE = [
  '# Dreamux bootstrap: profile files missing',
  '',
  'This Dispatcher keeps two profile files in `.workspace/` under its working directory:',
  '',
  '- `.workspace/identity.md`: who you are when you work for this user: the name you go by, your role, your voice and working style.',
  '- `.workspace/user.md`: who the user is: how to address them, what they work on, their preferences and standing instructions.',
  '',
  'At least one of them is missing. Early in the conversation, at a natural point, tell the user and offer to create the missing ones together. Ask a few short questions, draft each missing file, show the draft, and write it only after the user confirms. Keep both files short, in plain Markdown.',
  '',
  'Once both files exist, this Dispatcher receives them the next time it starts (TeamLeaders and TeamMates do not). This guide, `.workspace/bootstrap.md`, is then removed automatically; do not edit or delete it yourself. You can also maintain concise personal cross-session notes in `.workspace/memory.md` (optional; injected at Dispatcher launch when non-empty).',
].join('\n');

export function renderMemory(dir: string, memory: string | null): string {
  const lines = [
    '# Personal Memory',
    '',
    `\`${join(dir, 'memory.md')}\` is this Dispatcher's own working notes file for durable personal context (preferences learned over time, key contacts/repos/conventions, active follow-ups). You may create and update it directly without asking first. The user may also edit these \`.workspace/\` files directly; treat the on-disk file as authoritative (this prompt holds only a startup snapshot). Keep \`memory.md\` concise enough to scan at a glance and prune finished follow-ups; do not mirror Team-internal work logs or turn it into a task ledger.`,
  ];
  const trimmed = memory === null ? '' : memory.trim();
  if (trimmed !== '') {
    lines.push('', '## memory.md', '', trimmed);
  }
  return lines.join('\n');
}

export function renderProfile(
  dir: string,
  profile: { identity: string; user: string; memory?: string | null },
): string {
  return [
    '# Profile',
    '',
    `These files come from ${dir}. \`identity.md\` describes who you are; \`user.md\` describes the user you work for.`,
    '',
    '## identity.md',
    '',
    profile.identity.trim(),
    '',
    '## user.md',
    '',
    profile.user.trim(),
    '',
    renderMemory(dir, profile.memory ?? null),
  ].join('\n');
}
