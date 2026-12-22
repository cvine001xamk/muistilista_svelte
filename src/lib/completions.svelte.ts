/**
 * completions.svelte.ts — Offline-first store for task completion history.
 *
 * Backed by IndexedDB (Dexie) with optimistic updates, offline mutation queueing,
 * and Supabase synchronization.
 */

import { supabase } from '$lib/supabase';
import { db } from '$lib/db';
import { parseLocalDate } from '$lib';
import {
	enqueueMutation,
	getPendingMutationIds,
	getReconciledTempId,
	isTempId,
	onSyncComplete,
	removePendingInsert,
	updatePendingInsert
} from '$lib/syncQueue';
import { connectivity } from '$lib/connectivity.svelte';
import { authState } from '$lib/auth.svelte';
import { ensureRealtime, onRealtimeReconnect, subscribeTable } from '$lib/realtime';

const MAX_CACHED_COMPLETIONS = 100;

class CompletionsState {
	suoritukset = $state<Suoritus[]>([]);
	initialized = $state(false);
	isLoading = $state(false);
	error = $state<string | null>(null);
	private unsubscribeSuoritukset: (() => void) | null = null;
	private unsubscribeReconnect: (() => void) | null = null;
	private unsubscribeResume: (() => void) | null = null;
	private unsubscribeSync: (() => void) | null = null;
	private unsubscribeSignOut: (() => void) | null = null;
	private fetchPromise: Promise<void> | null = null;

	constructor() {
		this.unsubscribeSync = onSyncComplete((changedTables) => {
			if (!this.initialized) return;
			if (changedTables.has('suoritukset')) {
				this.fetchAndSyncFromSupabase();
			}
		});
		this.unsubscribeSignOut = authState.onSignOut(() => {
			this.reset();
		});
	}

	private sortCompletions(items: Suoritus[]): Suoritus[] {
		return items
			.toSorted((a, b) => {
				const timeA = parseLocalDate(a.suoritettu).getTime();
				const timeB = parseLocalDate(b.suoritettu).getTime();
				const validA = Number.isNaN(timeA) ? 0 : timeA;
				const validB = Number.isNaN(timeB) ? 0 : timeB;
				if (validA !== validB) return validB - validA;
				return String(b.id).localeCompare(String(a.id));
			})
			.slice(0, MAX_CACHED_COMPLETIONS);
	}

	private resyncAndEnsureSubscription() {
		if (!connectivity.isOnline) return;
		ensureRealtime();
		void this.fetchAndSyncFromSupabase();
	}

	async init() {
		if (this.initialized) {
			if (connectivity.isOnline) {
				this.resyncAndEnsureSubscription();
			}
			return;
		}
		this.initialized = true;
		this.isLoading = true;

		// 1. Load cached completions from IndexedDB immediately (instant, <5ms)
		await this.loadFromIDB();

		// 2. Setup real-time updates and wake-up/reconnect listeners
		this.setupSubscription();
		this.unsubscribeResume = connectivity.onResumeOrOnline(() => {
			this.resyncAndEnsureSubscription();
		});

		// 3. Fetch fresh data from Supabase in background without blocking
		if (connectivity.isOnline) {
			await this.fetchAndSyncFromSupabase();
		} else {
			this.isLoading = false;
		}
	}

	async loadFromIDB() {
		try {
			const cached = await db.suoritukset
				.orderBy('suoritettu')
				.reverse()
				.limit(MAX_CACHED_COMPLETIONS)
				.toArray();
			this.suoritukset = cached.length > 0 ? this.sortCompletions(cached) : [];
		} catch (err) {
			console.error('[CompletionsState] Error loading from IDB:', err);
		}
	}

	async fetchAndSyncFromSupabase() {
		if (this.fetchPromise) return this.fetchPromise;

		this.fetchPromise = (async () => {
			this.isLoading = true;
			try {
				const { data, error } = await supabase
					.from('suoritukset')
					.select('*')
					.order('suoritettu', { ascending: false })
					.limit(MAX_CACHED_COMPLETIONS);

				if (error) {
					console.error('[CompletionsState] Error fetching from Supabase:', error);
					return;
				}

				if (!data) return;

				const pendingIds = await getPendingMutationIds('suoritukset');
				const serverIds = new Set<string>();
				const mergedMap = new Map<string, Suoritus>();

				await db.transaction('rw', db.suoritukset, async () => {
					const currentLocal = await db.suoritukset.toArray();
					const localById = new Map<string, Suoritus>(
						currentLocal.map((item) => [String(item.id), item])
					);

					for (const item of data) {
						const strId = String(item.id);
						serverIds.add(strId);
						if (pendingIds.has(item.id) || pendingIds.has(strId)) {
							const localVersion = localById.get(strId);
							if (localVersion) mergedMap.set(strId, localVersion);
							continue;
						}
						await db.suoritukset.put(item);
						mergedMap.set(strId, item);
					}

					// Preserve pending local mutations; prune deleted/stale server rows from IDB
					for (const localItem of currentLocal) {
						const localStrId = String(localItem.id);
						if (serverIds.has(localStrId)) continue;
						if (
							isTempId(localStrId) ||
							pendingIds.has(localItem.id) ||
							pendingIds.has(localStrId)
						) {
							mergedMap.set(localStrId, localItem);
						} else {
							await db.suoritukset.delete(localItem.id);
						}
					}
				});

				// Update $state directly instead of re-reading IndexedDB via loadFromIDB()
				this.suoritukset = this.sortCompletions(Array.from(mergedMap.values()));
			} catch (err) {
				console.error('[CompletionsState] Unexpected fetch error:', err);
			} finally {
				this.isLoading = false;
				this.fetchPromise = null;
			}
		})();

		return this.fetchPromise;
	}

