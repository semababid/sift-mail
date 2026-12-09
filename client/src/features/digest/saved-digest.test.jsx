import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { makeMessage, makeThread } from '../../test/mail-fixtures.js';
import { giveElementsASize, serve } from '../../test/mailbox.js';
import { renderApp } from '../../test/render.jsx';
import { server } from '../../test/server.js';
import { http } from 'msw';
import { messageDate } from '../../lib/format.js';

giveElementsASize();
afterEach(() => vi.restoreAllMocks());

const SAVED_AT = '2026-11-30T09:15:00.000Z';
const keptSummary = (overrides = {}) => ({
  summary: 'Mara wants to know about the cinema.',
  cutOff: false,
  model: 'fake/chat',
  messageCount: 1,
  omitted: 0,
  savedAt: SAVED_AT,
  ...overrides,
});
const keptCommitments = (messageId) => ({
  commitments: [{ by: 'you', to: 'Mara', what: 'say whether tomorrow works', due: null, messageId, done: false }],
  model: 'fake/chat',
  messageCount: 1,
  omitted: 0,
  savedAt: SAVED_AT,
});

// Two conversations, the first open. `saved` is what the server kept for the
// first: a function of its thread and message.
function openConversation(saved) {
  const threads = [makeThread({ subject: 'Kino morgen?' }), makeThread({ subject: 'Wohnung' })];
  const messages = Object.fromEntries(threads.map((thread) => [thread.id, [makeMessage(thread)]]));
  const mail = serve({ threads, messages });
  if (saved) mail.state.saved[threads[0].id] = saved({ message: messages[threads[0].id][0] });
  const app = renderApp(`/inbox/${threads[0].id}`);
  return { ...app, mail, threads };
}

const summary = () => screen.getByRole('region', { name: 'Summary' });
const commitments = () => screen.getByRole('region', { name: 'Commitments' });
const callsTo = (mail, end) => mail.calls.filter(({ call }) => call.endsWith(end));
const freshOf = (mail, end) => callsTo(mail, end).map(({ url }) => url.searchParams.get('fresh'));

async function goToOtherAndBack(user) {
  await user.keyboard('j');
  await screen.findByRole('heading', { name: 'Wohnung' });
  await user.keyboard('k');
  await screen.findByRole('heading', { name: 'Kino morgen?' });
}

describe('a saved summary', () => {
  it('is shown as the conversation opens, with its commitments, without asking for either', async () => {
    const { mail } = openConversation(({ message }) => ({ summary: keptSummary(), commitments: keptCommitments(message.id) }));

    expect(await within(await screen.findByRole('region', { name: 'Summary' })).findByText('Mara wants to know about the cinema.')).toBeInTheDocument();
    expect(summary()).toHaveTextContent(`Written by fake/chat from 1 message on ${messageDate(SAVED_AT)}.`);
    expect(within(commitments()).getByRole('listitem')).toHaveTextContent('You owe Mara: say whether tomorrow works');
    expect(callsTo(mail, '/digest')).toHaveLength(0);
    expect(callsTo(mail, '/commitments')).toHaveLength(0);
  });

  it('asks only for the commitments when they were not kept', async () => {
    const { mail } = openConversation(() => ({ summary: keptSummary(), commitments: null }));

    await screen.findByText('Mara wants to know about the cinema.');
    await within(commitments()).findByText(/Nobody/);
    expect(freshOf(mail, '/commitments')).toEqual([null]);
    expect(callsTo(mail, '/digest')).toHaveLength(0);
  });

  it('is written anew by Summarize again, commitments and all', async () => {
    const { mail, user } = openConversation(({ message }) => ({ summary: keptSummary(), commitments: keptCommitments(message.id) }));
    await screen.findByText('Mara wants to know about the cinema.');

    await user.click(within(summary()).getByRole('button', { name: 'Summarize again' }));
    await within(summary()).findByText('Mara asks whether tomorrow still works.');
    // Just written, so the note does not give a date.
    expect(summary()).toHaveTextContent('Written by fake/chat from 1 message.');
    await within(commitments()).findByText(/Nobody/);
    expect(freshOf(mail, '/digest')).toEqual(['1']);
    expect(freshOf(mail, '/commitments')).toEqual(['1']);
  });

  it('is not what Try again falls back to after a failed Summarize again', async () => {
    const { mail, user } = openConversation(() => ({ summary: keptSummary(), commitments: null }));
    await screen.findByText('Mara wants to know about the cinema.');
    Object.assign(mail.state.digest, { status: 503, statusOnce: true });

    await user.click(within(summary()).getByRole('button', { name: 'Summarize again' }));
    await user.click(await within(summary()).findByRole('button', { name: 'Try again' }));
    await within(summary()).findByText('Mara asks whether tomorrow still works.');
    expect(freshOf(mail, '/digest')).toEqual(['1', '1']);
  });

  it('turns up when it was kept while the conversation was shown from the cache', async () => {
    const { mail, user, threads } = openConversation();
    await screen.findByRole('button', { name: 'Summarize' });
    await user.keyboard('j');
    await screen.findByRole('heading', { name: 'Wohnung' });
    // Written in another tab, say.
    mail.state.saved[threads[0].id] = { summary: keptSummary(), commitments: null };

    await user.keyboard('k');
    expect(await screen.findByText('Mara wants to know about the cinema.')).toBeInTheDocument();
  });

  it('stays hidden once hidden, while the conversation is open', async () => {
    const { mail, user, threads, queryClient } = openConversation(() => ({ summary: keptSummary(), commitments: null }));
    await screen.findByText('Mara wants to know about the cinema.');
    await user.click(within(summary()).getByRole('button', { name: 'Hide' }));

    mail.state.saved[threads[0].id].summary = keptSummary({ summary: 'Written elsewhere.', savedAt: '2026-12-01T10:00:00.000Z' });
    const fetched = callsTo(mail, `/threads/${threads[0].id}`).length;
    await queryClient.invalidateQueries({ queryKey: ['thread', threads[0].id] });
    await waitFor(() => expect(callsTo(mail, `/threads/${threads[0].id}`).length).toBeGreaterThan(fetched));
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Summarize' })).toBeInTheDocument();
  });
});

describe('a summary just written', () => {
  it('is there with its commitments on coming back, before the conversation is fetched again', async () => {
    const { mail, user, threads } = openConversation();
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await within(commitments()).findByText(/Nobody/);
    // From here on the conversation is never fetched again, so only what
    // the cache holds can show the summary.
    server.use(http.get(`/api/threads/${threads[0].id}`, () => new Promise(() => {})));

    await goToOtherAndBack(user);
    expect(within(summary()).getByText('Mara asks whether tomorrow still works.')).toBeInTheDocument();
    expect(within(commitments()).getByText(/Nobody/)).toBeInTheDocument();
    expect(callsTo(mail, '/digest')).toHaveLength(1);
    expect(callsTo(mail, '/commitments')).toHaveLength(1);
  });

  it('is not kept when it was cut off', async () => {
    const { mail, user, threads } = openConversation();
    mail.state.digest.cutOff = true;
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await within(summary()).findByText(/mid-sentence/);

    const fetched = callsTo(mail, `/threads/${threads[0].id}`).length;
    await goToOtherAndBack(user);
    expect(await screen.findByRole('button', { name: 'Summarize' })).toBeInTheDocument();
    await waitFor(() => expect(callsTo(mail, `/threads/${threads[0].id}`).length).toBeGreaterThan(fetched));
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
  });
});
