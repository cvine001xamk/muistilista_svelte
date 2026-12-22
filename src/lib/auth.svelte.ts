/**
 * auth.svelte.ts — Auth state singleton using Supabase email OTP (6-digit code).
 *
 * Uses a typed OTP code instead of a magic link so the user can sign in
 * directly inside the PWA without switching browsers.
 *
 * Usage:
 *   import { authState } from '$lib/auth.svelte';
 *
 * State is reactive via Svelte 5 runes. Call authState.init() once in layout.
 */

import { supabase } from '$lib/supabase';
import { db } from '$lib/db';
import { teardownRealtime } from '$lib/realtime';
import { clearSyncQueueMemory } from '$lib/syncQueue';
import { connectivity } from '$lib/connectivity.svelte';
import type { Session, User } from '@supabase/supabase-js';

class AuthState {
	session = $state<Session | null>(null);
	user = $derived<User | null>(this.session?.user ?? null);
	displayName = $derived<string>((this.user?.user_metadata?.name as string | undefined) ?? '');
	isLoading = $state(true);
	private initialized = false;
	private authSubscription: { unsubscribe: () => void } | null = null;
	private signOutListeners = new Set<() => void>();
	private clearingLocalData = false;

	/**
	 * Register a listener to be invoked when the user signs out so stores can
	 * reset their in-memory state and tear down subscriptions.
	 */
	onSignOut(listener: () => void): () => void {
		this.signOutListeners.add(listener);
		return () => this.signOutListeners.delete(listener);
	}

	private async clearLocalSessionData() {
		if (this.clearingLocalData) return;
		this.clearingLocalData = true;
		try {
			teardownRealtime();
			for (const listener of this.signOutListeners) {
				try {
					listener();
				} catch (err) {
					console.error('[AuthState] Error in signOut listener:', err);
				}
			}
			clearSyncQueueMemory();
			await db.transaction('rw', db.tehtavat, db.suoritukset, db.ostokset, db.syncQueue, async () => {
				await Promise.all([
					db.tehtavat.clear(),
					db.suoritukset.clear(),
					db.ostokset.clear(),
					db.syncQueue.clear()
				]);
			});
			connectivity.pendingSync = 0;
		} catch (err) {
			console.error('[AuthState] Failed to clear local caches on sign out:', err);
		} finally {
			this.clearingLocalData = false;
		}
	}

	/**
	 * Call once in +layout.svelte $effect. Loads the current session and
	 * subscribes to auth state changes so the UI stays in sync.
	 */
	async init() {
		if (this.initialized) return;
		this.initialized = true;

		const { data } = await supabase.auth.getSession();
		this.session = data.session;
		this.isLoading = false;

		this.authSubscription?.unsubscribe();
		const { data: listenerData } = supabase.auth.onAuthStateChange((event, session) => {
			this.session = session;
			if (event === 'SIGNED_OUT') {
				void this.clearLocalSessionData();
			}
		});
		this.authSubscription = listenerData.subscription;
	}

	cleanup() {
		this.authSubscription?.unsubscribe();
		this.authSubscription = null;
		this.initialized = false;
	}

	/**
	 * Send a 6-digit OTP code to the given email.
	 * No emailRedirectTo → Supabase sends a code, not a clickable link.
	 * Returns { error }.
	 */
	async sendOtp(email: string) {
		const { error } = await supabase.auth.signInWithOtp({ email });
		return { error };
	}

	/**
	 * Verify the 6-digit code the user typed in.
	 * Returns { error }.
	 */
	async verifyOtp(email: string, token: string) {
		const { error } = await supabase.auth.verifyOtp({ email, token, type: 'email' });
		return { error };
	}

	async updateDisplayName(name: string) {
		const trimmed = name.trim().slice(0, 15);
		const { data, error } = await supabase.auth.updateUser({
			data: { name: trimmed }
		});
		if (!error && data.user && this.session) {
			this.session = { ...this.session, user: data.user };
		}
		return { error };
	}

	async signOut() {
		try {
			await supabase.auth.signOut();
		} finally {
			this.session = null;
			await this.clearLocalSessionData();
		}
	}
}

export const authState = new AuthState();
