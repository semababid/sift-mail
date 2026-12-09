import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { connect, disconnect, clearDb, signIn, makeThread } from './helpers.js';
import { fakeAi } from './fake-ai.js';
import { createApp } from '../src/app.js';
import { setAi } from '../src/services/ai/index.js';
import { Digest, Message } from '../src/models/index.js';
import { refreshThread } from '../src/services/thread-summary.js';
import { digestKey, saveDigest } from '../src/services/digest/cache.js';

const USER = { name: 'Semab', email: 'semab@sift.example' };
const id = () => new mongoose.Types.ObjectId();

describe('digestKey', () => {
  const messages = [{ _id: id() }, { _id: id() }];
  const key = (kind, list, { user = USER, model = 'qwen3.5:9b' } = {}) => digestKey(kind, list, { user, model });

  it('is the same for the same messages, prompt and model', () => {
    expect(key('summary', messages)).toBe(key('summary', [...messages]));
    expect(key('summary', messages)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with a new message, one fewer, or the order', () => {
    const base = key('summary', messages);
    expect(key('summary', [...messages, { _id: id() }])).not.toBe(base);
    expect(key('summary', messages.slice(1))).not.toBe(base);
    expect(key('summary', [...messages].reverse())).not.toBe(base);
  });

  it('changes once a message that was still being fetched has its text', () => {
    const pending = [messages[0], { ...messages[1], bodyStatus: 'pending' }];
    expect(key('summary', pending)).not.toBe(key('summary', messages));
    expect(key('summary', [messages[0], { ...messages[1], bodyStatus: 'fetched' }])).toBe(key('summary', messages));
  });

  it('changes with the prompt, the model and the kind', () => {
    const base = key('summary', messages);
    expect(key('summary', messages, { user: { ...USER, name: 'Semab A.' } })).not.toBe(base);
    expect(key('summary', messages, { model: 'llama3.2' })).not.toBe(base);
    expect(key('commitments', messages)).not.toBe(base);
    expect(key('commitments', messages, { user: { ...USER, name: 'Semab A.' } })).not.toBe(key('commitments', messages));
  });
});

// A server-sent event stream as [{ event, data }].
const parseEvents = (body) =>
  body
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const [event, data] = block.split('\n').map((line) => line.slice(line.indexOf(':') + 2));
      return { event, data: JSON.parse(data) };
    });
const readStream = (req) =>
  req.buffer(true).parse((res, done) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => (body += chunk));
    res.on('end', () => done(null, body));
  });

