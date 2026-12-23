# Direct Drop

Send files of any size straight from one browser to another with a 6-digit code. No account, no install, and nothing is stored on a server.

## How to use it

1. **Sender:** open the page, choose files, and share the 6-digit code or the link.
2. **Receiver:** open the same page and type the code and your name.
3. **Both:** compare the check number on your screens by phone or chat. If it matches, the sender presses Allow.
4. **Receiver:** type the password if the sender set one, then press Download.
5. **Both:** keep the tab open until it finishes. If the connection drops, the transfer carries on from where it stopped once both sides are back online.

A code works for one person and runs out after 10 minutes if nobody uses it.

### Same Wi-Fi or different Wi-Fi

The sender picks one under the code. "Same Wi-Fi" looks for a path inside the network first, and uses the internet if there is none. Browsers hide a device's Wi-Fi address unless the page may use the microphone, so the page offers to ask for that permission. The microphone is switched off again at once and nothing is recorded. The receiver is asked for the same thing before downloading.

During a transfer the page shows what limits the speed: the network, reading the file, or saving it.

## History and logs

"History and logs" lists the last 50 transfers with their date, size, average speed, route and result. Each one has a log that can be copied and sent to someone for help. Both are kept only in that browser and are never uploaded. Logs leave out codes, passwords, addresses, file names and people's names.

## Who is on the other side

- A name can be faked, so the **check number** is what proves who is asking. It comes from one-time keys made by the two browsers, and those keys also sign the connection's certificates. If someone sits in between, the page closes the connection or the numbers differ.
- The receiver sees no file names or sizes until the sender presses Allow, and the password matches if there is one.
- After 5 wrong passwords the code stops working.
- After a dropped connection, the same receiver is recognised by its key and isn't asked again.

## How it works

- A [PeerJS](https://peerjs.com) server introduces the two browsers. The files do not go through it.
- If the two devices can't reach each other directly, a relay server passes the encrypted data along without storing it. The page keeps looking for a direct path meanwhile, and switches to it if one turns up.
- The files travel over 48 parallel WebRTC connections (120 over long distances), which are always encrypted. A lost packet slows a single connection down, most of all over long distances, so many of them keep the total speed up. A piece that gets stuck is sent again on another one.
- The sender reads the file from disk a few MB at a time, and the receiver writes it to disk as it arrives (through the service worker in `sw.js`). Neither side holds the whole file in memory.

## Limits

- Speed is capped by the slowest link, usually the sender's upload speed.
- Some office and college networks block direct connections. Those transfers go through a relay server, which can be slower. The files stay encrypted on the way through, and the relay has a monthly limit.
- On the same Wi-Fi, a VPN on either device sends everything on a long detour or blocks the connection. Turn it off first.
- Guest Wi-Fi often keeps devices apart. A phone hotspot gets around that.
- Closing either tab ends the transfer. It can't be picked up again afterwards.
- Private windows may not allow saving straight to disk, so large files can fail there.
- Folders have to be zipped first.
- The check number only helps if you compare it. Press Allow only when it matches.

## Run it on your own computer

```
npx http-server -c-1 -p 8080
```

Then open <http://localhost:8080>. On any other address the page needs HTTPS.

## Settings

The `CONFIG` block at the top of `app.js` sets the number of parallel connections, how long a code lasts, and which PeerJS and relay servers to use. It uses PeerJS's free public server for introductions, which comes with no uptime promise. The relay's username and password are visible to anyone who reads the code, so they should belong to an account used for nothing else.

## Included software

- PeerJS 1.5.5, MIT licence (`vendor/peerjs-LICENSE.txt`)
- Atkinson Hyperlegible Next, SIL Open Font License 1.1 (`fonts/LICENSE.txt`)
