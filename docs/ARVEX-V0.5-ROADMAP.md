# ARVEX v0.5 — Roadmap (reset)

Status: **ACTIVE — incremental**
Reset date: **20 Sep 2026**

This file replaces `ARVEX-V0.5-ACTION-ENGINE-ROADMAP.md` (retired, removed).
The Action Core + Skill SDK (v0.5.0) and Live Confirmation (v0.5.1) of the old plan
remain committed at `8218ccf` and are the stable baseline. The old v0.5.2 Windows
implementation (hand-written PowerShell / HWND / .NET sidecar) was abandoned and discarded.

Rules:

- Very small steps. Each milestone needs real human acceptance before the next begins.
- No giant sub-roadmaps. Details of a milestone are designed only when it starts.
- Existing Action Engine confirmation stays the single gate for outward-facing actions.

---

## v0.5.0 — Windows Bridge

**Status:** Windows Foundation (v0.5.0A–C2: bridge, window actions, UI read, UI act) — CLOSED / HUMAN ACCEPTED. WhatsApp Read (v0.5.2) — CLOSED / HUMAN ACCEPTED (direct raw-UIA reader; 5/5 controlled-marker runs consistent). WhatsApp Write (v0.5.3) — IN PROGRESS.

**Goal:** give ARVEX a reliable Windows control foundation using an existing open-source
Windows automation engine instead of hand-written PowerShell / HWND logic.

Initial target capabilities:

- connect to Windows automation backend
- list available backend tools/capabilities
- list visible windows/apps
- identify active window
- open app
- focus app/window
- close exact target
- inspect UI/accessibility tree
- find UI element
- click
- type
- keyboard action
- clipboard read/write
- screenshot

Infrastructure only. **No WhatsApp-specific logic.**

## v0.5.1 — Windows Core Acceptance

Real desktop acceptance only. Examples:

- detect Chrome even if ARVEX did not open it
- open Notepad
- switch foreground manually
- still target exact Notepad
- list real open apps
- inspect a textbox
- type into a textbox
- press a real button
- clipboard read/write

The Windows layer must be stable before app-specific work.

## v0.5.2 — WhatsApp Read

Read-only first:

- open WhatsApp
- open a contact/chat
- inspect visible chat UI
- read latest message
- read bounded recent messages
- identify unread/recent contacts

**No send.**

**Status:** CLOSED / HUMAN ACCEPTED. Messages are read by a dedicated local, read-only raw Windows UI
Automation reader (`electron/whatsapp/whatsappUiaTree.ts` + `whatsappUiaModel.ts`), not by the bridge
snapshot (depth-capped; it cut message text off). Chat list / chat opening stay on the Windows Bridge.
Protocol libraries (Baileys, whatsapp-web.js, WPPConnect) and the Cloud API were evaluated and rejected
(companion-device linking, stored session secrets, ban risk / no personal history).

## v0.5.3 — WhatsApp Write

- draft message
- exact recipient
- exact preview
- existing Action Engine confirmation
- send exactly once

## v0.5.4 — WhatsApp Advanced

Only after read/write are stable. Possible future: attachments / reactions / reply / calls / etc.
Not designed now.

---

## Note — cloud

Google Cloud / Vertex AI agent infrastructure will be evaluated later only if ARVEX actually
needs cloud multi-agent orchestration. Existing local ARVEX Brain/Memory/Action systems remain primary.
