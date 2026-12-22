/**
 * state.svelte.ts — GlobalState singleton with offline-first IndexedDB backing
 * and conflict-safe Last-Write-Wins synchronization.
 *
 * Data flow:
 *  1. On init, load tasks from IndexedDB instantly (zero-latency offline view).
 *  2. Fetch fresh data from Supabase RPC if online; merge into IndexedDB + UI without
 *     overwriting pending local offline mutations (conflict resolution).
 *  3. Subscribe to Supabase Realtime for live updates (online only).
 *  4. All mutations go to IndexedDB immediately (optimistic), then to Supabase.
 *     If offline, the mutation is queued and replayed when connectivity returns.
 */

import { supabase } from '$lib/supabase';
import { laskeJaljellaOlevaAika, parseLocalDate } from '$lib';
import { db } from '$lib/db';
import {
	createTempId,
	enqueueMutation,
	getPendingMutationIds,
	getReconciledTempId,
	isTempId,
	onSyncComplete,
	removePendingDelete,
	removePendingInsert,
	updatePendingInsert
} from '$lib/syncQueue';
import { connectivity } from '$lib/connectivity.svelte';
import { authState } from '$lib/auth.svelte';
import { ensureRealtime, onRealtimeReconnect, subscribeTable } from '$lib/realtime';

class GlobalState {
	tehtavat = $state<EnrichedTehtava[]>([]);
	tasksWithLessThanOneDay = $state(0);
	initialized = $state(false);
	/** True while the network fetch is in-flight */
	syncing = $state(false);
	notificationPermission = $state<NotificationPermission>('default');
	private unsubscribeTehtavat: (() => void) | null = null;
	private unsubscribeSuoritukset: (() => void) | null = null;
	private unsubscribeReconnect: (() => void) | null = null;
	private unsubscribeSync: (() => void) | null = null;
	private unsubscribeResume: (() => void) | null = null;
	private unsubscribeSignOut: (() => void) | null = null;
	private midnightTimer: ReturnType<typeof setTimeout> | null = null;
	private fetchPromise: Promise<void> | null = null;

	private handleVisibilityOrFocus = () => {
		if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
		if (!this.initialized) return;
		this.recalculateRemainingTimes();
		this.scheduleMidnightRefresh();
	};

	constructor() {
		if (typeof window !== 'undefined' && 'Notification' in window) {
			this.notificationPermission = Notification.permission;
		}

		// Re-fetch and sync whenever task or completion mutations flush successfully
		this.unsubscribeSync = onSyncComplete((changedTables) => {
			if (!this.initialized) return;
			if (changedTables.has('tehtavat') || changedTables.has('suoritukset')) {
				this.fetchAndSyncFromSupabase();
			}
		});

		this.unsubscribeSignOut = authState.onSignOut(() => {
			this.reset();
		});
	}

	// ------------------------------------------------------------------
	// Init: load from IDB first, then sync from Supabase
	// ------------------------------------------------------------------
	async init() {
		if (this.initialized) return;
		this.initialized = true;

		// 1. Load cached tasks from IndexedDB immediately (instant, <5ms)
		await this.loadFromIDB();

		// 2. Set up Realtime subscription, wake-up/reconnect listener, and midnight timer
		this.setupSubscription();
		this.unsubscribeResume = connectivity.onResumeOrOnline(() => {
			this.resyncAndEnsureSubscription();
		});
		if (typeof window !== 'undefined') {
			document.addEventListener('visibilitychange', this.handleVisibilityOrFocus);
			window.addEventListener('focus', this.handleVisibilityOrFocus);
		}
		this.scheduleMidnightRefresh();

		// 3. Fetch fresh data from Supabase in the background without blocking startup
		if (connectivity.isOnline) {
			this.fetchAndSyncFromSupabase();
		}
	}

	private clearMidnightTimer() {
		if (this.midnightTimer) {
			clearTimeout(this.midnightTimer);
			this.midnightTimer = null;
		}
	}

