# Muistilista

Offline-first, Finnish-language household management PWA built with **SvelteKit (Svelte 5 Runes)**, **Dexie.js (IndexedDB)**, **Supabase**, and **TailwindCSS**.

## Key Concepts

| Term | Meaning |
| --- | --- |
| **Tehtävä** | Recurring or one-time household task |
| **Suoritus** | Recorded task completion |
| **Suoritusväli** | Interval in days between completions |
| **Kertasuoritus** | One-time task (deleted on completion) |
| **Ostoslista** | Shared shopping list |
| **Sesongissa** | Finnish seasonal produce calendar |

## Tech Stack

- **Frontend:** SvelteKit 2, Svelte 5 (Runes), TypeScript, TailwindCSS 3.4
- **Offline / State:** Dexie.js 4 (IndexedDB), custom sync queue, Svelte 5 rune singletons
- **Backend:** Supabase (PostgreSQL, Auth 6-digit email OTP, Realtime WebSockets)
- **Hosting:** Vercel (`@sveltejs/adapter-vercel`, `ssr = false` CSR PWA shell)
- **Other:** Custom SVG icons, custom Service Worker (`src/service-worker.ts`)

## Architecture & Data

- **Rendering:** Pure CSR PWA (`ssr = false`, `prerender = false` in `src/routes/+layout.ts`).
- **Offline-first flow:** Load instantly from IndexedDB → merge fresh data from Supabase (preserving pending local mutations) → subscribe to Supabase Realtime → queue offline mutations in `syncQueue` with Background Sync replay.
- **Auth:** Passwordless 6-digit email OTP (`/kirjaudu`) with client-side route guard in `+layout.svelte` and `localStorage` session persistence. `authState.displayName` is used as `suorittaja`.
- **Service Worker:** Cache-first for `build`/`files`, stale-while-revalidate for navigations, network-first with cache fallback for other same-origin GET requests; external API requests bypass SW.

### Supabase Tables & RPC

- `tehtavat` — `id`, `nimi`, `suoritusvali`, `kertasuoritus`, `created_at`
- `suoritukset` — `id`, `suoritettu`, `tehtava_id` (FK), `suorittaja`, `tehtava_nimi`
- `ostokset` — `id`, `nimi`, `maara` (nullable), `completed`, `created_at`
- **RPC:** `get_tehtavat_with_latest_suoritus` — returns tasks joined with latest completion date

## Routes & Key Files

