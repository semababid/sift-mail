import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api-client.js';
import { threadKey } from '../mail/queries.js';

// The thread digest comes as server-sent events (see the server's
// thread.controller.js). EventSource would read them, but it cannot be
// cancelled and retried the way this needs, so this is fetch and a stream
// reader instead.

export class DigestError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Calls `onEvent({ event, data })` for every event, and resolves when the
// stream ends. Rejects with a DigestError when the server refuses. Cancelled
// by `signal`, it rejects with an AbortError before the answer starts, and
// stops reading and resolves after. `fresh` has the model write a new summary
// even when the server has one saved.
export async function streamDigest(threadId, { onEvent, signal, fresh = false }) {
  // fetch needs a whole address outside the browser, in tests.
  const url = new URL(`/api/threads/${threadId}/digest`, import.meta.env.VITE_API_URL || window.location.origin);
  if (fresh) url.searchParams.set('fresh', '1');
  const open = () => fetch(url, { credentials: 'include', headers: { accept: 'text/event-stream' }, signal });

  let res = await open();
  // An expired access token. The axios client knows how to renew it, and
  // asking it for the user is the cheapest way to make it do that.
  if (res.status === 401) {
    await api.get('/api/auth/me');
    res = await open();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new DigestError(body.error ?? `the server answered ${res.status}`, { status: res.status, code: body.code });
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  // Not every body stops by itself when its request is cancelled.
  signal?.addEventListener('abort', () => reader.cancel().catch(() => {}), { once: true });
  let buffered = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += value.replaceAll('\r\n', '\n');
    let end;
    while ((end = buffered.indexOf('\n\n')) !== -1) {
      const block = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      const event = parseEvent(block);
      if (event) onEvent(event);
    }
  }
}

function parseEvent(block) {
  let event = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    // A line starting with a colon is a comment.
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return null;
  return { event, data: JSON.parse(data.join('\n')) };
}

// Numbers every summary written in this tab. What is worked out from one, as
// the commitments are, is cached under it, and a number never comes round
// again, even for a thread closed and opened again.
let runs = 0;

// A summary the server had saved, shown as if it had just been written. Its
// commitments, when they were saved too, come with it.
function fromSaved(saved) {
  runs += 1;
  return { status: 'done', text: saved.summary.summary, result: saved.summary, run: runs, saved: saved.commitments };
}

// Puts what the server has just saved into the open thread's cached answer,
// so it is there the next time the thread opens, before the thread has been
// fetched again.
export function rememberDigest(queryClient, threadId, kind, result) {
  const kept = { ...result, savedAt: result.savedAt ?? new Date().toISOString() };
  queryClient.setQueryData(threadKey(threadId), (data) =>
    data ? { ...data, digest: { summary: null, commitments: null, ...data.digest, [kind]: kept } } : data,
  );
}

function explain(err) {
  if (err instanceof DigestError) {
    if (err.status === 404) return 'This conversation is not here any more.';
    if (err.code === 'nothing_to_summarize') return 'There is nothing to summarize yet.';
    if (err.status === 401) return 'You have been signed out.';
    return `Sift could not summarize this: ${err.message}.`;
  }
  // The renewal failed, and the app is already on its way to the sign-in page.
  if (err?.response?.status === 401) return 'You have been signed out.';
  return 'Sift could not reach the server.';
}

// The summary of one thread, as it is written. `status` goes from idle to
// waiting (for the model's first words) to writing to done; or to failed, or
// stopped when the user stops it partway. Hiding it, or leaving the thread,
// cancels it.
//
// `saved` is what the server had saved for the thread when it was fetched,
// { summary, commitments }. A saved summary is shown straight away, and also
// when it turns up later, as it does when the thread was shown from the cache
// first, unless the user has hidden the summary since. `start({ fresh })`
// asks for a new one.
export function useDigest(threadId, saved) {
  const queryClient = useQueryClient();
  const [state, setState] = useState({ status: 'idle', text: '' });
  const running = useRef(null);

  useEffect(() => () => running.current?.abort(), []);

  // Set while rendering rather than in an effect, so a saved summary is there
  // in the first frame, with no Summarize button before it.
  const savedAt = saved?.summary?.savedAt;
  const [seen, setSeen] = useState(null);
  if (savedAt && savedAt !== seen) {
    setSeen(savedAt);
    if (state.status === 'idle' && !state.hidden) setState(fromSaved(saved));
  }

  const start = useCallback(async ({ fresh = false } = {}) => {
    running.current?.abort();
    const mine = new AbortController();
    running.current = mine;
    runs += 1;
    setState({ status: 'waiting', text: '', run: runs, fresh });

    let ended = false;
    const onEvent = ({ event, data }) => {
      // From a summary that was stopped or replaced since.
      if (mine.signal.aborted) return;
      if (event === 'start') setState((s) => ({ ...s, messageCount: data.messageCount }));
      else if (event === 'text') setState((s) => ({ ...s, status: 'writing', text: s.text + data.text }));
      else if (event === 'done') {
        ended = true;
        setState((s) => ({ status: 'done', text: data.summary, result: data, run: s.run, fresh: s.fresh }));
        // The server keeps every summary but one that was cut off.
        if (!data.cutOff) rememberDigest(queryClient, threadId, 'summary', data);
      } else if (event === 'error') {
        ended = true;
        setState((s) => ({ ...s, status: 'failed', error: `The model could not finish the summary: ${data.message}.` }));
      }
    };

    try {
      await streamDigest(threadId, { onEvent, signal: mine.signal, fresh });
      if (!ended && !mine.signal.aborted) {
        setState((s) => ({ ...s, status: 'failed', error: 'The summary stopped before it was finished.' }));
      }
    } catch (err) {
      if (!mine.signal.aborted) setState((s) => ({ ...s, status: 'failed', error: explain(err) }));
    }
  }, [threadId, queryClient]);

  const stop = useCallback(() => {
    running.current?.abort();
    setState((s) => (s.status === 'waiting' || s.status === 'writing' ? { ...s, status: s.text ? 'stopped' : 'idle' } : s));
  }, []);

  const hide = useCallback(() => {
    running.current?.abort();
    setState({ status: 'idle', text: '', hidden: true });
  }, []);

  return { ...state, start, stop, hide };
}
