/**
 * realtime.ts — Single multiplexed Supabase Realtime channel for all app tables.
 *
 * Avoids duplicate WebSocket channels (previously 3 separate channels with
 * `suoritukset` subscribed twice).
 */

import { supabase } from '$lib/supabase';
import type { RealtimeChannel, RealtimePostgresChangesPayload } from '@supabase/supabase-js';

export type RealtimeTable = 'tehtavat' | 'suoritukset' | 'ostokset';
export type TableChangePayload = RealtimePostgresChangesPayload<Record<string, any>>;
export type TableChangeHandler = (payload: TableChangePayload) => void | Promise<void>;

const tableHandlers: Record<RealtimeTable, Set<TableChangeHandler>> = {
	tehtavat: new Set(),
	suoritukset: new Set(),
	ostokset: new Set()
};

const reconnectHandlers = new Set<() => void>();

let channel: RealtimeChannel | null = null;
let channelBroken = false;
let hasSubscribedOnce = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;

const MAX_RECONNECT_DELAY_MS = 30_000;
const BASE_RECONNECT_DELAY_MS = 2_000;

function clearReconnectTimer(): void {
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
}

function scheduleReconnect(): void {
	if (reconnectTimer) return;
	if (typeof navigator !== 'undefined' && !navigator.onLine) return;
	if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

	const delayMs = Math.min(
		MAX_RECONNECT_DELAY_MS,
		BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts)
	);
	reconnectAttempts += 1;

	console.log(`[Realtime] Scheduling reconnect attempt ${reconnectAttempts} in ${delayMs}ms`);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		if (channelBroken && (typeof navigator === 'undefined' || navigator.onLine)) {
			ensureRealtime();
		}
	}, delayMs);
}

function dispatch(table: RealtimeTable, payload: TableChangePayload) {
	for (const handler of tableHandlers[table]) {
		try {
			void handler(payload);
		} catch (err) {
			console.error(`[Realtime] Error in ${table} handler:`, err);
		}
	}
}

export function ensureRealtime(): void {
	if (channel && !channelBroken) return;

	clearReconnectTimer();
	if (channel) {
		supabase.removeChannel(channel);
		channel = null;
	}
	channelBroken = false;

	channel = supabase
		.channel('muistilista-realtime')
		.on('postgres_changes', { event: '*', schema: 'public', table: 'tehtavat' }, (payload) => {
			dispatch('tehtavat', payload);
		})
		.on('postgres_changes', { event: '*', schema: 'public', table: 'suoritukset' }, (payload) => {
			dispatch('suoritukset', payload);
		})
		.on('postgres_changes', { event: '*', schema: 'public', table: 'ostokset' }, (payload) => {
			dispatch('ostokset', payload);
		})
		.subscribe((status, err) => {
			if (err) {
				console.error('[Realtime] Subscription error:', err);
			}
			if (status === 'SUBSCRIBED') {
				reconnectAttempts = 0;
				clearReconnectTimer();
				if (hasSubscribedOnce) {
					for (const handler of reconnectHandlers) {
						try {
							handler();
						} catch (handlerErr) {
							console.error('[Realtime] Error in reconnect handler:', handlerErr);
						}
					}
				}
				hasSubscribedOnce = true;
				channelBroken = false;
			} else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
				console.warn('[Realtime] Channel state:', status);
				channelBroken = true;
				scheduleReconnect();
			}
		});
}

export function subscribeTable(table: RealtimeTable, handler: TableChangeHandler): () => void {
	tableHandlers[table].add(handler);
	ensureRealtime();
	return () => {
		tableHandlers[table].delete(handler);
	};
}

export function teardownRealtime(): void {
	clearReconnectTimer();
	reconnectAttempts = 0;
	if (channel) {
		supabase.removeChannel(channel);
		channel = null;
	}
	channelBroken = false;
	hasSubscribedOnce = false;
}

export function onRealtimeReconnect(handler: () => void): () => void {
	reconnectHandlers.add(handler);
	return () => {
		reconnectHandlers.delete(handler);
	};
}
