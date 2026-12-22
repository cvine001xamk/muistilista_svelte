/**
 * connectivity.svelte.ts — Svelte 5 rune-based online/offline tracker.
 *
 * Integrates window online/offline events, Service Worker Background Sync messages,
 * and pending mutation counter.
 */

import {
	flushSyncQueue,
	getNextRetryDelayMs,
	getPendingCount,
	requestBackgroundSync
} from './syncQueue';

class Connectivity {
	isOnline = $state(typeof navigator !== 'undefined' ? navigator.onLine : true);
	pendingSync = $state(0);
	private resumeListeners = new Set<() => void>();
	private lastResumeNotifyAt = 0;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private retryScheduleSeq = 0;

	private async scheduleRetry() {
		const seq = ++this.retryScheduleSeq;
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		if (!this.isOnline || this.pendingSync <= 0) return;
		if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

		const nextDelay = await getNextRetryDelayMs();
		if (seq !== this.retryScheduleSeq) return;
		if (nextDelay == null || !this.isOnline || this.pendingSync <= 0) return;
		if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

		const delayMs = Math.max(1_000, Math.min(60_000, nextDelay));
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			if (
				this.isOnline &&
				this.pendingSync > 0 &&
				(typeof document === 'undefined' || document.visibilityState !== 'hidden')
			) {
				void this.flushQueue();
			}
		}, delayMs);
	}

	onResumeOrOnline(listener: () => void): () => void {
		this.resumeListeners.add(listener);
		return () => this.resumeListeners.delete(listener);
	}

	private notifyResumeListeners(force = false) {
		const now = Date.now();
		if (!force && now - this.lastResumeNotifyAt < 1500) return;
		this.lastResumeNotifyAt = now;

		for (const listener of this.resumeListeners) {
			try {
				listener();
			} catch (err) {
				console.error('[Connectivity] Error in resume listener:', err);
			}
		}
	}

	constructor() {
		if (typeof window === 'undefined') return;

		window.addEventListener('online', () => this.handleOnline());
		window.addEventListener('offline', () => this.handleOffline());

		const handleResume = () => {
			if (typeof navigator !== 'undefined' && navigator.onLine) {
				this.isOnline = true;
				if (this.pendingSync > 0) {
					this.flushQueue();
				}
				this.notifyResumeListeners();
			}
		};

		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') {
				handleResume();
			} else {
				void this.scheduleRetry();
			}
		});
		window.addEventListener('focus', handleResume);

		// Listen for Service Worker background sync wake-up
		if ('serviceWorker' in navigator) {
			navigator.serviceWorker.addEventListener('message', (event) => {
				if (event.data?.type === 'BACKGROUND_SYNC_TRIGGER') {
					console.log('[Connectivity] Received BACKGROUND_SYNC_TRIGGER from ServiceWorker');
					this.handleOnline();
				}
			});
		}

		// Seed pending count on load, and auto-flush if already online
		getPendingCount().then(async (count) => {
			this.pendingSync = count;
			if (count > 0 && this.isOnline) {
				await this.flushQueue();
			} else {
				this.scheduleRetry();
			}
		});
	}

	async handleOnline() {
		this.isOnline = true;
		console.log('[Connectivity] Online — flushing sync queue…');
		await this.flushQueue();
		this.notifyResumeListeners(true);
	}

	async flushQueue(force = false) {
		try {
			await flushSyncQueue(force);
		} catch (err) {
			console.error('[Connectivity] Error during flushQueue:', err);
		} finally {
			this.pendingSync = await getPendingCount();
			this.scheduleRetry();
		}
	}

	private handleOffline() {
		this.isOnline = false;
		this.scheduleRetry();
		console.log('[Connectivity] Offline');
	}

	/** Call after enqueuing a new mutation to bump the counter, register background sync, and flush immediately if online. */
	async refreshPendingCount() {
		this.pendingSync = await getPendingCount();
		requestBackgroundSync();

		if (this.isOnline && this.pendingSync > 0) {
			void this.flushQueue();
		} else {
			this.scheduleRetry();
		}
	}

	/** Force retry flushing pending mutations (bypasses backoff) */
	async retrySync() {
		if (typeof navigator !== 'undefined' && navigator.onLine) {
			this.isOnline = true;
		}
		await this.flushQueue(true);
	}
}

export const connectivity = new Connectivity();
