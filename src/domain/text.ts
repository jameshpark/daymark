import { formatShift } from './dates';
import { postLabel, type Post } from './model';

/** "1 shift", "3 shifts". */
export function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

/** "Ana", "Ana and Bo", "Ana, Bo and Cy". */
export function listOf(items: readonly string[], conjunction = 'and'): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

/** "Sat Dec 19 day CNA · memory care" */
export function describePost(post: Post): string {
  return `${formatShift(post.date, post.shift)} ${postLabel(post)}`;
}
