import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import react from '@vitejs/plugin-react';
import express from 'express';
import { createServer as createVite } from 'vite';
import { localIsoDate, weekStartOf } from '../domain/dates';
import { api } from './api';
import { createChat } from './chat';
import { clockFor } from './clock';
import { chatConfig } from './config';
import { DEFAULT_DB_PATH, Store } from './db';
import { own } from './owner';
import { seed } from './seed';

// Variables already set in the shell win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');

const port = Number(process.env.PORT ?? 3030);
const dbPath = process.env.DB_PATH ?? DEFAULT_DB_PATH;

// Owned before it's opened, so a second server or npm run reset can't write over this one's copy.
const holder = own(dbPath);
if (holder !== null) {
  console.error(
    `Daymark (pid ${holder}) already has ${dbPath} open. Stop it first, or start this one with its own DB_PATH.`,
  );
  process.exit(1);
}
const { store, created } = await Store.open(dbPath);
if (created) seed(store, weekStartOf(localIsoDate(new Date())));

const chat = createChat(chatConfig(process.env));
const app = express();
const server = createServer(app);
const vite = await createVite({
  configFile: false,
  root: 'src/web',
  plugins: [react()],
  appType: 'spa',
  server: { middlewareMode: true, hmr: { server } },
});
app.use('/api', api(store, chat, clockFor(store, process.env)));
app.use(vite.middlewares);

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(`Port ${port} is busy. Start on another one with PORT=${port + 1} npm run dev`);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Daymark is running at http://127.0.0.1:${port} (chat: ${chat.mode.label})`);
  if (created) console.log(`Seeded ${dbPath} with the Willow House demo. npm run reset starts it over.`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    store.close();
    void vite.close().then(() => process.exit(0));
  });
}
