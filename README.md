# TV Home

A cinematic home screen for Samsung Tizen TVs, run as a [TizenBrew](https://github.com/reisxd/TizenBrew) app module. The focused item fills the screen; one tabbed shelf runs along the bottom.

- 12-hour clock with a digit-field background, current weather and the rest of today ([Open-Meteo](https://open-meteo.com), no account)
- **Continue:** Samsung's own on-TV "Continue Watching" feed (Netflix, Prime Video, YouTube where the app publishes it) plus Jellyfin Continue watching and Next up. Hold OK on a Jellyfin title to remove it.
- **Apps:** YouTube, Netflix, Prime Video, HDMI inputs with connected/free status, Settings
- **Live TV:** free Tamil and English channels from the public [iptv-org](https://github.com/iptv-org/iptv) lists, in a channel guide by category. Channels that don't answer are hidden. ▲▼ or CH +/− to change channel.
- **Movies:** Tamil and English movie channels, classic and series channels, and on-demand public-domain films from the Internet Archive
- **Jellyfin:** recently added plus your full libraries (Tamil, English, Hindi Movies, Shows), played in the launcher's own player; progress is saved to your Jellyfin user so Continue watching fills up
- **Home:** one Home Assistant climate entity (on/off, set point) and up to 6 readings; optional notifications from an HA entity
- Settings: switch Home Assistant, notifications, the Samsung feed and Live TV on or off; Night or Day theme
- Light: plain JavaScript, no fonts, libraries or images in the package
- No self-update: the TV runs exactly the version you add

Status: 0.1.2, written for a 2018 TV (Tizen 4.0) and running on one.

## Install

1. Install TizenBrew on the TV ([guide](https://github.com/reisxd/TizenBrew/blob/main/docs/README.md)).
2. In TizenBrew open **Module Manager → Add GitHub Module** and enter `kingstonbenjamin/tvhome`. Only tested releases are pushed to `main`; add `@v0.1.2` to pin an exact version.
3. Open **Home** from TizenBrew's module list.

## Set up from your phone

1. On the TV, go to **APPS → Settings**. It shows an address like `http://192.168.1.50:8197/setup` and a 6-digit code.
2. Open the address on a phone on the same Wi-Fi, enter the code and fill in what you use:
   - **Home Assistant:** address, a long-lived access token (best from a separate non-admin user you can revoke), readings as `entity_id | label`, the one climate entity the TV may control, and an optional notification entity (for example an `input_text` your automations write to).
   - **Jellyfin:** address, an API key (Dashboard → API Keys) and your user name.
   - **Weather:** place name, latitude, longitude.
3. Save. The TV picks it up within a few seconds. Change it any time the same way.

## How it works

- `app/` is the screen. TizenBrew serves it on the TV at `127.0.0.1:8081`; it has no access to the TV's own APIs.
- `service/service.js` runs on the TV inside TizenBrew (old Node, ES5 only). It launches apps, reads Samsung's feed (`localhost:9013`, method credited to [AeroTizen](https://github.com/helalaou/AeroTizen), MIT), talks to Home Assistant and Jellyfin, loads and checks the channel lists, and serves the phone setup page on port 8197.

## Privacy and security

- Tokens are stored on the TV only. They are never in this repo and never shown on the phone page again.
- Other TizenBrew modules are served from the same address (`127.0.0.1:8081`) and could read the launcher's storage. Only add modules you trust.
- The page has a strict Content-Security-Policy and writes remote text as text, never as HTML.
- The service answers the TV itself only, and only requests with a custom header that browsers allow just from the launcher page, so other web pages on the TV can't trigger it.
- The page never asks the service to open arbitrary URLs: it sends random keys for items the service fetched itself. Recent channels are only replayed if the stream is still in the published list.
- Home Assistant actions are limited to the one climate entity you set, and temperatures to 16–30 °C.
- Every outgoing request has a timeout and a size cap.
- The TV's 2018 Node doesn't trust today's certificate authorities, so public, credential-free downloads (channel lists, stream checks, Internet Archive) skip certificate checks. Home Assistant and Jellyfin calls don't use that path.
- The phone setup page needs the code shown on the TV; 5 wrong codes lock it until the launcher restarts. It travels over your Wi-Fi without encryption.
- Jellyfin streams carry the API key in their URL (the TV's player can't send headers); they only go to your own server.

## Content

Live channels come from iptv-org's lists of publicly available streams; the launcher doesn't host or check the rights of any of them. On-demand films come from the Internet Archive's public-domain feature film collection.

## Limits

- Input switching isn't available to modules: press SOURCE on the remote.
- Playback uses the TV's built-in player. Most HLS channels play; some streams won't on older TVs and are hidden after a failed try.
- It is an app on top of Samsung's home screen, not a replacement.

## Try it on a computer

Serve the folder (for example `python3 -m http.server 8766`) and open `http://127.0.0.1:8766/app/index.html`. Without the TV service it shows sample data; press S for Settings.

## License

MIT
