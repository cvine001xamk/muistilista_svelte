# Muistilista

Offline-first, Finnish-language household management PWA built with **SvelteKit (Svelte 5 Runes)**, **Dexie.js (IndexedDB)**, **Supabase**, and **TailwindCSS**.

## Key Concepts

| Term              | Meaning                               |
| ----------------- | ------------------------------------- |
| **Tehtävä**       | Recurring or one-time household task  |
| **Suoritus**      | Recorded task completion              |
| **Suoritusväli**  | Interval in days between completions  |
| **Kertasuoritus** | One-time task (deleted on completion) |
| **Ostoslista**    | Shared shopping list                  |
| **Sesongissa**    | Finnish seasonal produce calendar     |

## Tech Stack

- **Frontend:** SvelteKit 2, Svelte 5 (Runes), TypeScript, TailwindCSS 3.4
- **Offline / State:** Dexie.js 4 (IndexedDB), custom sync queue, Svelte 5 rune singletons
- **Backend:** Supabase (PostgreSQL, Auth 6-digit email OTP, Realtime WebSockets)
- **Hosting:** Vercel (`@sveltejs/adapter-vercel`, `ssr = false` CSR PWA shell)
- **Other:** Custom SVG icons, custom Service Worker (`src/service-worker.ts`)

## Architecture & Data

- **Rendering:** Pure CSR PWA (`ssr = false`, `prerender = false` in `src/routes/+layout.ts`).
- **Offline-first flow:** Load instantly from IndexedDB → merge fresh data from Supabase (preserving pending local mutations) → subscribe to single multiplexed Supabase Realtime channel → queue offline mutations in `syncQueue` with Background Sync replay.
- **Auth:** Passwordless 6-digit email OTP (`/kirjaudu`) with client-side route guard in `+layout.svelte` and `localStorage` session persistence. `authState.displayName` is used as `suorittaja`.
- **Service Worker:** Cache-first for `build`/`files` (excluding `logo1024.png`), stale-while-revalidate for navigations, network-first with cache fallback for other same-origin GET requests; external API requests bypass SW.

### Supabase Tables & RPC

- `tehtavat` — `id`, `nimi`, `suoritusvali`, `kertasuoritus`, `created_at`
- `suoritukset` — `id`, `suoritettu`, `tehtava_id` (FK), `suorittaja`, `tehtava_nimi`
- `ostokset` — `id`, `nimi`, `maara` (nullable), `completed`, `created_at`
- **RPC:** `get_tehtavat_with_latest_suoritus` — returns tasks joined with latest completion date

## Routes & Key Files

```text
src/
├── service-worker.ts              # Cache + Background Sync
├── components/                    # Navigaatio, Tehtavat, Tehtavarivi, TehtavaDialog,
│                                  # SuoritusDialog, ModalDialog, ConnectivityBanner,
│                                  # TaskSkeleton, ToastContainer
├── lib/
│   ├── auth.svelte.ts             # Email OTP auth & displayName
│   ├── confirmAction.svelte.ts    # Two-step delete confirmation helper
│   ├── connectivity.svelte.ts     # Online/offline state & sync trigger
│   ├── db.ts                      # Dexie schema (tehtavat, suoritukset, ostokset, syncQueue)
│   ├── realtime.ts                # Single multiplexed Supabase Realtime channel
│   ├── syncQueue.ts               # Offline mutation queue, coalescing, backoff, ID reconciliation
│   ├── state.svelte.ts            # GlobalState (tasks)
│   ├── completions.svelte.ts      # CompletionsState (latest 100 completions)
│   ├── ostoslista.svelte.ts       # OstoslistaState (shopping list)
│   ├── toast.svelte.ts            # Toast / Undo notifications
│   ├── supabase.ts                # Supabase client
│   ├── index.ts                   # laskeJaljellaOlevaAika helper
│   ├── data/seasonalProduceData.json
│   └── icons/                     # Custom SVG icon components
└── routes/
    ├── +layout.svelte / +layout.ts
    ├── +page.svelte               # Task list (color-coded by urgency, swipe-to-complete, search)
    ├── kirjaudu/+page.svelte      # 6-digit email OTP login & name setup
    ├── lisaa/+page.svelte         # Add task form
    ├── ostoslista/+page.svelte    # Shared shopping list (inline edit, chips, drag reorder)
    ├── sesongissa/+page.svelte    # Seasonal produce calendar (local JSON)
    └── suoritukset/+page.svelte   # Completion history table (filterable, editable)
```

