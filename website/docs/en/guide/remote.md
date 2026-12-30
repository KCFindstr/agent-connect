---
description: "Connect to the guildhouse with a phone or another computer: two kinds of access, pairing, HTTPS proxies and servers without a display."
---

# Remote access

With remote access you can follow the progress, answer messages and approve requests when you are away from the computer. It is off by default. Devices connect directly to your computer, and there is no server of ours in between.

![Pocket Companion on a phone](../../../src/assets/shots/phone-en.webp)

## Two kinds of access

| | Pocket Companion | Remote PC |
| :--- | :--- | :--- |
| For | Phones and tablets | The browser of another computer |
| Sign-in | Scan a one-time QR code, or open a pairing link | Open the address and enter the passphrase |
| Can do | Chat, stop, approve, see usage, changes and artifacts | Almost everything the desktop can, also files, Git, settings and Build Mode |
| Does not show | Local paths, persona texts, raw tool output | Nothing is hidden |
| Loosen the approval mode | No | Yes |

::: danger A Remote PC has control of this computer
It can start agents, run commands and read files. Use it only on devices that you trust, and keep the passphrase safe.
:::

The devices, the passphrase, the remote approval policy and the network settings can be changed only on the host computer.

## How devices connect

```mermaid
flowchart TB
  phone[Phone or computer<br/>in the same local network] -- HTTP --> host
  laptop[Phone or computer<br/>in another network] -- HTTPS --> proxy[Your own HTTPS proxy or tunnel]
  proxy -- Passes it on --> host[Host computer<br/>port 41732]
```

- **Directly in the local network** is the simplest way, but HTTP is not encrypted. Use it only in a network that you trust, or together with Tailscale or WireGuard.
- **An HTTPS proxy** is for access from outside, for example Tailscale Serve, Caddy, Nginx or Cloudflare Tunnel. Browser notifications also need HTTPS.

## Turn it on and connect

1. Open **Settings → Remote Companion**, turn it on and select "Restart now". The app chooses the address and the port. It starts at 41732.
2. For a Remote PC, first set a passphrase. It needs at least 8 characters with letters and numbers.
3. Below "Connect a device", select Pocket Companion or Remote PC.
4. Scan the QR code with the phone, or open the address on the other computer. A pairing code is valid for 3 minutes by default. Make a new one after that.

Without "Keep me signed in", you must sign in again after you reload the page. By default a phone stays signed in for 24 hours and a Remote PC for 7 days.

### Use your own HTTPS address

Enter the HTTPS address of your proxy below "Custom address", and let the proxy pass both HTTP and WebSocket on to `http://127.0.0.1:41732`. An example for Caddy:

```text
guild.example.com {
  reverse_proxy 127.0.0.1:41732
}
```

## What a phone can approve

Choose the remote approval policy on the host, in **Settings → Remote Companion**:

| Policy | Effect |
| :--- | :--- |
| Low & medium risk only (default) | High-risk requests must be answered on the desktop |
| Allow all | All requests can be answered on the phone |
| Read & stop only | Only see the progress and stop agents |

The phone must load the full request before it can approve. For the levels, see [Trust and approvals](./approvals#risk).

## Revoke a device

Select "Revoke" below "Paired devices", and its connection ends at once. If you lose a phone, revoke it first and then change the passphrase.

## On a server without a desktop

`acr-daemon` runs alone, without a graphical interface. For the web files, use the build output in `apps/web/dist`.

```bash
# 1. Start it: in the local network, or behind your own HTTPS proxy (choose one)
acr-daemon --companion-lan --web-dist /path/to/apps/web/dist
acr-daemon --companion-origin https://devbox.example.com --web-dist /path/to/apps/web/dist

# 2. Set the passphrase in another terminal
acr companion set-passphrase

# 3. Make a pairing link, list devices, and revoke one
acr companion pair --pocket --ttl 300
acr companion devices
acr companion revoke <device-id>
```

The `acr companion` commands talk to the running daemon, so start it first. If the system has no keychain, secrets are in `vault.json` in the data folder, and only the current user can read and write it.

## If it does not connect

- Make sure that both devices are in the same network and that the firewall allows the port.
- Restart the app after you change the address or the port.
- If the page opens but never finishes loading, check that the proxy passes WebSocket on.
- See [Troubleshooting](./troubleshooting#remote-access) for more.
