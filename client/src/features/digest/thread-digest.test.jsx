import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { makeMessage, makeThread } from '../../test/mail-fixtures.js';
import { findList, giveElementsASize, serve } from '../../test/mailbox.js';
import { renderApp } from '../../test/render.jsx';
import { streamDigest } from './stream.js';

giveElementsASize();
afterEach(() => vi.restoreAllMocks());

// The signal of every fetch, which is how the digest is read. The fake server
// cannot see a request being cancelled, so tests look here instead.
function watchFetches() {
  const signals = [];
  const fetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    signals.push(init?.signal);
    return fetch(url, init);
  });
  return signals;
}

// Two conversations with mail in them, the first of them open.
function openConversation({ messages } = {}) {
  const threads = [makeThread({ subject: 'Kino morgen?' }), makeThread({ subject: 'Wohnung' })];
  const mail = serve({
    threads,
    messages: Object.fromEntries(threads.map((thread) => [thread.id, messages?.(thread) ?? [makeMessage(thread)]])),
  });
  const app = renderApp(`/inbox/${threads[0].id}`);
  return { ...app, mail, threads };
}

const summary = () => screen.getByRole('region', { name: 'Summary' });
const digestCalls = (mail) => mail.calls.filter(({ call }) => call.endsWith('/digest')).map(({ call }) => call);

describe('the thread summary', () => {
  it('is written only when asked for, and shows the text as it arrives', async () => {
    const { mail, user, threads } = openConversation();
    mail.state.digest.hold = 2;
    const button = await screen.findByRole('button', { name: 'Summarize' });
    expect(digestCalls(mail)).toEqual([]);

    await user.click(button);
    await waitFor(() => expect(summary()).toHaveTextContent('Mara asks whether'));
    expect(within(summary()).getByText(/Mara asks whether/).closest('[aria-live]')).toHaveAttribute('aria-busy', 'true');
    expect(within(summary()).queryByText(/still works/)).not.toBeInTheDocument();
    expect(within(summary()).getByRole('button', { name: 'Stop' })).toBeInTheDocument();

    mail.state.digest.release();
    await waitFor(() => expect(summary()).toHaveTextContent('Mara asks whether tomorrow still works.'));
    expect(summary()).toHaveTextContent('Written by fake/chat from 1 message.');
    expect(summary().querySelector('[aria-live]')).toHaveAttribute('aria-busy', 'false');
    expect(digestCalls(mail)).toEqual([`GET /api/threads/${threads[0].id}/digest`]);
  });

  it('says what it is reading while the model starts', async () => {
    const { mail, user, threads } = openConversation({ messages: (t) => [makeMessage(t), makeMessage(t), makeMessage(t, { isDraft: true })] });
    mail.state.digest.hold = 0;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    expect(await within(summary()).findByText('Reading 2 messages...')).toBeInTheDocument();
    mail.state.digest.release();
    await within(summary()).findByText(/Written by fake\/chat from 2 messages\./);
    expect(threads).toHaveLength(2);
  });

  it('stops when asked, keeping what was written', async () => {
    const { mail, user } = openConversation();
    const signals = watchFetches();
    mail.state.digest.hold = 1;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await waitFor(() => expect(summary()).toHaveTextContent('Mara'));

    await user.click(within(summary()).getByRole('button', { name: 'Stop' }));
    expect(summary()).toHaveTextContent(/^Mara\s*Stopped\./);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);

    mail.state.digest.release();
    // Nothing more arrives after stopping.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summary()).not.toHaveTextContent('still works');
    expect(within(summary()).getByRole('button', { name: 'Summarize again' })).toBeInTheDocument();
  });

  it('can be hidden, and written again', async () => {
    const { mail, user } = openConversation();
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await within(summary()).findByText(/Written by/);

    await user.click(within(summary()).getByRole('button', { name: 'Hide' }));
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Summarize' }));
    await within(summary()).findByText(/Written by/);
    expect(digestCalls(mail)).toHaveLength(2);
  });

  it('says when the model failed, and tries again', async () => {
    const { mail, user } = openConversation();
    mail.state.digest.pieces = ['Mara '];
    mail.state.digest.failure = { code: 'unavailable', message: 'Ollama is not answering' };
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    expect(await within(summary()).findByText('The model could not finish the summary: Ollama is not answering.')).toBeInTheDocument();

    mail.state.digest.failure = null;
    mail.state.digest.pieces = ['Alles gut.'];
    await user.click(within(summary()).getByRole('button', { name: 'Try again' }));
    await within(summary()).findByText(/Written by/);
    expect(summary()).toHaveTextContent(/^Alles gut\./);
    expect(summary()).not.toHaveTextContent('could not');
  });

  it('says when the stream broke off before the end', async () => {
    const { mail, user } = openConversation();
    mail.state.digest.drop = true;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    expect(await within(summary()).findByText('The summary stopped before it was finished.')).toBeInTheDocument();
  });

  it('explains a refusal from the server', async () => {
    const { mail, user } = openConversation();
    mail.state.digest.status = 500;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    expect(await within(summary()).findByText('Sift could not summarize this: something went wrong.')).toBeInTheDocument();
  });

  it('says when the conversation has gone in the meantime', async () => {
    const { mail, user, threads } = openConversation();
    const button = await screen.findByRole('button', { name: 'Summarize' });
    mail.state.threads = mail.state.threads.filter((thread) => thread.id !== threads[0].id);
    await user.click(button);
    expect(await within(summary()).findByText('This conversation is not here any more.')).toBeInTheDocument();
  });

  it('renews an expired session and tries once more', async () => {
    const { mail, user, threads } = openConversation();
    mail.state.digest.status = 401;
    mail.state.digest.statusOnce = true;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await within(summary()).findByText(/Written by/);
    expect(digestCalls(mail)).toEqual([`GET /api/threads/${threads[0].id}/digest`, `GET /api/threads/${threads[0].id}/digest`]);
  });

  it('notes skipped messages and a summary that was cut off', async () => {
    const { mail, user } = openConversation({ messages: (t) => Array.from({ length: 12 }, () => makeMessage(t)) });
    Object.assign(mail.state.digest, { omitted: 4, cutOff: true });
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    expect(
      await within(summary()).findByText(
        'Written by fake/chat from 8 messages. The 4 messages in between did not fit and were skipped. It ran out of room and stops mid-sentence.',
      ),
    ).toBeInTheDocument();
  });

  it('is not offered for a conversation with only a draft in it', async () => {
    openConversation({ messages: (t) => [makeMessage(t, { isDraft: true, folder: 'drafts' })] });
    await screen.findByRole('heading', { name: 'Kino morgen?' });
    expect(screen.queryByRole('button', { name: 'Summarize' })).not.toBeInTheDocument();
  });

  it('belongs to its conversation: opening another one starts afresh and cancels it', async () => {
    const { mail, user, router, threads } = openConversation();
    const signals = watchFetches();
    mail.state.digest.hold = 1;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await waitFor(() => expect(summary()).toHaveTextContent('Mara'));

    await router.navigate(`/inbox/${threads[1].id}`);
    await screen.findByRole('heading', { name: 'Wohnung' });
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Summarize' })).toBeInTheDocument();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('can be asked for from the command palette', async () => {
    const { mail, user, threads } = openConversation();
    await screen.findByRole('button', { name: 'Summarize' });
    await user.keyboard('{Control>}k{/Control}summarize{Enter}');
    await within(summary()).findByText(/Written by/);
    expect(digestCalls(mail)).toEqual([`GET /api/threads/${threads[0].id}/digest`]);

    // Not carried over to the next conversation opened. Coming back to this
    // one shows the summary the server kept, without asking for it again.
    await user.keyboard('j');
    await screen.findByRole('heading', { name: 'Wohnung' });
    expect(screen.getByRole('button', { name: 'Summarize' })).toBeInTheDocument();
    await user.keyboard('k');
    await screen.findByRole('heading', { name: 'Kino morgen?' });
    expect(within(summary()).getByText('Mara asks whether tomorrow still works.')).toBeInTheDocument();
    expect(digestCalls(mail)).toHaveLength(1);
  });

  it('says so from the palette when no conversation is open', async () => {
    serve({ threads: [makeThread({ subject: 'Kino morgen?' })] });
    const { user } = renderApp('/inbox');
    await findList('Inbox');
    await user.keyboard('{Control>}k{/Control}summarize{Enter}');
    expect(await screen.findByText('Open a conversation to summarize it.')).toBeInTheDocument();
  });
});

