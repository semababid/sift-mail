import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api-client.js';

// Who owes what, from the server's commitments route. Asked for once the
// summary is written, so the two do not wait on the model together, and
// again with every new summary (`run`).
//
// Leaving cancels the request, which stops the model on the server. The
// cancelling is done here rather than through React Query's signal: with
// that, React mounting the list twice in development cancelled the first
// request and sent a second, and the model started on both.
function useCommitments(threadId, run) {
  const request = useRef(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Still gone a moment later, so not a remount.
      setTimeout(() => {
        if (!mounted.current) request.current?.abort();
      });
    };
  }, []);

  return useQuery({
    queryKey: ['commitments', threadId, run],
    queryFn: () => {
      request.current = new AbortController();
      return api.get(`/api/threads/${threadId}/commitments`, { signal: request.current.signal }).then((res) => res.data);
    },
    staleTime: Infinity,
    retry: false,
  });
}

// "You owe Anna Weber", "Anna Weber owes you", "Jonas owes Aisha".
function owes({ by, to }) {
  const debtor = by === 'you' ? 'You' : by;
  const verb = by === 'you' ? 'owe' : 'owes';
  return to ? `${debtor} ${verb} ${to}` : `${debtor} ${verb}`;
}

function showMessage(id) {
  const article = document.getElementById(`message-${id}`);
  article?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  article?.focus({ preventScroll: true });
}

export default function Commitments({ threadId, run, messages }) {
  const query = useCommitments(threadId, run);
  // The model numbers messages without the drafts, so the numbers here do too.
  const number = (id) => messages.filter((m) => !m.isDraft).findIndex((m) => m.id === id) + 1;

  let body;
  if (query.isPending) {
    body = <p className="text-stone-500">Looking for commitments...</p>;
  } else if (query.isError) {
    const reason = query.error.response?.data?.error ?? 'Sift could not reach the server';
    body = (
      <p className="text-red-700">
        Sift could not list the commitments: {reason}.{' '}
        <button type="button" onClick={() => query.refetch()} className="text-sky-700 underline">
          Try again
        </button>
      </p>
    );
  } else if (query.data.commitments.length === 0) {
    body = <p className="text-stone-500">Nobody has promised or been asked to do anything here.</p>;
  } else {
    body = (
      <ul className="space-y-1">
        {query.data.commitments.map((item, i) => (
          <li key={i} className={item.done ? 'text-stone-500' : 'text-stone-800'}>
            <span className={item.done ? 'line-through' : undefined}>
              <span className="font-medium">{owes(item)}</span>: {item.what}
              {item.due && `, ${item.due}`}
            </span>
            {item.done && ' (done)'}
            {item.messageId && number(item.messageId) > 0 && (
              <>
                {' '}
                <button
                  type="button"
                  onClick={() => showMessage(item.messageId)}
                  className="text-xs text-sky-700 underline"
                >
                  message {number(item.messageId)}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section aria-label="Commitments" aria-busy={query.isPending} className="mt-3 border-t border-sky-200 pt-3">
      <h3 className="mb-1 text-xs font-semibold tracking-wide text-stone-500 uppercase">Who owes what</h3>
      {body}
    </section>
  );
}
