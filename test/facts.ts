import { z } from 'zod';
import type { Store } from '../src/server/db';

/** The tables that hold the schedule's facts. Changes and messages are the history of edits, not facts. */
export const FACT_TABLES = [
  'staff',
  'staff_role',
  'staff_skill',
  'availability',
  'absence',
  'coverage_rule',
  'coverage_override',
  'assignment',
  'offer',
] as const;

const row = z.record(z.string(), z.unknown());

/** Every fact row in a fixed order, as one string: equal strings mean an identical schedule. */
export function facts(store: Store): string {
  return JSON.stringify(
    Object.fromEntries(
      FACT_TABLES.map((t) => [
        t,
        store
          .all(`SELECT * FROM ${t}`, [], row)
          .map((r) => JSON.stringify(r))
          .sort(),
      ]),
    ),
  );
}
