// Hiring / placement agency: a student registers, uploads a resume and books an HR screening call.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { setup, all } from './helpers.js';
import { flowFromTemplate } from '../src/lib/templates.js';
import { validateFlow } from '../src/lib/flow.js';

let newChat, TENANT;
before(async () => { ({ newChat, TENANT } = await setup()); });
const agency = () => ({ ...structuredClone(TENANT), industry: 'placement', businessName: 'Demo Placements', profile: { ...TENANT.profile, displayName: 'Demo Placements' }, flow: flowFromTemplate('placement') });

test('placement template passes the Flow Builder checks', () => {
  const { errors } = validateFlow(flowFromTemplate('placement'));
  assert.deepEqual(errors, []);
});

test('student: profile, resume upload, HR call, registered pass', async () => {
  const c = newChat({ language: 'en', tenant: agency() });
  assert.match((await c.text('hi'))[0].text, /candidates/);
  assert.match(all(await c.choose('Find a job')), /full name/);
  assert.match(all(await c.text('priya sharma')), /highest qualification/);
  await c.choose('B.Tech');
  assert.match(all(await c.text('CSE, 2025')), /work experience/);
  await c.choose('Fresher');
  await c.choose('IT / Software');
  await c.choose('Hyderabad');
  assert.match(all(await c.text('Java, SQL, communication')), /email/);
  assert.match(all(await c.text('Priya@Example.com')), /resume/);
  const r = await c.raw({ type: 'document', document: { id: 'm1', filename: 'Priya_Resume.pdf' }, _media: { key: 'inbound/t1/0123456789abcdef0123456789abcdef.pdf', filename: 'Priya_Resume.pdf' } });
  assert.match(all(r), /HR screening call/);
  assert.equal(c.lead.data.resume, 'Priya_Resume.pdf');
  assert.equal(c.lead.data.resume_file, '0123456789abcdef0123456789abcdef.pdf');
  const pass = all(await c.choose(c.options()[0].title));
  assert.match(pass, /Candidate profile registered/);
  assert.match(pass, /Name:\* Priya Sharma/);
  assert.match(pass, /Resume:\* Priya_Resume.pdf/);
  assert.match(pass, /never asks candidates for money/);
  assert.equal(c.lead.data.email, 'priya@example.com');
  assert.equal(c.lead.status, 'CONVERTED');
});

test('resume step: "later" moves on, a voice note is not a resume', async () => {
  const c = newChat({ language: 'en', tenant: agency() });
  await c.text('hi'); await c.choose('Internship'); await c.text('Ravi'); await c.choose('Diploma');
  await c.text('ECE 2024'); await c.choose('Fresher'); await c.choose('Core'); await c.choose('Chennai');
  await c.text('AutoCAD'); await c.text('ravi@test.in');
  assert.match(all(await c.raw({ type: 'audio', audio: { id: 'a' } })), /doesn't look right|resume/i);
  assert.match(all(await c.text('later')), /HR screening call/);
  assert.equal(c.lead.data.resume, 'Will share later');
});

test('employer branch: hiring requirement', async () => {
  const c = newChat({ language: 'en', tenant: agency() });
  await c.text('hi');
  assert.match(all(await c.choose('I want to hire')), /company name/);
  await c.text('Acme Pvt Ltd'); await c.text('10 telecallers, Hyderabad');
  assert.match(all(await c.text('Anil, anil@acme.in')), /Hiring requirement received/);
});
