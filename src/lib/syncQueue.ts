/**
 * syncQueue.ts — Offline sync queue processor with conflict detection & ID reconciliation.
 *
 * Queues mutations when offline and replays them against Supabase
 * when connectivity is restored.
 */

import { db, type SyncQueueEntry, type SyncOperation, type SyncTable } from './db';
import { supabase } from './supabase';

const MAX_ATTEMPTS = 100;
const lastAttemptMap = new Map<number, number>();
const reconciledTempIds = new Map<string, string>();
let inFlightEntryId: number | null = null;
let tempSeq = 0;

export function clearSyncQueueMemory(): void {
	lastAttemptMap.clear();
	reconciledTempIds.clear();
	inFlightEntryId = null;
}

export function createTempId(): string {
	return `temp_${Date.now()}_${++tempSeq}`;
}

export function isTempId(id: unknown): boolean {
	return typeof id === 'string' && id.startsWith('temp_');
}

export function getReconciledTempId(table: SyncTable, tempId: number | string): string | null {
	return reconciledTempIds.get(`${table}:${tempId}`) ?? null;
}

function recordReconciledTempId(table: SyncTable, tempId: number | string, serverId: string) {
	if (reconciledTempIds.size >= 200) {
		const oldestKey = reconciledTempIds.keys().next().value;
		if (oldestKey !== undefined) reconciledTempIds.delete(oldestKey);
	}
	reconciledTempIds.set(`${table}:${tempId}`, serverId);
}

type SyncListener = (changedTables: ReadonlySet<SyncTable>) => void | Promise<void>;
const syncListeners = new Set<SyncListener>();

export function onSyncComplete(listener: SyncListener): () => void {
	syncListeners.add(listener);
	return () => syncListeners.delete(listener);
}

function notifySyncListeners(changedTables: ReadonlySet<SyncTable>) {
	if (changedTables.size === 0) return;
	for (const listener of syncListeners) {
		try {
			listener(changedTables);
		} catch (err) {
			console.error('[SyncQueue] Error in sync listener:', err);
		}
	}
}

// ----------------------------------------------------------------
// Enqueue a mutation
// ----------------------------------------------------------------
export async function enqueueMutation(
	table: SyncTable,
	operation: SyncOperation,
	payload?: Record<string, unknown>,
	recordId?: number | string,
	tempId?: number | string
): Promise<void> {
	if (recordId != null && (operation === 'UPDATE' || operation === 'DELETE')) {
		const existing = await db.syncQueue.where('recordId').equals(recordId).toArray();
		const matchingUpdates = existing.filter(
			(e) => e.table === table && e.operation === 'UPDATE' && e.id != null
		);

		if (operation === 'UPDATE' && matchingUpdates.length > 0) {
			// Coalesce into the latest queued UPDATE for this record
			const latest = matchingUpdates[matchingUpdates.length - 1];
			await db.syncQueue.update(latest.id!, {
				payload: { ...(latest.payload || {}), ...(payload || {}) },
				attempts: 0
			});
			lastAttemptMap.delete(latest.id!);
			requestBackgroundSync();
			return;
		}

		if (operation === 'DELETE' && matchingUpdates.length > 0) {
			// Prior pending UPDATEs are superseded by DELETE
			for (const u of matchingUpdates) {
				await db.syncQueue.delete(u.id!);
				lastAttemptMap.delete(u.id!);
			}
		}
	}

	await db.syncQueue.add({
		createdAt: new Date().toISOString(),
		table,
		operation,
		payload,
		recordId,
		tempId,
		attempts: 0
	});

	// Trigger Background Sync if available
	requestBackgroundSync();
}

/**
 * Update the payload of a queued INSERT (identified by tempId) before it is flushed.
 * Returns true if a matching queued INSERT was found and updated.
 */
export async function updatePendingInsert(
	table: SyncTable,
	tempId: number | string,
	patch: Record<string, unknown>
): Promise<boolean> {
	const entries = await db.syncQueue.where('tempId').equals(tempId).toArray();
	const target = entries.find(
		(e) => e.table === table && e.operation === 'INSERT' && e.id != null && e.id !== inFlightEntryId
	);
	if (!target || target.id == null) return false;

	await db.syncQueue.update(target.id, {
		payload: { ...(target.payload || {}), ...patch }
	});
	return true;
}

