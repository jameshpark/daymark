import { rmSync } from 'node:fs';
import { localIsoDate, weekStartOf } from '../domain/dates';
import { DEFAULT_DB_PATH, Store } from './db';
import { seed } from './seed';

// npm run reset: throw away every change and start again from the seeded weeks around today.
// A running server keeps its own copy in memory, so stop it first and start it again after.

const path = process.env.DB_PATH ?? DEFAULT_DB_PATH;
rmSync(path, { force: true });
const { store } = await Store.open(path);
seed(store, weekStartOf(localIsoDate(new Date())));
store.close();
console.log(`Reset ${path} to the Willow House demo schedule. Start npm run dev again to load it.`);