describe('streamDigest', () => {
  // A response whose body arrives in exactly these chunks.
  function respondWith(chunks) {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
  }

  it('reads events split anywhere across chunks, with any line ending', async () => {
    const spy = respondWith([
      'event: start\ndata: {"messageCount":2}\n',
      '\nevent: te',
      'xt\r\ndata: {"text":"Gr\\u00fc',
      '\\u00dfe "}\r\n\r\nevent: text\r\ndata: {"text":"aus"}\r\n\r\n',
      ': a comment\n\nevent: done\ndata: {"summary":"Grüße aus"}\n\n',
    ]);
    const events = [];
    await streamDigest('t1', { onEvent: (event) => events.push(event) });
    spy.mockRestore();

    expect(events).toEqual([
      { event: 'start', data: { messageCount: 2 } },
      { event: 'text', data: { text: 'Grüße ' } },
      { event: 'text', data: { text: 'aus' } },
      { event: 'done', data: { summary: 'Grüße aus' } },
    ]);
  });

  it('keeps a character whose bytes are split between chunks', async () => {
    const head = new TextEncoder().encode('event: text\ndata: {"text":"');
    const bytes = new TextEncoder().encode('event: text\ndata: {"text":"Übergabe"}\n\n');
    // "Ü" is two bytes. The first chunk ends between them.
    const split = head.length + 1;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
    const events = [];
    await streamDigest('t1', { onEvent: (event) => events.push(event) });
    spy.mockRestore();
    expect(events).toEqual([{ event: 'text', data: { text: 'Übergabe' } }]);
  });
});
