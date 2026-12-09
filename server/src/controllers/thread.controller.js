import * as threadService from '../services/thread.service.js';
import { AiError, getAi } from '../services/ai/index.js';
import { digestKey, loadDigest, saveDigest, savedDigests } from '../services/digest/cache.js';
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
//
// `digest` carries the summary and commitments saved for the thread, when
// they still fit its messages, so they show the moment it opens.
export async function show(req, res) {
  const { thread, messages } = await threadService.getThread(req.userId, req.params.id);
  const digest = await savedDigests(req.user, thread._id, digestMessages(messages));
  res.json({ thread: thread.toJSON(), messages: messages.map((m) => m.toJSON()), digest });
}

// Where the answer of this kind for the thread is saved, and under what key.
function digestPlace(kind, req, thread, messages, ai) {
  return { userId: req.userId, threadId: thread._id, key: digestKey(kind, messages, { user: req.user, model: ai.chatModel }) };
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
//   done   { summary, cutOff, model, messageCount, omitted, savedAt? }
//   error  { code, message }       instead of done, when the model fails
// A thread that is not there, or not the user's, is a plain 404 before any of
// that. Closing the connection stops the model.
//
// A saved summary that still fits the thread comes back as one text event,
// with savedAt set to when it was written; ?fresh=1 skips it. A new summary
// is saved, unless it was cut off.
export async function digest(req, res) {
  const { thread, messages } = await threadService.getThread(req.userId, req.params.id);
  const shown = digestMessages(messages);
  if (shown.length === 0) throw conflict('this thread has only drafts in it', 'nothing_to_summarize');
  const ai = getAi();
  const place = digestPlace('summary', req, thread, shown, ai);
  const saved = req.valid.query.fresh ? null : await loadDigest('summary', place);

  const stream = openEventStream(res);
  stream.send('start', { messageCount: shown.length });
  if (saved) {
    stream.send('text', { text: saved.summary });
    stream.send('done', saved);
    stream.end();
    return;
  }

  try {
    const result = await summarizeThread(shown, {
      user: req.user,
      signal: stream.signal,
      onText: (text) => stream.send('text', { text }),
      ai,
    });
    stream.send('done', result);
    // The summary has been shown by now. Not being able to keep it is no
    // reason to report it as failed.
    if (!result.cutOff) {
      await saveDigest('summary', { ...place, result }).catch((err) => req.log.error({ err }, 'could not save a summary'));
    }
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
// as for the summary; a failing model answers with its AiError code. Saved
// and reused like the summary, with ?fresh=1 to ask again.
export async function commitments(req, res) {
  const { thread, messages } = await threadService.getThread(req.userId, req.params.id);
  const shown = digestMessages(messages);
  if (shown.length === 0) throw conflict('this thread has only drafts in it', 'nothing_to_summarize');
  const ai = getAi();
  const place = digestPlace('commitments', req, thread, shown, ai);
  const saved = req.valid.query.fresh ? null : await loadDigest('commitments', place);
  if (saved) return res.json(saved);

  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) gone.abort();
  });
  const result = await findCommitments(shown, { user: req.user, signal: gone.signal, ai });
  await saveDigest('commitments', { ...place, result }).catch((err) => req.log.error({ err }, 'could not save commitments'));
  res.json(result);
}
