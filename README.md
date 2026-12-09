# Sift

A mail client that reads your inbox before you do.

Sift is a full MERN application, but it is not another Gmail skin with a folder list and a compose box. Displaying email is easy. Working out which of it deserves your attention is the hard part, so that is where the code went. Every message is embedded, sorted by what it asks of you, and searchable by meaning as well as by keyword.

**Status:** stages 1 to 6 of 10 are built: the mail client, real mail over IMAP and SMTP, semantic search, and intent triage with a correction loop. Stage 7 has started: thread summaries stream in, with a list of who owes what under them, and both are kept until the thread changes. The inbox chat and the follow-up radar come next. [docs/ROADMAP.md](docs/ROADMAP.md) has the build order.

## What works now

### Search by meaning

Search for "flat deposit" in English and the German thread about the Kaution comes back first, though it shares no words with the query. Each message is embedded with bge-m3 (1,024 dimensions), and the vector lives on the message document itself, queried with MongoDB Atlas Vector Search. The same query also runs against a normal text index with German stemming, and the two rankings are merged with reciprocal rank fusion (k = 60), so an exact term still wins when it should.

- bge-m3 was picked over nomic-embed-text by an eval script (`npm run eval:embeddings`). It ranked the right answer first for 12 of 18 test questions against 10, and answered three of five English questions about German mail where the other model found nothing.
- The user filter is part of the vector index and applies before the nearest neighbours are chosen. Another user's mail cannot appear in the results, and it cannot crowd your own mail out of them either.
- A debug toggle in the search bar shows each result's rank in both lists, so you can see why something came up.
- Embeddings are cached by a hash of the text, and the backfill runs in chunks and resumes where it stopped.

### Triage by intent

Gmail gives you Primary, Social and Promotions. Sift sorts by what a message asks of you: *needs a reply*, *waiting on them*, *to do* and *read only*. That is closer to how anyone actually works through a backlog.

- A local model (qwen3.5:9b through Ollama) sorts each received message in the background as it arrives, so storing mail never waits for it. The answer is held to a JSON schema at temperature 0.
- The confidence shown is the probability the model gave its bucket, read from the token log-probabilities, rather than a number the model was asked to make up.
- Mailing-list headers (List-Id, List-Unsubscribe, Precedence) are passed to the model, so a newsletter that ends with a question is still treated as a newsletter.
- In the inbox, each bucket is a tab. Move a conversation by dragging it onto a tab or pressing 1 to 4, and undo the move if you change your mind. Sift never overrides a bucket you chose.

**It learns from corrections without retraining.** Every move is stored as a correction. When the next message is sorted, the corrections most like it go into the prompt as examples. "Most like it" means close by embedding (0.7 or closer), or from the same mailing list. The 0.7 cut-off was measured on this mailbox: below it, two messages share a bucket no more often than chance. The mailing-list rule is there because a list's messages can each be about something different and still be the same kind of mail. In a test on the real mailbox, moving three Indeed job alerts to *to do* was enough for all 35 other alerts from that sender to land there when they were sorted again.

Triage is measured against 200 messages labelled by hand, scored zero-shot and again after 10, 25 and 50 corrections (`npm run eval:triage`). The numbers will be added here once labelling is finished.

### Thread summaries

Open a conversation and press Summarize (or pick it from `⌘K`), and a few sentences on what the thread is about and where it stands appear word by word as the model writes them. On a short thread the first words show about a second after asking. A nine-message thread of 3,700 prompt tokens takes about seven seconds to start and thirteen to finish, on a GPU with 12 GB.

- The text comes over server-sent events from an Express route, read in the browser with fetch and a stream reader rather than EventSource, so a stopped summary can be cancelled and an expired session renewed and retried. Stopping one, or closing the conversation, cancels the generation in Ollama as well.
- The model reads each message without the earlier mail it quotes, and with the user's own messages marked as theirs. A thread too long for the budget (16,000 characters) keeps its first message and as many of the newest as fit, and the summary says how many in between it skipped.
- Ollama's default context on this machine was 4,096 tokens, picked from free memory, and it cuts a longer prompt without saying so. Sift asks for 8,192 on every call, the same for triage and summaries so the model is never reloaded between them.
- A 9B model will sometimes turn "on Thursday" into a wrong date, so the prompt tells it to repeat dates as the mail gives them and not to work any out. It still slips now and then, which is why the summary is labelled with the model that wrote it.

