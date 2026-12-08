import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { connect, disconnect, clearDb, signIn, makeThread } from './helpers.js';
import { fakeAi } from './fake-ai.js';
import { createApp } from '../src/app.js';
import { setAi } from '../src/services/ai/index.js';
import { COMMITMENTS_FORMAT, commitmentsPrompt, findCommitments, readCommitments } from '../src/services/digest/commitments.js';

const USER = { name: 'Semab', email: 'semab@sift.example' };
const messages = [{ _id: 'm1' }, { _id: 'm2' }, { _id: 'm3' }];
const item = (overrides = {}) => ({
  message: 1,
  who_does_it: 'you',
  for_whom: 'Anna Weber',
  what: 'send the signed contract',
  due: 'by Friday',
  done: false,
  ...overrides,
});
const answer = (commitments, doneReason = 'stop') => ({ text: JSON.stringify({ commitments }), doneReason });

describe('readCommitments', () => {
  it('gives each commitment with the id of the message it was made in', () => {
    expect(readCommitments(answer([item(), item({ message: 3, who_does_it: 'Anna Weber', for_whom: 'you', done: true })]), messages, USER)).toEqual([
      { by: 'you', to: 'Anna Weber', what: 'send the signed contract', due: 'by Friday', messageId: 'm1', done: false },
      { by: 'Anna Weber', to: 'you', what: 'send the signed contract', due: 'by Friday', messageId: 'm3', done: true },
    ]);
  });

  it('calls the user "you", however the model wrote them', () => {
    const named = ['Semab', 'semab', 'Semab (you)', 'Semab <semab@sift.example>', 'SEMAB@sift.example', 'You'];
    const read = readCommitments(answer(named.map((name) => item({ who_does_it: name, for_whom: name }))), messages, USER);
    expect(read.map((c) => [c.by, c.to])).toEqual(named.map(() => ['you', 'you']));
    // Someone else's name is left as it is, address and all.
    expect(readCommitments(answer([item({ who_does_it: 'Semab Müller' })]), messages, USER)[0].by).toBe('Semab Müller');
  });

  it('works for a user without a name', () => {
    const read = readCommitments(answer([item({ who_does_it: 'semab@sift.example' })]), messages, { email: 'semab@sift.example' });
    expect(read[0].by).toBe('you');
  });

  it('points nowhere when the message number is not in the thread', () => {
    const read = readCommitments(answer([item({ message: 0 }), item({ message: 4 }), item({ message: 1.5 })]), messages, USER);
    expect(read.map((c) => c.messageId)).toEqual([null, null, null]);
  });

  it('drops commitments with nobody or nothing in them, and tidies the rest', () => {
    const read = readCommitments(
      answer([
        item({ who_does_it: ' ' }),
        item({ what: '' }),
        item({ what: '  bring gloves ', due: '' }),
        item({ due: 'soon (gleich)' }),
        item({ due: null, done: 'yes' }),
      ]),
      messages,
      USER,
    );
    expect(read.map(({ what, due, done }) => ({ what, due, done }))).toEqual([
      { what: 'bring gloves', due: null, done: false },
      { what: 'send the signed contract', due: 'soon', done: false },
      { what: 'send the signed contract', due: null, done: false },
    ]);
  });

  it('keeps at most twelve', () => {
    expect(readCommitments(answer(Array.from({ length: 20 }, () => item())), messages, USER)).toHaveLength(12);
  });

  it('refuses an answer that is cut off or not a list', () => {
    for (const bad of [answer([item()], 'length'), { text: 'Here are the commitments', doneReason: 'stop' }, { text: '{"items":[]}', doneReason: 'stop' }]) {
      expect(() => readCommitments(bad, messages, USER)).toThrow(expect.objectContaining({ code: 'bad_response' }));
    }
  });

  it('takes an empty list as no commitments', () => {
    expect(readCommitments(answer([]), messages, USER)).toEqual([]);
  });
});

describe('commitmentsPrompt', () => {
  it('names the user, or makes do with the address', () => {
    expect(commitmentsPrompt(USER)).toContain('Write "you" for Semab,');
    expect(commitmentsPrompt({ email: USER.email })).toContain(`Write "you" for ${USER.email},`);
  });
});

