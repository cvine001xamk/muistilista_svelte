/**
 * ostoslista.svelte.ts — Offline-first store for shared shopping list items.
 *
 * Backed by IndexedDB (Dexie) with optimistic updates, offline mutation queueing,
 * and Supabase synchronization.
 */

import { supabase } from '$lib/supabase';
import { db } from '$lib/db';
import {
	createTempId,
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

class OstoslistaState {
	items = $state<Ostos[]>([]);
	initialized = $state(false);
	isLoading = $state(false);
	error = $state<string | null>(null);
	private unsubscribeOstokset: (() => void) | null = null;
	private unsubscribeReconnect: (() => void) | null = null;
	private unsubscribeSync: (() => void) | null = null;
	private unsubscribeResume: (() => void) | null = null;
	private unsubscribeSignOut: (() => void) | null = null;
	private fetchPromise: Promise<void> | null = null;

	constructor() {
		this.unsubscribeSync = onSyncComplete((changedTables) => {
			if (!this.initialized) return;
			if (changedTables.has('ostokset')) {
				this.fetchAndSyncFromSupabase();
			}
		});
		this.unsubscribeSignOut = authState.onSignOut(() => {
			this.reset();
		});
	}

	async init() {
		if (this.initialized) {
			// Already initialized (e.g. navigating back to /ostoslista):
			// ensure Realtime is healthy and catch up on any missed changes.
			if (connectivity.isOnline) {
				this.resyncAndEnsureSubscription();
			}
			return;
		}
		this.initialized = true;

		// 1. Load cached items from IndexedDB immediately (instant, <5ms)
		await this.loadFromIDB();

		// 2. Setup real-time updates and wake-up/reconnect listener
		this.setupSubscription();
		this.unsubscribeResume = connectivity.onResumeOrOnline(() => {
			this.resyncAndEnsureSubscription();
		});

		// 3. Fetch fresh items from Supabase in background without blocking
		if (connectivity.isOnline) {
			this.fetchAndSyncFromSupabase();
		}
	}

	private resyncAndEnsureSubscription() {
		if (!connectivity.isOnline) return;
		ensureRealtime();
		this.fetchAndSyncFromSupabase();
	}

	private sortItems(items: Ostos[]): Ostos[] {
		return items.toSorted((a, b) => {
			const dateA = a.created_at ? new Date(a.created_at).getTime() : 0;
			const dateB = b.created_at ? new Date(b.created_at).getTime() : 0;
			if (dateA !== dateB) return dateB - dateA;
			const idA = parseInt(String(a.id).replace('temp_', ''), 10) || 0;
			const idB = parseInt(String(b.id).replace('temp_', ''), 10) || 0;
			return idB - idA;
		});
	}

	async loadFromIDB() {
		try {
			const cached = await db.ostokset.toArray();
			if (cached.length > 0) {
				const normalized: Ostos[] = cached.map((item) => ({
					...item,
					id: String(item.id),
					completed: Boolean(item.completed)
				}));
				this.items = this.sortItems(normalized);
			} else {
				this.items = [];
			}
		} catch (err) {
			console.error('[OstoslistaState] Error loading from IDB:', err);
		}
	}

	async fetchAndSyncFromSupabase() {
		if (this.fetchPromise) return this.fetchPromise;

		this.fetchPromise = (async () => {
			this.isLoading = true;
			try {
				// Supabase ostokset schema: id (int), nimi (text), completed (boolean), created_at (timestamptz)
				const { data, error } = await supabase
					.from('ostokset')
					.select('*')
					.order('created_at', { ascending: false });

				if (error) {
					console.error('[OstoslistaState] Error fetching from Supabase:', error);
					return;
				}

				if (!data) return;

				const pendingIds = await getPendingMutationIds('ostokset');
				const serverIds = new Set<string>();
				const mergedItems: Ostos[] = [];

				await db.transaction('rw', db.ostokset, async () => {
					const currentLocal = await db.ostokset.toArray();
					const localById = new Map<string, Ostos>(
						currentLocal.map((item) => [
							String(item.id),
							{ ...item, id: String(item.id), completed: Boolean(item.completed) }
						])
					);

					for (const serverItem of data) {
						const strId = String(serverItem.id);
						serverIds.add(strId);
						if (pendingIds.has(strId) || pendingIds.has(serverItem.id)) {
							const localVersion = localById.get(strId);
							if (localVersion) mergedItems.push(localVersion);
							continue; // Preserve local uncommitted edits
						}
						const ostosItem: Ostos = {
							id: strId,
							nimi: serverItem.nimi,
							maara: serverItem.maara ?? null,
							completed: serverItem.completed ?? false,
							created_at: serverItem.created_at
						};
						await db.ostokset.put(ostosItem);
						mergedItems.push(ostosItem);
					}

					// Clean up deleted items from local store (ignore pending temp items)
					for (const localItem of currentLocal) {
						const localStrId = String(localItem.id);
						if (serverIds.has(localStrId)) continue;
						if (
							isTempId(localStrId) ||
							pendingIds.has(localItem.id) ||
							pendingIds.has(localStrId)
						) {
							const normalized = localById.get(localStrId);
							if (normalized) mergedItems.push(normalized);
						} else {
							await db.ostokset.delete(localItem.id);
						}
					}
				});

				// Update $state directly instead of re-reading IndexedDB via loadFromIDB()
				this.items = this.sortItems(mergedItems);
			} catch (err) {
				console.error('[OstoslistaState] Unexpected fetch error:', err);
			} finally {
				this.isLoading = false;
				this.fetchPromise = null;
			}
		})();

		return this.fetchPromise;
	}

	async addItem(nimi: string, maara?: string): Promise<{ error: unknown }> {
		const tempId = createTempId();
		const now = new Date().toISOString();
		const trimmedMaara = maara?.trim() || null;
		const newItem: Ostos = {
			id: tempId,
			nimi,
			maara: trimmedMaara,
			completed: false,
			created_at: now
		};

		// 1. Optimistic update
		this.items = [newItem, ...this.items];

		// 2. Persist to IDB
		await db.ostokset.put(newItem);

		const payload = { nimi, maara: trimmedMaara, completed: false };

		// 3. Queue for sync (flushed immediately if online)
		await enqueueMutation('ostokset', 'INSERT', payload, undefined, tempId);
		await connectivity.refreshPendingCount();
		return { error: null };
	}

	private async syncUpdate(item: Ostos, payload: Record<string, unknown>): Promise<void> {
		let targetId = String(item.id);
		if (isTempId(targetId)) {
			const updatedInQueue = await updatePendingInsert('ostokset', targetId, payload);
			if (updatedInQueue) {
				await connectivity.refreshPendingCount();
				return;
			}
			const reconciledId = getReconciledTempId('ostokset', targetId);
			if (reconciledId) {
				targetId = reconciledId;
				const reconciled = { ...item, id: targetId };
				await db.ostokset.delete(item.id);
				await db.ostokset.put(reconciled);
				this.items = this.items.map((i) =>
					i.id === item.id || i.id === targetId ? reconciled : i
				);
			}
			// If reconciledId is null, INSERT is in flight — enqueue UPDATE with tempId so flushSyncQueue resolves it.
		}

		await enqueueMutation('ostokset', 'UPDATE', payload, targetId);
		await connectivity.refreshPendingCount();
	}

	async clearCompleted(): Promise<void> {
		const completedItems = this.items.filter((i) => i.completed);
		if (completedItems.length === 0) return;

		// 1. Optimistic remove
		this.items = this.items.filter((i) => !i.completed);

		// 2. Persist to IDB and queue deletions
		for (const item of completedItems) {
			await db.ostokset.delete(item.id);
			let targetId = String(item.id);
			if (isTempId(targetId)) {
				const removed = await removePendingInsert('ostokset', targetId);
				if (removed) continue;
				const reconciledId = getReconciledTempId('ostokset', targetId);
				if (reconciledId) {
					targetId = reconciledId;
					await db.ostokset.delete(targetId);
				}
				// If reconciledId is null, INSERT is in flight — enqueue DELETE with tempId so flushSyncQueue resolves it.
			}
			await enqueueMutation('ostokset', 'DELETE', undefined, targetId);
		}
		await connectivity.refreshPendingCount();
	}

	async toggleCompleted(item: Ostos): Promise<{ error: unknown }> {
		const newCompleted = !item.completed;
		const updatedItem: Ostos = {
			...item,
			completed: newCompleted
		};

		// 1. Optimistic update
		this.items = this.items.map((i) => (i.id === item.id ? updatedItem : i));

		// 2. Persist to IDB
		await db.ostokset.put(updatedItem);

		// 3. Queue for sync (flushed immediately if online)
		await this.syncUpdate(updatedItem, { completed: newCompleted });
		return { error: null };
	}

	async updateItem(item: Ostos): Promise<{ error: unknown }> {
		// 1. Optimistic update
		this.items = this.items.map((i) => (i.id === item.id ? item : i));

		// 2. Persist to IDB
		await db.ostokset.put(item);

		// 3. Queue for sync (flushed immediately if online)
		const payload = { nimi: item.nimi, maara: item.maara ?? null, completed: item.completed };
		await this.syncUpdate(item, payload);
		return { error: null };
	}

	async removeItem(id: string): Promise<{ error: unknown }> {
		// 1. Optimistic remove
		this.items = this.items.filter((i) => i.id !== id);

		// 2. Remove from IDB
		await db.ostokset.delete(id);

		let targetId = String(id);
		if (isTempId(targetId)) {
			const removed = await removePendingInsert('ostokset', targetId);
			if (removed) {
				await connectivity.refreshPendingCount();
				return { error: null };
			}
			const reconciledId = getReconciledTempId('ostokset', targetId);
			if (reconciledId) {
				targetId = reconciledId;
				await db.ostokset.delete(targetId);
				this.items = this.items.filter((i) => i.id !== targetId);
			}
			// If reconciledId is null, INSERT is in flight — enqueue DELETE with tempId so flushSyncQueue resolves it.
		}

		await enqueueMutation('ostokset', 'DELETE', undefined, targetId);
		await connectivity.refreshPendingCount();
		return { error: null };
	}

	private setupSubscription() {
		this.unsubscribeOstokset = subscribeTable('ostokset', async (payload) => {
			const pendingIds = await getPendingMutationIds('ostokset');

			switch (payload.eventType) {
				case 'INSERT': {
					const newItem = payload.new as any;
					const strId = String(newItem.id);
					if (!this.items.some((i) => i.id === strId)) {
						const ostos: Ostos = {
							id: strId,
							nimi: newItem.nimi,
							maara: newItem.maara ?? null,
							completed: newItem.completed ?? (newItem.hinta === 1),
							created_at: newItem.created_at
						};
						this.items = [ostos, ...this.items];
						await db.ostokset.put(ostos);
					}
					break;
				}
				case 'UPDATE': {
					const updatedItem = payload.new as any;
					const strId = String(updatedItem.id);
					if (pendingIds.has(strId) || pendingIds.has(updatedItem.id)) return;
					const ostos: Ostos = {
						id: strId,
						nimi: updatedItem.nimi,
						maara: updatedItem.maara ?? null,
						completed: updatedItem.completed ?? (updatedItem.hinta === 1),
						created_at: updatedItem.created_at
					};
					if (this.items.some((i) => i.id === strId)) {
						this.items = this.items.map((i) => (i.id === strId ? ostos : i));
					} else {
						this.items = [ostos, ...this.items];
					}
					await db.ostokset.put(ostos);
					break;
				}
				case 'DELETE': {
					const oldId = String(payload.old?.id);
					if (pendingIds.has(oldId) || pendingIds.has(payload.old?.id)) return;
					this.items = this.items.filter((i) => i.id !== oldId);
					await db.ostokset.delete(oldId);
					break;
				}
			}
		});

		this.unsubscribeReconnect = onRealtimeReconnect(() => {
			this.fetchAndSyncFromSupabase();
		});
	}

	reset() {
		if (this.unsubscribeOstokset) {
			this.unsubscribeOstokset();
			this.unsubscribeOstokset = null;
		}
		if (this.unsubscribeReconnect) {
			this.unsubscribeReconnect();
			this.unsubscribeReconnect = null;
		}
		if (this.unsubscribeResume) {
			this.unsubscribeResume();
			this.unsubscribeResume = null;
		}
		this.items = [];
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

export const ostoslistaState = new OstoslistaState();

