import type { InspectView, ScheduleView } from '../domain/api';
import type { IsoDate, Post } from '../domain/model';

async function get<T>(path: string): Promise<T> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return (await response.json()) as T;
}

export const api = {
  schedule: (week: IsoDate | null) => get<ScheduleView>(`/api/schedule${week ? `?week=${week}` : ''}`),
  inspect: ({ date, shift, role, skill }: Post) =>
    get<InspectView>(`/api/inspect?${new URLSearchParams({ date, shift, role, ...(skill && { skill }) })}`),
};
