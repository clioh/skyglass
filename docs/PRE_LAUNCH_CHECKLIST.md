# Pre-launch checklist

Everything that still has to happen before SkyGlass ships to customers. Items are grouped by
who has to act and roughly ordered by risk within each group. Tick them off as they land.

Last reviewed: 2026-10-23, after a full audit: WiFi provisioning on NetworkManager, kit cards, the cloud
stack removed, the source-available license, and the website, app and backend fixes below.

## 1. Security blockers

- [x] **Lock down the presence server (port 5000).** Done 2026-10-21; the trust model is in `docs/SECURITY.md`.
      Device routes need the backend's internal token (`data/internal-token`) or an admin login.
      The admin login only exists after a password is set on the device with
      `packages/presence/set_admin_password.py`. The camera feed only streams during a visible
      enrollment session with a short-lived token. Passwords use scrypt, and the portal has CSRF
      checks and a login lockout.
- [x] **Protect the mirror API (port 3001) with phone pairing.** Done 2026-10-21; details in
      `docs/SECURITY.md`. Every API route and the WebSocket deny by default. Only the mirror's own
      screen and local scripts, the presence server (internal token) and paired phones get in.
      Phones pair by scanning the QR on the mirror's setup screen or by entering a 6-digit code the
      mirror shows. A test fails if any newly added route is left unprotected.
- [x] **Trim the public discovery endpoint.** Done 2026-10-21. It returns only the mirror id, name,
      version, `setupComplete` and `pairingRequired`, and a test pins that list.
- [x] **Move third-party keys off the mirror.** Done 2026-10-21. The FAA NOTAM and Finnhub keys
      now live only on Vercel, behind `/api/data/notams`, `/api/data/stocks` and
      `/api/data/stock-profiles` (see `docs/CLOUD_SERVICE.md`). The mirror has no API keys at all;
      its only cloud setting is `skyglass_service`.
- [ ] **Turn on the cloud service rate limits.** The in-function limits in `packages/website/api/_lib/`
      apply per server instance, so the real cap is higher. Per-IP Vercel WAF rules for
      `/api/data/notams`, `/api/data/stock*`, `/api/oauth/config` and `/api/oauth/google/token` are
      ready in `packages/website/firewall/rate-limits.json` (sizing and caveats in
      `docs/CLOUD_SERVICE.md`, "Global rate limits"). In `packages/website`, run
      `node scripts/firewall-rules.mjs --stage`, `vercel firewall diff`, `vercel firewall publish --yes`
      (log only); watch Firewall › Traffic for a few days, then repeat with `--stage --enforce`.
- [ ] **Get a Finnhub plan that allows redistribution.** The free tier is for personal use and about
      60 calls a minute. Serving every customer from one key needs a commercial licence, or a
      different quote provider.
- [ ] **Check the FAA NOTAM API terms** for one application proxying for a commercial product, its
      rate limits, and whether the mirror must show a "not for flight planning" notice. The FAA is
      moving to the NOTAM Management System API, which will need code changes. The current
      endpoint path and response shape came from third-party documentation and are untested.

## 2. Cloud and account setup (calendar sign-in, NOTAMs, stocks)

Details are in `docs/CALENDAR.md` and `docs/CLOUD_SERVICE.md`.

- [ ] **Create the Google OAuth client.** Type "Web application", authorized redirect URI
      `https://skyglass.dev/oauth/google`, scopes `openid`, `email` and `calendar.readonly`.
- [ ] **Start Google's verification for `calendar.readonly`.** It is a sensitive scope. Until it is
      verified, only listed test users can sign in, and they see an "unverified app" warning.
      Verification needs a privacy policy, a homepage on the verified domain and a demo video, and
      it can take weeks, so start early.
- [ ] **Create the Microsoft Entra (Azure) app registration.** It must accept personal and
      work/school accounts, with "Allow public client flows" turned on and delegated `Calendars.Read`,
      `User.Read` and `offline_access`.
- [ ] **Get FAA NOTAM API credentials** (client id and secret) from the FAA API portal.
- [ ] **Set the Vercel environment variables** on the website project: `GOOGLE_CLIENT_ID`,
      `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `FAA_NOTAM_CLIENT_ID`,
      `FAA_NOTAM_CLIENT_SECRET`, `FINNHUB_API_KEY`. `GOOGLE_REDIRECT_URI`, `MICROSOFT_TENANT` and
      `FAA_NOTAM_API_URL` are optional.
- [ ] **Deploy the website.** Until it is deployed, Google and Outlook sign-in show as unavailable on
      every mirror, NOTAMs are empty, and stocks fall back to Yahoo.
- [ ] **Choose the canonical domain.** `skyglass.dev` redirects to `www.skyglass.dev` today. The mirror
      handles that one hop, but `skyglass_service` in `config/default.yaml` and the Google redirect
      URI should name the domain you keep.
- [ ] **App links: fill in `packages/website/src/config/app.ts`** once the apps are registered:
      `APPLE_TEAM_ID`, `ANDROID_CERT_SHA256`, `APP_STORE_URL`, `PLAY_STORE_URL`. The mirror's pairing
      QR is `https://skyglass.dev/connect#...`; until these are set the system camera opens the web
      page instead of the app, and the page has no store buttons.
