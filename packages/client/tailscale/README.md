---
description: "Private phone access with persistent device authorization and remembered Tailscale connection state."
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-tailscale

English | [中文](README.zh.md)

## Summary

Use **Settings → Remote access** on your PC to pair a phone through Tailscale, without a public IP address or personal domain. A browser is authorized once and keeps its own credential across DSH restarts and QR-code refreshes. The local owner can remove individual devices. DSH restores a previously enabled connection after restart; explicitly disabling access also disables automatic restoration.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Install Tailscale on both devices and sign in to the same private network. Enable MagicDNS and HTTPS in the [Tailscale DNS console](https://login.tailscale.com/admin/dns); the device name may appear in public certificate transparency logs. Enable remote access on the PC, scan the QR code, and open it in the phone's normal browser. Keep the PC awake and Tailscale connected on both devices.

### Stable links across restarts

Successful pairing redirects to the clean DSH homepage and stores an independent Secure, HttpOnly, SameSite=Strict browser cookie. The server imposes no expiry on a device grant. Cookies are renewed on authenticated index reads within the browser's 400-day maximum; browser data removal, private-session closure, or browser retention policy can still require pairing again. Authorization identifies a browser profile, not a physical-device fingerprint. With the same Harness home, profile, device name, and HTTPS port, DSH restart needs no new scan.

The QR code and copied `/tailscale/connect?token=...` link are single-use pairing invitations, not device credentials. Pairing or **Refresh QR code** rotates the invitation without changing existing devices. Refresh the code before adding another device. Do not share or screenshot invitations. Already-authorized browsers can follow an old invitation bookmark, but a removed device cannot reuse its consumed invitation to authorize itself again.

### Authorized devices

The local settings page lists device names, authorization times, and short identifiers. Confirm **Remove device** to delete its grant, reject subsequent requests, and close its live Peer connections and streams. Other devices remain authorized, including after restart. Completed or already-admitted work is not undone. Remote browsers cannot list grants, revoke devices, retrieve invitations, or change the connection.

Existing browsers with a still-valid original DSH browser cookie migrate automatically on their next index navigation, before authority is admitted. The migration is durable and retryable; a retained fingerprint prevents a revoked old credential from enrolling itself again. An expired or cleared old cookie cannot identify its former browser and requires a new scan.

### Automatic restoration

The first launch defaults to disabled. Explicit enable/disable actions save the owner's choice. Shutdown releases the foreground proxy without clearing that choice; startup restores an enabled connection and retries every five seconds while Tailscale is not ready. Manual disable prevents retry and saves disabled state. If saving a stop fails, the current connection still closes and retries are inhibited for this process, but the owner must repair storage and save disabled state before restarting.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `executable` | `tailscale` | Local CLI name or absolute path. |
| `httpsPort` | `8443` | Private HTTPS port; existing listeners are not overwritten. |
| `commandTimeoutMs` | `15000` | CLI command and startup deadline in milliseconds. |
| `shutdownGraceMs` | `3000` | Foreground-process shutdown deadline in milliseconds. |
| `readinessPollMs` | `250` | Listener readiness probe interval in milliseconds. |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The [patch](cordis.patch.yml) mounts the Host and browser halves. The Host credential provider owns the version-2 `tailscale-link/profile-<sha256(profile)>` grant: invitation secret, saved connection choice, device metadata and credential hashes, and consumed legacy-cookie fingerprints. Version-1 invitation records migrate without replacing their secret. Raw device credentials are issued only after durable writes and remain in browser cookies, never management JSON, localStorage, sessionStorage, or logs. At most 100 device grants and 1,000 legacy fingerprints are retained.

Connection enforces the registered origin's authenticator on every HTTP and WebSocket admission, without falling back to ordinary process-token or API-operator cookies. Each device has its own Peer. The frontend preserves credential-renewal headers and performs verified legacy migration before reading its authenticated index. Disabling access revokes origin trust before stopping this plugin's foreground process. Neither automatic restoration nor retries call Funnel, reset, up, or login, or replace another service's listener.

The settings section owns localized controls, explicit removal confirmation, and status polling only while mounted. Closing settings does not stop the Host-owned connection. Unloading the Host plugin stops its process and disposes its Peers without revoking saved device grants or changing the saved enable choice.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Connection](../connection/README.md) — authenticated carrier and origin trust.
- [Settings](../ui-settings/README.md) — settings composition.
- [Web client architecture](../../../docs/subsystems/web-client.md) — Host and browser ownership.

-----

<a id="model-experience"></a>
## Model Experience

### Model request content

#### What the model sees

Nothing from this plugin. Device grants and network authorization remain user-only; there are no model-facing tools, prompts, or Session events.

#### Token effect

Zero additional request tokens.

#### KV Cache effect

No model request content or prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Tailscale must already be installed and support foreground Serve. Only a loopback HTTP DSH listener can be shared. Funnel on the selected port is refused; existing listeners are never reset or replaced. Restoring access cannot wake the PC or reconnect the phone's VPN.
- Browser privacy/data-clearing policies can discard a credential. Changing the profile, Harness home, private hostname, or HTTPS port requires authorization for the new origin. Use the matching updated Connection and frontend packages; older carriers cannot enforce individual-device revocation.

<a id="dev-note"></a>
### Dev Note

Real browser coverage exercises HTTPS, cookie persistence, Host restart, invitation rotation, and selective revocation with a test-owned proxy and mocked Tailscale CLI. Physical PC-to-iPhone VPN connectivity and Safari retention behavior still require real-device verification.