	private recalculateRemainingTimes() {
		if (this.tehtavat.length === 0) return;
		this.tehtavat = this.tehtavat.map((t) => ({
			...t,
			remainingTime: laskeJaljellaOlevaAika(t, t.edellinenSuoritus)
		}));
		this.updateStateAndSort();
	}

	private scheduleMidnightRefresh() {
		this.clearMidnightTimer();
		if (typeof window === 'undefined') return;

		const now = new Date();
		const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
		const delayMs = Math.max(1_000, nextMidnight.getTime() - now.getTime());

		this.midnightTimer = setTimeout(() => {
			this.midnightTimer = null;
			if (!this.initialized) return;
			this.recalculateRemainingTimes();
			this.scheduleMidnightRefresh();
		}, delayMs);
	}

	private resyncAndEnsureSubscription() {
		this.recalculateRemainingTimes();
		this.scheduleMidnightRefresh();
		if (!connectivity.isOnline) return;
		ensureRealtime();
		this.fetchAndSyncFromSupabase();
	}

	// ------------------------------------------------------------------
	// Load tasks from IndexedDB
	// ------------------------------------------------------------------
	async loadFromIDB() {
		try {
			const cached = await db.tehtavat.toArray();
			if (cached.length > 0) {
				const enriched = this.enrichTehtavat(cached);
				this.tehtavat = enriched;
				this.updateStateAndSort();
			}
		} catch (err) {
			console.error('[GlobalState] Failed to load from IndexedDB:', err);
		}
	}

	// ------------------------------------------------------------------
	// Fetch fresh data from Supabase and merge safely (Conflict Resolution)
	// ------------------------------------------------------------------
	async fetchAndSyncFromSupabase() {
		if (this.fetchPromise) return this.fetchPromise;

		this.fetchPromise = (async () => {
			this.syncing = true;
			try {
				const { data: serverTasks, error } = await supabase.rpc('get_tehtavat_with_latest_suoritus');

				if (error) {
					console.error('[GlobalState] Error fetching from Supabase:', error);
					return;
				}

				if (!serverTasks) return;

				// Get set of IDs that have pending offline mutations
				const pendingIds = await getPendingMutationIds('tehtavat');

				// Merge strategy:
				// 1. Do NOT touch records with pending mutations (local changes have precedence)
				// 2. Insert or update server tasks that have no pending local edits
				// 3. Remove local tasks that are missing on the server unless they are pending creation
				const serverIds = new Set<number | string>();
				const mergedTasks: Tehtava[] = [];

				await db.transaction('rw', db.tehtavat, async () => {
					const currentLocal = await db.tehtavat.toArray();
					const localById = new Map<number | string, Tehtava>(currentLocal.map((t) => [t.id, t]));

					for (const serverTask of serverTasks) {
						serverIds.add(serverTask.id);

						// If user edited this task offline and it hasn't synced yet, preserve local version
						if (pendingIds.has(serverTask.id)) {
							const localVersion = localById.get(serverTask.id);
							if (localVersion) mergedTasks.push(localVersion);
							continue;
						}

						const record: Tehtava = {
							id: serverTask.id,
							nimi: serverTask.nimi,
							suoritusvali: serverTask.suoritusvali,
							kertasuoritus: serverTask.kertasuoritus,
							created_at: serverTask.created_at,
							edellinen_suoritus: serverTask.edellinen_suoritus ?? null
						};

						await db.tehtavat.put(record);
						mergedTasks.push(record);
					}

					// Check existing local records
					for (const localTask of currentLocal) {
						if (serverIds.has(localTask.id)) continue;
						// Keep pending local creations/updates; remove stale server deletions
						if (isTempId(localTask.id) || pendingIds.has(localTask.id)) {
							mergedTasks.push(localTask);
						} else {
							await db.tehtavat.delete(localTask.id);
						}
					}
				});

				// Update $state directly instead of re-reading IndexedDB via loadFromIDB()
				this.tehtavat = this.enrichTehtavat(mergedTasks);
				this.updateStateAndSort();
			} catch (err) {
				console.error('[GlobalState] Unexpected error during sync:', err);
			} finally {
				this.syncing = false;
				this.fetchPromise = null;
			}
		})();

		return this.fetchPromise;
	}