describe('findCommitments', () => {
  it('asks for JSON in the format, with the messages numbered and their dates left out', async () => {
    const ai = fakeAi();
    ai.state.answer = () => JSON.stringify({ commitments: [item({ message: 2 })] });
    const thread = [
      { _id: 'a', from: { address: 'anna@vermieter.example' }, sentAt: new Date('2026-05-03'), bodyText: 'Schicken Sie mir den Vertrag?' },
      { _id: 'b', from: { address: USER.email }, folder: 'sent', sentAt: new Date('2026-05-04'), bodyText: 'Mache ich bis Freitag.' },
    ];

    const result = await findCommitments(thread, { user: USER, ai });
    expect(result).toEqual({
      commitments: [{ by: 'you', to: 'Anna Weber', what: 'send the signed contract', due: 'by Friday', messageId: 'b', done: false }],
      model: 'fake/chat',
      messageCount: 2,
      omitted: 0,
    });

    const [asked] = ai.asked;
    expect(asked.format).toEqual(COMMITMENTS_FORMAT);
    expect(asked.temperature).toBe(0);
    expect(asked.system).toBe(commitmentsPrompt(USER));
    const text = asked.messages[0].content;
    expect(text).toMatch(/Message 1\nFrom: anna@vermieter\.example\n\nSchicken Sie mir den Vertrag\?/);
    expect(text).toMatch(/Message 2\nFrom: semab@sift\.example \(you\)\n\nMache ich bis Freitag\./);
    expect(text).not.toContain('Date:');
  });
});

describe('GET /api/threads/:id/commitments', () => {
  const app = createApp();
  let ai;

  beforeAll(connect);
  afterAll(disconnect);
  beforeEach(async () => {
    await clearDb();
    ai = fakeAi();
    ai.state.answer = () => JSON.stringify({ commitments: [item({ message: 2 })] });
    setAi(ai);
  });
  afterEach(() => setAi(undefined));

  const commitmentsOf = (id, cookie) => request(app).get(`/api/threads/${id}/commitments`).set('Cookie', cookie);

  it('needs a session', async () => {
    const res = await request(app).get(`/api/threads/${new mongoose.Types.ObjectId()}/commitments`);
    expect(res.status).toBe(401);
    expect(ai.asked).toHaveLength(0);
  });

  it('answers 404 for a thread that is someone else’s, or not there', async () => {
    const owner = await signIn(app);
    const other = await signIn(app, { email: 'other@sift.example', password: 'correct-horse', name: 'Other' });
    const threadId = await makeThread(owner.user._id, [{ body: 'Private' }]);
    for (const id of [threadId, new mongoose.Types.ObjectId(), 'not-an-id']) {
      expect((await commitmentsOf(id, other.cookie)).status).toBe(404);
    }
    expect(ai.asked).toHaveLength(0);
  });

  it('refuses a thread with only drafts in it', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ folder: 'drafts', isDraft: true }]);
    const res = await commitmentsOf(threadId, cookie);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('nothing_to_summarize');
  });

  it('lists the commitments, pointing at messages of the thread and leaving drafts out', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [
      { body: 'Schicken Sie mir den Vertrag?' },
      { body: 'Draft reply', folder: 'drafts', isDraft: true },
      { body: 'Mache ich bis Freitag.', folder: 'sent', from: { name: 'Semab', address: user.email } },
    ]);

    const res = await commitmentsOf(threadId, cookie);
    expect(res.status).toBe(200);
    const sent = await mongoose.model('Message').findOne({ threadId, folder: 'sent' });
    expect(res.body).toEqual({
      commitments: [{ by: 'you', to: 'Anna Weber', what: 'send the signed contract', due: 'by Friday', messageId: sent.id, done: false }],
      model: 'fake/chat',
      messageCount: 2,
      omitted: 0,
    });
    expect(ai.asked[0].messages[0].content).not.toContain('Draft reply');
  });

  it('says why when the model fails, with its code', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);

    ai.state.fail = 'unavailable';
    let res = await commitmentsOf(threadId, cookie);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'the model failed (unavailable)', code: 'unavailable' });

    ai.state.fail = 'timeout';
    expect((await commitmentsOf(threadId, cookie)).status).toBe(504);

    ai.state.fail = null;
    ai.state.answer = () => 'not JSON';
    res = await commitmentsOf(threadId, cookie);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('bad_response');
  });

  it('stops the model when the browser goes away', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    ai.state.delayMs = 5000;

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    try {
      const leave = new AbortController();
      const pending = fetch(`http://localhost:${server.address().port}/api/threads/${threadId}/commitments`, {
        headers: { cookie },
        signal: leave.signal,
      }).catch(() => {});
      await expect.poll(() => ai.asked.length).toBe(1);
      leave.abort();
      await pending;
      await expect.poll(() => ai.asked[0].signal.aborted).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
