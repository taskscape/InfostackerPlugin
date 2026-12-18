import { TFile } from 'obsidian';
import {
	AttachmentError, PublicationConflictError, PublicationMarkerError, PublicationRemovedError, PublishingBusyError,
} from './errors';
import { noteFingerprint, readPublication, writePublication } from './publication';
import { currentVersion, isPublicationId, newPublishKey, postUrl, publish, remove, update } from './sharing';

export interface Post {
	id: string;
	etag?: string;
	secret?: string; // Keep existing plugin data readable during upgrades.
}

export interface Data {
	posts: Record<string, Post>;
	pending?: Record<string, string>;
}

export interface InfostackerClient {
	data(): Data;
	publishPost(file: TFile): Promise<string | null>;
	createPost(file: TFile): Promise<string>;
	syncLink(file: TFile): Promise<void>;
	migrateMarker(file: TFile, signal: AbortSignal): Promise<boolean>;
	recognizeMarker(file: TFile, signal: AbortSignal): Promise<void>;
	getUrl(file: TFile): string | null;
	updatePost(file: TFile, reviewedVersion?: string): Promise<void>;
	deletePost(file: TFile): Promise<void>;
	renamePath(oldPath: string, newPath: string): Promise<void>;
	extractAttachmentPaths(content: string): string[];
}

function extractAttachmentPaths(content: string): string[] {
	return Array.from(content.matchAll(/!\[\[(.*?)\]\]/g), match => match[1].split('|')[0]);
}

type ResolveLink = (path: string, sourcePath: string) => TFile | null;

async function buildForm(file: TFile, body: string, resolveLink?: ResolveLink) {
	const markdown = `${file.basename}\n\n${body}`;
	const form = new FormData();
	form.append('markdown', markdown);

	const attached = new Set<string>();
	for (const path of extractAttachmentPaths(markdown)) {
		// Embedded notes are not file uploads. Keep the markdown intact.
		if (!/\.(?:png|jpe?g|gif|pdf|docx?|mp4)$/i.test(path)) continue;
		const attachment = resolveLink?.(path, file.path) ?? file.vault.getAbstractFileByPath(path);
		if (!(attachment instanceof TFile)) throw new AttachmentError();
		if (attached.has(attachment.path)) continue;
		attached.add(attachment.path);
		try {
			const bytes = await file.vault.readBinary(attachment);
			form.append('files', new Blob([bytes]), attachment.name);
		} catch {
			// A partial retry would change the upload fingerprint or drop an existing file.
			throw new AttachmentError();
		}
	}
	return form;
}