	async updateSuoritus(suoritus: Suoritus, newDateISO: string): Promise<{ error: unknown }> {
		const updatedItem: Suoritus = {
			...suoritus,
			suoritettu: newDateISO
		};

		// 1. Optimistic update (maintain sorted order)
		this.suoritukset = this.sortCompletions(
			this.suoritukset.map((s) => (s.id === suoritus.id ? updatedItem : s))
		);

		// 2. Persist to IDB
		await db.suoritukset.put(updatedItem);

		// 3. Queue for sync (flushed immediately if online)
		const payload = { suoritettu: newDateISO };
		const updatedInQueue = await updatePendingInsert('suoritukset', suoritus.id, payload);
		if (!updatedInQueue) {
			const reconciledId = getReconciledTempId('suoritukset', suoritus.id);
			await enqueueMutation('suoritukset', 'UPDATE', payload, reconciledId ?? suoritus.id);
		}
		await connectivity.refreshPendingCount();
		return { error: null };
	}

	async deleteSuoritus(id: number | string): Promise<{ error: unknown }> {
		// 1. Optimistic delete
		this.suoritukset = this.suoritukset.filter((s) => s.id !== id);

		// 2. Remove from IDB
		await db.suoritukset.delete(id);

		// 3. Queue for sync (flushed immediately if online)
		const removedPending = await removePendingInsert('suoritukset', id);
		if (!removedPending) {
			const reconciledId = getReconciledTempId('suoritukset', id);
			await enqueueMutation('suoritukset', 'DELETE', undefined, reconciledId ?? id);
		}
		await connectivity.refreshPendingCount();
		return { error: null };
	}

	private setupSubscription() {
		this.unsubscribeSuoritukset = subscribeTable('suoritukset', async (payload) => {
			const pendingIds = await getPendingMutationIds('suoritukset');

			switch (payload.eventType) {
				case 'INSERT': {
					const newItem = payload.new as Suoritus;
					const newId = String(newItem.id);
					if (this.suoritukset.some((s) => String(s.id) === newId)) return;

					// Reconcile matching optimistic temp_* row instead of showing a duplicate
					const optimisticMatch = this.suoritukset.find(
						(s) =>
							isTempId(s.id) &&
							String(s.tehtava_id) === String(newItem.tehtava_id) &&
							s.suoritettu === newItem.suoritettu &&
							s.suorittaja === newItem.suorittaja
					);

					if (optimisticMatch) {
						this.suoritukset = this.sortCompletions(
							this.suoritukset.map((s) => (s.id === optimisticMatch.id ? newItem : s))
						);
						await db.suoritukset.delete(optimisticMatch.id);
					} else {
						this.suoritukset = this.sortCompletions([newItem, ...this.suoritukset]);
					}
					await db.suoritukset.put(newItem);
					break;
				}
				case 'UPDATE': {
					const updatedItem = payload.new as Suoritus;
					const updatedId = String(updatedItem.id);
					if (pendingIds.has(updatedItem.id) || pendingIds.has(updatedId)) return;
					const exists = this.suoritukset.some((s) => String(s.id) === updatedId);
					this.suoritukset = this.sortCompletions(
						exists
							? this.suoritukset.map((s) => (String(s.id) === updatedId ? updatedItem : s))
							: [updatedItem, ...this.suoritukset]
					);
					await db.suoritukset.put(updatedItem);
					break;
				}
				case 'DELETE': {
					const oldId = payload.old.id;
					const oldStrId = String(oldId);
					if (pendingIds.has(oldId) || pendingIds.has(oldStrId)) return;
					this.suoritukset = this.suoritukset.filter((s) => String(s.id) !== oldStrId);
					await db.suoritukset.delete(oldId);
					break;
				}
			}
		});

		this.unsubscribeReconnect = onRealtimeReconnect(() => {
			void this.fetchAndSyncFromSupabase();
		});
	}

	reset() {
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
		this.suoritukset = [];
		this.isLoading = false;
		this.error = null;
		this.fetchPromise = null;
		this.initialized = false;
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

export const completionsState = new CompletionsState();

