import { rmSync } from 'node:fs';
import { localIsoDate, weekStartOf } from '../domain/dates';
import { DEFAULT_DB_PATH, Store } from './db';
import { own } from './owner';
import { seed } from './seed';

// npm run reset: throw away every change and start again from the seeded weeks around today.

const path = process.env.DB_PATH ?? DEFAULT_DB_PATH;
// A running server keeps its own copy in memory and would write it back over the reset.
const holder = own(path);
if (holder !== null) {
  console.error(`The dev server (pid ${holder}) has ${path} open. Stop it, then run npm run reset.`);
  process.exit(1);
}
rmSync(path, { force: true });
const { store } = await Store.open(path);
seed(store, weekStartOf(localIsoDate(new Date())));
store.close();
console.log(`Reset ${path} to the Willow House demo schedule. Start npm run dev again to load it.`);
