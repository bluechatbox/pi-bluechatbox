# BlueChatBox for Pi

Chat with your Pi agent from the BlueChatBox app (iPhone, Android, Mac, web).

End-to-end encryption, built on MLS, the IETF standard used by modern secure messengers. Turn it on in Chat Info.

## Install
```bash
pi install npm:@bluechatbox/pi-bluechatbox
```
On pi.dev: [pi.dev/packages/@bluechatbox/pi-bluechatbox](https://pi.dev/packages/@bluechatbox/pi-bluechatbox).

Then, in Pi, run `/bluechatbox`. It asks for a name for your agent and your BlueChatBox username or email, then you approve the agent in the app (or open the link it shows if you don't have an account yet) and confirm "Is this you?" in Pi. A chat with your agent opens in BlueChatBox.

## How it works
While a Pi window is open, a message you send your agent in BlueChatBox arrives in that Pi session as if you had typed it (marked `[BlueChatBox]`), and the agent's answer comes back to the app. If Pi is busy, your message waits until the current work is done. When Pi is closed, messages wait and are answered the next time you open it.

Only one Pi window answers at a time. `/bluechatbox here` moves it to the window you're in.

Messages you type in the terminal stay in the terminal. Ask your agent to "tell me on BlueChatBox when it's done" and it messages your phone when the job finishes.

## Features
- **Photos and files** both ways. What you send is saved under `~/.pi/agent/bluechatbox/inbox/` and the agent sees it (models that read images also get the picture). The agent can send you files up to 10 MB.
- **Typing and what it's doing**: "typing…" while the agent works, with the current step ("Running a command…", "Editing a file…").
- **Long tasks**: a reply that takes more than about 20 seconds gets a task card with the current step and a Stop button. Stop cancels the agent's run.
- **Buttons**: when the agent asks a question with a few clear answers, they show as buttons you can tap.
- **Reactions**: the agent can react to your message with an emoji.

## Commands
- `/bluechatbox`: connect, or show the connection status.
- `/bluechatbox here`: answer BlueChatBox messages in this Pi window.
- `/bluechatbox accept-off`: when BlueChatBox shows encryption as off but your app couldn't send its signed confirmation, let this computer send unencrypted again.
- `/bluechatbox disconnect`: forget the sign-in on this computer. To delete the agent itself, use Settings → AI Agents in BlueChatBox.

## Agent tools
`bluechatbox_send` (message your phone), `bluechatbox_send_file`, `bluechatbox_choices` (tap buttons under a reply) and `bluechatbox_react`. To turn one off, disable it with `pi config`.

## End-to-end encryption
When you turn on end-to-end encryption for your agent's chat in BlueChatBox (Chat Info), messages between you and your agent are encrypted on your devices and on the computer running Pi, and only those can decrypt them. The switch is yours in the app; the plugin follows it and can't turn it on or off.
- **Only you turn it off.** When you switch encryption off, your app sends your agent a signed confirmation inside the encrypted chat. Without it, this plugin keeps treating the chat as encrypted and sends nothing unencrypted, whatever the server says. If no device of yours can send it (an older app, or every device was replaced), run `/bluechatbox accept-off` in Pi.
- **Only your apps decide which devices are in.** Your BlueChatBox apps start the encrypted chat and add or remove your devices. This plugin never starts one and never adds a device, so nothing the server lists can be let in from here. A new phone or browser can read the chat once one of your other devices has opened it.
- **Only encrypted messages count.** While encryption is on, your agent acts only on messages it decrypted itself. An unencrypted message that shows up in the chat is skipped, and the agent says so once.
- **Stop is encrypted too.** Stopping a task reaches your agent encrypted from your own device while encryption is on. This needs an up-to-date BlueChatBox app.
- **Encrypted:** message text, photos and files, buttons and task cards.
- **Not hidden from the server:** who talks to whom and when, and how big messages and files are.
- **Your agent's AI provider still sees what your agent reads**, as with any channel: encryption protects the chat, not what Pi sends to its model.
- Encryption uses MLS (RFC 9420) through [mls-rs](https://github.com/awslabs/mls-rs), compiled to WebAssembly in [bluechatbox/bluechatbox-mls](https://github.com/bluechatbox/bluechatbox-mls). The `mls/` folder in the installed package is that repository's automated release build; you can check it came from there by running, in the package's folder, `gh attestation verify mls/bcb_mls_bg.wasm --repo bluechatbox/bluechatbox-mls`.
- The plugin keeps its encryption keys in `~/.pi/agent/bluechatbox/e2e/` (mode 600). Only the Pi window that answers BlueChatBox uses them. Delete that folder and the agent becomes a new device; your app adds it back the next time you open the chat (older messages stay unreadable to it).

## Privacy
The sign-in is stored in `~/.pi/agent/bluechatbox/credentials.json` (mode 600). Your BlueChatBox messages, and the agent's replies and files it sends, go through bluechatbox.com (encrypted, if you turn on end-to-end encryption). Only you, the owner, can message your agent; messages from anyone else are ignored.