---

## Codebase Analysis & Planned Improvements

### Reliability & Bug Fixes (High Priority)

- [x] **Gate startup sync on authentication** ([+layout.svelte](src/routes/+layout.svelte), [auth.svelte.ts](src/lib/auth.svelte.ts)): `globalState.init()` currently runs in parallel with `authState.init()` even when signed out or on `/kirjaudu`, firing an unauthenticated RPC and opening a Realtime WebSocket before session validation. On `signOut()`, clear IndexedDB caches and tear down Realtime/store subscriptions. Also add an `initialized` guard and unsubscribe handler for `supabase.auth.onAuthStateChange()`.
- [x] **Fix in-flight `tempId` races across stores** ([state.svelte.ts](src/lib/state.svelte.ts), [completions.svelte.ts](src/lib/completions.svelte.ts), [ostoslista.svelte.ts](src/lib/ostoslista.svelte.ts), [syncQueue.ts](src/lib/syncQueue.ts)):
  - If a newly created item's `INSERT` is currently mid-flush (removed from queue or in flight, not yet reconciled), `getReconciledTempId()` returns `null`. `ostoslista.svelte.ts` silently drops the update/delete; `state.svelte.ts` and `completions.svelte.ts` enqueue `UPDATE`/`DELETE` with a `temp_*` ID that `replayEntry()` discards.
  - In `suoritaTehtava()`, completing a task whose `temp_*` ID has not yet reconciled sends a string `temp_*` `tehtava_id` to Supabase, causing a `22P02` error and permanent silent discard. Resolve `tempId` dependencies inside `flushSyncQueue()` (track `pendingTempId -> serverId` before replaying dependent rows).
- [x] **Fix `undoSuorita()` and `undoDelete()` edge cases** ([state.svelte.ts](src/lib/state.svelte.ts)):
  - Re-inserting a deleted task passes `id: tehtava.id` directly without `tempId` and without cancelling a still-queued `DELETE`. If `tehtava.id` is a `temp_*` string, Postgres rejects it with `22P02`.
  - `db.suoritukset.delete(Number(reconciledId))` assumes numeric server IDs (`NaN` if IDs are UUIDs/strings). Delete by `reconciledId` directly or parse based on existing record type.
- [x] **Fix Realtime recovery & missing `suoritukset` handlers** ([realtime.ts](src/lib/realtime.ts), [state.svelte.ts](src/lib/state.svelte.ts), [completions.svelte.ts](src/lib/completions.svelte.ts)):
  - `realtime.ts` marks `channelBroken = true` on `CHANNEL_ERROR`/`TIMED_OUT`/`CLOSED` but never schedules a backoff reconnect; recovery only happens on manual focus/navigation.
  - `completionsState` never calls `ensureRealtime()` or registers with `connectivity.onResumeOrOnline()`.
  - `globalState` ignores `suoritukset` `UPDATE` events (editing a completion date on another device leaves `/` stale), compares `tehtava_id === t.id` without type normalization, and lets a backdated `INSERT` overwrite a newer `edellinenSuoritus`.
- [x] **Fix `completionsState` IDB consistency & ordering** ([completions.svelte.ts](src/lib/completions.svelte.ts)):
  - `fetchAndSyncFromSupabase()` never prunes server-deleted rows from IndexedDB, so deleted completions linger forever and reappear offline.
  - `loadFromIDB()` uses `orderBy('id').reverse()` instead of `orderBy('suoritettu').reverse()`, which breaks with mixed numeric server IDs and `temp_*` string IDs and hides backdated edits.
  - Realtime `INSERT` prepends without capping at 100 or reconciling an existing optimistic `temp_*` row, briefly showing duplicates.
