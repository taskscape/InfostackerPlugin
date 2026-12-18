import type { Vault } from 'obsidian';
import type { InfostackerClient } from './infostacker';
import { PublicationRemovedError, PublishingError } from './errors';

function waitForRetry(seconds: number, signal: AbortSignal) {
	return new Promise<void>(resolve => {
		const timer = setTimeout(finish, seconds * 1000);
		function finish() {
			clearTimeout(timer);
			signal.removeEventListener('abort', finish);
			resolve();
		}
		signal.addEventListener('abort', finish, { once: true });
	});
}

export function serviceBusy(error: unknown): error is PublishingError {
	return error instanceof PublishingError && (error.status === 429 || error.status === 503);
}

// Background reads share the same bounded retry policy. A second 429/503
// stops the current pass instead of sending a request for every queued file.
export async function withBusyRetry<T>(signal: AbortSignal, work: () => Promise<T>) {
	try {
		return await work();
	} catch (error) {
		if (!serviceBusy(error) || !/^\d+$/.test(error.retryAfter ?? '') || Number(error.retryAfter) > 120) throw error;
		if (signal.aborted) return;
		await waitForRetry(Number(error.retryAfter), signal);
		if (!signal.aborted) return work();
	}
}

// Use the marker itself as the checkpoint. A later startup can finish an
// interrupted pass without rewriting any completed notes or plugin data.
export async function migratePublicationMarkers(client: InfostackerClient, vault: Vault, signal: AbortSignal) {
	let added = 0;
	let deferred = 0;
	const paths = Object.keys(client.data().posts);
	for (const path of paths) {
		if (signal.aborted) break;
		if (!path.toLowerCase().endsWith('.md')) continue;
		try {
			await withBusyRetry(signal, async () => {
				const file = vault.getFileByPath(path);
				if (file && file.path === path && await client.migrateMarker(file, signal)) added++;
			});
		} catch (error) {
			if (error instanceof PublicationRemovedError || signal.aborted) continue;
			deferred++;
			if (serviceBusy(error)) break;
		}
	}
	return { added, deferred };
}