/**
 * Remove a queued INSERT (identified by tempId) if the user deleted the item before it synced.
 * Returns true if a matching queued INSERT was found and removed.
 */
export async function removePendingInsert(
	table: SyncTable,
	tempId: number | string
): Promise<boolean> {
	const entries = await db.syncQueue.where('tempId').equals(tempId).toArray();
	const target = entries.find(
		(e) => e.table === table && e.operation === 'INSERT' && e.id != null && e.id !== inFlightEntryId
	);
	if (!target || target.id == null) return false;

	await db.syncQueue.delete(target.id);
	lastAttemptMap.delete(target.id);
	return true;
}

/**
 * Remove a queued DELETE (identified by recordId) if the user undid a deletion before it synced.
 * Returns true if a matching non-in-flight queued DELETE was found and removed.
 */
export async function removePendingDelete(
	table: SyncTable,
	recordId: number | string
): Promise<boolean> {
	const entries = await db.syncQueue.where('recordId').equals(recordId).toArray();
	const target = entries.find(
		(e) => e.table === table && e.operation === 'DELETE' && e.id != null && e.id !== inFlightEntryId
	);
	if (!target || target.id == null) return false;

	await db.syncQueue.delete(target.id);
	lastAttemptMap.delete(target.id);
	return true;
}
// ----------------------------------------------------------------
// Conflict detection: get IDs of records with pending mutations
// ----------------------------------------------------------------
export async function getPendingMutationIds(table: SyncTable): Promise<Set<number | string>> {
	const entries = await db.syncQueue.where('table').equals(table).toArray();
	const ids = new Set<number | string>();
	for (const entry of entries) {
		if (entry.recordId != null) ids.add(entry.recordId);
		if (entry.tempId != null) ids.add(entry.tempId);
	}
	return ids;
}

// ----------------------------------------------------------------
// Replay the queue — call this when going online or upon background sync
// ----------------------------------------------------------------
let isFlushing = false;
let pendingFlush = false;
let pendingForce = false;

export async function flushSyncQueue(force = false): Promise<void> {
	if (isFlushing) {
		pendingFlush = true;
		if (force) pendingForce = true;
		return;
	}
	isFlushing = true;
	let currentForce = force;

	try {
		do {
			pendingFlush = false;
			pendingForce = false;

			const entries = await db.syncQueue.orderBy('id').toArray();
			if (entries.length === 0) break;

			console.log(`[SyncQueue] Flushing ${entries.length} queued mutation(s)…`);

			const changedTables = new Set<SyncTable>();
			let deferredAny = false;
			let reconciledAny = false;
			const blockedRecords = new Set<string>();
			const pendingInsertKeys = new Set<string>();
			for (const entry of entries) {
				if (entry.operation === 'INSERT' && entry.tempId != null) {
					pendingInsertKeys.add(`${entry.table}:${entry.tempId}`);
				}
			}

			for (const entry of entries) {
				const recordKey =
					entry.recordId != null
						? `${entry.table}:${entry.recordId}`
						: entry.tempId != null
							? `${entry.table}:${entry.tempId}`
							: null;

				// Preserve causal order per record: if an earlier mutation on this record failed or is backed off, skip later ones
				if (recordKey && blockedRecords.has(recordKey)) {
					continue;
				}

				// Exponential backoff for retries (10s, 20s, 40s, capped at 60s), unless forced by user
				if (!currentForce && entry.attempts > 0 && entry.id != null) {
					const last = lastAttemptMap.get(entry.id) ?? 0;
					const backoffMs = Math.min(60_000, 10_000 * Math.pow(2, entry.attempts - 1));
					if (Date.now() - last < backoffMs) {
						if (recordKey) blockedRecords.add(recordKey);
						continue;
					}
				}

				if (entry.id != null) {
					lastAttemptMap.set(entry.id, Date.now());
				}

				inFlightEntryId = entry.id ?? null;
				let result: ReplayResult;
				try {
					result = await replayEntry(entry, pendingInsertKeys);
				} finally {
					inFlightEntryId = null;
				}

				if (result === 'ok' || result === 'discard') {
					await db.syncQueue.delete(entry.id!);
					if (entry.id != null) lastAttemptMap.delete(entry.id);
					if (entry.operation === 'INSERT' && entry.tempId != null) {
						pendingInsertKeys.delete(`${entry.table}:${entry.tempId}`);
						if (result === 'ok') {
							reconciledAny = true;
						}
					}
					changedTables.add(entry.table);
				} else if (result === 'defer') {
					deferredAny = true;
					if (recordKey) blockedRecords.add(recordKey);
				} else {
					if (recordKey) blockedRecords.add(recordKey);
					// Increment attempts; if too many, abandon
					if (entry.attempts + 1 >= MAX_ATTEMPTS) {
						console.warn('[SyncQueue] Max attempts reached, discarding entry:', entry);
						await db.syncQueue.delete(entry.id!);
						if (entry.id != null) lastAttemptMap.delete(entry.id);
						if (entry.operation === 'INSERT' && entry.tempId != null) {
							pendingInsertKeys.delete(`${entry.table}:${entry.tempId}`);
						}
						changedTables.add(entry.table);
					} else {
						await db.syncQueue.update(entry.id!, { attempts: entry.attempts + 1 });
					}
				}
			}

			if (deferredAny && reconciledAny) {
				pendingFlush = true;
			}

			if (changedTables.size > 0) {
				notifySyncListeners(changedTables);
			}

			currentForce = pendingForce;
		} while (pendingFlush);
	} finally {
		inFlightEntryId = null;
		isFlushing = false;
	}
}