- [ ] **Enable Associated Domains** on the App ID (`com.skyglass.app`) in the Apple Developer portal
      and in the provisioning profiles.
- [ ] **Serve `https://skyglass.dev/.well-known/apple-app-site-association` without a redirect.**
      Apple's CDN doesn't follow redirects, and `skyglass.dev` redirects to `www` today (see the
      canonical domain item above). The app lists both `skyglass.dev` and `www.skyglass.dev`, so pick
      the canonical domain and make sure the file (and `/.well-known/assetlinks.json`) answers 200
      on both hosts, or at least on the one the mirror's links use (`skyglass_service`'s origin).
- [ ] **Smoke-test the deployed service:** `GET /api/oauth/config` lists both providers,
      `/api/data/notams?icao=KSAN` and `/api/data/stocks?symbols=AAPL` return data, none of the
      `/api/oauth/*` or `/api/data/*` responses carry `Access-Control-Allow-Origin`, and
      `/oauth/google` serves the return page.
- [ ] **Publish the WAF rate limits** (`packages/website/firewall/rate-limits.json`, now also covering
      the license, checkout, promo, tax and waitlist endpoints): `node scripts/firewall-rules.mjs --stage`
      in `packages/website`, `vercel firewall publish`, log mode first (see `docs/CLOUD_SERVICE.md`).
- [ ] **Waitlist:** set `RESEND_AUDIENCE_ID` (without it `/api/waitlist` answers 503) and verify the
      Resend sending domain for `orders@` and `licenses@`. When pre-orders open, send one Resend
      broadcast with an unsubscribe link, as the site and the Privacy page promise.
- [ ] **Stripe go-live:** live keys, Radar rules, Stripe Tax registrations for the states you ship to.
- [ ] **Shipping and tracking.** The site and order email promise a separate tracking email when a kit
      ships (lead time `KIT_SHIP_LEAD_TIME` in `packages/website/shared/catalog.ts`). Nothing sends one
      yet: decide the process (by hand, Stripe, or a fulfilment service).
- [ ] **Search and monitoring:** submit `sitemap.xml` in Search Console; add error monitoring for the
      Vercel functions; a privacy (GDPR/CCPA) and cookie review of the site.
- [ ] **Have a lawyer review `LICENSE`** (PolyForm Strict 1.0.0 plus SkyGlass's added permissions for
      customers and contributors), the Terms' Software License section and the Privacy page. Name the
      legal entity in the copyright line once it exists. Code published before 2026-10-23 stays MIT.
- [ ] **Licence review of the voice assistant's pronunciation lexicon (blocks a commercial release
      with voice).** The text-to-speech voice needs `lexicon-en-us.txt` (listed in
      `packages/voice/models.json`, downloaded to every mirror that installs voice). It has no
      stated licence, and its header says it was built from "CMUDict + en_list + compounds", where
      `en_list` is presumably espeak-ng's GPL-3.0 word list. Have it reviewed; the fallback is a
      lexicon built from CMUdict alone, at some cost in voice quality (`packages/voice/README.md`,
      "Models and licences").
- [ ] **Run the voice assistant's Claude call with a real key.** It has never been run (no
      credentials on the dev machine). With an Anthropic key in `data/voice/api-key`, confirm the
      request (`services/voice-interpreter.ts`: strict tools, `tool_choice: auto`, effort `low`,
      beta `server-side-fallback-2026-07-01`) is accepted, and measure latency and cost per
      request. Then decide the default model: `claude-opus-5-5` today (`voice.model` in
      `config/default.yaml`, `DEFAULT_MODEL` in `services/voice.ts`); `claude-haiku-5-5` is the
      cheaper, faster candidate.
- [ ] **Privacy page and the voice assistant.** `packages/website/src/pages/Privacy.tsx` lists the
      services the mirror talks to but not the opt-in voice assistant: a microphone in the home,
      and, when the owner adds their own Anthropic key, the text of requests the built-in commands
      don't understand going to Anthropic. Add it if voice is advertised.

## 2b. Licensing setup (see `docs/LICENSING.md`)

- [ ] **Generate the signing keypair** with `node scripts/license-keygen.mjs`. Set the private line as
      `LICENSE_SIGNING_KEY` on Vercel and paste the public key into
      `packages/backend/src/license/public-key.ts`. Until then the mirror rejects every activation:
      the committed key is a placeholder.
- [ ] **Create the Neon database**, set `DATABASE_URL` on Vercel, and run
      `npm run db:migrate --workspace=packages/website` once.