- [x] **Normalize calendar dates vs timestamps** ([index.ts](src/lib/index.ts), [SuoritusDialog.svelte](src/components/SuoritusDialog.svelte)): `SuoritusDialog` saves `YYYY-MM-DD` (parsed by `new Date()` as UTC midnight), whereas `suoritaTehtava()` stores full ISO timestamps. Parse `YYYY-MM-DD` explicitly in local time (or store a consistent ISO format) so `laskeJaljellaOlevaAika()` and sorting don't shift by timezone offset.
- [x] **Fix stale form state in `TehtavaDialog.svelte`** ([TehtavaDialog.svelte](src/components/TehtavaDialog.svelte)): `updatedValues` is initialized once at mount; reset it when the dialog opens or editing starts so Realtime updates aren't overwritten by stale values.
- [x] **Recalculate `remainingTime` over time & on offline resume** ([state.svelte.ts](src/lib/state.svelte.ts)): If the app stays open across midnight or resumes while offline, urgency colors and `tasksWithLessThanOneDay` badge never update until the next mutation or online fetch. Re-run `enrichTehtavat()` + `updateStateAndSort()` on resume (even offline) and at the next local midnight.

### Efficiency & Performance

- [x] **Scope `onSyncComplete` notifications per table** ([syncQueue.ts](src/lib/syncQueue.ts), [state.svelte.ts](src/lib/state.svelte.ts), [completions.svelte.ts](src/lib/completions.svelte.ts), [ostoslista.svelte.ts](src/lib/ostoslista.svelte.ts)): Currently _any_ successful mutation triggers `fetchAndSyncFromSupabase()` on **all 3 stores** simultaneously (e.g., toggling a shopping item re-runs the tasks RPC and fetches 100 completions). Pass a `Set<SyncTable>` of mutated tables to `notifySyncListeners(changedTables)`.
- [ ] **Batch `clearCompleted()` Undo in `ostoslista`** ([ostoslista/+page.svelte](src/routes/ostoslista/+page.svelte)): Undoing "Poista ostetut" calls `ostoslistaState.addItem()` in a loop, firing N separate `enqueueMutation` + `refreshPendingCount` + `flushQueue` calls. Batch into a single `addItems()` / queue flush.
- [ ] **Prune & reconcile `ostoslista_sort_order` in `localStorage`** ([ostoslista/+page.svelte](src/routes/ostoslista/+page.svelte), [ostoslista.svelte.ts](src/lib/ostoslista.svelte.ts)): Deleted item IDs stay in `sortOrder` forever, and items reordered while still holding a `temp_*` ID lose their position once reconciled to a server ID. Update `sortOrder` on reconciliation and prune missing IDs.
- [x] **Optimize `connectivity.svelte.ts` retry timer** ([connectivity.svelte.ts](src/lib/connectivity.svelte.ts)): Schedule `retryTimer` for the earliest queued entry's actual backoff delay (up to 60s) instead of waking every 10s, and pause retries while `document.visibilityState === 'hidden'`.
- [ ] **Convert fonts to `.woff2` & fix variable font declaration** ([src/app.css](src/app.css), `src/lib/fonts/`):
  - Convert `Gabarito-VariableFont_wght.ttf` (158 KB) and `Pacifico-Regular.ttf` (315 KB) to `.woff2` (consider subsetting `Pacifico` to Latin + Finnish chars).
  - Declare `font-weight: 400 900` (or actual supported range) on the `Gabarito` variable `@font-face` instead of `font-weight: normal` so browsers don't synthesize bold weights.
