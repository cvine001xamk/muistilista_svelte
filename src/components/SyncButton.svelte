<script lang="ts">
	let {
		syncing = false,
		onSync,
		label = 'Päivitä tiedot'
	}: {
		syncing?: boolean;
		onSync: () => void | Promise<void>;
		label?: string;
	} = $props();
</script>

<button
	type="button"
	onclick={() => onSync()}
	disabled={syncing}
	aria-label={label}
	title={label}
	class="flex size-10 flex-shrink-0 items-center justify-center rounded-xl border border-white/20 bg-white/15 text-white/90 shadow-sm backdrop-blur-md transition-all hover:border-white/35 hover:bg-white/25 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
>
	<svg
		xmlns="http://www.w3.org/2000/svg"
		class="size-5 {syncing ? 'motion-safe:animate-spin' : ''}"
		fill="none"
		viewBox="0 0 24 24"
		stroke="currentColor"
		stroke-width="2"
		aria-hidden="true"
	>
		<path
			stroke-linecap="round"
			stroke-linejoin="round"
			d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
		/>
	</svg>
</button>