export async function createClient(
	loadData: () => Promise<Data>,
	saveData: (data: Data) => Promise<void>,
	resolveLink?: ResolveLink,
): Promise<InfostackerClient> {
	let data = await loadData();
	const active = new Map<string, { kind: string; result: Promise<unknown> }>();
	let saves = Promise.resolve();

	// Obsidian replaces the entire data file. Serialize writes from different notes
	// and expose a new snapshot only after the save succeeds.
	function commit(change: (next: Data) => void | false | Promise<void | false>) {
		const save = saves.then(async () => {
			const next: Data = { ...data, posts: { ...data.posts }, pending: { ...data.pending } };
			if ((await change(next)) === false) return;
			await saveData(next);
			data = next;
		});
		saves = save.catch(() => {});
		return save;
	}

	function run<T>(file: TFile, kind: string, work: () => Promise<T>): Promise<T> {
		const previous = active.get(file.path);
		if (previous) {
			if (kind === 'create' && previous.kind === kind) return previous.result as Promise<T>;
			return Promise.reject(new PublishingBusyError());
		}
		const result = saves.then(work).finally(() => {
			if (active.get(file.path)?.result === result) active.delete(file.path);
		});
		active.set(file.path, { kind, result });
		return result;
	}

	async function readNote(file: TFile) {
		const note = readPublication(await file.vault.read(file));
		const post = data.posts[file.path];
		if (post && (note.key || (note.id && note.id !== post.id))) throw new PublicationMarkerError();
		return note;
	}

	function remember(file: TFile, post: Post) {
		return commit(next => {
			next.posts[file.path] = post;
			delete next.pending[file.path];
		});
	}

	// A republish on another device can leave the old URL cached. Never
	// silently switch between two live publications or trust a proxy 404.
	async function verifyReplacement(previous: Post | undefined, id: string) {
		if (!previous || previous.id === id) return;
		if (!isPublicationId(previous.id)) throw new PublicationMarkerError();
		try {
			await currentVersion(previous.id);
		} catch (error) {
			if (error instanceof PublicationRemovedError) return;
			throw error;
		}
		throw new PublicationMarkerError();
	}

	return {
		data: () => data,
		extractAttachmentPaths,

		async publishPost(file) {
			if (!this.getUrl(file)) return this.createPost(file);
			await this.updatePost(file);
			return null;
		},

		createPost(file) {
			return run(file, 'create', async () => {
				const note = await readNote(file);
				const existing = data.posts[file.path];
				if (existing) {
					if (!note.id) await writePublication(file, undefined, existing.id);
					return postUrl(existing.id);
				}

				if (note.id) {
					// A synced publication may have moved or been edited. Reconnect
					// without uploading anything or silently replacing the remote copy.
					const etag = await currentVersion(note.id);
					await remember(file, { id: note.id, etag });
					return postUrl(note.id);
				}

				const path = file.path;
				const form = await buildForm(file, note.body, resolveLink);
				const fingerprint = await noteFingerprint(path, note.body);
				const pending = data.pending?.[file.path];
				if (pending && note.key && pending !== note.key) throw new PublicationMarkerError();
				const key = note.key ?? pending ?? newPublishKey();
				if (!pending) await commit(next => { next.pending[file.path] = key; });
				if (!note.key) await writePublication(file, undefined, key, note.body);

				let post: Post;
				try {
					post = await publish(form, key, fingerprint);
				} catch (error) {
					if (error instanceof PublicationConflictError) {
						// Another device won the first-publish race. Don't sync our
						// losing key over its marker or discard ambiguous failures.
						await writePublication(file, key);
						await commit(next => { delete next.pending[file.path]; });
					}
					throw error;
				}
				await writePublication(file, key, post.id);
				await remember(file, post);
				return postUrl(post.id);
			});
		},

		async migrateMarker(file, signal) {
			const path = file.path;
			const id = data.posts[path]?.id;
			if (signal.aborted || !isPublicationId(id) || data.pending?.[path]) return false;
			// Discovery handles existing markers, including a newer link from
			// another device. Migration only fills in a missing marker.
			const note = readPublication(await file.vault.read(file));
			if (note.id || note.key || signal.aborted) return false;

			// Don't hold up interactive actions during a background GET. Leave
			// the local ETag untouched so an earlier edit still triggers review.
			await currentVersion(id);
			// Vault.process can wait for an editor save. Recheck the file and
			// publication both before queueing and inside the atomic edit.
			const canWrite = () => !signal.aborted && file.path === path && file.vault.getFileByPath(path) === file &&
				data.posts[path]?.id === id && !data.pending?.[path];
			return run(file, 'migrate', async () => {
				if (!canWrite()) return false;
				return writePublication(file, undefined, id, note.body, canWrite);
			});
		},

		async recognizeMarker(file, signal) {
			const path = file.path;
			const previous = data.posts[path];
			const pending = data.pending?.[path];
			const unchanged = () => !signal.aborted && file.path === path && file.vault.getFileByPath(path) === file &&
				!active.has(path) && data.posts[path] === previous && data.pending?.[path] === pending;
			if (!unchanged()) return;

			const text = await file.vault.cachedRead(file);
			if (!unchanged() || !text.includes('%%')) return;
			const { id } = readPublication(text);
			if (!id || previous?.id === id) return;

			await verifyReplacement(previous, id);
			if (!unchanged()) return;
			const etag = await currentVersion(id);
			if (!unchanged()) return;
			// A delayed GET or queued save must not attach an old marker to
			// an edited, moved or replaced note. Never modify the note here.
			await commit(async (next): Promise<void | false> => {
				if (!unchanged()) return false;
				const latest = readPublication(await file.vault.read(file));
				if (!unchanged() || latest.id !== id) return false;
				next.posts[path] = { id, etag };
				delete next.pending[path];
			});
		},

		syncLink(file) {
			return run(file, 'sync', async () => {
				const note = readPublication(await file.vault.read(file));
				const local = data.posts[file.path];
				const id = note.id ?? local?.id;
				if (!id || note.key) throw new PublicationMarkerError();

				await verifyReplacement(local, id);
				const etag = await currentVersion(id);
				if (!note.id) await writePublication(file, undefined, id);
				// Keep any older ETag so sync cannot bypass the stale-edit check.
				if (local?.id !== id) await remember(file, { id, etag });
			});
		},

		getUrl(file) {
			const post = file && data.posts[file.path];
			return post ? postUrl(post.id) : null;
		},

		updatePost(file, reviewedVersion) {
			return run(file, 'update', async () => {
				const post = data.posts[file.path];
				if (!post) throw new Error('No publication to update');
				const note = await readNote(file);
				const form = await buildForm(file, note.body, resolveLink);
				const etag = reviewedVersion ?? post.etag ?? await currentVersion(post.id);
				if (!post.etag) {
					// Legacy posts have no tag. Persist the original version before
					// sending a write whose response could be lost.
					await commit(next => { next.posts[file.path] = { ...post, etag }; });
				}
				const nextTag = await update(post.id, form, etag);
				await remember(file, { ...post, etag: nextTag });
				if (!note.id) await writePublication(file, undefined, post.id);
			});
		},

		deletePost(file) {
			return run(file, 'delete', async () => {
				const post = data.posts[file.path];
				if (!post) return;
				const note = await readNote(file);
				await remove(post.id);
				if (note.id) await writePublication(file, note.id);
				await commit(next => {
					delete next.posts[file.path];
					delete next.pending[file.path];
				});
			});
		},

		async renamePath(oldPath, newPath) {
			if (oldPath === newPath) return;
			const moved = (path: string) => path === oldPath || path.startsWith(oldPath + '/');
			const destination = (path: string) => newPath + path.slice(oldPath.length);
			for (const [path, operation] of Array.from(active)) {
				if (moved(path)) {
					active.delete(path);
					active.set(destination(path), operation);
				}
			}
			await commit(next => {
				let changed = false;
				for (const entries of [next.posts, next.pending]) {
					for (const path of Object.keys(entries).filter(moved)) {
						const to = destination(path);
						if (next.posts[to] || next.pending[to]) throw new PublishingBusyError();
						entries[to] = entries[path];
						delete entries[path];
						changed = true;
					}
				}
				if (!changed) return false;
			});
		},
	};
}
