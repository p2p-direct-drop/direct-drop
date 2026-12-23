// Turns incoming pieces into a normal browser download, so a file of any size
// goes straight to disk and never has to fit in memory.

const BUFFER = 8 * 1024 * 1024; // how much may wait here before we ask the page to slow down
const HEADER = 8;               // every piece starts with its 8-byte position in the transfer
const downloads = new Map();

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  // "ping" needs no answer: receiving it is what keeps this worker awake.
  if (event.data.t === 'open') openDownload(event.data, event.ports[0]);
});

function openDownload({ id, name, size }, port) {
  let controller;
  const body = new ReadableStream(
    {
      start(c) { controller = c; },
      pull() { port.postMessage('pull'); },
      cancel() { port.postMessage('cancel'); downloads.delete(id); },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: BUFFER }),
  );

  port.onmessage = ({ data }) => {
    if (data === 'end') return finish();
    if (data === 'abort') {
      downloads.delete(id);
      try { controller.error(new Error('Transfer stopped')); } catch { /* already closed */ }
      return;
    }
    try {
      for (const buffer of data) controller.enqueue(new Uint8Array(buffer, HEADER));
    } catch { port.postMessage('cancel'); }
  };

  // Close only once the browser has taken every byte, then tell the page.
  function finish() {
    if (controller.desiredSize !== null && controller.desiredSize < BUFFER) {
      setTimeout(finish, 40);
      return;
    }
    try { controller.close(); } catch { /* cancelled at the last moment */ }
    port.postMessage('saved');
  }

  downloads.set(id, { name, size, body });
  port.postMessage('ready');
}

self.addEventListener('fetch', (event) => {
  const path = new URL(event.request.url).pathname;
  const scope = new URL(self.registration.scope).pathname;
  if (!path.startsWith(`${scope}dl/`)) return; // everything else loads normally

  const id = path.slice(scope.length + 3).split('/')[0];
  const item = downloads.get(id);
  if (!item) {
    event.respondWith(new Response('This download is no longer available.', { status: 404 }));
    return;
  }
  downloads.delete(id);
  const safeName = encodeURIComponent(item.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  event.respondWith(new Response(item.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(item.size),
      'Content-Disposition': `attachment; filename*=UTF-8''${safeName}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  }));
});