// ----------------------------------------------------------------
// Replay a single queue entry
// ----------------------------------------------------------------
type ReplayResult = 'ok' | 'defer' | 'retry' | 'discard';

async function replayEntry(
	entry: SyncQueueEntry,
	pendingInsertKeys: Set<string>
): Promise<ReplayResult> {
	try {
		let error: unknown = null;

		if (entry.operation === 'INSERT') {
			let payload = { ...(entry.payload || {}) };

			if (entry.table === 'suoritukset' && isTempId(payload.tehtava_id)) {
				const tempTaskId = String(payload.tehtava_id);
				const resolvedTaskId = getReconciledTempId('tehtavat', tempTaskId);
				if (resolvedTaskId != null) {
					payload.tehtava_id = resolvedTaskId;
				} else if (pendingInsertKeys.has(`tehtavat:${tempTaskId}`)) {
					return 'defer';
				} else {
					console.warn('[SyncQueue] Unresolvable temp tehtava_id, discarding completion:', entry);
					return 'discard';
				}
			}

			if (entry.table === 'ostokset') {
				const hasCompleted = (payload as any).completed !== undefined;
				payload = {
					nimi: (payload as any).nimi ?? '',
					maara: (payload as any).maara ?? null,
					completed: hasCompleted ? (payload as any).completed : false
				};
			}

			const { data, error: insertError } = await supabase
				.from(entry.table)
				.insert(payload as any)
				.select();

			error = insertError;

			// If we had a temporary local ID, reconcile it with the server ID in IndexedDB
			if (!insertError && data && data.length > 0 && entry.tempId != null) {
				const inserted = data[0];
				recordReconciledTempId(entry.table, entry.tempId, String(inserted.id));
				if (entry.table === 'tehtavat') {
					await db.tehtavat.delete(entry.tempId);
					await db.tehtavat.put(inserted as Tehtava);
					await db.suoritukset
						.where('tehtava_id')
						.equals(entry.tempId)
						.modify({ tehtava_id: inserted.id });
				} else if (entry.table === 'suoritukset') {
					await db.suoritukset.delete(entry.tempId);
					await db.suoritukset.put(inserted as Suoritus);
				} else if (entry.table === 'ostokset') {
					await db.ostokset.delete(String(entry.tempId));
					const syncedItem: Ostos = {
						id: String(inserted.id),
						nimi: inserted.nimi,
						maara: inserted.maara ?? null,
						completed: inserted.completed ?? false,
						created_at: inserted.created_at
					};
					await db.ostokset.put(syncedItem);
				}
			}
		} else if (entry.operation === 'UPDATE') {
			if (entry.recordId == null) {
				return 'discard';
			}

			let targetId: number | string = entry.recordId;
			if (isTempId(targetId)) {
				const resolvedId = getReconciledTempId(entry.table, targetId);
				if (resolvedId != null) {
					targetId = resolvedId;
				} else if (pendingInsertKeys.has(`${entry.table}:${targetId}`)) {
					return 'defer';
				} else {
					console.warn('[SyncQueue] Unresolvable temp recordId, discarding UPDATE:', entry);
					return 'discard';
				}
			}

			let payload = { ...(entry.payload || {}) };

			if (entry.table === 'ostokset') {
				payload = {
					...((payload as any).nimi !== undefined ? { nimi: (payload as any).nimi } : {}),
					...((payload as any).maara !== undefined ? { maara: (payload as any).maara } : {}),
					...((payload as any).completed !== undefined ? { completed: (payload as any).completed } : {})
				};
			}

			const result = await supabase
				.from(entry.table)
				.update(payload as any)
				.eq('id', targetId);
			error = result.error;
		} else if (entry.operation === 'DELETE') {
			if (entry.recordId == null) {
				return 'discard';
			}

			let targetId: number | string = entry.recordId;
			if (isTempId(targetId)) {
				const resolvedId = getReconciledTempId(entry.table, targetId);
				if (resolvedId != null) {
					targetId = resolvedId;
				} else if (pendingInsertKeys.has(`${entry.table}:${targetId}`)) {
					return 'defer';
				} else {
					console.warn('[SyncQueue] Unresolvable temp recordId, discarding DELETE:', entry);
					return 'discard';
				}
			}

			const result = await supabase.from(entry.table).delete().eq('id', targetId);
			error = result.error;
		}

		if (error) {
			console.error('[SyncQueue] Replay failed for entry:', entry, error);
			// If PostgREST reports column missing or bad request, don't keep retrying forever
			const status = (error as any)?.status;
			const code = (error as any)?.code;
			if (status === 400 || code === 'PGRST204' || code === '42703' || code === '22P02') {
				console.warn('[SyncQueue] Schema or syntax error in entry, discarding unrecoverable mutation:', entry);
				return 'discard';
			}
			return 'retry';
		}

		return 'ok';
	} catch (err) {
		console.error('[SyncQueue] Unexpected error replaying entry:', entry, err);
		return 'retry';
	}
}

