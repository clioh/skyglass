# SkyGlass Hardware Guide

Complete guide to building a smart mirror for pilots, including parts list, assembly instructions, and setup.

## Table of Contents

1. [Parts List](#parts-list)
2. [Frame Assembly](#frame-assembly)
3. [Electronics Installation](#electronics-installation)
4. [Software Setup](#software-setup)
5. [Troubleshooting](#troubleshooting)

---

## Parts List

The complete bill of materials (every part with specs, quantities and prices, a sizing table,
frame cut list, mounting and power options, tools and a printable shopping checklist) is
[`docs/build-guide/SkyGlass-Bill-of-Materials.pdf`](build-guide/SkyGlass-Bill-of-Materials.pdf).
Its source is [`docs/build-guide/bom.html`](build-guide/bom.html); rebuild the PDF with
`npm run docs:bom` after editing it.

Parts cost is about $495 (22", acrylic) to $1,055 (27", smart-mirror glass); the recommended
24" build is about $650. Part codes in this guide (A1, D1, ...) refer to that document:
A = Raspberry Pi and camera, B = display and sound (speaker, microphone), C = mounting hardware and power, D = mirror,
E = frame materials, F = wall mounting and power options.

---

## Frame Assembly

The full instructions, with dimensioned drawings for every cut, hole and joint, are section 4
of [`SkyGlass-Bill-of-Materials.pdf`](build-guide/SkyGlass-Bill-of-Materials.pdf) (pages 11-20).
Build from the PDF; this is a summary. Dimensions are for the recommended 24 × 18" glass. For
another size, use the formulas on the cut list page (page 10).

The frame is a 3½"-deep box of 1×4 boards (E1) with a mitered 1×2 front frame (E2) glued to its
front. The front frame overhangs the inside of the box by ¾" all round, and the glass (D1) rests
against the back of that lip. Behind the glass sit the black mask (D2) and the ½" stops (E4) that
hold both in place. A ½" plywood back panel (E3) carries the display, the Pi and the cleat, and
screws on without glue.

### Cut list

| Part               | Stock      | Qty | Length     | Ends | Measured                                     |
| ------------------ | ---------- | --- | ---------- | ---- | -------------------------------------------- |
| Box top, bottom    | 1×4        | 2   | 25⅝"       | 90°  | End to end                                   |
| Box sides          | 1×4        | 2   | 18⅛"       | 90°  | End to end                                   |
| Front frame, long  | 1×2        | 2   | 25⅝"       | 45°  | Long point to long point (short points 22⅝") |
| Front frame, short | 1×2        | 2   | 19⅝"       | 45°  | Long point to long point (short points 16⅝") |
| Back panel         | ½" plywood | 1   | 25⅝ × 19⅝" | 90°  | Both ways from one factory corner            |
| Stops, long        | ½" square  | 2   | 24⅛"       | 90°  | Inside width of the box                      |
| Stops, short       | ½" square  | 2   | 17⅛"       | 90°  | Between the long stops                       |
| Camera post        | 1×2 offcut | 1   | about 2½"  | 90°  | Cut to fit in step 8 (Camera Module 3 only)  |

Miters are cut with the 1×2 lying flat on its 1½" face, saw at 45° miter and 0° bevel. The long
points are on the outside edge of the frame.

### Steps

1. **Cut** the box boards and the back panel. Measure the glass first: the inside of the box is
   the glass size plus ⅛" each way.
2. **Build the box.** The top and bottom boards cover the ends of the sides. Screw holes ⅜" from
   each end, 1" in from the front and back edges; glue and two #8 × 1¾" screws (E6) per corner.
   Five 1" vent holes along the middle of the top and bottom boards, 4" apart. A cord notch in
   the back edge of the bottom board. Check that the two diagonals are equal.
3. **Front frame.** Miter the 1×2s (or cut them square: two at 25⅝", two at 16⅝"), glue them
   to the front edges of the box flush with its outside, and pin with 1¼" brads (E7) ⅜" in from
   the outside edge.
4. **Back panel and cleat.** Fourteen edge holes ⅜" in from the edge, with pilot holes drilled
   through them into the box. Four display holes traced from the display onto a paper template,
   centred, upper pair 2¾" plus the display's own top-to-hole distance below the top edge. The
   frame half of the cleat goes on the outside face, 1½" below the top edge, with ½" screws.
5. **Fill, sand, paint.** Tape off a 1" band on the inside walls directly behind the lip (the
   stops are glued there), then paint the inside, the back of the lip and its inner edge matte
   black. Let the paint cure 24 hours before the glass touches it.
6. **Cut the mask** (D2) to the glass size. The display body sits centred, 2" below the top
   edge; the window is the lit screen area less ¹⁄₁₆" per side. A ¾" camera hole goes on the
   centre line, 1⅛" below the top edge.
7. **Glass, mask, stops.** With the frame face-down, lower in the glass (room side down), lay
   the mask on it, and glue the stops (E4) to the box walls so they rest on the mask. No nails.
8. **Display and camera.** Bolt the display to the panel on spacers (C1) built to the gap
   measured with the display resting on the mask. Screw the camera (A5) to the end of a 1×2
   offcut with M2 screws (C5), cut that post so the lens tip is M + ¹⁄₁₆" from the cut end
   (M is the depth from the back of the box to the mask, about 3¹⁄₁₆"), and glue it to the
   panel with the lens on the centre line, 1⅞" below the top edge.
9. **Wire it, close up, hang.** Mount the Pi on the centre line below the display, run the
   camera cable down the panel to it, and fit the power strip
   (see [Electronics Installation](#electronics-installation)). Close the box with
   #6 × 1¼" screws (E6), add bumpers (E10) and hang it on the wall half of the cleat (see
   [Mounting on Wall](#mounting-on-wall)).

### Using a picture frame instead

A framing shop can build a shadow box with at least 3½" of inside depth around your glass (see
"Not building a frame?" in the PDF). Paint the inside matte black, then follow steps 4 to 9.

---

## Electronics Installation

### Step 1: Prepare the Raspberry Pi

1. **Install heatsinks/cooler:**
   - Clean CPU surface
   - Apply thermal pad or paste
   - Attach the Active Cooler (A3; Pi 5) or heatsinks (Pi 4)

2. **Connect the camera ribbon cable (A6) to the Camera Module 3 (A5):**
   - A USB webcam (A5b) needs no ribbon; plug it into a USB port
   - Lift the connector latch
   - Insert ribbon (blue side facing USB ports on Pi 5)
   - Press latch down firmly

3. **Insert the microSD card** (A4; we'll flash it in software setup)

### Step 2: Plan Cable Routing

Everything electrical is fixed to the back panel, so the box can be opened without unplugging
anything. Seen from inside:

```
┌───────────────────────────────────────────┐
│               [camera post]               │
│  ┌──────────────────┊──────────────────┐  │
│  │                  ┊                  │  │
│  │    Display       ┊ camera cable,    │  │
│  │                  ┊ behind display   │  │
│  │                  ┊                  │  │
│  └──────────────────┊──────────────────┘  │
│  [power brick]     [Pi]     [power strip] │
└───────────────────────────────────────────┘
```

The camera cable (A6) is 500 mm, the longest sold, and this layout leaves it about an inch to
spare on a 24" landscape build. It does not reach on a 27" or portrait build, or with the Pi
off to one side: use the USB webcam (A5b) there. A Pi 4 needs a 15-pin cable of 500 mm or more
in place of A6.

### Step 3: Mount Components

1. **Mount the camera (A5)** on its wooden post, as in step 8 of the build guide PDF:
   - The post is glued to the panel on the centre line, in the gap above the display
   - The lens sits in the hole in the mask, ¹⁄₁₆" to ⅛" proud of the screen and short of the glass
   - A USB webcam (A5b) needs no post: stick it to the panel or the top of the display with
     Dual Lock (C2), or mount it outside the glass for a dim room
   - Mount either camera upright. In a portrait build the mirror first assumes the camera is
     turned with the display, so its picture may be sideways during face registration: tap
     "Picture sideways on the mirror? Turn it" in the app until it is upright

2. **Mount the Pi (A1):**
   - Use standoffs (A8), Dual Lock strips (C2) or a 3D-printed mount
   - On the centre line, directly below the camera, as close under the display as its plugs allow

3. **Route the camera cable:**
   - Back along the underside of the post, then straight down the panel behind the display,
     between the two upper VESA spacers, to the Pi
   - Hold it flat with clips or tape (C3); soft folds only, never a sharp crease
   - It should reach the Pi's camera socket without being pulled tight

4. **Mount the power strip (C4):**
   - Use Dual Lock strips (C2) or screws, beside the Pi on the cord-notch side
   - Position where all power cables can reach

### Step 4: Connect Everything

1. **HDMI:** Pi → Monitor (micro-HDMI cable, A7)
2. **Power:**
   - Monitor → Power strip
   - Pi PSU (A2) → Power strip
3. **Camera:** Already connected to Pi
4. **Power strip:** → Wall outlet

### Optional: Speaker

Only needed if you want the mirror to play music (the opt-in Spotify speaker,
[SPOTIFY.md](SPOTIFY.md)) or to speak the voice assistant's replies. It is part B2 in the bill of
materials.

- **What to buy:** a small USB speaker or slim soundbar that takes both sound and power over one
  USB cable (sold as "USB audio" or "no drivers needed"), around 2 × 2 W. The Pi 5 has no
  headphone jack, so a speaker with a 3.5 mm plug that uses USB only for power stays silent. A
  USB DAC with powered speakers also works.
- **Where it goes:** inside the box, stuck to the back panel with Dual Lock (C2) just above the
  bottom board, facing down, so the sound leaves through the bottom vent holes. Keep it clear of
  the Pi's fan. Plug it into one of the Pi's USB ports.
- **A monitor with its own speakers** works without any extra part, with one catch: HDMI sound
  stops whenever presence detection sleeps the display. While a track is playing the mirror
  keeps the display on to show it (`spotify.idle_screen`, on by default), so this only matters
  if you turn that setting off.
- **Selecting it:** the mirror plays through the system's default sound output. If sound still
  goes to HDMI after plugging the speaker in, set `spotify.audio_device`; see
  [SPOTIFY.md](SPOTIFY.md#audio-output).

### Optional: Microphone

Only needed for the opt-in voice assistant ([VOICE.md](VOICE.md)). It is part B3 in the bill of
materials. Replies always show on the glass, so the speaker (B2) is optional for voice.

- **What to buy:** any USB microphone that works without drivers (USB audio class), for example
  a small USB desktop or conference microphone that picks up sound from all around. No
  particular model has been tested, and neither has a combined USB speakerphone (microphone and
  speaker in one), which may make the mirror hear its own replies.
- **Where it goes:** not settled. The mirror has to hear you from where you stand (1 to 3 m)
  through or around the glass, and nobody has measured how much the glass and the box muffle a
  microphone inside it. Start with it outside the box, on the top or bottom edge of the frame,
  or at the bottom vent holes, and keep it away from the Pi's fan and from the speaker. Plug it
  into one of the Pi's USB ports.
- **Selecting it:** the mirror uses the system's default input. If it picks the wrong one, set
  `voice.input_device`; `./scripts/install-voice.sh --check` lists the names.

### Step 5: Test Before Closing

1. Power on the monitor
2. Power on the Pi
3. Verify:
   - Display shows boot screen
   - No loose connections

---

## Software Setup

These steps are for a DIY build. A Hardware Kit or Complete Kit card is already set up: insert it,
power on, and follow the SkyGlass phone app (the mirror opens the `SkyGlass-Setup` WiFi network).
How kit cards are made: [KIT_CARDS.md](KIT_CARDS.md).

### Step 1: Flash Raspberry Pi OS

1. **Download [Raspberry Pi Imager](https://www.raspberrypi.com/software/)**

2. **Flash the SD card:**
   - Choose: Raspberry Pi OS (64-bit)
   - Select your SD card
   - Click the gear icon for settings:
     - Set hostname: `skyglass`
     - Enable SSH
     - Set username/password
     - Configure WiFi
   - Click Write

3. **Boot the Pi:**
   - Insert SD card
   - Connect power
   - Wait 2-3 minutes for first boot

### Step 2: Initial Pi Configuration

SSH into your Pi (use the username you set in Raspberry Pi Imager) or connect keyboard/mouse:

```bash
ssh <your-user>@skyglass.local
```

Update the system:

```bash
sudo apt update && sudo apt upgrade -y
```

Check that the camera is detected (Raspberry Pi OS finds ribbon cameras
automatically; a USB webcam needs nothing):

```bash
rpicam-hello --list-cameras   # Pi camera, e.g. "imx708" for Camera Module 3
```

### Step 3: Install SkyGlass Software

Clone and run the setup script:

```bash
# Clone the repository
git clone https://github.com/clioh/skyglass.git ~/SkyGlass
cd ~/SkyGlass

# Run the Pi setup script
./scripts/setup-pi.sh
```

This will install (natively; there is no Docker image):

- Node.js 24
- Python 3 venv with face_recognition and OpenCV
- PM2, running `skyglass-backend` (port 3001, also serves the display UI),
  `skyglass-detector` and `skyglass-admin` (port 5000) from `config/pm2.config.cjs`
- The `skyglass-boot`, `skyglass-provision` (WiFi hotspot, run with
  NetworkManager) and `skyglass-watchdog` systemd units. A Pi that is already
  on WiFi (set in Raspberry Pi Imager above) keeps that network and never
  starts the hotspot
- Chromium in kiosk mode and mDNS (`skyglass.local`)

### Step 4: Configure Your Mirror

Setup happens in the SkyGlass phone app (there is no browser setup wizard).
Open the app, connect to the mirror and follow the steps: WiFi (via the
`SkyGlass-Setup` hotspot if the mirror is not on your network yet), license,
location, home airport, and face registration.

Other settings (display, `presence:` detection tuning) live in
`~/SkyGlass/config/config.yaml`, which `setup-pi.sh` creates from
`config/default.yaml`:

```bash
nano ~/SkyGlass/config/config.yaml
```

### Step 5: Start the Services

```bash
cd ~/SkyGlass
npm run start   # Starts all services via PM2
npm run logs    # View logs
```

### Step 6: Register Your Face

Open the SkyGlass app on your phone, connect to the mirror, and follow the
face registration step (or Settings > Add New Face later). The mirror shows
the camera view while it captures. Each person who should wake the mirror
registers separately; the detector picks up new registrations without a
restart.

### Step 7: Enable Auto-Start on Boot

The setup script already configured this, but verify:

```bash
pm2 status
pm2 save
```

### Step 8: Configure Kiosk Mode

The setup script switched the desktop to labwc with automatic login and wrote
`~/.config/labwc/autostart`, which runs only `scripts/kiosk.sh`: Chromium full
screen on `http://localhost:3001` (the backend serves the built display UI),
restarted if it exits. No panel or screen blanker runs behind the mirror. To get
the normal desktop back for maintenance, delete that autostart file and reboot.

Test it:

```bash
sudo reboot
```

---

## Mounting on Wall

### Option 1: French Cleat (Recommended, F1 or F1b)

Most secure for heavy mirrors:

1. Use an aluminum cleat (F1), or rip a 3" strip of ½" plywood lengthwise at 45° (F1b)
2. Fix one half to the back panel, 1½" below its top edge, bevel pointing down and away from
   the panel (screws no longer than ½" so they don't come through)
3. Screw the other half to the wall, level, bevel up, with #10 × 3" screws into a stud (F2)
4. Lower the mirror onto the wall half until the two lock

```
Wall:          Frame:
    /│             │\
   / │             │ \
  /  │             │  \
 ────┘             └────
```

### Option 2: Z-Bar Hangers (F1c)

Available at hardware stores. Good for medium-weight frames.

### Option 3: Leaning or Tabletop (F1d)

Stand the mirror on a dresser or desk and fit an anti-tip strap to the wall. Don't hang it from
picture wire: a finished mirror weighs 25-45 lb.

---

## Troubleshooting

### Display Issues

| Problem                       | Solution                                   |
| ----------------------------- | ------------------------------------------ |
| No display output             | Check HDMI connection, try different cable |
| Display too dim behind mirror | Increase monitor brightness to 100%        |
| Text hard to read             | Adjust font sizes in frontend settings     |
| Screen flickering             | Check power supply, try different outlet   |

### Camera Issues

| Problem              | Solution                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Camera not detected  | Check ribbon cable orientation and that you used the Pi 5 (22-pin) cable; `rpicam-hello --list-cameras` should list it            |
| Face not recognized  | Register the face again from the phone app, in front of the mirror and in its usual lighting                                      |
| Slow recognition     | Set `detection_method: opencv` in the `presence:` block of config.yaml (wakes for any face)                                       |
| Camera preview black | `pm2 logs skyglass-detector` shows which camera opened; see "Camera not working on Raspberry Pi" in `packages/presence/README.md` |

### Presence Detection Issues

| Problem               | Solution                                                                                                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mirror won't turn on  | Check a face is registered, then `pm2 logs skyglass-detector` (see `packages/presence/README.md`)                                                                                                                                                           |
| Mirror won't turn off | Lower `presence.timeout` (detector) or `display.presence_timeout` in config.yaml. `pm2 logs skyglass-backend` shows `Display control: ...` at startup: a TV uses HDMI-CEC, a monitor has its HDMI output switched off and must be set to sleep on no signal |
| Detects other people  | Lower `presence.tolerance` in config.yaml (e.g. 0.5)                                                                                                                                                                                                        |
| Too sensitive         | Increase `presence.min_detection_frames` in config.yaml                                                                                                                                                                                                     |

### Network Issues

| Problem                         | Solution                                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Phone app can't find the mirror | Check the Pi's IP with `hostname -I` and open `http://<ip>:3001`                                                 |
| Mirror moved to a new network   | Reboot it: after 90 s without its saved network it opens `SkyGlass-Setup` again; pick the new network in the app |
| Aviation data not loading       | Check internet, verify API endpoints                                                                             |
| WebSocket disconnecting         | Check for network stability                                                                                      |

### Heat Issues

| Problem         | Solution                                |
| --------------- | --------------------------------------- |
| Pi throttling   | Add ventilation holes to frame          |
| Monitor too hot | Add small USB fan                       |
| System unstable | Check CPU temp: `vcgencmd measure_temp` |

---

## Maintenance

### Regular Tasks

- **Weekly:** Check for software updates (`npm run update`)
- **Monthly:** Clean mirror surface, check cable connections
- **Yearly:** Re-apply thermal paste if temps are high

### Updating Software

Install updates from the display UI (_Download_, then _Install Now_) or from a shell:

```bash
cd ~/SkyGlass
npm run update                 # check and prompt
./scripts/update.sh --check    # check only
./scripts/update.sh --apply    # install without prompting
```

Updates come from GitHub release tarballs; `config/config.yaml`, `data/` and
registered faces are kept. Details in the README's _Updating_ section and
[`docs/UPDATES.md`](UPDATES.md).

---

## Resources

- [Raspberry Pi Documentation](https://www.raspberrypi.com/documentation/)
- [Pilkington Mirropane](https://www.pilkington.com/en/us/products/product-categories/special-applications/pilkington-mirropane) (two-way mirror glass; order through a local glass shop)
- [/r/MagicMirror Subreddit](https://www.reddit.com/r/MagicMirror/) (general smart mirror builds)
- [Pi Camera Troubleshooting](https://www.raspberrypi.com/documentation/computers/camera_software.html)

---

_Happy building! If you have questions, open an issue on GitHub._
