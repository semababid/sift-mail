import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { makeMessage, makeThread } from '../../test/mail-fixtures.js';
import { giveElementsASize, serve } from '../../test/mailbox.js';
import { renderApp } from '../../test/render.jsx';
import { api } from '../../lib/api-client.js';

giveElementsASize();

// An open conversation of a question, a draft and an answer, summarized.
// `commitments` sets what the route answers, and may be a function of the
// messages.
async function summarized(commitments = {}) {
  const thread = makeThread({ subject: 'Vertrag' });
  const question = makeMessage(thread, { bodyText: 'Schicken Sie mir den Vertrag?' });
  const draft = makeMessage(thread, { isDraft: true, folder: 'drafts' });
  const answer = makeMessage(thread, { bodyText: 'Mache ich bis Freitag.', folder: 'sent' });
  const mail = serve({ threads: [thread], messages: { [thread.id]: [question, draft, answer] } });
  Object.assign(mail.state.commitments, typeof commitments === 'function' ? commitments({ question, answer }) : commitments);
  const app = renderApp(`/inbox/${thread.id}`);
  await app.user.click(await screen.findByRole('button', { name: 'Summarize' }));
  await screen.findByText(/Written by/);
  return { ...app, mail, thread, question, answer };
}

const list = () => screen.getByRole('region', { name: 'Commitments' });
const commitmentCalls = (mail) => mail.calls.filter(({ call }) => call.endsWith('/commitments'));

describe('the commitments under a summary', () => {
  it('are asked for once the summary is written, and say who owes what', async () => {
    const pending = Promise.withResolvers();
    const { mail } = await summarized(({ question, answer }) => ({
      wait: pending.promise,
      list: [
        { by: 'you', to: 'Anna Weber', what: 'send the signed contract', due: 'by Friday', messageId: answer.id, done: false },
        { by: 'Anna Weber', to: 'you', what: 'ask for the contract', due: null, messageId: question.id, done: true },
        { by: 'Jonas', to: 'Anna Weber', what: 'check the flat', due: null, messageId: 'gone', done: false },
      ],
    }));
    expect(commitmentCalls(mail)).toHaveLength(1);
    expect(list()).toHaveAttribute('aria-busy', 'true');
    expect(within(list()).getByText('Looking for commitments...')).toBeInTheDocument();

    pending.resolve();
    const items = await within(list()).findAllByRole('listitem');
    expect(list()).toHaveAttribute('aria-busy', 'false');
    expect(items.map((item) => item.textContent)).toEqual([
      'You owe Anna Weber: send the signed contract, by Friday message 2',
      'Anna Weber owes you: ask for the contract (done) message 1',
      'Jonas owes Anna Weber: check the flat',
    ]);
    // A done one is struck through.
    expect(within(items[1]).getByText(/ask for the contract/).closest('.line-through')).not.toBeNull();
  });

  it('take you to the message a commitment was made in', async () => {
    const { user, answer } = await summarized(({ answer }) => ({
      list: [{ by: 'you', to: 'Anna Weber', what: 'send the contract', due: null, messageId: answer.id, done: false }],
    }));
    const scrolled = vi.fn();
    const article = document.getElementById(`message-${answer.id}`);
    article.scrollIntoView = scrolled;

    await user.click(await within(list()).findByRole('button', { name: 'message 2' }));
    expect(scrolled).toHaveBeenCalled();
    expect(article).toHaveFocus();
    expect(article).toHaveAccessibleName(/^From /);
  });

  it('say so when there are none', async () => {
    await summarized();
    expect(await within(list()).findByText('Nobody has promised or been asked to do anything here.')).toBeInTheDocument();
  });

  it('say why the model failed, and try again', async () => {
    const { user, mail } = await summarized({ failure: { status: 503, code: 'unavailable', error: 'Ollama is not answering' } });
    expect(await within(list()).findByText(/Sift could not list the commitments: Ollama is not answering\./)).toBeInTheDocument();

    mail.state.commitments.failure = null;
    await user.click(within(list()).getByRole('button', { name: 'Try again' }));
    expect(await within(list()).findByText('Nobody has promised or been asked to do anything here.')).toBeInTheDocument();
  });

  it('are asked for again with every new summary, and looked for afresh with Summarize again', async () => {
    const { user, mail } = await summarized();
    await within(list()).findByText(/Nobody/);
    const summary = screen.getByRole('region', { name: 'Summary' });
    const fresh = () => commitmentCalls(mail).map(({ url }) => url.searchParams.get('fresh'));

    await user.click(within(summary).getByRole('button', { name: 'Summarize again' }));
    await screen.findByText(/Written by/);
    await waitFor(() => expect(fresh()).toEqual([null, '1']));

    // The summary written after hiding is the one the server kept, and so
    // are its commitments.
    await user.click(within(screen.getByRole('region', { name: 'Summary' })).getByRole('button', { name: 'Hide' }));
    await user.click(screen.getByRole('button', { name: 'Summarize' }));
    await screen.findByText(/Written by/);
    await waitFor(() => expect(fresh()).toEqual([null, '1', null]));
  });

  // The fake server cannot see a request being cancelled, so this looks at
  // the signal the request was sent with.
  it('are cancelled by hiding the summary while they load, and not by anything else', async () => {
    const get = vi.spyOn(api, 'get');
    const pending = Promise.withResolvers();
    const { user } = await summarized({ wait: pending.promise });
    const sent = get.mock.calls.filter(([url]) => url.endsWith('/commitments'));
    expect(sent).toHaveLength(1);
    const { signal } = sent[0][1];
    // React mounting the list twice in development is not leaving.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signal.aborted).toBe(false);

    await user.click(within(screen.getByRole('region', { name: 'Summary' })).getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(signal.aborted).toBe(true));
    pending.resolve();
    get.mockRestore();
  });

  it('are not asked for while the summary is being written, or when it is stopped', async () => {
    const thread = makeThread({ subject: 'Vertrag' });
    const mail = serve({ threads: [thread], messages: { [thread.id]: [makeMessage(thread)] } });
    mail.state.digest.hold = 1;
    const { user } = renderApp(`/inbox/${thread.id}`);
    await user.click(await screen.findByRole('button', { name: 'Summarize' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Summary' })).toHaveTextContent('Mara'));
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    mail.state.digest.release();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('region', { name: 'Commitments' })).not.toBeInTheDocument();
    expect(commitmentCalls(mail)).toHaveLength(0);
  });
});
