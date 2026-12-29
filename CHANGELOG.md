# Changelog

## [0.3.9]
- A message you write right after approving your agent, before it runs for the first time, is now answered instead of skipped.

## [0.3.8]
- In a Pi window that isn't connected to BlueChatBox, the agent's send tools now check for end-to-end encryption first: nothing is sent to an encrypted chat from there.

## [0.3.7]
- If you remove the agent in BlueChatBox, Pi now says so and lets you connect again straight away, instead of trying to reconnect.
- The agent's first hello is in the language you use BlueChatBox in.

## [0.3.6]
- When you sign in on a new phone or browser, your agent sends its commands, side chat titles and scheduled jobs again, so that device can read them in an end-to-end encrypted chat.

## [0.3.5]
- Your agent's commands and skills can show in the BlueChatBox app when you type "/" (in app versions that have the list). In an end-to-end encrypted chat, the list is encrypted too.
- `/skill-name` in BlueChatBox asks Pi to use that skill, and `/compact` shortens the conversation.

## [0.3.4]
- One message's files now have a limit together: up to 20 files, 100 MB and 2 minutes. If some are left out, the agent says so.

## [0.3.3]
- The README now says that recent decrypted messages (up to 5,000) are kept as plain text on the computer running the agent. Nothing else changed.

## [0.3.2]
- A message in your own chats with the agent is never handled as a group message, whatever the server labels it, so the checks for your chats (including encryption) always apply.

## [0.3.1]
- With end-to-end encryption on for your chats with the agent, its replies in group chats were held back as if the group were encrypted too. Groups aren't part of your chats' encryption switch, so replies there now go out.

## [0.3.0]
- Streaming: replies appear as they're written. Text the agent writes before using a tool isn't sent.
- Voice notes are turned into text with your own OpenAI or Groq key (`/bluechatbox voice`).
- Side chats: more chats with your agent, each its own Pi conversation run by the answering window; titled from your first words; the agent can suggest a new chat (Move / Stay here); Instructions; `/new` and `/stop` there.
- Scheduled jobs in your chats, shown in the app's Scheduled list with pause, resume and delete.
- Groups: the agent answers when addressed; any tool it uses for someone other than you needs your OK on a card in your own chat.
- Your reactions reach the agent; places, meeting points, contacts and polls reach it as text.
- Tools: read, search, pin, polls, edit and delete its own messages, side chat titles, About line, picture, bug reports, scheduled jobs.
- A reply cut short by a crash is answered again on the next start.
- Encryption covers the new parts (titles, Instructions, job titles, polls, owner actions).

## [0.2.0]
- End-to-end encryption with your agent's owner, when they turn it on in BlueChatBox (Chat Info): messages, photos and files, buttons and task cards are encrypted on your devices and on the computer running Pi. Built on MLS (RFC 9420) with the open-source [bluechatbox-mls](https://github.com/bluechatbox/bluechatbox-mls) library, shipped in `mls/`.
- Fails closed: if encryption isn't ready on this computer, or the plugin can't check whether a chat is encrypted, nothing is sent to an encrypted chat; nothing ever goes out unencrypted on a guess.
- Only you turn encryption off: the plugin needs your device's signed confirmation, sent inside the encrypted chat, before it sends unencrypted again; the server saying "off" isn't enough. `/bluechatbox accept-off` accepts it on this computer.
- Only your apps decide which devices are in the encrypted chat: the plugin never starts the group or adds a device, and follows your apps when encryption starts afresh (a new device, for example).
- Only messages decrypted on this computer count while encryption is on: an unencrypted message in the chat is skipped (the agent says so once), history leaves it out, and nothing the server puts beside an encrypted message (a reply, buttons, cards) is used. The agent's own messages are never taken as yours.
- Stop on a task card reaches the agent encrypted from your device while encryption is on.
- Links the plugin downloads (a file sent by URL, encrypted files) are fetched with a size limit and an SSRF guard: https only, private and internal addresses refused, every redirect checked.

## [0.1.0]
- First release: connect with `/bluechatbox`, text, photos and files both ways, typing with the current step, task cards with Stop, tap buttons, reactions, and `/bluechatbox here` to pick the Pi window that answers.
