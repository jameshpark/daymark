import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  applyRequestSchema,
  cancelRequestSchema,
  chatRequestSchema,
  inspectQuerySchema,
  type TranscriptView,
} from '../domain/api';
import { localIsoDate } from '../domain/dates';
import { isoDateSchema } from '../domain/model';
import { apply, cancel, respond, type Chat } from './chat';
import type { Store } from './db';
import { listMessages, loadWorld } from './repo';
import { inspectView, scheduleView } from './views';

/**
 * The JSON API. Reads are plain GETs. A chat turn writes only an undo; the schedule changes when a
 * preview is applied, and cancelling one writes nothing. A turn the
 * server declines is still a 200 with `ok: false`, because the reply is the answer.
 * 400 is kept for requests the web app would never send.
 */
export function api(store: Store, chat: Chat, now = () => new Date()): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '16kb' }));

  router.get('/schedule', (req, res) => {
    const week = isoDateSchema.optional().safeParse(req.query.week);
    if (!week.success) return badRequest(res, week.error);
    const at = now();
    res.json(scheduleView(store, week.data ?? null, localIsoDate(at), at.getHours()));
  });

  router.get('/chat', (_req, res) => {
    res.json({ mode: chat.mode, messages: listMessages(store) } satisfies TranscriptView);
  });

  router.post('/chat', async (req, res) => {
    const request = chatRequestSchema.safeParse(req.body);
    if (!request.success) return badRequest(res, request.error);
    res.json(await respond(store, chat.translator, request.data, now()));
  });

  router.post('/chat/apply', (req, res) => {
    const request = applyRequestSchema.safeParse(req.body);
    if (!request.success) return badRequest(res, request.error);
    res.json(apply(store, request.data, now()));
  });

  router.post('/chat/cancel', (req, res) => {
    const request = cancelRequestSchema.safeParse(req.body);
    if (!request.success) return badRequest(res, request.error);
    res.json(cancel(store, request.data));
  });

  router.get('/inspect', (req, res) => {
    const query = inspectQuerySchema.safeParse(req.query);
    if (!query.success) return badRequest(res, query.error);
    const world = loadWorld(store);
    const q = query.data;
    const of = 'assignment' in q ? world.assignments.find((a) => a.id === q.assignment) : q;
    if (!of) return res.status(404).json({ error: 'That shift is no longer on the schedule.' });
    res.json(inspectView(world, of));
  });

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(error);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });
  return router;
}

function badRequest(res: Response, error: z.ZodError) {
  res.status(400).json({ error: z.prettifyError(error) });
}