- [ ] **Remove unused notification/icon assets from precache** (`static/`, [service-worker.ts](src/service-worker.ts)): `static/badge-icon.png` and `static/notification-icon.png` are byte-identical (17.7 KB each, identical SHA-256) and currently unreferenced — either wire them up in the Notification plan below or exclude/deduplicate them. Also compress/optimize `logo1024.png` (377 KB) further if desired for store assets.
- [ ] **Avoid layout thrashing in shopping-list touch reorder** ([ostoslista/+page.svelte](src/routes/ostoslista/+page.svelte)): Replace raw Touch Events + `document.elementFromPoint()` on every `touchmove` with Pointer Events + cached row bounding rects (throttled via `requestAnimationFrame`), and add keyboard reorder support.
- [ ] **Remove redundant client-side sort in `suoritukset/+page.svelte`** ([suoritukset/+page.svelte](src/routes/suoritukset/+page.svelte)): Maintain sorted order inside `completionsState` (including after `updateSuoritus()` and Realtime `INSERT`).

### User Experience (UX)

- [ ] **Fix mobile overlap between `ConnectivityBanner` and `ToastContainer`** ([ConnectivityBanner.svelte](src/components/ConnectivityBanner.svelte), [ToastContainer.svelte](src/components/ToastContainer.svelte)): Both use `fixed bottom-20 left-1/2 z-50 -translate-x-1/2` on mobile, so completing a task while offline stacks the Undo toast over the Offline pill. Offset one vertically or render them in a shared bottom stack container.
- [ ] **Show due-task count badge & clearer navigation** ([Navigaatio.svelte](src/components/Navigaatio.svelte)):
  - Show the `tasksWithLessThanOneDay` badge on desktop navigation too (currently mobile-only).
  - Use distinct icons for **Tehtävät** and **Suoritukset** on mobile bottom nav (both currently use `SheetIcon`).
  - Add an explicit home/tasks link on desktop nav instead of relying only on clicking the logo.
- [ ] **Surface task details & quick actions in `TehtavaDialog.svelte`** ([TehtavaDialog.svelte](src/components/TehtavaDialog.svelte)): Display _Edellinen suoritus_, _Aikaa jäljellä_, _Suoritusväli_, and _Kertasuoritus_ badge, and consider adding a quick _Lykkää_ (snooze X days) action. Also add a subtle visual hint for swipe-to-complete on `Tehtavarivi.svelte` for discoverability.
- [ ] **Make active filter visible in `suoritukset/+page.svelte`** ([suoritukset/+page.svelte](src/routes/suoritukset/+page.svelte)): When filtering by task name, render an active filter chip with a clear button (`×`) so users don't have to guess how to unfilter. Add "Lataa lisää" pagination beyond the 100-row cap and consider allowing edits to `suorittaja`.
- [ ] **Improve `lisaa/+page.svelte` form UX & visual consistency** ([lisaa/+page.svelte](src/routes/lisaa/+page.svelte)):
  - Match the app's glassmorphism theme (currently uses a contrasting flat `bg-slate-200` card).
  - When `kertasuoritus` is checked, relabel `Suoritusväli päivinä` to _Määräaika päivinä_ (clearer intent for one-time tasks).
  - Add quick interval presets (`1 pv`, `3 pv`, `7 pv`, `14 pv`, `30 pv`) and clear the `error` banner as the user edits.
- [ ] **Improve `ostoslista` inline edit & undo** ([ostoslista/+page.svelte](src/routes/ostoslista/+page.svelte)):
  - Autofocus the inline edit name input on activation and show a subtle edit hint on tap targets.
  - Preserve original `created_at` and custom `sortOrder` position on Undo after removing an item (currently `addItem` creates a fresh item at the top).
- [ ] **Add resend OTP flow on `/kirjaudu`** ([kirjaudu/+page.svelte](src/routes/kirjaudu/+page.svelte)): Add a "Lähetä koodi uudelleen" button with a short cooldown timer (e.g. 30–60s) on the 6-digit code step.
- [x] **Update `sesongissa` footer & tie into shopping list** ([sesongissa/+page.svelte](src/routes/sesongissa/+page.svelte)): Update hardcoded `Satokausikalenteri 2025` footer, add a "Nykyinen kuukausi" jump button, and allow one-tap adding of seasonal produce directly to the shared shopping list.
- [x] **Pull-to-refresh / manual sync button**: Useful on `/` and `/ostoslista` when users want to force a refresh on flaky mobile connections.

