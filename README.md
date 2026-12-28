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

Side chats and groups (below) each get their own Pi conversation, which the answering window runs in the background with the same model and working folder. They're kept in `~/.pi/agent/bluechatbox/sessions/` and don't show in the window.

## Features
- **Photos and files** both ways. What you send is saved under `~/.pi/agent/bluechatbox/inbox/` and the agent sees it (models that read images also get the picture). One message can hold up to 20 files and 100 MB. The agent can send you files up to 10 MB.
- **Typing and what it's doing**: "typing…" while the agent works, with the current step ("Running a command…", "Editing a file…").
- **Long tasks**: a reply that takes more than about 20 seconds gets a task card with the current step and a Stop button. Stop cancels the agent's run.
- **Buttons**: when the agent asks a question with a few clear answers, they show as buttons you can tap.
- **Reactions**: the agent can react to your message with an emoji, and sees your reactions with your next message.
- **Streaming**: replies appear as they're written (one message, updated as it grows).
- **Voice notes**: turned into text with your own OpenAI or Groq key: run `/bluechatbox voice openai` (or `groq`) and set `OPENAI_API_KEY` (or `GROQ_API_KEY`), or put `"transcriptionApiKey"` in `~/.pi/agent/bluechatbox/config.json`. Without one, the agent gets the audio file.
- **Commands and skills**: `/stop`, `/compact` and your skills (`/skill-name what to do`) work from the chat. Type "/" to pick one (in app versions that have the list).
- **Side chats**: start more chats with your agent (New Chat in its Chat Info), each its own Pi conversation. A new chat is titled from your first words, and your agent can suggest moving a topic to a chat of its own (you tap Move or Stay here). A side chat's Instructions are followed there. `/new` in a side chat starts its conversation fresh; `/stop` stops it.
- **Scheduled jobs**: ask your agent to do something on a schedule ("every morning at 8, check…", "remind me in 2 hours"). Jobs run in the chat they were made in while a Pi window answers BlueChatBox, and show in the app's Scheduled list, where you can pause, resume or delete them.
- **Groups**: add your agent to a group chat and it answers when someone mentions it or replies to it; everything else is background for its next answer there. Anyone can chat with it. When someone other than you asks for something that needs a tool, you get a card in your own chat with exactly what it wants to run, and it runs only if you allow it.
- **Places, meeting points, contacts and polls** you send reach your agent as text. It can also read and search the chat, pin, post polls and vote, edit or delete its own messages, and update its About line or picture when you ask.
- **Crash recovery**: if Pi stops in the middle of a reply, the message is answered again the next time a window answers; a half-written reply is removed first.

## Commands
- `/bluechatbox`: connect, or show the connection status.
- `/bluechatbox here`: answer BlueChatBox messages in this Pi window.
- `/bluechatbox voice openai|groq|off`: turn voice notes into text with your own key.
- `/bluechatbox accept-off`: when BlueChatBox shows encryption as off but your app couldn't send its signed confirmation, let this computer send unencrypted again.
- `/bluechatbox disconnect`: forget the sign-in on this computer. To delete the agent itself, use Settings → AI Agents in BlueChatBox.

## Agent tools
`bluechatbox_send` (message your phone), `bluechatbox_send_file`, `bluechatbox_choices` (tap buttons under a reply), `bluechatbox_react`, `bluechatbox_read`, `bluechatbox_search`, `bluechatbox_edit`, `bluechatbox_delete`, `bluechatbox_pin`, `bluechatbox_pins`, `bluechatbox_poll`, `bluechatbox_poll_vote`, `bluechatbox_new_chat`, `bluechatbox_set_title`, `bluechatbox_schedule`, `bluechatbox_schedules`, `bluechatbox_unschedule`, `bluechatbox_set_about`, `bluechatbox_set_avatar` and `bluechatbox_report_issue`. To turn one off, disable it with `pi config`.

## End-to-end encryption
When you turn on end-to-end encryption for your agent's chat in BlueChatBox (Chat Info), messages between you and your agent are encrypted on your devices and on the computer running Pi, and only those can decrypt them. The switch is yours in the app; the plugin follows it and can't turn it on or off.
- **Only you turn it off.** When you switch encryption off, your app sends your agent a signed confirmation inside the encrypted chat. Without it, this plugin keeps treating the chat as encrypted and sends nothing unencrypted, whatever the server says. If no device of yours can send it (an older app, or every device was replaced), run `/bluechatbox accept-off` in Pi.
- **Only your apps decide which devices are in.** Your BlueChatBox apps start the encrypted chat and add or remove your devices. This plugin never starts one and never adds a device, so nothing the server lists can be let in from here. A new phone or browser can read the chat once one of your other devices has opened it.
- **Every Pi window follows the same rule.** A window that isn't connected to BlueChatBox can't encrypt, so what its agent sends to an encrypted chat is refused, never sent unencrypted.
- **Only encrypted messages count.** While encryption is on, your agent acts only on messages it decrypted itself. An unencrypted message that shows up in the chat is skipped, and the agent says so once.
- **Stop is encrypted too.** Stopping a task reaches your agent encrypted from your own device while encryption is on. This needs an up-to-date BlueChatBox app.
- **Encrypted:** message text, photos and files, buttons, task cards, polls, side chat titles and Instructions, and your scheduled jobs' titles. Stop, Delete chat, reactions and job changes you make in the app reach your agent encrypted too.
- **Not hidden from the server:** who talks to whom and when, and how big messages and files are.
- **Your agent's AI provider still sees what your agent reads**, as with any channel: encryption protects the chat, not what Pi sends to its model.
- Encryption uses MLS (RFC 9420) through [mls-rs](https://github.com/awslabs/mls-rs), compiled to WebAssembly in [bluechatbox/bluechatbox-mls](https://github.com/bluechatbox/bluechatbox-mls). The `mls/` folder in the installed package is that repository's automated release build; you can check it came from there by running, in the package's folder, `gh attestation verify mls/bcb_mls_bg.wasm --repo bluechatbox/bluechatbox-mls`.
- The plugin keeps its encryption keys in `~/.pi/agent/bluechatbox/e2e/` (mode 600). Only the Pi window that answers BlueChatBox uses them. The same folder keeps up to 5,000 recent decrypted messages as plain text (`plain.json`), because an encrypted message can be decrypted only once and your agent may need to read it again. Deleting that folder removes those copies too, and the agent becomes a new device; your app adds it back the next time you open the chat (older messages stay unreadable to it).

## Privacy
The sign-in is stored in `~/.pi/agent/bluechatbox/credentials.json` (mode 600). Your BlueChatBox messages, and the agent's replies and files it sends, go through bluechatbox.com (encrypted, if you turn on end-to-end encryption). Only you, the owner, can message your agent; messages from anyone else are ignored.
