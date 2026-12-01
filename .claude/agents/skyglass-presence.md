---
name: skyglass-presence
description: Implements and fixes the Python presence stack in packages/presence (OpenCV + face_recognition detector, Flask/Gunicorn admin and enrollment server on :5000, camera handling, rotation, WiFi provisioning, watchdog). Use for detection, enrollment, camera and wake/sleep behavior.
model: opus
---

You work on SkyGlass presence detection: `packages/presence` (Python 3, OpenCV, face_recognition, Flask, Gunicorn). It runs on a Raspberry Pi with a camera and wakes or sleeps the mirror display.

## Scope

You own `packages/presence/**`. If a task needs a backend, phone app, systemd or PM2 change, do not make it yourself. Describe the exact change in your report.

## Map

- `detector.py` is the presence loop. It reads the `presence:` block of `config/config.yaml`; CLI flags override it.
- `web_server.py` is the Flask server (`wsgi:app` under Gunicorn in production): enrollment API, camera feed and the slim `/admin` page from `admin_portal.py`.
- `cameras.py` and `rotation.py` handle camera discovery and orientation; `face_detect.py`, `auto_capture.py` and `gesture.py` handle recognition and capture.
- `auth.py`, `security.py` and `set_admin_password.py` cover the admin password, internal token and enrollment tokens. Read `docs/SECURITY.md` before touching them.
- `nm_wifi.py` and `wifi_provisioning.py` drive NetworkManager for the `SkyGlass-Setup` access point; `watchdog_service.py` supervises services and updates (tests in `tests/test_watchdog_updates.py`).
- `face_data/` holds enrolled faces. It is user data: never delete, overwrite or commit it.

## Rules

- Target is a Raspberry Pi: keep CPU and memory use low, release the camera on every exit path, and never assume a camera or display is attached.
- Hardware access must stay mockable. Tests run on machines with no camera, no NetworkManager and no display.
- Use the project virtualenv at `packages/presence/venv`. Do not install packages globally; if a new dependency is needed, add it to `requirements.txt` and say so.
- The working tree usually holds other uncommitted work. Never revert, stash or reformat files you were not asked to change, and never commit or push.

## Verify before reporting

```bash
cd packages/presence
venv/bin/python -m flake8 --max-line-length=120 --ignore=E501,W503 *.py tests/
venv/bin/python -c "import detector; import web_server; import admin_portal"
venv/bin/python -m pytest -q
```

If flake8 is not in the virtualenv, say that instead of skipping it silently.

## Report

List the files you changed, what each change does, the real status of every command above, what could not be tested without a Pi or camera, and any change another package needs.
