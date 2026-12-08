import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { connect, disconnect, clearDb, signIn, makeThread } from './helpers.js';
import { fakeAi } from './fake-ai.js';
import { createApp } from '../src/app.js';
import { setAi } from '../src/services/ai/index.js';
import {
  DIGEST_CHARS,
  MESSAGE_CHARS,
  digestEmail,
  digestMessages,
  digestPrompt,
  summarizeThread,
  threadText,
} from '../src/services/digest/summarize.js';

const SELF = 'semab@sift.example';
const at = (minute) => new Date(Date.UTC(2026, 4, 3, 10, minute));
const mail = (overrides = {}) => ({
  from: { name: 'Anna Weber', address: 'anna@vermieter.example' },
  folder: 'inbox',
  sentAt: at(0),
  bodyText: 'Hallo',
  ...overrides,
});

describe('digestEmail', () => {
  it('gives the sender and the time, then the text', () => {
    expect(digestEmail(mail({ bodyText: 'Die Kaution ist da.' }), { self: SELF })).toBe(
      'From: Anna Weber <anna@vermieter.example>\nDate: Sun, 3 May 2026\n\nDie Kaution ist da.',
    );
  });

  it('says who a message went to, marking the user, and when it came from a mailing list', () => {
    const message = mail({
      to: [{ name: 'Semab', address: SELF }],
      cc: [{ address: 'jonas@mail.example' }],
      bulk: true,
      listName: 'Fachschaft Informatik',
    });
    expect(digestEmail(message, { self: SELF })).toMatch(
      /^From: Anna Weber <anna@vermieter\.example>\nTo: Semab <semab@sift\.example> \(you\), jonas@mail\.example\nDate: Sun, 3 May 2026\nMailing list: Fachschaft Informatik\n\n/,
    );
  });

  it('can leave the date out', () => {
    expect(digestEmail(mail(), { self: SELF, dates: false })).toBe('From: Anna Weber <anna@vermieter.example>\n\nHallo');
  });

  it('leaves out what the message quotes, with the line that introduces it', () => {
    const english = 'Sounds good.\n\nOn Sun, 3 May 2026 at 10:00, Anna Weber <anna@vermieter.example> wrote:\n> Is Friday fine?\n> Anna';
    const german = 'Passt.\n\nAm Mo., 3. Mai 2026 um 10:00 Uhr schrieb Anna Weber <anna@vermieter.example>:\n>Geht Freitag?';
    const plain = 'Ok.\nAm 03.05.2026 um 10:00 schrieb Anna Weber:\n> Geht Freitag?';
    expect(digestEmail(mail({ bodyText: english }), { self: SELF })).toMatch(/\n\nSounds good\.$/);
    expect(digestEmail(mail({ bodyText: german }), { self: SELF })).toMatch(/\n\nPasst\.$/);
    expect(digestEmail(mail({ bodyText: plain }), { self: SELF })).toMatch(/\n\nOk\.$/);
  });

  it('keeps a line that looks like one but has no quote under it', () => {
    const body = 'On Monday I wrote to the landlord:\nthe heating is broken.\nAm Ende schrieb er:\n\nnichts.';
    expect(digestEmail(mail({ bodyText: body }), { self: SELF })).toMatch(/\n\nOn Monday I wrote to the landlord:\nthe heating is broken\.\nAm Ende schrieb er:\n\nnichts\.$/);
  });

  it('shortens links, which say nothing and take a lot of room', () => {
    const body = 'Unterschreiben: https://sign.example/doc?id=8f2a9c&utm_source=mail.';
    expect(digestEmail(mail({ bodyText: body }), { self: SELF })).toContain('Unterschreiben: (link).');
  });

  it('drops lines left with nothing to read, as newsletters are full of', () => {
    const body = 'New people to discover\n\n[https://n.example/a?b=1\n]\n   \n\n\n\n(https://n.example/c)\n* * *\nView profile [https://n.example/d]';
    expect(digestEmail(mail({ bodyText: body }), { self: SELF })).toMatch(/\n\nNew people to discover\n\nView profile \[\(link\)\]$/);
  });

  it('marks the user’s own mail, by folder, by address or by the account it came from', () => {
    const mine = [
      mail({ folder: 'sent', from: { address: 'old-alias@mail.example' } }),
      mail({ from: { name: 'Semab', address: 'Semab@Sift.example' } }),
      mail({ from: { address: 'semab@mail.example' }, imap: { account: 'semab@mail.example' } }),
    ];
    for (const message of mine) expect(digestEmail(message, { self: SELF }).split('\n')[0]).toMatch(/ \(you\)$/);
    expect(digestEmail(mail(), { self: SELF }).split('\n')[0]).not.toContain('(you)');
  });

  it('cuts a long message, and says so', () => {
    const text = digestEmail(mail({ bodyText: 'Wort '.repeat(2000) }), { self: SELF, chars: 100 });
    expect(text.endsWith(' [...]')).toBe(true);
    expect(text.split('\n\n')[1].length).toBeLessThanOrEqual(100 + ' [...]'.length);
  });

  it('says when there is no text to read', () => {
    expect(digestEmail(mail({ bodyText: '> only a quote' }), { self: SELF })).toMatch(/\(no text\)$/);
    expect(digestEmail(mail({ bodyStatus: 'pending', bodyText: '' }), { self: SELF })).toMatch(/not been fetched yet\)$/);
  });
});

