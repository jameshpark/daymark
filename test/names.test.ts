import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interpret } from '../src/server/chat/local';
import { resolveStaff } from '../src/server/chat/names';
import { Store } from '../src/server/db';
import { loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { shortName } from '../src/domain/text';
import { MON } from './fixtures';

const ctx = { today: '2026-12-16', week: MON, from: MON, hour: 9, rate: null, opened: [] };

async function roster() {
  const { store } = await Store.open(null);
  seed(store, MON);
  return loadWorld(store).staff;
}

test('every seeded name reads as that person: full name, first name and the calendar name', async () => {
  const staff = await roster();
  const failed: string[] = [];
  for (const s of staff) {
    const first = s.name.split(' ')[0] ?? s.name;
    const unique = staff.filter((o) => o.name.split(' ')[0] === first).length === 1;
    for (const name of [s.name, shortName(s), ...(unique ? [first] : [])]) {
      const message = `${name} called out sick Thursday`;
      const reading = interpret(message, ctx, staff);
      const input = reading.kind === 'call' ? (reading.input as { staff?: string }) : null;
      if (reading.kind !== 'call' || reading.name !== 'callout' || input?.staff !== s.name)
        failed.push(message);
    }
  }
  assert.deepEqual(failed, []);
});

test('the start of a name is a question, never a booking', async () => {
  const staff = await roster();
  for (const message of ['G is out Saturday', 'Mari is out Saturday', 'Jame is out Sunday']) {
    const reading = interpret(message, ctx, staff);
    if (reading.kind === 'call') {
      const match = resolveStaff(staff, (reading.input as { staff: string }).staff);
      assert.equal(match.ok, false, message);
      if (!match.ok) assert.match(match.reason, /Did you mean/, message);
    } else {
      assert.match(reading.text, /\?/, message);
    }
  }
});

test('a name after a comma reads whole, so a cover named there is the person meant', async () => {
  const staff = await roster();
  for (const cover of ['Lily Chen', 'Caleb Reed']) {
    const reading = interpret(`Maria Garcia called out sick Sat Dec 19, ${cover} covers`, ctx, staff);
    assert.equal(reading.kind === 'call' && (reading.input as { cover?: string }).cover, cover);
  }
});
