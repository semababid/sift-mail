import mongoose from 'mongoose';

// A thread's summary or its commitments, as the model last wrote them, kept
// so that opening the thread again shows them without asking the model.
//
// `key` is a hash of everything the answer was made from: the messages, the
// prompt and the model (see services/digest/cache.js). A new reply, a prompt
// that changed or another model gives another key, and the saved answer is
// no longer used. There is one per thread and kind, replaced when a new one
// is written.
const digestSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    threadId: { type: mongoose.Schema.Types.ObjectId, ref: 'Thread', required: true },
    kind: { type: String, enum: ['summary', 'commitments'], required: true },
    key: { type: String, required: true },
    // What the route answered with, as it answered it.
    result: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { timestamps: true },
);

digestSchema.index({ userId: 1, threadId: 1, kind: 1 }, { unique: true });

export const Digest = mongoose.model('Digest', digestSchema);
