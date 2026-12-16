import { createServer } from 'node:http';
import react from '@vitejs/plugin-react';
import express from 'express';
import { createServer as createVite } from 'vite';

const port = Number(process.env.PORT ?? 3030);

const app = express();
const server = createServer(app);
const vite = await createVite({
  configFile: false,
  root: 'src/web',
  plugins: [react()],
  appType: 'spa',
  server: { middlewareMode: true, hmr: { server } },
});
app.use(vite.middlewares);

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(`Port ${port} is busy. Start on another one with PORT=${port + 1} npm run dev`);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => console.log(`Daymark is running at http://127.0.0.1:${port}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    void vite.close().then(() => process.exit(0));
  });
}
