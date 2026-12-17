import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * One process owns a database file at a time: the server keeps its copy in
 * memory and writes it back, so a second server or a reset would lose changes.
 * The owner's pid sits in `<path>.pid`, created exclusively before the file is
 * opened, and removed when this process exits however it exits. A marker left
 * by a process that's gone is taken over. Returns the pid of another live
 * owner, or null once this process owns it.
 */
export function own(path: string): number | null {
  const marker = `${path}.pid`;
  // Linked into place whole, so nobody ever reads a marker without its pid.
  const mine = `${marker}.${process.pid}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(mine, String(process.pid));
  try {
    for (let tries = 0; tries < 2; tries++) {
      try {
        linkSync(mine, marker);
        process.once('exit', () => {
          if (holderOf(marker) === process.pid) rmSync(marker, { force: true });
        });
        return null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = holderOf(marker);
        if (holder !== null && alive(holder)) return holder;
        rmSync(marker, { force: true });
      }
    }
  } finally {
    rmSync(mine, { force: true });
  }
  throw new Error(`Couldn't take ${marker}. Remove it if no Daymark is running.`);
}

function holderOf(marker: string): number | null {
  try {
    const pid = Number(readFileSync(marker, 'utf8'));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
