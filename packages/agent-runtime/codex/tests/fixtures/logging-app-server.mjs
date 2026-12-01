/** Synthetic startup protocol; observe permissions before writing inherited logs. */
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { expectOwnerOnlyPermissions } from '../../../../../common/testing/test-permissions.mjs';

const paths = JSON.parse(process.env.DREAMUX_TEST_LOG_PATHS);
const errors = [];
for (const [path, mode] of paths) {
  try {
    await expectOwnerOnlyPermissions(path, mode);
  } catch (error) {
    errors.push(String(error));
  }
}
await writeFile(
  process.env.DREAMUX_TEST_LOG_OBSERVATION,
  JSON.stringify(errors),
);
process.stderr.write('fixture stderr\n');

const transport = process.argv[process.argv.indexOf('--listen') + 1];
if (transport !== 'stdio://') {
  throw new Error(`expected stdio:// transport, got ${transport}`);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result =
    request.method === 'initialize'
      ? { userAgent: 'fixture', codexHome: '', platformOs: process.platform }
      : {
          thread: { id: 'fixture-thread' },
          model: 'fixture',
          reasoningEffort: null,
        };
  process.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
});
