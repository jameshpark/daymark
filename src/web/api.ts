import type {
  ApplyRequest,
  CancelRequest,
  ChatRequest,
  ChatResponse,
  InspectView,
  ScheduleView,
  TranscriptView,
} from '../domain/api';
import type { IsoDate, Post } from '../domain/model';

/** The server answered with an error, as opposed to never answering. */
export class HttpError extends Error {
  constructor(readonly status: number) {
    super(`The server returned ${status}`);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) throw new HttpError(response.status);
  return (await response.json()) as T;
}

export const api = {
  schedule: (week: IsoDate | null) => call<ScheduleView>(`/api/schedule${week ? `?week=${week}` : ''}`),
  transcript: () => call<TranscriptView>('/api/chat'),
  chat: (request: ChatRequest) =>
    call<ChatResponse>('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }),
  apply: (request: ApplyRequest) =>
    call<ChatResponse>('/api/chat/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }),
  cancel: (request: CancelRequest) =>
    call<ChatResponse>('/api/chat/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }),
  /** A booked post by its assignment id, so the answer is about the post that would open. */
  inspect: (of: { assignment: number } | Post) =>
    call<InspectView>(
      `/api/inspect?${new URLSearchParams(
        'assignment' in of
          ? { assignment: String(of.assignment) }
          : { date: of.date, shift: of.shift, role: of.role, ...(of.skill && { skill: of.skill }) },
      )}`,
    ),
};
