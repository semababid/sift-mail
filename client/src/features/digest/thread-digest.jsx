import { useEffect, useRef } from 'react';
import { useDigest } from './stream.js';
import Commitments from './commitments.jsx';
import { messageDate } from '../../lib/format.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The summary of the open conversation, under its subject. Written only when
// asked for, by the button here or by `ask`, which the mailbox page changes
// when the command palette asks for one: { threadId } in a new object each time.
// One the server has saved (`saved`, from the thread) is shown as it opens.
export default function ThreadDigest({ threadId, messages, saved, ask }) {
  const digest = useDigest(threadId, saved);
  const { start } = digest;

  // An ask made before this conversation was opened is not for it.
  const handled = useRef(ask);
  useEffect(() => {
    if (ask === handled.current) return;
    handled.current = ask;
    if (ask?.threadId === threadId) start();
  }, [ask, threadId, start]);

  if (!messages.some((message) => !message.isDraft)) return null;

  if (digest.status === 'idle') {
    return (
      <button
        type="button"
        onClick={() => start()}
        className="mt-3 rounded-md border border-stone-300 px-3 py-1 text-sm hover:bg-stone-100"
      >
        Summarize
      </button>
    );
  }

  const busy = digest.status === 'waiting' || digest.status === 'writing';
  const action = (label, onClick) => (
    <button type="button" onClick={onClick} className="text-sky-700 underline">
      {label}
    </button>
  );

  return (
    <section aria-label="Summary" className="mt-3 rounded-md border border-sky-200 bg-sky-50 px-4 py-3 text-sm">
      {/* Read out once it is finished, not a word at a time. */}
      <div aria-live="polite" aria-busy={busy}>
        {digest.status === 'waiting' ? (
          <p className="text-stone-500">
            Reading {digest.messageCount ? plural(digest.messageCount, 'message') : 'the conversation'}...
          </p>
        ) : (
          digest.text && (
            <p className="leading-relaxed whitespace-pre-wrap text-stone-800">
              {digest.text}
              {digest.status === 'writing' && (
                <span aria-hidden="true" className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-sky-700 align-middle" />
              )}
            </p>
          )
        )}
        {digest.status === 'failed' && <p className="text-red-700">{digest.error}</p>}
        {digest.status === 'stopped' && <p className="text-stone-500">Stopped.</p>}
        {digest.status === 'done' && <DigestNote result={digest.result} />}
      </div>
      {digest.status === 'done' && (
        <Commitments threadId={threadId} run={digest.run} saved={digest.saved} fresh={digest.fresh} messages={messages} />
      )}

      <div className="mt-2 flex gap-3">
        {busy ? (
          action('Stop', digest.stop)
        ) : (
          <>
            {digest.status === 'failed'
              ? action('Try again', () => start({ fresh: digest.fresh }))
              : action('Summarize again', () => start({ fresh: true }))}
            {action('Hide', digest.hide)}
          </>
        )}
      </div>
    </section>
  );
}

// Who wrote the summary and from what, so it reads as the model's account and
// not as the mail itself. A saved one says when it was written.
function DigestNote({ result }) {
  const read = result.messageCount - result.omitted;
  return (
    <p className="mt-2 text-xs text-stone-500">
      Written by {result.model} from {plural(read, 'message')}
      {result.savedAt && ` on ${messageDate(result.savedAt)}`}
      {result.omitted === 1 && '. The message in between did not fit and was skipped'}
      {result.omitted > 1 && `. The ${result.omitted} messages in between did not fit and were skipped`}.
      {result.cutOff && ' It ran out of room and stops mid-sentence.'}
    </p>
  );
}
