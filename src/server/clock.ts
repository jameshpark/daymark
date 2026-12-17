import type { Store } from './db';
import { storedToday } from './repo';

/**
 * What the app takes as now. A seeded demo stays on its Wednesday at 9am, so the
 * story reads the same whatever day it runs; DAYMARK_CLOCK=real follows the wall clock.
 */
export function clockFor(store: Store, env: NodeJS.ProcessEnv): () => Date {
  const today = env.DAYMARK_CLOCK === 'real' ? null : storedToday(store);
  if (!today) return () => new Date();
  const [year = 0, month = 1, day = 1] = today.split('-').map(Number);
  return () => new Date(year, month - 1, day, 9);
}
