/**
 * completions.svelte.ts — Offline-first store for task completion history.
 *
 * Backed by IndexedDB (Dexie) with optimistic updates, offline mutation queueing,
 * and Supabase synchronization.
 */

import { supabase } from '$lib/supabase';
import { db } from '$lib/db';
import {
	enqueueMutation,
	getPendingMutationIds,
	getReconciledTempId,
	onSyncComplete,
	removePendingInsert,
	updatePendingInsert
} from '$lib/syncQueue';
import { connectivity } from '$lib/connectivity.svelte';
import { authState } from '$lib/auth.svelte';
import { subscribeTable } from '$lib/realtime';

class CompletionsState {
	suoritukset = $state<Suoritus[]>([]);
	initialized = $state(false);
	isLoading = $state(false);
	error = $state<string | null>(null);
	private unsubscribeSuoritukset: (() => void) | null = null;
	private unsubscribeSync: (() => void) | null = null;
	private unsubscribeSignOut: (() => void) | null = null;

	constructor() {
		this.unsubscribeSync = onSyncComplete(() => {
			if (!this.initialized) return;
			this.fetchAndSyncFromSupabase();
		});
		this.unsubscribeSignOut = authState.onSignOut(() => {
			this.reset();
		});
	}

	async init() {
		if (this.initialized) return;
		this.initialized = true;
		this.isLoading = true;

		// 1. Load cached completions from IndexedDB immediately (instant, <5ms)
		await this.loadFromIDB();

		// 2. Setup real-time updates
		this.setupSubscription();

		// 3. Fetch fresh data from Supabase in background without blocking
		if (connectivity.isOnline) {
			await this.fetchAndSyncFromSupabase();
		} else {
			this.isLoading = false;
		}
	}

	async loadFromIDB() {
		try {
			const cached = await db.suoritukset.orderBy('id').reverse().limit(100).toArray();
			if (cached.length > 0) {
				this.suoritukset = cached;
			}
		} catch (err) {
			console.error('[CompletionsState] Error loading from IDB:', err);
		}
	}

	async fetchAndSyncFromSupabase() {
		this.isLoading = true;
		try {
			const { data, error } = await supabase
				.from('suoritukset')
				.select('*')
				.order('id', { ascending: false })
				.limit(100);

			if (error) {
				console.error('[CompletionsState] Error fetching from Supabase:', error);
				return;
			}

			if (!data) return;

			const pendingIds = await getPendingMutationIds('suoritukset');
			const mergedMap = new Map<number | string, Suoritus>();

			for (const existing of this.suoritukset) {
				if (pendingIds.has(existing.id)) {
					mergedMap.set(existing.id, existing);
				}
			}

			await db.transaction('rw', db.suoritukset, async () => {
				for (const item of data) {
					if (!pendingIds.has(item.id)) {
						await db.suoritukset.put(item);
						mergedMap.set(item.id, item);
					}
				}
			});

			// Update $state directly instead of re-reading IndexedDB via loadFromIDB()
			this.suoritukset = Array.from(mergedMap.values())
				.toSorted((a, b) => {
					const timeDiff = new Date(b.suoritettu).getTime() - new Date(a.suoritettu).getTime();
					if (timeDiff !== 0) return timeDiff;
					return String(b.id).localeCompare(String(a.id));
				})
				.slice(0, 100);
		} catch (err) {
			console.error('[CompletionsState] Unexpected fetch error:', err);
		} finally {
			this.isLoading = false;
		}
	}

	async updateSuoritus(suoritus: Suoritus, newDateISO: string): Promise<{ error: unknown }> {
		const updatedItem: Suoritus = {
			...suoritus,
			suoritettu: newDateISO
		};

		// 1. Optimistic update
		this.suoritukset = this.suoritukset.map((s) => (s.id === suoritus.id ? updatedItem : s));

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
					if (!this.suoritukset.some((s) => s.id === newItem.id)) {
						this.suoritukset = [newItem, ...this.suoritukset];
						await db.suoritukset.put(newItem);
					}
					break;
				}
				case 'UPDATE': {
					const updatedItem = payload.new as Suoritus;
					if (pendingIds.has(updatedItem.id)) return;
					this.suoritukset = this.suoritukset.map((s) =>
						s.id === updatedItem.id ? updatedItem : s
					);
					await db.suoritukset.put(updatedItem);
					break;
				}
				case 'DELETE': {
					const oldId = payload.old.id;
					if (pendingIds.has(oldId)) return;
					this.suoritukset = this.suoritukset.filter((s) => s.id !== oldId);
					await db.suoritukset.delete(oldId);
					break;
				}
			}
		});
	}

	reset() {
		if (this.unsubscribeSuoritukset) {
			this.unsubscribeSuoritukset();
			this.unsubscribeSuoritukset = null;
		}
		this.suoritukset = [];
		this.isLoading = false;
		this.error = null;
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

