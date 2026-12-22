// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	namespace App {
		// interface Error {}
		// interface Locals {}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}

	interface Tehtava {
		id: number | string;
		nimi: string;
		suoritusvali: number;
		kertasuoritus: boolean;
		created_at: string;
		/** Stored in IDB alongside the task for offline enrichment */
		edellinen_suoritus?: string | null;
	}

	interface Suoritus {
		id: number | string;
		suoritettu: string;
		tehtava_id: number | string;
		suorittaja?: string | null;
		tehtava_nimi: string;
	}

	interface Ostos {
		id: string;
		nimi: string;
		maara?: string | null;
		completed: boolean;
		created_at?: string;
	}

	type EnrichedTehtava = Tehtava & {
		remainingTime: number;
		edellinenSuoritus: string | null;
	};
}

export {};