**Who owes what.** Under a finished summary comes a list of the thread's commitments: "You owe Jonas Weber: come and help with the move, on 25 June". It is a second model call, held to a JSON schema, and it starts only once the summary is done so the two never wait on the model together. Each commitment links to the message it was made in, so it is quick to check. That matters, because this is the harder job for a small model:

- Without help it mixed up who asked and who has to do it, writing "Aisha: bring your laptop" when Aisha asked you to bring yours. Naming the fields `who_does_it` and `for_whom` instead of `by` and `to`, and putting them before `what` in the schema, fixed most of that on the seeded threads.
- It also made up due dates from the date each message was sent, so the commitments call gets the thread without those dates. The model is told to copy the words the mail uses ("on 25 June", "the day before") and never to work a date out.
- Asking it to quote the sentence each commitment came from, a common way to keep models honest, made it slower and worse here, so that idea was dropped. Letting it think before answering was not an option either: one five-message thread had no answer after five minutes.
- It still misses some commitments and gets the odd one backwards. So treat the list as a pointer to the messages that matter, and check one before acting on it.

**Kept until the thread changes.** A summary and its commitments are saved in MongoDB under a hash of what went into them: the ids of the messages the model read, the full prompt and the model's name. They come back with the thread when it is opened, so they are on screen in the first frame and the model is not asked again. A new reply changes the hash. So does a changed prompt or another model, which a key made of message ids alone would miss. Summarize again asks for both anew.

- On a made-up twenty-message thread, the first time took 8 seconds for the summary and 15 more for the commitments. After a page reload, the seeded seven-message thread came back with both in a single 90 ms request.
- Drafts are left out of the hash, since the model never reads them. A message whose text had not been downloaded yet does count, because the model was told the text was missing, and the hash changes once it arrives.
- A summary that failed or ran out of room is not kept.
- The browser puts a new summary straight into its cached copy of the thread, so going back to a thread shows the summary at once, without a Summarize button flashing up first.

### A mail client underneath

- Real mail in and out: IMAP sync with imapflow (headers first, bodies fetched in a second pass, a UID watermark so a restart picks up where it stopped) and SMTP sending with Nodemailer.
- Threading from Message-ID, In-Reply-To and References, falling back to subject and participants when the headers are missing.
- Folders, labels, stars, drafts with autosave, reply and reply-all with quoting, and attachments up to a size cap.
- Keyboard first: `j` and `k` to move, `e` to archive, `r` to reply, `x` to select, `/` to search, `⌘K` for a command palette. Archive, star and bucket moves show at once and roll back if the server refuses them.
- Auth with Argon2 password hashes, JWT access and refresh tokens in httpOnly cookies with refresh rotation, zod validation, and rate limits on the auth routes.

The reading pane shows the plain text of a message. Mail that only has an HTML version is not shown yet; that waits until the HTML can be sanitised (stage 10).

## Coming next

- **Ask the inbox:** a chat panel that answers from your retrieved mail, cites the messages it used, and says so when nothing relevant came back.
- **Follow-up radar:** mail you sent that never got a reply.

## Stack

- MongoDB Atlas with Mongoose, using Atlas Vector Search
- Express 5 on Node 24, ESM throughout
- React with Vite, TanStack Query, TanStack Virtual and Tailwind
- Ollama for embeddings and chat, behind a provider interface so a hosted model can replace it
- Vitest throughout: supertest and an in-memory MongoDB on the server, Testing Library and MSW on the client

## Tests

608 tests on the server and 251 on the client, run on every step. When a test exists to guard a particular bug, the code was broken on purpose to check that the test fails.

## Running it

[docs/SETUP.md](docs/SETUP.md) covers Atlas, Ollama, the seed data, IMAP and the backfills.
