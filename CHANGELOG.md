# Changelog

## [0.2.0]
- End-to-end encryption with your agent's owner, when they turn it on in BlueChatBox (Chat Info): messages, photos and files, buttons and task cards are encrypted on your devices and on the computer running Pi. Built on MLS (RFC 9420) with the open-source [bluechatbox-mls](https://github.com/bluechatbox/bluechatbox-mls) library, shipped in `mls/`.
- Fails closed: if encryption isn't ready on this computer, or the plugin can't check whether a chat is encrypted, nothing is sent to an encrypted chat; nothing ever goes out unencrypted on a guess.
- Links the plugin downloads (a file sent by URL, encrypted files) are fetched with a size limit and an SSRF guard: https only, private and internal addresses refused, every redirect checked.

## [0.1.0]
- First release: connect with `/bluechatbox`, text, photos and files both ways, typing with the current step, task cards with Stop, tap buttons, reactions, and `/bluechatbox here` to pick the Pi window that answers.