	// ------------------------------------------------------------------
	// Notifications
	// ------------------------------------------------------------------
	async requestNotificationPermission() {
		if (!('Notification' in window)) return;
		const permission = await Notification.requestPermission();
		this.notificationPermission = permission;
		if (permission === 'granted') {
			this.updateBadge(this.tasksWithLessThanOneDay);
		}
	}

	// ------------------------------------------------------------------
	// MUTATIONS — Optimistic UI + IndexedDB + Supabase (or queue)
	// ------------------------------------------------------------------

	/** Add a new task */
	async addTehtava(data: { nimi: string; suoritusvali: number; kertasuoritus: boolean }) {
		const tempId = createTempId(); // Temporary local ID
		const newTehtava: Tehtava = {
			id: tempId,
			created_at: new Date().toISOString(),
			...data
		};
		const enriched: EnrichedTehtava = {
			...newTehtava,
			remainingTime: laskeJaljellaOlevaAika(newTehtava, null),
			edellinenSuoritus: null
		};

		// 1. Optimistic: update UI immediately
		this.tehtavat = [...this.tehtavat, enriched];
		this.updateStateAndSort();

		// 2. Persist to IDB
		await db.tehtavat.put(newTehtava);

		// 3. Queue for sync (flushed immediately if online)
		await enqueueMutation('tehtavat', 'INSERT', data, undefined, tempId);
		await connectivity.refreshPendingCount();
		return { error: null };
	}

	/** Mark a task as completed (suorita) */
	async suoritaTehtava(
		tehtava: Tehtava
	): Promise<{ error: unknown; suoritusId?: number | string; previousEdellinenSuoritus?: string | null }> {
		const now = new Date().toISOString();
		const currentEnriched = this.tehtavat.find((t) => t.id === tehtava.id);
		const previousEdellinenSuoritus = currentEnriched?.edellinenSuoritus ?? null;

		const suorittaja = authState.displayName.trim() || 'Tuntematon';

		const resolvedTaskId = isTempId(tehtava.id)
			? (getReconciledTempId('tehtavat', tehtava.id) ?? tehtava.id)
			: tehtava.id;

		const suoritusData = {
			tehtava_id: resolvedTaskId,
			suoritettu: now,
			suorittaja,
			tehtava_nimi: tehtava.nimi
		};

		// 1. Optimistic: update or remove task from UI
		if (tehtava.kertasuoritus) {
			this.tehtavat = this.tehtavat.filter((t) => t.id !== tehtava.id);
		} else {
			this.tehtavat = this.tehtavat.map((t) =>
				t.id === tehtava.id
					? {
							...t,
							remainingTime: laskeJaljellaOlevaAika(t, now),
							edellinenSuoritus: now
						}
					: t
			);
		}
		this.updateStateAndSort();

		// 2. Persist suoritus to IDB (temp local ID)
		const tempSuoritusId = createTempId();
		await db.suoritukset.put({ id: tempSuoritusId, ...suoritusData } as Suoritus);

		if (tehtava.kertasuoritus) {
			await db.tehtavat.delete(tehtava.id);
		} else {
			await db.tehtavat.update(tehtava.id, { edellinen_suoritus: now });
		}

		// 3. Queue for sync (flushed immediately if online)
		await enqueueMutation('suoritukset', 'INSERT', suoritusData, undefined, tempSuoritusId);
		if (tehtava.kertasuoritus) {
			const removedPending = await removePendingInsert('tehtavat', tehtava.id);
			if (!removedPending) {
				const reconciledId = getReconciledTempId('tehtavat', tehtava.id);
				await enqueueMutation('tehtavat', 'DELETE', undefined, reconciledId ?? tehtava.id);
			}
		}
		await connectivity.refreshPendingCount();

		return { error: null, suoritusId: tempSuoritusId, previousEdellinenSuoritus };
	}

