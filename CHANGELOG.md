# Changelog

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
