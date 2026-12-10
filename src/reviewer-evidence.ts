const cacheChars = 32 * 1024 * 1024;
const cacheEntries = 16;

export class ReviewEvidence {
	private failures = new Set<string>();
	private pending = new Map<string, Promise<string>>();
	private patches = new Map<string, string>();
	private chars = 0;

	async read<T>(key: string, load: () => Promise<T>): Promise<T> {
		try {
			const value = await load();
			this.failures.delete(key);
			return value;
		} catch (error) {
			this.failures.add(key);
			throw error;
		}
	}

	patch(key: string, load: () => Promise<string>): Promise<string> {
		const cached = this.patches.get(key);
		if (cached !== undefined) {
			this.patches.delete(key);
			this.patches.set(key, cached);
			return Promise.resolve(cached);
		}
		const pending = this.pending.get(key);
		if (pending) return pending;
		const loaded = this.read(key, load)
			.then((text) => {
				if (text.length > cacheChars) return text;
				this.patches.set(key, text);
				this.chars += text.length;
				for (const [oldKey, oldText] of this.patches) {
					if (this.chars <= cacheChars && this.patches.size <= cacheEntries)
						break;
					this.patches.delete(oldKey);
					this.chars -= oldText.length;
				}
				return text;
			})
			.finally(() => this.pending.delete(key));
		this.pending.set(key, loaded);
		return loaded;
	}

	assertAvailable() {
		if (this.failures.size)
			throw new Error(
				"Reviewer could not obtain requested Git evidence. Check for missing objects, permissions, or Git output limits before retrying.",
			);
	}
}