	private async restoreDeletedTask(tehtava: Tehtava): Promise<Tehtava> {
		const targetId = isTempId(tehtava.id)
			? (getReconciledTempId('tehtavat', tehtava.id) ?? tehtava.id)
			: tehtava.id;

		const cancelledDelete = await removePendingDelete('tehtavat', targetId);
		if (cancelledDelete) {
			await db.tehtavat.put(tehtava);
			return tehtava;
		}

		// Re-insert without sending a server/temp id to avoid 22P02 or 23505 conflicts
		const restoreId = isTempId(tehtava.id) ? tehtava.id : createTempId();
		const restored: Tehtava = { ...tehtava, id: restoreId };
		await db.tehtavat.put(restored);

		await enqueueMutation(
			'tehtavat',
			'INSERT',
			{
				nimi: tehtava.nimi,
				suoritusvali: tehtava.suoritusvali,
				kertasuoritus: tehtava.kertasuoritus
			},
			undefined,
			restoreId
		);
		return restored;
	}

	/** Undo a task completion */
	async undoSuorita(
		tehtava: Tehtava,
		suoritusId: number | string,
		previousEdellinenSuoritus: string | null
	): Promise<void> {
		if (tehtava.kertasuoritus) {
			const restored = await this.restoreDeletedTask(tehtava);
			const enriched: EnrichedTehtava = {
				...restored,
				remainingTime: laskeJaljellaOlevaAika(restored, previousEdellinenSuoritus),
				edellinenSuoritus: previousEdellinenSuoritus
			};
			this.tehtavat = [...this.tehtavat, enriched];
		} else {
			this.tehtavat = this.tehtavat.map((t) =>
				t.id === tehtava.id
					? {
							...t,
							remainingTime: laskeJaljellaOlevaAika(t, previousEdellinenSuoritus),
							edellinenSuoritus: previousEdellinenSuoritus
						}
					: t
			);
			await db.tehtavat.update(tehtava.id, { edellinen_suoritus: previousEdellinenSuoritus });
		}
		this.updateStateAndSort();

		await db.suoritukset.delete(suoritusId);
		const removedPending = await removePendingInsert('suoritukset', suoritusId);
		if (!removedPending) {
			const reconciledId = getReconciledTempId('suoritukset', suoritusId);
			const targetId = reconciledId ?? suoritusId;
			if (reconciledId) {
				await db.suoritukset.delete(reconciledId);
				const numericId = Number(reconciledId);
				if (Number.isFinite(numericId) && String(numericId) === reconciledId) {
					await db.suoritukset.delete(numericId);
				}
			}
			await enqueueMutation('suoritukset', 'DELETE', undefined, targetId);
		}
		await connectivity.refreshPendingCount();
	}

	/** Update a task's fields */
	async updateTehtava(
		id: number | string,
		updates: Partial<{ nimi: string; suoritusvali: number; kertasuoritus: boolean }>
	): Promise<{ error: unknown }> {
		// 1. Optimistic: update UI
		this.tehtavat = this.tehtavat.map((t) =>
			t.id === id
				? {
						...t,
						...updates,
						remainingTime: laskeJaljellaOlevaAika({ ...t, ...updates }, t.edellinenSuoritus)
					}
				: t
		);
		this.updateStateAndSort();

		// 2. Persist to IDB
		await db.tehtavat.update(id, updates);

		// 3. Queue for sync (flushed immediately if online)
		const updatedInQueue = await updatePendingInsert('tehtavat', id, updates);
		if (!updatedInQueue) {
			const reconciledId = getReconciledTempId('tehtavat', id);
			await enqueueMutation('tehtavat', 'UPDATE', updates, reconciledId ?? id);
		}
		await connectivity.refreshPendingCount();
		return { error: null };
	}