### Cleanup, Tooling & Code Quality

- [ ] **Fix all 43 ESLint errors & 3 `svelte-check` warnings**:
  - Replace `any` usages in `syncQueue.ts`, `realtime.ts`, `ostoslista.svelte.ts`, `service-worker.ts`, `ModalDialog.svelte`, and icon components.
  - Resolve `no-undef` errors for ambient global types (`Tehtava`, `Suoritus`, `Ostos`) in ESLint config for `.svelte` files (or export them explicitly from `$lib/types.ts`).
  - Remove unused imports (`fade` in `lisaa/+page.svelte`) and unused variable (`_` in `suoritukset/+page.svelte`).
  - Handle empty `catch {}` blocks intentionally (comment or log in dev) in `Tehtavarivi.svelte` and `ostoslista/+page.svelte`.
  - Address `a11y_autofocus` warnings in `SuoritusDialog.svelte` and `TehtavaDialog.svelte` (focus management via `dialog` element or explicit `.focus()` on mode toggle).
- [ ] **Remove stale/unused code & files**:
  - Remove legacy `hinta === 1` fallback checks in `ostoslista.svelte.ts` (lines 325, 341).
  - Remove duplicate local `type EnrichedTehtava` declaration in `Tehtavarivi.svelte` (already globally declared in `src/app.d.ts`).
  - Remove unused `src/lib/icons/SearchIcon.svelte` (or use it inside `Tehtavat.svelte`'s search bar).
  - Populate `README.md` (currently empty) with setup/dev/build instructions linking to `DOCUMENTATION.md`.
  - Update `caniuse-lite` (`npx update-browserslist-db@latest`) and remove leftover `vite.config.ts.timestamp-*` file locally.
- [ ] **Deduplicate `Navigaatio.svelte` markup**: Extract user pill, sign-out button, and notification bell markup into shared snippets/subcomponents (`.neon` CSS is already consolidated in `app.css`).
- [ ] **Migrate `$app/stores` (`$page`) → `$app/state` (`page`)** across `+layout.svelte`, `+error.svelte`, and `Navigaatio.svelte` for idiomatic Svelte 5 / SvelteKit 2.
- [ ] **Parameterize hardcoded Supabase origin & audit `.env`**: Move `<link rel="preconnect" href="https://kooohnckivhdqlkxrurd.supabase.co">` in `app.html` to be env-driven/documented, verify no exposed secrets exist, and confirm `.env` stays untracked (`git ls-files .env` is clean). Note `detectSessionInUrl: true` in `supabase.ts` can be `false` for OTP login.

### Accessibility & Web Platform Polish

- [ ] **Set Finnish language & PWA metadata** ([src/app.html](src/app.html), [static/manifest.json](static/manifest.json)):
  - Change `<html lang="en">` → `<html lang="fi">`.
  - Add `<title>Muistilista</title>` and `<meta name="theme-color" content="#8f057c">`.
  - Add `lang: "fi"`, `id: "/"`, `description` to `manifest.json` and align `background_color` / `theme_color` with `#8f057c` to eliminate white launch flash.
- [ ] **`Navigaatio.svelte`:** Use `<nav aria-label="...">` for both desktop and mobile navs, add `aria-current="page"` on active links, and use `motion-safe:animate-pulse` on the bell icon.
- [ ] **`ConnectivityBanner.svelte`:** Use `<div role="status" aria-live="polite">` when offline (instead of a disabled `<button>`), add `aria-hidden="true"` to decorative icons/dots, and use `motion-safe:` for ping/spin animations.
- [ ] **`TaskSkeleton.svelte` & `Tehtavat.svelte`:** Add `aria-hidden="true"` on skeleton cards, `aria-busy="true"` on the loading container, and `motion-safe:animate-pulse`.
- [ ] **`Tehtavat.svelte`:** Change search input to `type="search"` with `enterkeyhint="search"` and an accessible `<label>` / `aria-label`.
- [ ] **`suoritukset/+page.svelte`:** Use `<button>` elements inside `<td>` for filter/edit interactions (keyboard accessible with focus states) and `motion-safe:animate-pulse` on skeleton rows.
- [ ] **`ostoslista/+page.svelte`:** Respect `prefers-reduced-motion` on `fly`, `slide`, and `flip` transitions (matching `Tehtavat.svelte`).

### Completed Improvements (Archive)

- [x] Removed unused deps (`@melt-ui/svelte`, `@melt-ui/pp`, `@iconify/svelte`, `vite-plugin-pwa`, `dotenv`, `@sveltejs/adapter-auto`, `date-fns`) and unused helpers/SSR `load` files.
- [x] Unified `tempId` format (`temp_<ts>_<seq>`) across stores and routed writes through `enqueueMutation()`.
- [x] Extracted shared `ModalDialog.svelte` and `ConfirmAction` helper; replaced `writable(false)` dialog stores with `$bindable(false)`.
- [x] Consolidated `.neon` in `app.css` with static `text-shadow` + `opacity` pulse (`prefers-reduced-motion`), and removed `:global(body)` font override in `sesongissa/+page.svelte`.
- [x] Merged 3 Supabase Realtime channels into single multiplexed `realtime.ts`.
- [x] Updated `$state` directly in `fetchAndSyncFromSupabase()` (skipping redundant `loadFromIDB()` re-read), removed unconditional sync calls in `completions.svelte.ts`, replaced always-on 10s `setInterval` in `connectivity.svelte.ts`, switched `updateStateAndSort()` to `.toSorted()`.
- [x] Removed unused fonts (`Commissioner`, `KaushanScript`), compressed `static/` images (`logo1024.png` 1.26 MB → 377 KB, `favicon.png` 397 KB → 6.8 KB), excluded `logo1024.png` from SW precache.
- [x] Removed stacked `backdrop-filter` blur layers from scrollable list items.
- [x] `SuoritusDialog.svelte` treats `YYYY-MM-DD` as plain calendar date; `Tehtavarivi.svelte` uses Pointer Events with `setPointerCapture`, `aria-label`, and `prefers-reduced-motion`.

---

## Plan: Due Task Notifications (PWA → Native Android)

### Current State

- `globalState.requestNotificationPermission()` only requests browser permission and calls `navigator.setAppBadge()` — **no notifications are scheduled or displayed anywhere**.
- `static/notification-icon.png` and `static/badge-icon.png` exist in `static/` (currently identical copies) and are unused.
- Pure Web Notifications cannot reliably wake a closed app on Android without server push, so the notification design must work cleanly both in the browser/PWA and inside a future native Android wrapper.

### Recommended Android Wrapper: Capacitor

| Option                           | Verdict     | Reason                                                                                                                                                                                                                                                        |
| -------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Capacitor (Recommended)**      | Best fit    | Wraps the existing SvelteKit CSR static build (`adapter-static`) in a native Android shell with first-class plugins for local notifications, FCM push, haptics, status bar, splash screen, and future home-screen widgets. Single codebase, Play Store ready. |
| **TWA (Bubblewrap)**             | Too limited | Lightweight Chrome wrapper, but lacks reliable offline scheduled local notifications, background execution, and native widgets.                                                                                                                               |
| **Native Kotlin / Flutter / RN** | Overkill    | Full rewrite unnecessary for a small, fast CSR Svelte 5 app.                                                                                                                                                                                                  |

> **Auth advantage:** Muistilista already uses 6-digit email OTP instead of magic links, which works seamlessly inside Capacitor WebView without deep-link redirect issues.

### Core Notification Design: Daily Summary Digest

Avoid spamming one notification per task. Send a **single daily summary digest** at a user-configured local time (default `09:00`):

- **Selection rule:** Include tasks where `remainingTime <= thresholdDays` (configurable: e.g. `0` = overdue only, `1` = due within 24 h), computed via a single shared pure helper `getDueTasksForDate(tasks, targetDate, thresholdDays)` using local calendar dates.
- **Grouping & Copy (Finnish):**
  - Title: e.g. `3 tehtävää odottaa` (or `1 tehtävä myöhässä`)
  - Body: `Myöhässä: Imurointi, Kukat · Tänään: Roskat` (top 3–4 tasks + `ja X muuta`)
- **Pre-scheduling (7–14 days ahead on native):** Whenever tasks or preferences change, debounce and recompute the next 7–14 calendar days of digests locally (`cancel` previous digest IDs → `schedule` new ones). Even if the user doesn't open the app for a week, each morning's notification accurately reflects which tasks will be due that day. Completing a task automatically updates or cancels today's pending digest.
- **Actions & Deep Links:**
  - Tap notification → open `/` (focus due tasks, or open `TehtavaDialog` if only 1 task is due).
  - Optional action button when 1 task is due: **Merkitse tehdyksi** (calls `globalState.suoritaTehtava()`).
- **Preferences (`NotificationPrefs`, stored locally first, synced to Supabase in Phase 3):**
  - `enabled: boolean`
  - `digestHour: number`, `digestMinute: number` (default `09:00`)
  - `notifyThresholdDays: number` (default `1`)
  - `includeOneTimeTasks: boolean` (default `true`)
  - `lastNotifiedDate?: string` (`YYYY-MM-DD`, prevents duplicate web alerts on same day)

### Architecture: Platform-Agnostic Notification Layer

Create `src/lib/notifications.ts` so UI and stores never call `Notification` or Capacitor APIs directly:

```text
src/lib/notifications.ts          # Public API, NotificationPrefs, getDueTasksForDate(), debounce scheduler
├── providers/web.ts              # Notification API + SW showNotification() + Web Push subscription (Phase 3)
└── providers/capacitor.ts        # Lazy-imported @capacitor/local-notifications + @capacitor/push-notifications
```

Provider contract:

- `getPermissionState(): Promise<'granted' | 'denied' | 'default' | 'unsupported'>`
- `requestPermission(): Promise<'granted' | 'denied' | 'default' | 'unsupported'>`
- `syncDueTaskSchedule(tasks: EnrichedTehtava[], prefs: NotificationPrefs): Promise<void>`
- `registerForPush(): Promise<void>` _(Phase 3)_
- `onNotificationAction(handler): () => void`

Use runtime detection (`Capacitor.isNativePlatform()`) with dynamic `import()` so the web/Vercel bundle never ships native plugin code.

### Implementation Phases

#### Phase 1 — Foundation & PWA Notifications (Immediate, zero extra infra)

1. Extract shared `getDueTasksForDate()` helper and add `src/lib/notifications.ts` + `NotificationPrefs` persistence (Dexie or `localStorage`).
2. Add a lightweight notification settings UI (modal/drawer or `/asetukset` route): enable toggle, time picker, threshold selector (_Vain myöhässä_ / _1 pv sisällä_ / _2 pv sisällä_), one-time task toggle, and a **Lähetä testi-ilmoitus** button.
3. Replace raw `Notification.requestPermission()` in `globalState` with `notifications.requestPermission()`, keeping `navigator.setAppBadge()` synced with due count.
4. Update `src/service-worker.ts`:
   - Add `notificationclick` handler (focus existing window or open `/`).
   - Show once-per-day digest via `registration.showNotification(...)` when the PWA opens/resumes after `digestHour:digestMinute` if due tasks exist and `lastNotifiedDate !== today`.
5. Prepare proper notification icons: keep color `notification-icon.png` for web and add a **monochrome transparent-background PNG** for `badge-icon.png` (and Android small icon / status bar).

#### Phase 2 — Native Android Wrapper (Capacitor) & Offline Scheduled Digests

1. Add a dual build config in `svelte.config.js` (e.g., `BUILD_TARGET=capacitor` uses `@sveltejs/adapter-static` with `fallback: 'index.html'`; default stays `@sveltejs/adapter-vercel`).
2. Initialize Capacitor Android (`@capacitor/core`, `@capacitor/android`, `@capacitor/local-notifications`, `@capacitor/app`, `@capacitor/haptics`, `@capacitor/status-bar`, `@capacitor/splash-screen`).
3. Disable Service Worker registration when running inside native Capacitor (`!Capacitor.isNativePlatform()`).
4. Create an Android notification channel: id `due_tasks`, name `Erääntyvät tehtävät`, importance `DEFAULT`, grouping enabled.
5. Handle Android permissions cleanly:
   - Request `POST_NOTIFICATIONS` (Android 13+) only from a user action (bell button / settings toggle), never on cold start.
   - Use **inexact scheduling** / `allowWhileIdle: true` by default instead of `SCHEDULE_EXACT_ALARM` (Play Store policy restricts exact alarm permissions for non-alarm apps; a morning household digest works well within Android's delivery window).
   - Ensure `RECEIVE_BOOT_COMPLETED` is enabled so scheduled notifications survive device reboots.
   - Re-sync the 7–14 day schedule on app resume (`App.addListener('appStateChange', ...)`) and after timezone/DST shifts.
6. Wire `localNotificationActionPerformed` to open `/` (or the specific task dialog).
7. Verify Capacitor origin (`https://localhost`) in Supabase CORS / Auth settings and test offline cold-start + background delivery on a physical Android device.

#### Phase 3 — Server-Triggered Push (FCM + Web Push) for Multi-Device & Guaranteed Delivery

1. Add Supabase table `push_subscriptions` with RLS (`auth.uid() = user_id`):
   - `id`, `user_id` (FK), `platform` (`'android' | 'web'`), `endpoint_or_token`, `p256dh` (nullable), `auth` (nullable), `timezone` (e.g. `Europe/Helsinki`), `digest_time` (`time`), `notify_threshold_days` (`int`), `enabled` (`bool`), `last_sent_date` (`date`), `updated_at`.
2. Add a Supabase Edge Function (`send-due-reminders`) triggered by `pg_cron` (every 15 min):
   - Computes each user's local time using `timezone`.
   - Selects opted-in subscriptions where local time matches `digest_time` window and `last_sent_date < local_today`.
   - Queries due tasks (per household once RLS/households land), formats the Finnish digest, sends via **FCM HTTP v1 API** (Android) and **Web Push VAPID** (PWA/desktop), updates `last_sent_date`, and prunes expired/410/`UNREGISTERED` tokens.
3. **Deduplication:** Use a deterministic notification tag/ID (`due-digest-YYYY-MM-DD`) and disable local pre-scheduled digests on devices where server push is confirmed active, preventing double notifications.
4. Optional bonus triggers: instant household push when another member completes a task or adds an urgent one-time task.

#### Phase 4 — Future Native Android Enhancements

- Home-screen widget (Android Glance / AppWidget) showing overdue/due tasks + quick complete and shopping list count.
- Notification action to snooze (_Muistuta 2 h päästä_ / _Lykkää huomiselle_).
- Per-task reminder opt-out or custom alert time.

---

## Other Product Features

- [ ] **Auth & Households:** Per-household groups, per-household Row Level Security (RLS), optional OAuth (Google/Apple).
- [ ] **UX:** Dark/light theme toggle, drag-to-reorder tasks, onboarding flow, task categories/tags, task snooze (_Lykkää X päivää_).
- [ ] **Mobile / Native:** Deep links, splash screen & status bar theming, home-screen widgets (see Notification Plan above for Capacitor setup & push roadmap).

---

_Last updated: December 22, 2026_
