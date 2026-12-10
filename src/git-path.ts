const gitEscapes: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\x0b",
	'"': '"',
	"\\": "\\",
};

// Git's quotePath=true output is lossless even when a name is not UTF-8.
// A ./ followed by the quoted Git spelling is a distinct selector for those
// names: no repository-relative tree path starts with ./.
export function gitPathSelector(quoted: string): string {
	if (!quoted.startsWith('"')) return quoted;
	const bytes = Buffer.from(
		quoted
			.slice(1, -1)
			.replace(
				/\\([0-7]{3}|[abfnrtv"\\])/g,
				(_match, encoded: string) =>
					gitEscapes[encoded] ??
					String.fromCharCode(Number.parseInt(encoded, 8)),
			),
		"latin1",
	);
	const path = bytes.toString("utf8");
	return bytes.equals(Buffer.from(path)) ? path : `./${quoted}`;
}
