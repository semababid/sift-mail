import crypto from 'node:crypto';
import { Digest } from '../../models/index.js';
import { getAi } from '../ai/index.js';
import { digestPrompt } from './summarize.js';
import { COMMITMENTS_FORMAT, commitmentsPrompt } from './commitments.js';

// Saved summaries and commitments. A saved one is used only while everything
// it was made from is unchanged, which the key checks:
//   - the messages the model read, in order. A new reply, a message moved to
//     another thread or deleted, all change it. A message whose text had not
//     been fetched yet counts as different once it has been, since the model
//     was told it was missing.
//   - the prompt, in full. Editing the wording, or the user's name in it,
//     makes every saved answer of that kind out of date, which is right.
//   - the model.
export function digestKey(kind, messages, { user, model }) {
  const instructions = kind === 'summary' ? digestPrompt(user) : [commitmentsPrompt(user), JSON.stringify(COMMITMENTS_FORMAT)];
  const read = messages.map((m) => `${m._id}${m.bodyStatus === 'pending' ? ':pending' : ''}`);
  return crypto.createHash('sha256').update(JSON.stringify([kind, model, instructions, read])).digest('hex');
}

// The saved answer of this kind for the thread, if it still holds, with the
// time it was written as `savedAt`. Null otherwise.
export async function loadDigest(kind, { userId, threadId, key }) {
  const saved = await Digest.findOne({ userId, threadId, kind, key }).lean();
  return saved ? { ...saved.result, savedAt: saved.updatedAt.toISOString() } : null;
}

export async function saveDigest(kind, { userId, threadId, key, result }) {
  await Digest.updateOne({ userId, threadId, kind }, { $set: { key, result } }, { upsert: true });
}

// Whatever is saved for a thread and still holds, for showing as soon as it
// is opened: { summary, commitments }, each null when there is none.
export async function savedDigests(user, threadId, messages, { model = getAi().chatModel } = {}) {
  const [summary, commitments] = await Promise.all(
    ['summary', 'commitments'].map((kind) =>
      loadDigest(kind, { userId: user._id, threadId, key: digestKey(kind, messages, { user, model }) }),
    ),
  );
  return { summary, commitments };
}