- [ ] **Set `LICENSE_MANAGE_SECRET`** (`openssl rand -hex 32`) and allow the `licenses@skyglass.dev`
      sender in Resend.
- [ ] **Subscribe the Stripe webhook** to `payment_intent.succeeded`, `payment_intent.payment_failed`,
      `charge.refunded`, `refund.updated` and `charge.dispute.created`, so refunds and chargebacks revoke
      licenses (see "Refunds and disputes" in `docs/LICENSING.md` for the support runbook).
- [ ] **Review the drafted refund policy** in `packages/website/src/pages/Terms.tsx` (Refunds & Returns,
      Hardware Warranty) and confirm the kit lead time ("Ships in 2–3 weeks" in `Pricing.tsx`).
- [ ] **Confirm the Stripe tax code for the Software License.** Every item uses `txcd_99999999` (general
      tangible goods); downloadable software is usually taxed differently by state. Per-product codes
      would live in `packages/website/shared/catalog.ts`.
- [ ] **Remove the old `license:` block from existing `config/config.yaml` files.** `key` and `serverUrl` are
      ignored now, and `enabled: false` there turns licensing off.
- [ ] **Test on a Pi:** pre-flashed key file (`flash-sd.sh --license-id`, which runs
      `scripts/provision-sd.sh`) activates on first boot; entering a
      key in the app; a release from skyglass.dev/license moves the mirror to the "released" screen at its next
      refresh; unplugging the network keeps the mirror running.

## 3. Test on real hardware

None of the work below has run on a phone or a Raspberry Pi yet. Everything typechecks, lints,
passes unit tests and was reviewed, and the mirror was rendered in headless Chrome.

**Phone app** (do this first, on both iOS and Android, with a fresh dev build: `npx expo run:ios` / `run:android`)

- [ ] Run `npm install` first. Dependencies changed: `expo-image-manipulator` and
      `@react-native-community/datetimepicker` were added, `expo-auth-session` and
      `@react-navigation/native` were removed.
- [ ] The add-on screens, Widgets › Add-ons › Voice assistant (`app/voice.tsx`) and Spotify
      speaker (`app/spotify.tsx`), have not been opened on a device or a simulator. Check both
      states (not installed, installed), the switches, wake phrase errors, adding, replacing and
      removing the API key (the key field must not autofill or be remembered), the default
      playlist link, and renaming the speaker.
- [ ] Layout editor: drag, resize, collisions, undo/redo, the add-widget sheet, the discard prompt,
      and haptics. Check the keyboard behaviour in the widget settings sheet.
- [ ] Photo frame: upload several large photos. They should arrive at 2560 px or less on the long
      side and display correctly rotated.
- [ ] Calendars, one round trip per provider:
  - [ ] Google, in both a dev build (`skyglass://`) and Expo Go (`exp://`), on iOS and Android.
  - [ ] Microsoft code sign-in: the code is readable and can be copied, and the code countdown works.
  - [ ] iCloud with an app-specific password. Check that iOS doesn't offer to autofill the real
        Apple ID password.
  - [ ] A calendar link (Google secret iCal address, iCloud public link, a crew-scheduling feed).
  - [ ] Reconnect after revoking access, remove an account, turn calendars on and off, change colours.
- [ ] Sheets and modals: iOS page sheets can't be dismissed by swiping in React Native 0.86. Confirm
      every sheet has a visible close button.

**Mirror on a Raspberry Pi**

- [ ] **Camera Module 3 on a Pi 5** (`packages/presence/cameras.py`, Picamera2 through the venv's
      `--system-site-packages`): `pm2 logs skyglass-detector` shows
      `Camera 0 opened: Raspberry Pi camera imx708 via libcamera`, presence wakes the mirror, and
      autofocus settles at arm's length.
      Then repeat with only a USB webcam connected (`USB camera /dev/videoN via OpenCV`).
- [ ] **Camera hand-off during face registration.** Register a face from the phone while the
      detector runs: the detector logs `Camera lent to face registration`, the preview streams, and
      `Camera back from face registration` follows when the session ends or expires. Check that
      `/api/registration/start` answers within the backend's 5 s timeout, and that killing
      skyglass-admin mid-session gives the camera back (stale claim in `data/camera-claim.json`).
- [ ] **Display sleep** (`packages/backend/src/services/display.ts`): `pm2 logs skyglass-backend`
      shows `Display control: Wayland output HDMI-A-1 (wlr-randr)` with a monitor, or `HDMI-CEC`
      with a TV. Walk away: the monitor goes to sleep and wakes when you come back, and the Chromium
      kiosk is still full screen afterwards. Also test with the backend started before the desktop
      session (it re-probes every 30 s).