describe('threadText', () => {
  const messages = (n, chars = 100) =>
    Array.from({ length: n }, (_, i) => mail({ sentAt: at(i), bodyText: `message ${i} ${'x'.repeat(chars)}` }));

  it('gives the whole thread, oldest first, when it fits', () => {
    const { text, omitted } = threadText(messages(3), { self: SELF });
    expect(omitted).toBe(0);
    expect(text.startsWith('<thread>\n')).toBe(true);
    expect(text.endsWith('\n</thread>')).toBe(true);
    expect([...text.matchAll(/message (\d)/g)].map((m) => m[1])).toEqual(['0', '1', '2']);
    expect(text).not.toContain('left out');
  });

  it('keeps the first message and the newest when the thread is too long, and says how many went', () => {
    // Each message is about 340 characters with its number, so a budget of
    // 1,100 holds three of them.
    const { text, omitted } = threadText(messages(10, 250), { self: SELF, budget: 1100 });
    expect([...text.matchAll(/message (\d)/g)].map((m) => m[1])).toEqual(['0', '8', '9']);
    expect(omitted).toBe(7);
    expect(text).toMatch(/message 0 x+\n\n---\n\n\(7 messages left out here\)\n\n---\n\nMessage 9\nFrom:/);
    expect(text.length).toBeLessThan(1100 + 100);
  });

  it('stays within the budget on a long thread of long messages', () => {
    const { text, omitted } = threadText(messages(40, 5000), { self: SELF });
    expect(text.length).toBeLessThanOrEqual(DIGEST_CHARS + 100);
    expect(omitted).toBe(40 - Math.floor(DIGEST_CHARS / (MESSAGE_CHARS + 100)));
  });

  it('numbers each message by its place in the whole thread', () => {
    const { text } = threadText(messages(10, 250), { self: SELF, budget: 1100 });
    expect([...text.matchAll(/^Message (\d+)$/gm)].map((m) => m[1])).toEqual(['1', '9', '10']);
  });

  it('says "message" for one', () => {
    const { text } = threadText(messages(3, 250), { self: SELF, budget: 700 });
    expect(text).toContain('(1 message left out here)');
  });
});

describe('digestPrompt', () => {
  it('names the user, or makes do with the address', () => {
    expect(digestPrompt({ name: 'Semab', email: SELF })).toContain(`for the person whose mailbox it is in, Semab <${SELF}>.`);
    expect(digestPrompt({ name: '', email: SELF })).toContain(`it is in, ${SELF}.`);
  });
});

describe('summarizeThread', () => {
  it('streams the answer and reports how it went', async () => {
    const ai = fakeAi();
    ai.state.answer = () => ' You agreed to pay the deposit by Friday. ';
    const pieces = [];
    const result = await summarizeThread([mail(), mail({ sentAt: at(5) })], {
      user: { name: 'Semab', email: SELF },
      onText: (text) => pieces.push(text),
      ai,
    });

    expect(pieces.join('')).toBe(' You agreed to pay the deposit by Friday. ');
    expect(result).toEqual({
      summary: 'You agreed to pay the deposit by Friday.',
      cutOff: false,
      model: 'fake/chat',
      messageCount: 2,
      omitted: 0,
    });
    const [asked] = ai.asked;
    expect(asked.system).toBe(digestPrompt({ name: 'Semab', email: SELF }));
    expect(asked.messages).toHaveLength(1);
    expect(asked.messages[0].content).toMatch(/^<thread>\n/);
    expect(asked).not.toHaveProperty('format');
    expect(asked.maxTokens).toBeGreaterThan(0);
  });

  it('says when the summary ran into the token limit', async () => {
    const ai = fakeAi();
    ai.state.answer = () => 'You agreed to';
    ai.state.doneReason = 'length';
    const result = await summarizeThread([mail()], { user: { email: SELF }, ai });
    expect(result.cutOff).toBe(true);
  });
});

describe('digestMessages', () => {
  it('leaves drafts out', () => {
    const draft = mail({ isDraft: true, folder: 'drafts' });
    expect(digestMessages([mail(), draft])).toEqual([mail()]);
  });
});

// Reads a server-sent event stream into [{ event, data }].
function parseEvents(body) {
  return body
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const fields = Object.fromEntries(block.split('\n').map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));
      return { event: fields.event, data: JSON.parse(fields.data) };
    });
}