```
src/
├── service-worker.ts              # Cache + Background Sync
├── components/                    # Navigaatio, Tehtavat, Tehtavarivi, TehtavaDialog,
│                                  # SuoritusDialog, ConnectivityBanner, TaskSkeleton, ToastContainer
├── lib/
│   ├── auth.svelte.ts             # Email OTP auth & displayName
│   ├── connectivity.svelte.ts     # Online/offline state & sync trigger
│   ├── db.ts                      # Dexie schema (tehtavat, suoritukset, ostokset, syncQueue)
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

## TODO / Planned Improvements

### Cleanup & Simplification

- [x] Remove unused dependencies from `package.json`: `@melt-ui/svelte`, `@melt-ui/pp` (and `preprocessMeltUI()` in `svelte.config.js`), `@iconify/svelte`, `vite-plugin-pwa`, `dotenv`, `@sveltejs/adapter-auto`.
- [x] Replace single `date-fns` usage (`formatDistanceToNow` in `Tehtavarivi.svelte`) with a small native Finnish helper, then remove `date-fns`.
- [x] Remove unused helpers `haeTehtavat` and `haeSuoritukset` from `src/lib/index.ts`.
- [x] Remove dead SSR `load` files (`src/routes/+page.ts`, `ostoslista/+page.ts`, `suoritukset/+page.ts`) and unused `data` / `initialTehtavat` fallbacks.
- [ ] Unify `tempId` format across `tehtavat` (currently `Date.now()` numbers) and `ostokset` (`temp_*` strings).
- [x] Route `state.svelte.ts` and `completions.svelte.ts` writes through the same queue-first `enqueueMutation()` + `connectivity.refreshPendingCount()` pattern as `ostoslista.svelte.ts` (removes duplicated online/offline branches).
- [x] Extract shared dialog logic/CSS (`isOutside`, pointer handlers, `confirmPoista` timeout, `<dialog>` styles) from `TehtavaDialog.svelte` and `SuoritusDialog.svelte`, and replace `writable(false)` stores with `$bindable(false)`.
- [~] Deduplicate the user pill, sign-out button, and notification bell markup in `Navigaatio.svelte` *(pending)* — `.neon` defined once in `app.css` *(done)*.
- [x] Remove `:global(body)` font override in `src/routes/sesongissa/+page.svelte` so `Gabarito` stays consistent.
- [ ] Audit `.env` / secrets handling (ensure keys are environment-only and rotate any exposed keys).

### Performance & Resource Efficiency

- [~] Remove unused fonts (`Commissioner-VariableFont_FLAR,VOLM,slnt,wght.ttf`, `KaushanScript-Regular.ttf`) from `src/lib/fonts/` *(done)* — convert `Gabarito` & `Pacifico` to `.woff2`.
- [x] Compress `static/` images (`logo1024.png` 1.26 MB, `favicon.png` 397 KB, etc.), resize `favicon.png`, and exclude `logo1024.png` from service worker precaching.
- [x] Merge the 3 Supabase Realtime channels (`global-tehtavat-changes`, `suoritukset-changes`, `ostokset-changes`) into a single multiplexed channel so `suoritukset` isn't subscribed twice.
- [ ] Update store `$state` directly in `fetchAndSyncFromSupabase()` instead of calling `loadFromIDB()` to re-read/re-sort everything right after writing to IndexedDB.
- [x] In `completions.svelte.ts`, stop calling `globalState.fetchAndSyncFromSupabase()` unconditionally before remote `UPDATE`/`DELETE` completes (and while offline).
- [x] In `connectivity.svelte.ts`, replace the always-on `setInterval(..., 10000)` with a timer scheduled only while `pendingSync > 0`.
- [ ] In `GlobalState.updateStateAndSort()`, use `.toSorted()` instead of mutating in place + `[...this.tehtavat]`.
- [x] Remove stacked `backdrop-filter` blur layers from scrollable list items (`Tehtavarivi.svelte` and `ostoslista/+page.svelte`).
- [x] Replace the two infinite `filter: drop-shadow(...)` animations on `.neon` with a static `text-shadow` or single `opacity`-only animation (wrapped in `prefers-reduced-motion: no-preference`).

### Accessibility & Web Platform Polish

- [ ] `SuoritusDialog.svelte`: treat `YYYY-MM-DD` as a plain calendar date instead of round-tripping through UTC `Date.toISOString()` to avoid timezone day shifts.
- [ ] `Tehtavarivi.svelte`: switch swipe gesture from Touch Events to Pointer Events with `setPointerCapture`; add clear `aria-label`/hint for non-swipe users; honor `prefers-reduced-motion` on card transitions and `animate:flip`.
- [ ] `Navigaatio.svelte`: use `<nav aria-label="...">` for both desktop and mobile navs, add `aria-current="page"` on active links, and use `motion-safe:animate-pulse` on the bell icon.
- [ ] `ConnectivityBanner.svelte`: use `<div role="status" aria-live="polite">` when offline (instead of a disabled `<button>`), and add `aria-hidden="true"` to decorative icons/dots.
- [ ] `TaskSkeleton.svelte` & `Tehtavat.svelte`: add `aria-hidden="true"` on skeleton cards, `aria-busy="true"` on the loading container, and `motion-safe:animate-pulse`.
- [ ] `Tehtavat.svelte`: change search input to `type="search"` with `enterkeyhint="search"` and an accessible `<label>` / `aria-label`.

### Product Features

- [ ] **Auth & Households:** Per-household groups, per-household Row Level Security (RLS), optional OAuth (Google/Apple).
- [ ] **UX:** Pull-to-refresh, task categories/tags, task snooze (*Lykkää X päivää*), scheduled time-of-day push reminders, dark/light theme toggle, drag-to-reorder tasks, onboarding flow.
- [ ] **Mobile / Native:** Capacitor Android setup (with separate `adapter-static` build config), splash screen, status bar theming, FCM push notifications, deep links, home-screen widgets (overdue tasks, quick-complete, shopping list).

---

_Last updated: December 22, 2026_
