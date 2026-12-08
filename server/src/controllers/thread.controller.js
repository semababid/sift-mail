import * as threadService from '../services/thread.service.js';
import { AiError } from '../services/ai/index.js';
import { digestMessages, summarizeThread } from '../services/digest/summarize.js';
import { findCommitments } from '../services/digest/commitments.js';
import { openEventStream } from '../lib/event-stream.js';
import { conflict } from '../lib/errors.js';

export async function list(req, res) {
  const { folder, label, bucket, cursor } = req.valid.query;
  const limit = req.valid.query.limit ?? req.user.settings.messagesPerPage;

  const { threads, nextCursor } = await threadService.listThreads(req.userId, { folder, label, bucket, limit, cursor });
  res.json({ threads: threads.map((t) => t.toJSON()), nextCursor });
}

// Reading a thread does not mark it read. GET has to stay free of side effects,
// or a client that prefetches the next thread would clear unread flags on mail
// nobody opened. Marking read is its own call, in 2.4.
export async function show(req, res) {
  const { thread, messages } = await threadService.getThread(req.userId, req.params.id);
  res.json({ thread: thread.toJSON(), messages: messages.map((m) => m.toJSON()) });
}

// Answers with the updated threads so the client can reconcile its optimistic
// update. Ids that are not the user's are left out, never reported as errors.
export async function batch(req, res) {
  const { ids, action, labelId, bucket } = req.valid.body;
  const threads = await threadService.applyThreadAction(req.userId, ids, action, { labelId, bucket });
  res.json({ threads: threads.map((t) => t.toJSON()) });
}

export async function buckets(req, res) {
  res.json({ buckets: await threadService.countBuckets(req.userId, req.valid.query) });
}

// A summary of the thread, streamed as server-sent events:
//   start  { messageCount }        before the model is asked
//   text   { text }                each piece of the summary as it is written
//   done   { summary, cutOff, model, messageCount, omitted }
//   error  { code, message }       instead of done, when the model fails
// A thread that is not there, or not the user's, is a plain 404 before any of
// that. Closing the connection stops the model.
export async function digest(req, res) {
  const { messages } = await threadService.getThread(req.userId, req.params.id);
  const shown = digestMessages(messages);
  if (shown.length === 0) throw conflict('this thread has only drafts in it', 'nothing_to_summarize');

  const stream = openEventStream(res);
  stream.send('start', { messageCount: shown.length });
  try {
    const result = await summarizeThread(shown, {
      user: req.user,
      signal: stream.signal,
      onText: (text) => stream.send('text', { text }),
    });
    stream.send('done', result);
  } catch (err) {
    // Nobody is there to tell.
    if (stream.signal.aborted) return;
    if (err instanceof AiError) {
      stream.send('error', { code: err.code, message: err.message });
    } else {
      req.log.error({ err }, 'thread digest failed');
      stream.send('error', { code: 'internal', message: 'The summary failed on the server.' });
    }
  } finally {
    stream.end();
  }
}

// Who in the thread owes what, to whom and by when, as JSON. Asked for after
// the summary, as a call of its own. Closing the connection stops the model,
// as for the summary; a failing model answers with its AiError code.
export async function commitments(req, res) {
  const { messages } = await threadService.getThread(req.userId, req.params.id);
  const shown = digestMessages(messages);
  if (shown.length === 0) throw conflict('this thread has only drafts in it', 'nothing_to_summarize');

  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) gone.abort();
  });
  res.json(await findCommitments(shown, { user: req.user, signal: gone.signal }));
}