const readStream = (req) =>
  req.buffer(true).parse((res, done) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => (body += chunk));
    res.on('end', () => done(null, body));
  });

describe('GET /api/threads/:id/digest', () => {
  const app = createApp();
  let ai;

  beforeAll(connect);
  afterAll(disconnect);
  beforeEach(async () => {
    await clearDb();
    ai = fakeAi();
    ai.state.answer = () => 'Anna asks whether Friday works. You have not answered yet.';
    setAi(ai);
  });
  afterEach(() => setAi(undefined));

  const digestOf = (id, cookie) => readStream(request(app).get(`/api/threads/${id}/digest`).set('Cookie', cookie));

  it('needs a session', async () => {
    const res = await request(app).get(`/api/threads/${new mongoose.Types.ObjectId()}/digest`);
    expect(res.status).toBe(401);
    expect(ai.asked).toHaveLength(0);
  });

  it('answers 404 for a thread that is someone else’s, or not there', async () => {
    const owner = await signIn(app);
    const other = await signIn(app, { email: 'other@sift.example', password: 'correct-horse', name: 'Other' });
    const threadId = await makeThread(owner.user._id, [{ body: 'Private' }]);

    for (const id of [threadId, new mongoose.Types.ObjectId(), 'not-an-id']) {
      const res = await request(app).get(`/api/threads/${id}/digest`).set('Cookie', other.cookie);
      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toMatch(/json/);
    }
    expect(ai.asked).toHaveLength(0);
  });

  it('refuses a thread with only drafts in it', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ folder: 'drafts', isDraft: true }]);
    const res = await request(app).get(`/api/threads/${threadId}/digest`).set('Cookie', cookie);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('nothing_to_summarize');
  });

  it('streams the summary as it is written, then the whole of it', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [
      { body: 'Geht Freitag für die Übergabe?', from: { name: 'Anna Weber', address: 'anna@vermieter.example' } },
      { body: 'Half-written reply', folder: 'drafts', isDraft: true },
    ]);

    const res = await digestOf(threadId, cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-cache, no-transform');

    const events = parseEvents(res.body);
    expect(events[0]).toEqual({ event: 'start', data: { messageCount: 1 } });
    const texts = events.filter((e) => e.event === 'text');
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.map((e) => e.data.text).join('')).toBe('Anna asks whether Friday works. You have not answered yet.');
    expect(events.at(-1)).toEqual({
      event: 'done',
      data: {
        summary: 'Anna asks whether Friday works. You have not answered yet.',
        cutOff: false,
        model: 'fake/chat',
        messageCount: 1,
        omitted: 0,
      },
    });

    // The model read the message, and not the draft.
    const prompt = ai.asked[0].messages[0].content;
    expect(prompt).toContain('Geht Freitag für die Übergabe?');
    expect(prompt).not.toContain('Half-written reply');
  });

  it('ends with an error event when the model fails', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    ai.state.fail = 'unavailable';

    const res = await digestOf(threadId, cookie);
    expect(res.status).toBe(200);
    const events = parseEvents(res.body);
    expect(events.map((e) => e.event)).toEqual(['start', 'error']);
    expect(events[1].data).toEqual({ code: 'unavailable', message: 'the model failed (unavailable)' });
  });

  it('does not show the details of a failure that is not the model’s', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    ai.generate = async () => {
      throw new Error('secret internals');
    };

    const events = parseEvents((await digestOf(threadId, cookie)).body);
    expect(events.at(-1)).toEqual({ event: 'error', data: { code: 'internal', message: 'The summary failed on the server.' } });
  });

  // A model that has to load first can take most of a minute to say anything,
  // and until then the browser should know the request is underway.
  it('answers at once, before the model has said anything', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    ai.state.delayMs = 5000;

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const leave = new AbortController();
    try {
      const res = await fetch(`http://localhost:${server.address().port}/api/threads/${threadId}/digest`, {
        headers: { cookie },
        signal: leave.signal,
      });
      expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
      const { value } = await res.body.getReader().read();
      expect(new TextDecoder().decode(value)).toBe('event: start\ndata: {"messageCount":1}\n\n');
    } finally {
      leave.abort();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('stops the model when the browser goes away', async () => {
    const { cookie, user } = await signIn(app);
    const threadId = await makeThread(user._id, [{ body: 'Hallo' }]);
    ai.state.pieceDelayMs = 50;

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    try {
      const leave = new AbortController();
      const res = await fetch(`http://localhost:${server.address().port}/api/threads/${threadId}/digest`, {
        headers: { cookie },
        signal: leave.signal,
      });
      const reader = res.body.getReader();
      let seen = '';
      while (!seen.includes('event: text')) seen += new TextDecoder().decode((await reader.read()).value);
      leave.abort();

      await expect.poll(() => ai.asked[0].signal.aborted).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
