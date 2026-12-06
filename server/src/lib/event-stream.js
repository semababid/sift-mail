// A response sent as server-sent events: a stream of named events, each with
// a JSON payload, written as they happen. The thread digest uses it to show a
// summary as the model writes it.
//
// Nothing between here and the browser may hold the response back to gather
// it up. no-transform keeps proxies from compressing it, which buffers, and
// X-Accel-Buffering does the same for nginx, which hosting services put in
// front of apps.
//
// `signal` aborts when the browser goes away before the stream ends, so work
// done for it can stop. Events sent after that are dropped.
export function openEventStream(res) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  const open = () => !res.writableEnded && !res.destroyed;

  return {
    signal: controller.signal,
    send(event, data) {
      if (open()) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      if (open()) res.end();
    },
  };
}
