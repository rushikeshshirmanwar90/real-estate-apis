/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run with node */
/**
 * Type-checks only the .ts/.tsx files changed since a git ref (and what they
 * import), because the full-project `tsc` runs out of memory on an 8 GB Mac.
 * Reports only errors on the changed lines (and in new files).
 *
 *   node scripts/typecheck-changed.js                 # changed since main
 *   node scripts/typecheck-changed.js payments/step-3a
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const base = process.argv[2] || 'main';
const root = path.resolve(__dirname, '..');
const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

const changed = [
  ...git(['diff', '--name-only', '--diff-filter=ACMR', `${base}...HEAD`]).split('\n'),
  ...git(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']).split('\n'),
  ...git(['ls-files', '--others', '--exclude-standard']).split('\n'),
]
  .map((f) => f.trim())
  .filter((f) => /\.(ts|tsx)$/.test(f) && !f.startsWith('scripts/') && fs.existsSync(path.join(root, f)));
const files = [...new Set(changed)];

// The lines changed in each file (new files: every line), from the diff with base
const untracked = new Set(git(['ls-files', '--others', '--exclude-standard']).split('\n').map((f) => f.trim()));
const changedLines = new Map();
for (const f of files) {
  if (untracked.has(f)) {
    changedLines.set(f, null);
    continue;
  }
  const lines = new Set();
  for (const hunk of git(['diff', '-U0', base, '--', f]).matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let i = start; i < start + count; i++) lines.add(i);
  }
  changedLines.set(f, lines);
}
const onChangedLine = (l) => {
  const m = /^(.+?)\((\d+),\d+\): error TS/.exec(l);
  if (!m || !changedLines.has(m[1])) return false;
  const lines = changedLines.get(m[1]);
  return lines === null || lines.has(Number(m[2]));
};

if (files.length === 0) {
  console.log(`No changed .ts files since ${base}`);
  process.exit(0);
}

const config = path.join(root, 'tsconfig.changed.json');
fs.writeFileSync(
  config,
  JSON.stringify(
    {
      extends: './tsconfig.json',
      compilerOptions: { incremental: false, plugins: [] },
      include: ['next-env.d.ts', 'types/**/*.d.ts'],
      files,
    },
    null,
    2
  )
);
console.log(`Type-checking ${files.length} changed file(s) since ${base}`);
try {
  const result = spawnSync(
    process.execPath,
    ['--max-old-space-size=4096', path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--pretty', 'false', '-p', config],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  if (result.error || result.signal) throw result.error || new Error(`tsc stopped: ${result.signal}`);
  // Only errors on changed lines count: older code has old errors (models
  // declared with `let X; try {...}` are implicitly any everywhere they are used)
  const lines = `${result.stdout}${result.stderr}`.split('\n').filter(Boolean);
  const errorLines = lines.filter((l) => /\(\d+,\d+\): error TS/.test(l));
  const mine = errorLines.filter(onChangedLine);
  if (errorLines.length === 0 && result.status !== 0) {
    console.log(lines.join('\n'));
    process.exitCode = result.status ?? 1;
  } else {
    if (mine.length) console.log(mine.join('\n'));
    console.log(`${mine.length} error(s) on changed lines; ${errorLines.length - mine.length} older ones elsewhere (not counted)`);
    process.exitCode = mine.length ? 1 : 0;
  }
} finally {
  fs.unlinkSync(config);
}
