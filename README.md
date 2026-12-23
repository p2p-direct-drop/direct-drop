# Direct Drop

Send files of any size straight from one browser to another with a 6-digit code. No account, no install, and nothing is stored on a server.

## How to use it

1. **Sender:** open the page, choose files, and share the 6-digit code or the link.
2. **Receiver:** open the same page, type the code, and press Download.
3. **Both:** keep the tab open until it finishes. If the connection drops, the transfer carries on from where it stopped once both sides are back online.

A code works for one person and runs out after 10 minutes if nobody uses it.

## How it works

- A [PeerJS](https://peerjs.com) server introduces the two browsers. The files do not go through it.
- The files travel over six parallel WebRTC connections, which are always encrypted.
- The sender reads the file from disk a few MB at a time, and the receiver writes it to disk as it arrives (through the service worker in `sw.js`). Neither side holds the whole file in memory.

## Limits

- Speed is capped by the slowest link, usually the sender's upload speed.
- Some office and college networks block direct connections. Those transfers use a relay, which is slower, or may not connect at all.
- Closing either tab ends the transfer. It can't be picked up again afterwards.
- Private windows may not allow saving straight to disk, so large files can fail there.
- Folders have to be zipped first.
- Only share a code with the person you mean to send to. Anyone who has it can download the files.

## Run it on your own computer

```
npx http-server -c-1 -p 8080
```

Then open <http://localhost:8080>. On any other address the page needs HTTPS.

## Settings

The `CONFIG` block at the top of `app.js` sets the number of parallel connections, how long a code lasts, and which PeerJS and relay servers to use. By default it uses PeerJS's free public servers, which come with no uptime promise.

## Included software

- PeerJS 1.5.5, MIT licence (`vendor/peerjs-LICENSE.txt`)
- Atkinson Hyperlegible Next, SIL Open Font License 1.1 (`fonts/LICENSE.txt`)
