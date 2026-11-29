// Booking times every 2 hours: the bot offers the next 10 (a WhatsApp list), not just 3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVisitSlots, setUtcOffset } from '../src/lib/slots.js';
import { getTemplate } from '../src/lib/templates.js';

setUtcOffset('+05:30');
const now = new Date('2026-12-01T04:30:00Z'); // Tue 1 Dec, 10:00 in India
const ist = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(5, 16).replace('T', ' ');
const EVERY_2H = ['09:00', '11:00', '13:00', '15:00', '17:00', '19:00'];

test('every day, every 2 hours: the next 10 times, from tomorrow', () => {
  const s = buildVisitSlots(now, 10, EVERY_2H.map((time) => ({ day: 'DAILY', time })));
  assert.deepEqual(s.map((x) => ist(x.at)), ['12-02 09:00', '12-02 11:00', '12-02 13:00', '12-02 15:00', '12-02 17:00', '12-02 19:00', '12-03 09:00', '12-03 11:00', '12-03 13:00', '12-03 15:00']);
});

test('Mon–Sat skips Sunday; an old 3-slot plan still gives the same 3 times', () => {
  const sat = new Date('2026-12-05T04:30:00Z'); // Saturday
  assert.equal(ist(buildVisitSlots(sat, 10, [{ day: 'WEEKDAYS', time: '11:00' }])[0].at), '12-07 11:00', 'Sunday 6 Dec skipped');
  const old = buildVisitSlots(now, 10, [{ day: 'TOMORROW', time: '11:00' }, { day: 'SAT', time: '16:00' }, { day: 'SUN', time: '11:00' }]);
  assert.deepEqual(old.map((x) => ist(x.at)), ['12-02 11:00', '12-05 16:00', '12-06 11:00']);
});

test('the templates offer six times a day, 2 hours apart', () => {
  const step = getTemplate('real_estate').flow.steps.find((x) => x.type === 'slots');
  assert.deepEqual(step.plan.map((p) => p.time), EVERY_2H);
});
