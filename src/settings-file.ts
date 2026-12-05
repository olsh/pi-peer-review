import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export async function readSettings<T>(
	dir: string,
	name: string,
	parse: (value: unknown) => T,
) {
	try {
		return parse(JSON.parse(await readFile(join(dir, name), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeSettings(dir: string, name: string, value: object) {
	const data = JSON.stringify(value, null, 2);
	await mkdir(dir, { recursive: true });
	const dest = join(dir, name);
	const tmp = dest + randomUUID();
	try {
		await writeFile(tmp, `${data}\n`, { mode: 0o600 });
		await rename(tmp, dest);
	} finally {
		await rm(tmp, { force: true });
	}
}
