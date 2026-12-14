/**
 * connectivity.svelte.ts — Svelte 5 rune-based online/offline tracker.
 *
 * Integrates window online/offline events, Service Worker Background Sync messages,
 * and pending mutation counter.
 */

import { flushSyncQueue, getPendingCount, requestBackgroundSync } from './syncQueue';

class Connectivity {
	isOnline = $state(typeof navigator !== 'undefined' ? navigator.onLine : true);
	pendingSync = $state(0);
	private resumeListeners = new Set<() => void>();
	private lastResumeNotifyAt = 0;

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
			}
		});

		// Periodic background safety retry if mutations remain pending while online
		setInterval(() => {
			if (this.isOnline && this.pendingSync > 0) {
				this.flushQueue();
			}
		}, 10000);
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
		}
	}

	private handleOffline() {
		this.isOnline = false;
		console.log('[Connectivity] Offline');
	}

	/** Call after enqueuing a new mutation to bump the counter, register background sync, and flush immediately if online. */
	async refreshPendingCount() {
		this.pendingSync = await getPendingCount();
		requestBackgroundSync();

		if (this.isOnline && this.pendingSync > 0) {
			void this.flushQueue();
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