	/** Delete a task */
	async deleteTehtava(id: number | string): Promise<{ error: unknown; deletedTask?: EnrichedTehtava }> {
		// 1. Optimistic: remove from UI
		const backup = this.tehtavat.find((t) => t.id === id);
		this.tehtavat = this.tehtavat.filter((t) => t.id !== id);
		this.updateStateAndSort();

		// 2. Remove from IDB
		await db.tehtavat.delete(id);

		// 3. Queue for sync (flushed immediately if online)
		const removedPending = await removePendingInsert('tehtavat', id);
		if (!removedPending) {
			const reconciledId = getReconciledTempId('tehtavat', id);
			await enqueueMutation('tehtavat', 'DELETE', undefined, reconciledId ?? id);
		}
		await connectivity.refreshPendingCount();
		return { error: null, deletedTask: backup };
	}

	/** Undo a task deletion */
	async undoDelete(tehtava: EnrichedTehtava): Promise<void> {
		const restored = await this.restoreDeletedTask(tehtava);
		const enriched: EnrichedTehtava = {
			...tehtava,
			...restored
		};
		this.tehtavat = [...this.tehtavat, enriched];
		this.updateStateAndSort();
		await connectivity.refreshPendingCount();
	}

	// ------------------------------------------------------------------
	// Helpers
	// ------------------------------------------------------------------
	private enrichTehtavat(rawTehtavat: Tehtava[]): EnrichedTehtava[] {
		return rawTehtavat.map((t) => ({
			...t,
			remainingTime: laskeJaljellaOlevaAika(t, t.edellinen_suoritus ?? null),
			edellinenSuoritus: t.edellinen_suoritus ?? null
		}));
	}

	private updateBadge(count: number) {
		if (typeof navigator !== 'undefined') {
			if ('setAppBadge' in navigator) {
				if (count > 0) {
					navigator.setAppBadge(count).catch((err) => console.error('Failed to set app badge:', err));
				} else {
					navigator.clearAppBadge().catch((err) => console.error('Failed to clear app badge:', err));
				}
			}
		}
	}

	private updateStateAndSort() {
		this.tasksWithLessThanOneDay = this.tehtavat.filter((t) => t.remainingTime < 1).length;
		this.tehtavat = this.tehtavat.toSorted((a, b) => a.remainingTime - b.remainingTime);
		this.updateBadge(this.tasksWithLessThanOneDay);
	}

