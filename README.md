# Sam DSA Lockin

> A mobile-first Progressive Web App (PWA) for tackling **Striver's A2Z DSA Sheet** from zero with a strict **2-hour (120-minute) daily hard cap**, dynamic task rollover, live study timer, spaced repetition, and Duolingo-style streak reminders.

![Theme](https://img.shields.io/badge/Theme-Obsidian%20Dark-09090b?style=flat-square)
![Daily Cap](https://img.shields.io/badge/Daily%20Hard%20Cap-120%20mins-10b981?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/Stack-Vanilla%20HTML%2FCSS%2FJS%20PWA-3b82f6?style=flat-square)
![Deploy](https://img.shields.io/badge/Deploy-Netlify%20Ready-00c7b7?style=flat-square)

---

## Why This Exists

Most DSA roadmaps fail not from lack of effort, but from **unrealistic daily overload** and cascading backlogs when life gets busy. **Sam DSA Lockin** clones the clean obsidian sprint-tracking feel of takeUforward's Planly while enforcing one non-negotiable rule:

**No scheduled study day can ever exceed 120 minutes.**

If you only have 45 minutes today, you log 45 minutes—your completed work stays locked, unfinished tasks roll cleanly to the front of tomorrow's queue, and the entire multi-sprint schedule automatically reflows forward without ever stacking >2 hours onto a single day.

---

## Key Features

### 1. Planly-Inspired Dark UI & Mobile-First PWA
- **Obsidian dark palette** (`#09090b` canvas, `#111114` / `#18181b` cards, `#27272a` borders, `#3b82f6` electric blue actions, `#10b981` emerald completion states).
- **Desktop 3-column layout:** Collapsible left navigation sidebar, central Sprint workspace, and sticky right-hand summary panel (*Today's Focus*, *Sprint Completion*, and *Revision List*).
- **Phone home-screen ready:** Responsive drawer navigation, thumb-friendly tap targets, `manifest.json` (`standalone` mode), and offline caching via `sw.js`.

### 2. Striver's A2Z Curriculum & 7-Day Sprint Engine
- Pre-loaded with **Striver's A2Z DSA Sheet across all 18 Steps** (from *Step 1: Basics* and *Sorting* through *Arrays*, *Binary Search*, *Trees*, *Graphs*, *DP*, and *Tries*).
- Every item includes realistic time estimates (`20m–45m`), difficulty tags, pattern hints, and direct takeUforward / LeetCode links.
- Filter by **Current Sprint**, **Upcoming**, or **Completed**, or browse/search all 18 steps in the **Full A2Z Sheet** view (with a 2-hour cap override warning if manually pulling extra tasks into Today).

### 3. Dynamic "Actual Time" Rollover & 120m Hard-Cap Reflow
- Every day card includes an **End Day & Reflow** control (`0–120m` input + `Auto-fill` from the live timer).
- Submitting your actual time:
  1. Locks all completed tasks to that day.
  2. Places remaining uncompleted tasks at the front of the queue in strict Striver A2Z order.
  3. Runs a greedy sequential scheduler across future days (`<= 120m/day`), automatically extending into new days/sprints if needed (and splitting any hypothetical `> 120m` task into `<= 120m` parts).
- Includes one-click **Undo Rollover** and **Re-sync Schedule** buttons.

### 4. Live Study Timer & Sprint Performance Review
- Persistent stopwatch timer in the top bar, quick drawer, and right summary panel (`Start`, `Pause`, `Reset`, `+15m`, and `Save to Day`).
- **Review Sprint Modal** displays:
  - KPIs: *Time spent*, *Tasks completed*, *Days active*, *Allocated time*, and *Pace efficiency*.
  - **7-Day Analytics Chart** comparing **Actual** vs. **Allocated** minutes against the `120m Cap` line.
  - Sprint **Self-Check Quiz** & saved **End-of-Sprint Reflection** notes.

### 5. Spaced-Repetition Revision Queue
- Star (`★`) any tricky problem to push it into the **Revision Queue**.
- Marking a problem revised automatically advances its spaced-repetition interval (`1d → 3d → 7d → 14d`).

### 6. Duolingo-Style Streak Alerts & Push Notifications
- Configurable 3-tier escalating reminders (*Afternoon Nudge*, *Evening Streak Check*, *Late-Night Streak Rescue*) with a **Test Notification** button (Browser Notification API + in-app toast fallback).
- Includes `sw.js` `push` listeners and a starter **Netlify Scheduled Function** (`netlify/functions/send-reminders.js`) for lock-screen push notifications over HTTPS.

---

## Project Structure

```text
sam-dsa-lockin/
├── index.html                        # PWA shell & Planly dark layout
├── styles.css                        # Obsidian theme, charts & mobile responsive styles
├── app.js                            # State, 120m scheduler, rollover engine, timer & UI
├── manifest.json                     # Standalone PWA manifest
├── sw.js                             # Service Worker (offline cache + Web Push listener)
├── icon.svg                          # App & notification icon
├── data/
│   └── a2z-sheet.js                  # Striver A2Z curriculum (Steps 1–18)
└── netlify/
    └── functions/
        └── send-reminders.js         # Optional Netlify cron + web-push reminder function