describe('saved digests', () => {
  const app = createApp();
  let ai;
  let summaries;

  beforeAll(connect);
  afterAll(disconnect);
  beforeEach(async () => {
    await clearDb();
    ai = fakeAi();
    summaries = 0;
    // A different summary each time, so a saved one can be told from a new one.
    ai.state.answer = (asked) => {
      if (asked.format) return JSON.stringify({ commitments: [{ message: 1, who_does_it: 'you', for_whom: 'Anna', what: 'reply', due: null, done: false }] });
      summaries += 1;
      return `Summary number ${summaries}.`;
    };
    setAi(ai);
  });
  afterEach(() => {
    setAi(undefined);
    vi.restoreAllMocks();
  });

  const summarize = async (threadId, cookie, query = '') =>
    parseEvents((await readStream(request(app).get(`/api/threads/${threadId}/digest${query}`).set('Cookie', cookie))).body);
  const doneOf = (events) => events.find((e) => e.event === 'done')?.data;
  const open = (threadId, cookie) => request(app).get(`/api/threads/${threadId}`).set('Cookie', cookie);
  const reply = async (userId, threadId) => {
    await Message.create({
      userId,
      threadId,
      from: { address: 'anna@vermieter.example' },
      subject: 'Betreff',
      bodyText: 'Noch eine Frage.',
      snippet: 'Noch eine Frage.',
      folder: 'inbox',
      sentAt: new Date(),
    });
    await refreshThread(threadId);
  };

  it('answer a second request for the summary at once, without the model', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }, { body: 'Hallo zurück' }]);

    const first = await summarize(threadId, cookie);
    expect(doneOf(first)).not.toHaveProperty('savedAt');
    const again = await summarize(threadId, cookie);

    expect(ai.asked).toHaveLength(1);
    expect(again.map((e) => e.event)).toEqual(['start', 'text', 'done']);
    expect(again[1].data).toEqual({ text: 'Summary number 1.' });
    expect(doneOf(again)).toEqual({ ...doneOf(first), savedAt: expect.any(String) });
    expect(Date.parse(doneOf(again).savedAt)).toBeLessThanOrEqual(Date.now());
  });

  it('ask the model again for a fresh summary, and keep that one instead', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    await summarize(threadId, cookie);

    expect(doneOf(await summarize(threadId, cookie, '?fresh=1')).summary).toBe('Summary number 2.');
    expect(doneOf(await summarize(threadId, cookie)).summary).toBe('Summary number 2.');
    expect(ai.asked).toHaveLength(2);
    expect(await Digest.countDocuments({ threadId, kind: 'summary' })).toBe(1);
  });

  it('are not used once a new reply arrives', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    await summarize(threadId, cookie);
    await reply(user._id, threadId);

    const after = doneOf(await summarize(threadId, cookie));
    expect(after.summary).toBe('Summary number 2.');
    expect(after.messageCount).toBe(2);
    expect(ai.asked).toHaveLength(2);
  });

  it('are not changed by a draft, which the model never reads', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    await summarize(threadId, cookie);
    await Message.create({ userId: user._id, threadId, from: { address: user.email }, subject: 'Re', bodyText: 'Draft', folder: 'drafts', isDraft: true, sentAt: new Date() });

    await summarize(threadId, cookie);
    expect(ai.asked).toHaveLength(1);
    expect((await open(threadId, cookie)).body.digest.summary).toMatchObject({ summary: 'Summary number 1.' });
  });

  it('do not keep a summary that was cut off, or one that failed', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);

    ai.state.doneReason = 'length';
    await summarize(threadId, cookie);
    ai.state.doneReason = 'stop';
    ai.state.fail = 'timeout';
    await summarize(threadId, cookie);
    expect(await Digest.countDocuments()).toBe(0);
  });

  it('still finish the summary when it cannot be kept', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    vi.spyOn(Digest, 'updateOne').mockRejectedValueOnce(new Error('database gone'));

    const events = await summarize(threadId, cookie);
    expect(events.at(-1).event).toBe('done');
    expect(events.some((e) => e.event === 'error')).toBe(false);
  });

  it('keep the commitments too, with fresh=1 and new replies working the same way', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    const commitments = (query = '') => request(app).get(`/api/threads/${threadId}/commitments${query}`).set('Cookie', cookie);

    const first = await commitments();
    const again = await commitments();
    expect(again.body).toEqual({ ...first.body, savedAt: expect.any(String) });
    expect(ai.asked).toHaveLength(1);

    expect((await commitments('?fresh=1')).body).not.toHaveProperty('savedAt');
    expect(ai.asked).toHaveLength(2);
    await reply(user._id, threadId);
    expect((await commitments()).body.messageCount).toBe(2);
    expect(ai.asked).toHaveLength(3);
  });

  it('come with the thread when it is opened, while they still fit it', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    expect((await open(threadId, cookie)).body.digest).toEqual({ summary: null, commitments: null });

    await summarize(threadId, cookie);
    let { digest } = (await open(threadId, cookie)).body;
    expect(digest.summary).toMatchObject({ summary: 'Summary number 1.', savedAt: expect.any(String) });
    expect(digest.commitments).toBeNull();

    await request(app).get(`/api/threads/${threadId}/commitments`).set('Cookie', cookie);
    ({ digest } = (await open(threadId, cookie)).body);
    expect(digest.commitments.commitments).toHaveLength(1);

    await reply(user._id, threadId);
    expect((await open(threadId, cookie)).body.digest).toEqual({ summary: null, commitments: null });
    expect(ai.asked).toHaveLength(2);
  });

  it('belong to their user', async () => {
    const owner = await signIn(app);
    const threadId = await makeThread(owner.user._id, [{ body: 'Hallo' }]);
    await summarize(threadId, owner.cookie);
    // Saved under someone else, the same key does not count.
    await Digest.updateMany({}, { $set: { userId: id() } });
    expect((await open(threadId, owner.cookie)).body.digest.summary).toBeNull();
  });

  it('are kept one to a thread and kind, even when two are saved at once', async () => {
    const place = { userId: id(), threadId: id() };
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => saveDigest('summary', { ...place, key: `key-${i}`, result: { summary: `${i}` } })),
    );
    expect(await Digest.countDocuments(place)).toBe(1);
  });

  it('go when their thread does', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    await summarize(threadId, cookie);
    expect(await Digest.countDocuments({ threadId })).toBe(1);

    await Message.deleteMany({ threadId });
    await refreshThread(threadId);
    expect(await Digest.countDocuments({ threadId })).toBe(0);
  });

  it('refuse anything but fresh=1', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    for (const query of ['?fresh=yes', '?fresh=0', '?other=1']) {
      expect((await request(app).get(`/api/threads/${threadId}/commitments${query}`).set('Cookie', cookie)).status).toBe(400);
      expect((await request(app).get(`/api/threads/${threadId}/digest${query}`).set('Cookie', cookie)).status).toBe(400);
    }
    expect(ai.asked).toHaveLength(0);
  });
});
