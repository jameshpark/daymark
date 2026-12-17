import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { own } from '../src/server/owner';

const tsx = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });

test('one process owns a database: a second owner and npm run reset are refused while it lives', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'daymark-')), 'db', 'daymark.sqlite');
  assert.equal(own(path), null);
  assert.equal(readFileSync(`${path}.pid`, 'utf8'), String(process.pid));
  assert.equal(own(path), process.pid);
  const reset = tsx(['src/server/reset.ts'], { DB_PATH: path });
  assert.equal(reset.status, 1);
  assert.match(reset.stderr, new RegExp(`The dev server \\(pid ${process.pid}\\) has .* open`));
  assert.equal(existsSync(path), false);
});

test("a marker left by a process that's gone is taken over, and an owner's marker goes when it exits", () => {
  const path = join(mkdtempSync(join(tmpdir(), 'daymark-')), 'daymark.sqlite');
  const gone = tsx(['-e', 'process.exit(0)'], {});
  assert.equal(gone.status, 0);
  writeFileSync(`${path}.pid`, String(gone.pid));
  const child = tsx(
    [
      '-e',
      `import('./src/server/owner.ts').then(({ own }) => { console.log(own(${JSON.stringify(path)})); process.exit(3); })`,
    ],
    {},
  );
  assert.equal(child.stdout.trim(), 'null');
  assert.equal(child.status, 3);
  assert.equal(existsSync(`${path}.pid`), false);
  const reset = tsx(['src/server/reset.ts'], { DB_PATH: path });
  assert.equal(reset.status, 0, reset.stderr);
  assert.equal(existsSync(path), true);
  assert.equal(existsSync(`${path}.pid`), false);
});
