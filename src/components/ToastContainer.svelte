<script lang="ts">
	import { toastState, type ToastItem } from '$lib/toast.svelte';
	import { fly } from 'svelte/transition';

	let popoverEl: HTMLDivElement | undefined = $state();

	$effect(() => {
		if (!popoverEl) return;
		if (toastState.toasts.length > 0) {
			if (!popoverEl.matches(':popover-open')) {
				popoverEl.showPopover();
			}
		} else if (popoverEl.matches(':popover-open')) {
			popoverEl.hidePopover();
		}
	});

	async function handleAction(toast: ToastItem) {
		if (toast.onAction) {
			await toast.onAction();
		}
		toastState.dismiss(toast.id);
	}
</script>

<div
	bind:this={popoverEl}
	popover="manual"
	role="region"
	aria-label="Ilmoitukset"
	aria-live="polite"
	class="toast-region fixed bottom-20 left-1/2 m-0 flex w-[90vw] max-w-md -translate-x-1/2 flex-col gap-2 bg-transparent p-0 md:bottom-6 md:right-6 md:left-auto md:translate-x-0"
>
	{#each toastState.toasts as toast (toast.id)}
		<div
			transition:fly={{ y: 20, duration: 250 }}
			class="toast-item flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-slate-900/95 px-4 py-3 text-white shadow-2xl backdrop-blur-md"
		>
			<p class="text-sm font-medium leading-snug">{toast.message}</p>

			<div class="flex flex-shrink-0 items-center gap-2">
				{#if toast.actionLabel}
					<button
						type="button"
						onclick={() => handleAction(toast)}
						class="rounded-lg bg-pink-600 px-3 py-1 text-xs font-bold uppercase tracking-wider text-white transition-all hover:bg-pink-500 active:scale-95"
					>
						{toast.actionLabel}
					</button>
				{/if}

				<button
					type="button"
					onclick={() => toastState.dismiss(toast.id)}
					class="p-1 text-base leading-none text-white/60 hover:text-white"
					aria-label="Sulje ilmoitus"
				>
					✕
				</button>
			</div>
		</div>
	{/each}
</div>

<style>
	.toast-region:not(:popover-open) {
		display: none;
	}

	@media (prefers-reduced-motion: reduce) {
		.toast-item {
			transition: none !important;
			animation: none !important;
		}
	}
</style>