// ----------------------------------------------------------------
// Get the number of pending queue entries (for UI badge)
// ----------------------------------------------------------------
export async function getPendingCount(): Promise<number> {
	return db.syncQueue.count();
}

/**
 * Returns milliseconds until the earliest queued mutation is eligible to retry,
 * or null if the queue is empty.
 */
export async function getNextRetryDelayMs(): Promise<number | null> {
	const entries = await db.syncQueue.orderBy('id').toArray();
	if (entries.length === 0) return null;

	const now = Date.now();
	let minRemaining = Infinity;

	for (const entry of entries) {
		if (entry.attempts === 0) {
			return 0;
		}
		const last = entry.id != null ? (lastAttemptMap.get(entry.id) ?? 0) : 0;
		const backoffMs = Math.min(60_000, 10_000 * Math.pow(2, entry.attempts - 1));
		const remaining = Math.max(0, backoffMs - (now - last));
		if (remaining < minRemaining) {
			minRemaining = remaining;
		}
	}

	return Number.isFinite(minRemaining) ? minRemaining : null;
}

// ----------------------------------------------------------------
// Background Sync API integration
// ----------------------------------------------------------------
export function requestBackgroundSync(): void {
	if (typeof window === 'undefined') return;

	if ('serviceWorker' in navigator && 'SyncManager' in window) {
		navigator.serviceWorker.ready
			.then((registration: any) => {
				if (registration.sync) {
					return registration.sync.register('sync-mutations');
				}
			})
			.catch((err) => {
				console.warn('[SyncQueue] Background sync registration failed, falling back:', err);
			});
	}
}
