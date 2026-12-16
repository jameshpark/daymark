import type { Role, Staff } from '../domain/model';

export const ROLE_COLOR: Record<Role, string> = { RN: 'green', LPN: 'blue', CNA: 'purple', MED_TECH: 'gold' };

/** "Maria G." fits a position card at laptop width. */
export function shortName(staff: Pick<Staff, 'name'>): string {
  const [first, last] = staff.name.split(' ');
  return last ? `${first} ${last[0]}.` : staff.name;
}