- [ ] **Fresh install on current Raspberry Pi OS** (Trixie, and Bookworm if you support it), both a
      desktop and a Lite image: `scripts/setup-pi.sh --yes` finishes without apt errors, and after
      the reboot the Pi logs in to labwc and `scripts/kiosk.sh` shows the mirror full screen with no
      panel, no mouse pointer and no keyring prompt. Kill Chromium and check that it comes back,
      leave it idle for an hour and check that the screen never blanks, and confirm that
      `raspi-config nonint do_wayland W3` and `do_boot_behaviour B4` exist on that image.
- [ ] **Re-check BOM prices and kit pricing before launch.** The Pi 5 4 GB went from $60 to $110
      (Apr 2026); the recommended DIY build is about $650 in parts at retail, against the $549
      Complete Kit. Update the edition date in `bom.html` and run `npm run docs:bom`.
- [ ] **Build-guide camera mount and cable reach** (`docs/build-guide/bom.html` steps 8 and 9,
      written from drawings, not yet built). On the 24" prototype check that: the 500 mm cable
      (A6) reaches from the camera post to a Pi on the centre line with slack; the post length
      rule (lens tip M + ¹⁄₁₆" from the panel) puts the lens in the mask without touching the
      glass; the camera board clears the top stop and the cable clears the top of the display;
      the M2 × 12 mm screws (C5) hold in the end of the post; the glued post survives handling;
      and the ¾" mask hole neither crops the picture nor shows through the mirror. Then decide
      whether 27" and portrait builds really need the USB webcam.
- [ ] Rendering performance with a busy layout: radar animation, photo crossfade, clocks.
- [ ] Live data through the deployed cloud service: NOTAMs, stocks via Finnhub, and stocks with the
      service unreachable (Yahoo fallback; Yahoo throttles per IP and the widget then shows
      "unavailable" for about 10 minutes).
- [ ] Pairing on real phones: scan the setup-screen QR in a dev build and in Expo Go; pair a
      second phone with the on-screen code while the mirror display is asleep; enter a wrong code
      and check the tries-left message; remove a phone in Paired phones and confirm it is signed
      out at once; set up a mirror through the `SkyGlass-Setup` hotspot and confirm the phone pairs
      when the mirror joins home WiFi. Check that photos load on Android, because they need an
      auth header.
- [ ] Pairing QR as a web link (`https://skyglass.dev/connect#h&p&pair&m`), on iOS and Android:
  - [ ] App installed: scanning with the system camera opens the app and pairs.
  - [ ] App not installed: the camera opens skyglass.dev/connect with the store button; after
        installing, scanning again pairs (or the app finds the mirror and pairs with the code).
  - [ ] Scanning from inside the app's own scanner pairs.
  - [ ] An invite link tapped in Messages opens the app.
  - [ ] A link opened while the phone is on the `SkyGlass-Setup` hotspot (no internet) still opens
        the installed app.
- [ ] Unlink a mirror in My Mirrors with the mirror online: the phone disappears from Paired
      phones on another phone (or the mirror's `data/paired-devices.json`) at once. Then unlink one
      while the mirror is off or unreachable: removal finishes within about 3 seconds with no
      error, and the phone's record is still listed on the mirror until removed there.
- [ ] Security on the device: run `set_admin_password.py` and log in to `/admin` from another
      machine; confirm `/video_feed` and the device routes refuse requests without a token; enroll a
      face from the phone and confirm the preview stops when the session ends; join WiFi with an
      SSID and passphrase containing quotes and spaces.
- [ ] **WiFi provisioning on NetworkManager** (`packages/presence/nm_wifi.py`,
      `wifi_provisioning.py`, `scripts/boot-mode.sh`). The old hostapd/wpa_supplicant code was
      replaced with nmcli; only the unit tests (mocked nmcli argv) have run. On Bookworm and Trixie:
  - [ ] Fresh card, no network configured: after about 30 s `SkyGlass-Setup` appears (open, 2.4 GHz),
        the phone gets a 10.42.0.x address, the captive sheet opens on iOS and Android, and
        `http://10.42.0.1` answers. `nmcli connection show --active` lists `skyglass-setup`;
        the mirror screen keeps showing the hotspot instructions (skyglass-backend stays up,
        skyglass-detector is stopped) and `journalctl -u skyglass-watchdog` shows "WiFi
        provisioning active; not restarting skyglass-detector" with no restarts.
  - [ ] The phone app's network list is populated (it is the scan taken just before the hotspot
        came up; check it isn't empty on a Pi 3B+/4/5 and the Zero 2 W).
  - [ ] Join from the phone: WPA2, WPA3-only (SAE; brcmfmac support varies by Pi and firmware),
        WPA2/WPA3 mixed, an open network, a hidden SSID (captive page "Other network", since the
        app has no hidden-network entry yet), and an SSID and passphrase with spaces, quotes and a
        colon. Each time the hotspot goes down, `face_data/.wifi_configured` appears, the mirror
        is reachable at `http://skyglass.local:3001`, the app finds it and pairs, and it rejoins
        the network after a reboot.
  - [ ] Wrong password: within about a minute `SkyGlass-Setup` comes back, `/api/discovery` reports
        `wifi.state` "failed" with "password … was not accepted", no `skyglass-wifi` profile is
        left in `nmcli connection show`, and a retry with the right password works.
  - [ ] Card written with WiFi set in Raspberry Pi Imager, `setup-pi.sh` run over SSH: the hotspot
        never starts (not at the first reboot, not after power cycles), `logs/boot-mode.log` says
        "marked WiFi as configured", and the SSH session isn't dropped.
  - [ ] Ethernet only, no flag: normal mode, no flag written.
  - [ ] **Reconnect fallback** (flag present, saved network away; `wifi_provisioning.py`
        `try_saved_networks`). Move a configured mirror to a place where its network doesn't exist:
        after about 90 s `SkyGlass-Setup` appears and the mirror screen switches to the hotspot
        screen with the "can't reach its saved Wi-Fi network" text; joining a new network from the
        app works and the mirror stays on it after a reboot. Power-cut test: unplug the mirror and
        the router together and power the router on 3–4 minutes after the mirror: the hotspot comes
        up, and within about 5 minutes of the router being back the hotspot drops, the mirror is
        on the old network in normal mode (`journalctl -u skyglass-provision` shows "Back on saved
        network") and the display leaves the hotspot screen. With a phone joined to the hotspot the
        retries pause (no drop while you're using it). Check that `iw` is installed and
        `iw dev wlan0 station dump` lists the phone while it is connected. On a Pi set up before
        this change, re-run `setup-pi.sh` (or copy `config/systemd/skyglass-provision.service`):
        the old unit's `ConditionPathExists` keeps the hotspot off and `boot-mode.log` says so.
  - [ ] `pm2 logs skyglass-admin` while changing WiFi from the app's settings on the home network:
        the scan works and the network is saved without `sudo` (polkit rule
        `/etc/polkit-1/rules.d/50-skyglass-networkmanager.rules`) and without dropping the
        current connection.
- [ ] **Kit cards** (`docs/KIT_CARDS.md`; only `bash -n` and the dry-run tests in
      `scripts/tests/flash-sd.test.mjs` / `prepare-image.test.mjs` have run, never a real card):
  - [ ] `scripts/reference-card.sh` on a never-booted Raspberry Pi OS card (only its tests have
        run): after the first boot the Pi is on the WiFi, `ssh -i ~/.ssh/skyglass_ed25519
skyglass@skyglass.local` works without a password, `sudo` asks for none, and the desktop
        doesn't stop at the first-run wizard.
  - [ ] Build a golden image: fresh Raspberry Pi OS on the reference Pi, `setup-pi.sh --yes`,
        reboot, then `sudo scripts/prepare-image.sh --yes`. Confirm `raspi-config nonint
do_wifi_country`, `do_hostname` and `do_expand_rootfs` exist on that OS release, the
        checklist prints and the Pi powers off. Capture it with
        `flash-sd.sh --capture` on macOS and on Linux with PiShrink, and check the `.sha256`.
  - [ ] Write two cards with `flash-sd.sh` (one on macOS through a USB reader and the built-in
        SD slot, one on Linux), each with a different `--license-key-file` and one with
        `--orientation portrait-cw`. Try `--device` on the Mac's internal disk and on a USB SSD:
        both refused. Try a card smaller than the image: refused.
  - [ ] Boot each card fresh with no known network: exactly one automatic reboot (first-boot
        resize; `df -h /` shows the whole card), then `SkyGlass-Setup` appears with no network
        needed; the portrait card's hotspot screen is the right way up; SSH is refused; from a
        keyboard, `/etc/machine-id` and `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` differ
        between the two cards; `nmcli connection show` lists no saved WiFi; `data/` holds only
        `.gitkeep` before setup; desktop autologin and the kiosk still work with the locked password.
  - [ ] Finish setup on each card from the app: the license key file is picked up and activated
        without typing it, and the two mirrors show different mirror ids in the app.
  - [ ] Trixie images written by Imager use cloud-init: check that a clone neither re-runs it nor
        re-creates the reference Pi's user, WiFi or SSH keys (`/etc/cloud/cloud-init.disabled`).
- [ ] A calendar-heavy week: recurring events, all-day and multi-day events, and time zone
      boundaries against the mirror's `location.timezone`.
- [ ] Reset the local mirror layout. It was overwritten with a test layout during development.

**Portrait mounts** (`display.orientation`, the app's Orientation step)

- [ ] **Rotation direction.** Mount the panel turned right (clockwise, seen from the front), pick
      "Portrait · Turned right" in the app and check that the arrow points up; then turned left.
      If either is upside down, swap the angles in `packages/frontend/src/orientation.ts`
      (`uiRotation`) and `packages/presence/rotation.py` (`ORIENTATION_ROTATION`) together.
- [ ] **Camera upright.** On each portrait mount, `pm2 logs skyglass-detector` shows
      `Camera frames rotated …`, presence wakes the mirror, a face registers, and the live feed on the
      registration screen is upright. Then mount the camera upright in a portrait frame (the DIY
      portrait build): the feed is sideways, and each tap on "Picture sideways on the mirror? Turn
      it" in the app's face step turns it a quarter turn within about 5 s (it writes
      `presence.camera_rotation`). Change the orientation from Settings › Mirror while the
      detector runs: it follows within about 5 s with no restart.
- [ ] **Rotated UI performance.** On a landscape HDMI output with a portrait setting the whole UI is
      turned in CSS. Check that the radar, photo crossfade and clocks stay smooth in Chromium on a
      Pi 5, and that text stays sharp.
- [ ] **Pre-flashed orientation.** Write a card with `flash-sd.sh --orientation portrait-cw`
      (`/boot/firmware/skyglass-orientation.txt`): the hotspot screen comes up the right way up on first boot, and the app's
      Orientation step starts on "Turned right".
- [ ] **Hands-free face capture** (`packages/presence/auto_capture.py`). Register a face on the
      Pi with only the Start button: each photo is taken after about a second of holding still, the
      hints ("Move a little closer", "Turn a little further", "Now turn the other way") match what
      you do, the two turn steps need opposite sides, and the smile step fires on a natural smile.
      Tune the constants at the top of `auto_capture.py` (hold, steadiness, cooldown, yaw, pitch,
      smile, patience) from what you see, including with glasses, in dim light and at 1–2 m. Then
      check that "Take photo now" on the phone counts down and takes exactly one photo, and that
      the enrolled face is recognised afterwards.
- [ ] Run the app's Orientation step on a real phone (iOS and Android): previews follow each tap,
      Back returns the mirror to the saved orientation, and Settings › Mirror › Orientation saves.

**Voice assistant** (opt-in, `docs/VOICE.md`, "Not yet tested on a device"; the listener has only run
on a Mac with synthetic speech, and the backend, overlay and phone code only in unit tests)

- [ ] **Install on a Pi.** `scripts/install-voice.sh` on a Pi 5 and a Pi 4, 64-bit Bookworm and
      Trixie: wheels install, models download, `listener.py --check` passes, the backend starts
      the listener as its child. Re-run, `--check`, `--disable`, `--remove-key`, `--uninstall`.
- [ ] **PipeWire devices.** What `listener.py --list-devices` shows under PipeWire, whether the
      default input and output reach PipeWire's defaults, and picking a device by node name
      (`voice.input_device` / `output_device`, needs `pipewire-alsa`). A 48 kHz-only and a
      stereo-only USB microphone; unplug and replug.
- [ ] **Far-field microphone behind the glass** (part B3) at 1, 2 and 3 m with real voices:
      wake rate, command accuracy, and where to mount it.
- [ ] **False wakes** over an evening with a TV or music in the room.
- [ ] **CPU** with continuous speech in the room: every speech segment is transcribed to look
      for the wake phrase. The kiosk and presence detection must stay responsive.
- [ ] **Memory** of the listener (about 0.5 GB on the Mac) next to Chromium and the detector on
      a 4 GB Pi.
- [ ] **Self-mute tail:** with a speaker a few centimetres from the microphone, the mirror must
      not hear its own reply (0.4 s tail after speaking).
- [ ] **Spotify by voice** against a real Soloist: a bare `play` when Soloist is idle or not the
      active device, `activate`, `set_volume` and its `volume_changed` events, `default_uri`, and
      audible ducking that restores the volume.
- [ ] **Update refresh:** an update whose release changes `packages/voice/requirements.txt` or
      `models.json` runs `install-voice.sh --refresh`; with the network pulled, the update still
      succeeds and the old venv is put back.
- [ ] **Kit image:** `prepare-image.sh` on a reference Pi with voice installed removes
      `packages/voice/venv` and `data/voice/`.

**Updates that fail** (`docs/UPDATES.md`; the simulated versions run in CI as `npm run test:update`,
backend `updater.test.ts` and presence `test_watchdog_updates.py`)

- [ ] Publish two test releases from a fork (`GITHUB_REPO`), install the older one on a Pi, then
      update from the display. Check `logs/update.log`, that faces, layouts, `config.yaml` and
      paired phones survive, and how long `npm install` takes when the lockfile changes.
- [ ] **Network drop.** Pull the network mid-download (the mirror reports the error and a retry
      works), and again during `npm install` on a release whose lockfile changed (the mirror rolls
      back to the old version and starts, with no network).
- [ ] **Power loss.** Cut power during the install, several times at different points. Each boot
      runs `update.sh --recover` from `skyglass-boot` and comes back on the old version; the
      watchdog logs "Update in progress; pausing service restarts" and never restarts apps mid-update.
- [ ] **Bad release.** Ship a release whose backend crashes a few seconds after starting: the
      stability check (6 checks, 5 s apart) rolls it back.
- [ ] **Node.js 24.** A fresh `setup-pi.sh` installs Node.js 24 and `better-sqlite3` builds or
      downloads for it. On a Pi still on Node.js 20, `scripts/update.sh --upgrade-node` moves it to
      24 (check `logs/update.log`, `node -v`, and that the mirror comes back); pull the network
      while it runs and check that it goes back to 20.
- [ ] **`npm run test:update:pi` on a dev mirror** (docs/UPDATES.md "Testing on a Pi") covers the
      signature refusals, the bad release, the network drop and unit rollback on real hardware;
      run it with `--power-loss` for the power cut.
- [ ] Run `npm run test:update` on the Pi itself (Raspberry Pi OS: GNU rsync and coreutils), and
      check that the CI `test-update` job passes on its first Linux run.

## 4. Repository and release hygiene

- [x] **Commit the work in reviewable pieces.** Done 2026-10-23: the release-prep pass, the
      widget/editor overhaul and calendar sign-in went in as separate commits.
- [x] **Rename the workspace packages.** Done 2026-10-21: backend and frontend are now
      `@skyglass/*` (turbo filters in the root `package.json` updated); the phone app is
      `skyglass-app` and the website `skyglass-website`. The license API lives in the website
      (`packages/website/api/license`), not in a package of its own.
- [x] **Rename the repository.** Done 2026-10-23: `clioh/faa-weather` is now `clioh/skyglass`
      (GitHub redirects the old URL). The updater and `update.sh` default to it.
- [x] **Regenerate `packages/website/package-lock.json`.** Done 2026-10-21. Vercel installs
      `packages/website` on its own (`.npmrc` has `workspaces=false`), and a clean `npm ci && npm run build`
      there failed three ways, all fixed: `react-helmet-async` 2 rejected React 19 (now 3.0.0),
      `@types/node` came only from the monorepo root (now a website devDependency), and `stripe` floated
      to a release whose pinned API version no longer matched `api/_lib/stripe.ts` (now pinned to 20.2.0).
- [ ] **Check the Stripe webhook version.** The payload shape follows the API version set on the
      Dashboard webhook endpoint, not the SDK pin. The SDK is pinned to `stripe@20.2.0` with
      `apiVersion: '2025-12-15.clover'`; set the webhook endpoint to the same version.
- [x] **Add HTTP-level tests for the newer routes.** Done 2026-10-21: `routes/widgets.http.test.ts`
      and `routes/calendar.http.test.ts` run news, finance, weather, to-dos, photos, calendar and
      schedule through the real route stack. They found that a corrupt XLSX upload replaced the loaded
      schedule with nothing; that now returns 400 and keeps the schedule.
- [x] **Close the SSRF guard's timing gap.** Done: `safeFetchText` now connects through an undici
      Agent whose `lookup` checks every resolved address and dials only those, on every redirect hop.
- [x] **Test before releasing.** Done 2026-10-23: tag pushes don't run `ci.yml`, so `release.yml`
      now lints, type checks and runs the backend and updater tests on the tagged commit before it
      builds the tarball. CI also checks the syntax of every `scripts/*.sh`.
- [x] **Lint the presence tests.** Done 2026-10-23: CI's flake8 step covers `packages/presence/tests/` too.
- [ ] **Remove leftover keys from existing installs.** `widgets:`, `notam_api_key`, `finance:`,
      `calendar.google`, `calendar.auth_service` and `schedule.email` in older `config/config.yaml`
      files are now ignored.

- [x] **Systemd units on update.** Done 2026-12-01: `update.sh` renders the units from the new
      `config/systemd/` (`scripts/lib/systemd-units.sh`, shared with `setup-pi.sh`), installs the
      changed ones with `sudo -n` and `daemon-reload`, and puts the old files back on rollback
      (docs/UPDATES.md "systemd units").
- [x] **Signed releases.** Done 2026-12-01: `release.yml` signs each tarball (Ed25519 over version + SHA-256, secret `RELEASE_SIGNING_KEY`, 1Password vault SkyGlass); the backend and
      `update.sh` refuse a release that doesn't verify against the installed
      `config/release-public-key.pem` (docs/UPDATES.md "Signed releases").
- [ ] **Set the `RELEASE_SIGNING_KEY` secret on `clioh/skyglass`** from the 1Password item
      "SkyGlass: release signing key (production)". `release.yml` fails until it is set.
- [x] **Shellcheck.** Done 2026-10-23: no errors in `scripts/`; the 12 warnings are intentional
      (sudo redirects into logs the script owns, variables used by sourcing scripts). CI runs it at
      error level.
- [x] **Commit the add-on work before tagging a release.** Done: the add-on installers,
      `packages/voice/` and `build-release-tarball.sh` were committed in 59b1240 and f88d2f2.
- [ ] **Setup routes strip comments from `config.yaml`.** `routes/setup.ts` rewrites the file with
      `yaml.stringify`, which drops comments and blank lines; the add-on settings routes use the
      comment-preserving `config/writer.ts`. Found during the voice work; it predates it. Move the
      setup routes to `config/writer.ts` (or accept the loss).

## 5. Product follow-ups (not blocking)

- [x] Flight-schedule email import (IMAP) was removed on 2026-10-21: it kept a mail password in
      `config/config.yaml`, skipped TLS certificate checks and had no phone UI. Schedules arrive by
      XLSX upload (`POST /api/schedule/upload`) and crew feeds by calendar link. It could come back
      later as a cloud mail import through skyglass.dev: Outlook `Mail.Read` is easy; Gmail
      `gmail.readonly` is a restricted scope that needs a yearly security assessment.
- [x] Phone screen for the XLSX schedule upload (`POST /api/schedule/upload`): `app/schedule.tsx`,
      reached from Calendars ("Airline schedule") and from the setup complete screen. Needs a new dev
      build (adds `expo-document-picker`).
- [x] The uploaded XLSX schedule is kept in `data/flight-schedule.xlsx` and parsed again at startup;
      `DELETE /api/schedule` removes it (Remove schedule in the app). Files over 10 MB get a 413.
- [x] Calendar step in phone onboarding: optional "Add your schedule" rows on `setup/complete`
      (add a calendar, upload an airline schedule); the main button skips it.
- [x] Portrait layouts: every template in `packages/mobile/lib/templates.ts` has a portrait variant
      (lists at least 4 columns, METAR large, TAF at least 6), and the pickers show the set matching
      the mirror's orientation. The default layout (`defaultLayout()` in `routes/layout.ts`) has a
      portrait version too, and the mirror re-reads it when the orientation changes.
- [x] The default layout no longer pins `KJFK` (widgets fall back to the mirror's airport), and new
      users start from a copy of the mirror's layout instead of a hard-coded one.
- [ ] Google-only calendar sign-in through the cloud means SkyGlass's Google project quota and
      verification status affect every customer. Monitor the quota once verified.
- [ ] Household widgets (`docs/HOME_AND_SPOTIFY_PLAN.md`, uncommitted as of 2026-11-15): device
      pass of the new phone screens on iOS and Android: the to-do list switcher and "Show this list
      on the widget" (`TodoManager.tsx`), the Chores screen (`app/chores.tsx`) and its Mirror tab
      row, `ChoreManager.tsx` and `MealPlanManager.tsx`.
- [ ] **Spotify terms (open question for the owner).** The Spotify speaker now runs Spotify
      Soloist, which needs each owner's own Spotify for Developers API key and must not be
      redistributed. Spotify's Soloist and developer terms were not checked for use inside a
      product that is sold. Read them before advertising the feature (the README feature list
      already mentions it). The question is wider now: for voice commands the mirror itself sends
      Soloist playback commands over its local WebSocket (play, including a playlist URI from
      `spotify.default_uri`, pause, skip, volume, and `activate`, which takes over as the active
      Connect device). Check that the terms allow a device to control playback that way.
- [ ] **Default wake phrase.** "hey mirror" was recognised less reliably than "hey magic mirror"
      (7 of 15 against 13 of 15) in the listener's synthetic tests with its own voice
      (`packages/voice/README.md`). Decide the default with real voices at a distance; it is
      `voice.wake_word` in `config/default.yaml` and `DEFAULT_WAKE_WORD` in `services/voice.ts`
      and the phone app.
- [ ] Spotify Connect (opt-in), manual test in `docs/SPOTIFY.md`. Done on a Pi 5 with 64-bit
      Trixie on 2026-11-15: a manual Soloist run played a real playlist with correct metadata,
      and `scripts/install-spotify.sh` install, re-run, `--update-binary`, `--config-only` and the
      raspotify cleanup worked. Still open, each its own item below.
- [ ] Spotify: the backend runs Soloist on the Pi (one process, a child of the backend), the
      mirror appears in the Spotify app, plays, and Now Playing follows the track.
- [ ] Spotify: the idle Now Playing screen on real glass (stays on while playing with nobody
      present, sleeps after `display.presence_timeout` when paused, wakes when playback starts).
- [ ] Spotify: a USB speaker (part B2), with `audio_device` empty and set to a PipeWire sink name.
- [ ] Spotify: the 90-day build expiry path (exit code 10, the backend runs
      `install-spotify.sh --update-binary` and starts the new build).
- [ ] Spotify: a podcast episode (show name in place of the artists).
- [ ] Spotify on 64-bit Bookworm: expected not to work (Soloist appears to need glibc 2.38+);
      confirm the installer stops with its glibc message, or drop Bookworm from the docs.
