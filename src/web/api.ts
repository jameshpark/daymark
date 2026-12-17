import type {
  ApplyRequest,
  ChatRequest,
  ChatResponse,
  InspectView,
  ScheduleView,
  TranscriptView,
} from '../domain/api';
import type { IsoDate, Post } from '../domain/model';

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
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
  inspect: ({ date, shift, role, skill }: Post) =>
    call<InspectView>(`/api/inspect?${new URLSearchParams({ date, shift, role, ...(skill && { skill }) })}`),
};
