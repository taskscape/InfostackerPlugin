import { TFile, type Plugin, type TAbstractFile } from 'obsidian';
import type { InfostackerClient } from './infostacker';
import { PublicationMarkerError, PublicationRemovedError } from './errors';
import { serviceBusy, withBusyRetry } from './migration';

// Register after layout readiness so the initial vault load doesn't also
// enqueue a create event for every file. Favor open and recently synced notes.
export function watchPublications(plugin: Plugin, client: InfostackerClient, signal: AbortSignal,
	onFailure: () => void) {
	const { vault, workspace } = plugin.app;
	const backlog = new Set(vault.getMarkdownFiles());
	const remaining = backlog.values();
	const changed = new Set<TFile>();
	const failed = new Set<TFile>();
	let worker: Promise<void> | undefined;
	let notified = false;

	function reportFailure() {
		if (!notified && !signal.aborted) {
			notified = true;
			onFailure();
		}
	}

	async function drain() {
		try {
			while (!signal.aborted && (changed.size || backlog.size)) {
				const file = (changed.size ? changed.values() : remaining).next().value;
				changed.delete(file);
				backlog.delete(file);
				failed.delete(file);
				try {
					await withBusyRetry(signal, () => client.recognizeMarker(file, signal));
				} catch (error) {
					if (error instanceof PublicationRemovedError || error instanceof PublicationMarkerError) continue;
					failed.add(file);
					reportFailure();
					if (serviceBusy(error)) return;
				}
			}
		} finally {
			worker = undefined;
		}
	}

	function enqueue(file: TAbstractFile | null) {
		if (signal.aborted) return;
		if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
			backlog.delete(file);
			changed.add(file);
		}
		return worker ??= Promise.resolve().then(drain).catch(reportFailure);
	}

	plugin.registerEvent(vault.on('create', enqueue));
	plugin.registerEvent(vault.on('modify', enqueue));
	plugin.registerEvent(vault.on('rename', enqueue));
	plugin.registerEvent(workspace.on('file-open', enqueue));
	plugin.registerDomEvent(window, 'online', () => {
		for (const file of failed) changed.add(file);
		return enqueue(null);
	});
	return enqueue(workspace.getActiveFile());
}
