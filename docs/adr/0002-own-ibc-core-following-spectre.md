# gno gets its own IBC v2 core, following Spectre-on-AtomOne

The gno side must interoperate with Spectre's Ethereum contracts and relayer, so it speaks IBC core v2 exactly as Spectre-on-AtomOne does: ibc-go v10's v2 messages, events (`send_packet`, `write_acknowledgement` with `encoded_packet_hex`), ICS24 v2 keys and commitment values, and protobuf-encoded packets as the relayer already carries them. No reusable core exists: allinbits/gno-realms has no license, and onbloc/gno-ibc (Apache/MIT) implements Union's protocol. We write our own router and ICS20 realms against Spectre's interfaces (spec § Interfaces) and do not read or copy gno-realms.

**Status:** accepted (2026-12-12).
