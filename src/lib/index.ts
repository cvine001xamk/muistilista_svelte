// place files you want to import through the `$lib` alias in this folder.

export function laskeJaljellaOlevaAika(tehtava: Tehtava, edellinenSuoritus: string | null): number {
	const now = new Date();
	const referenceDate = edellinenSuoritus ? new Date(edellinenSuoritus) : new Date(tehtava.created_at);

	const diffInMs = now.getTime() - referenceDate.getTime();
	const diffInDays = diffInMs / (1000 * 60 * 60 * 24);

	return tehtava.suoritusvali - diffInDays;
}
