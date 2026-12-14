---
kind: upgrade-guide
description: "Tailscale pairing links become single-use invitations, device grants become independently revocable, and enabled connections resume after restart."
---

# Tailscale device authorization and remembered connections

English | [中文](guide.zh.md)

## Change

Tailscale users previously shared a persistent sign-in link and enabled remote access again after each DSH restart. Pairing now creates an independent browser credential and consumes the invitation. Refreshing a QR code leaves authorized devices unchanged. Removing a device rejects its credential, closes its connections, and prevents its consumed invitation or migrated old cookie from enrolling it again.

The connection choice is now persistent: restarting DSH restores previously enabled access. First launch and migration from the old invitation-only record default to disabled because the old format did not record that choice. Device grants have no server-side expiry; browsers can still clear stored credentials. Existing valid browser cookies migrate automatically, with replay protection, before opening the index.

## Migration

1. Update Connection, frontend-static, and Tailscale together. The credential provider migrates the profile's `tailscale-link` grant to version 2; do not edit or replace the shared credentials file manually.
2. Open **Settings → Remote access** on the PC and enable it once. DSH then remembers this choice. Explicitly disable it here if it must not reopen after restart.
3. Reopen the saved homepage on an already-authorized browser. A still-valid old cookie upgrades without a new scan. If browser data was cleared or the old cookie expired, refresh the QR code and pair once. Use a normal browser profile and bookmark the homepage, not the one-use invitation.
4. Confirm that **Authorized devices** lists the browser, that refreshing the code and restarting DSH preserve its access, and that removing it denies its next request. See [remote-access behavior and browser limits](../../../../packages/client/tailscale/README.md).
