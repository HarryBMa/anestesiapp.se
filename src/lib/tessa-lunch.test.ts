import { describe, expect, it } from 'vitest';
import script from '../../public/a/tessa/narkos-dagblad.js?raw';

// The board is one self-contained script, so the lunch block is cut out of it and run on its own.
type Person = { name: string; short: string; roles: string[]; group: string; note: string; comment: string; relief?: { short: string; time: string }[] };
const src = script.slice(script.indexOf('  const LUNCH ='), script.indexOf('  /* Delight, kept still'));
const lunches = new Function(`${src}; return lunches;`)() as (d: unknown) => void;

const who = (name: string, role: string, note = ''): Person => ({
  name, short: name, note, comment: '',
  roles: [role === 'SSK' ? 'OP' : role], group: role === 'USK' || role === 'TSK' ? role : 'SSK',
});
function cover(...relievers: Person[]) {
  const op = [who('Sara Nord', 'SSK'), who('Per Dahl', 'SSK'), who('Lars Berg', 'USK'), who('Klara Wik', 'TSK')];
  const ane = [who('Elin Wik', 'ANE')];
  lunches({ leads: [], rooms: [{ id: '3701', op, ane }, { id: 'Robot', robot: true, op: [], ane: [] }], pools: [{ name: 'Resurs', rows: relievers }] });
  return Object.fromEntries([...op, ...ane].filter(p => p.relief!.length).map(p => [p.name, p.relief!.map(r => `${r.short} ${r.time}`.trim()).join()]));
}

describe('TESSA lunch cover', () => {
  it('follows who may relieve whom', () => {
    expect(cover(who('A', 'ANE', 'L1'))).toEqual({ 'Elin Wik': 'A' });
    expect(cover(who('O', 'SSK', 'L1 L1 L1 L1'))).toEqual({ 'Sara Nord': 'O', 'Per Dahl': 'O', 'Lars Berg': 'O' });
    expect(cover(who('U', 'USK', 'L1 L1'))).toEqual({ 'Lars Berg': 'U' });
    expect(cover(who('T', 'TSK', 'L1 L1'))).toEqual({ 'Klara Wik': 'T' });
  });
  it('reads initials and time in either order', () => {
    expect(cover(who('O', 'SSK', 'L1 PD 11.30'))).toEqual({ 'Per Dahl': 'O 11:30' });
    expect(cover(who('O', 'SSK', 'L1 9:45 LB'))).toEqual({ 'Lars Berg': 'O 09:45' });
  });
  it('gives the Usk to the Usk reliever even when an Op Ssk is listed first', () => {
    expect(cover(who('O', 'SSK', 'L1 L1 L1'), who('U', 'USK', 'L1'))).toEqual({ 'Sara Nord': 'O', 'Per Dahl': 'O', 'Lars Berg': 'U' });
  });
  it('leaves a code that fits nobody as written, and keeps other text', () => {
    const a = who('A', 'ANE', 'L1 SN'), u = who('U', 'USK', 'L9'), o = who('O', 'SSK', 'Utbildning, L1 SN 11.30, jour');
    expect(cover(a, u, o)).toEqual({ 'Sara Nord': 'O 11:30' });
    expect([a.note, u.note]).toEqual(['L1 SN', 'L9']);
    expect(o.note).not.toContain('L1');
    expect(o.note).toContain('Utbildning');
    expect(o.note).toContain('jour');
  });
});