	// ------------------------------------------------------------------
	// Realtime subscription (via shared multiplexed channel)
	// ------------------------------------------------------------------
	private setupSubscription() {
		this.unsubscribeTehtavat = subscribeTable('tehtavat', async (payload) => {
			if (payload.eventType === 'INSERT') {
				const uusiTehtavaData = payload.new as Tehtava;
				if (this.tehtavat.some((t) => t.id === uusiTehtavaData.id)) return;

				const enriched: EnrichedTehtava = {
					...uusiTehtavaData,
					remainingTime: laskeJaljellaOlevaAika(uusiTehtavaData, null),
					edellinenSuoritus: null
				};
				this.tehtavat = [...this.tehtavat, enriched];
				this.updateStateAndSort();
				await db.tehtavat.put(uusiTehtavaData);
			} else if (payload.eventType === 'UPDATE') {
				const updatedData = payload.new as Tehtava;
				const pendingIds = await getPendingMutationIds('tehtavat');
				if (pendingIds.has(updatedData.id)) {
					return; // Keep local changes until flushed
				}

				const index = this.tehtavat.findIndex((t) => t.id === updatedData.id);
				if (index !== -1) {
					const updatedTehtavat = [...this.tehtavat];
					const existing = updatedTehtavat[index];
					updatedTehtavat[index] = {
						...updatedData,
						remainingTime: laskeJaljellaOlevaAika(updatedData, existing.edellinenSuoritus),
						edellinenSuoritus: existing.edellinenSuoritus
					};
					this.tehtavat = updatedTehtavat;
					this.updateStateAndSort();
					await db.tehtavat.update(updatedData.id, updatedData);
				}
			} else if (payload.eventType === 'DELETE') {
				const pendingIds = await getPendingMutationIds('tehtavat');
				if (pendingIds.has(payload.old.id)) {
					return;
				}
				this.tehtavat = this.tehtavat.filter((t) => t.id !== payload.old.id);
				this.updateStateAndSort();
				await db.tehtavat.delete(payload.old.id);
			}
		});

		this.unsubscribeSuoritukset = subscribeTable('suoritukset', async (payload) => {
			if (payload.eventType === 'INSERT') {
				const uusiSuoritus = payload.new as { tehtava_id: number | string; suoritettu: string };
				const targetTaskId = String(uusiSuoritus.tehtava_id);
				const index = this.tehtavat.findIndex((t) => String(t.id) === targetTaskId);

				if (index !== -1) {
					const tehtava = this.tehtavat[index];
					if (tehtava.kertasuoritus) {
						this.tehtavat = this.tehtavat.filter((t) => String(t.id) !== targetTaskId);
						await db.tehtavat.delete(tehtava.id);
						this.updateStateAndSort();
					} else {
						const existingTime = tehtava.edellinenSuoritus
							? parseLocalDate(tehtava.edellinenSuoritus).getTime()
							: -Infinity;
						const incomingTime = parseLocalDate(uusiSuoritus.suoritettu).getTime();

						if (!Number.isNaN(incomingTime) && incomingTime >= existingTime) {
							const updatedTehtavat = [...this.tehtavat];
							updatedTehtavat[index] = {
								...updatedTehtavat[index],
								remainingTime: laskeJaljellaOlevaAika(tehtava, uusiSuoritus.suoritettu),
								edellinenSuoritus: uusiSuoritus.suoritettu
							};
							this.tehtavat = updatedTehtavat;
							await db.tehtavat.update(tehtava.id, { edellinen_suoritus: uusiSuoritus.suoritettu });
							this.updateStateAndSort();
						}
					}
				}
			} else if (payload.eventType === 'UPDATE' || payload.eventType === 'DELETE') {
				await this.fetchAndSyncFromSupabase();
			}
		});

		this.unsubscribeReconnect = onRealtimeReconnect(() => {
			this.fetchAndSyncFromSupabase();
		});
	}

	reset() {
		this.clearMidnightTimer();
		if (typeof window !== 'undefined') {
			document.removeEventListener('visibilitychange', this.handleVisibilityOrFocus);
			window.removeEventListener('focus', this.handleVisibilityOrFocus);
		}
		if (this.unsubscribeTehtavat) {
			this.unsubscribeTehtavat();
			this.unsubscribeTehtavat = null;
		}
		if (this.unsubscribeSuoritukset) {
			this.unsubscribeSuoritukset();
			this.unsubscribeSuoritukset = null;
		}
		if (this.unsubscribeReconnect) {
			this.unsubscribeReconnect();
			this.unsubscribeReconnect = null;
		}
		if (this.unsubscribeResume) {
			this.unsubscribeResume();
			this.unsubscribeResume = null;
		}
		this.tehtavat = [];
		this.tasksWithLessThanOneDay = 0;
		this.syncing = false;
		this.fetchPromise = null;
		this.initialized = false;
		this.updateBadge(0);
	}

	cleanup() {
		this.reset();
		if (this.unsubscribeSync) {
			this.unsubscribeSync();
			this.unsubscribeSync = null;
		}
		if (this.unsubscribeSignOut) {
			this.unsubscribeSignOut();
			this.unsubscribeSignOut = null;
		}
	}
}

export const globalState = new GlobalState();
