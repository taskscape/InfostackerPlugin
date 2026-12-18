import { Notice, Plugin, TFile } from 'obsidian';
import type { InfostackerClient } from './src/infostacker';
import { createClient } from './src/infostacker';
import { migratePublicationMarkers } from './src/migration';
import { watchPublications } from './src/discovery';
import { getText } from './src/text';
import { PublishedPostsModal, ReviewUpdateModal } from './src/modals';
import { currentVersion } from './src/sharing';
import {
	AttachmentError, FileSizeLimitError, MissingVersionError, PublicationConflictError,
	PublicationMarkerError, PublicationRemovedError, PublishingBusyError, PublishingError,
} from './src/errors';

export default class InfostackerPlugin extends Plugin {
	InfostackerClient: InfostackerClient;

	async onload() {
		this.InfostackerClient = await createClient(
			async () => ({
				posts: {},
				...(await this.loadData()),
			}),
			data => this.saveData(data),
			(path, source) => this.app.metadataCache.getFirstLinkpathDest(path, source)
		);

		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
			void this.InfostackerClient.renamePath(oldPath, file.path)
				.catch(() => new Notice(getText('errors.rename')));
		}));

		this.addInfostackerCommands();
		this.registerFileMenuEvent();

		const background = new AbortController();
		const { signal } = background;
		this.register(() => background.abort());
		this.app.workspace.onLayoutReady(() => {
			if (signal.aborted) return;
			const discovery = watchPublications(this, this.InfostackerClient, signal,
				() => new Notice(getText('errors.discovery')));
			const backfill = migratePublicationMarkers(this.InfostackerClient, this.app.vault, signal)
				.then(({ added, deferred }) => {
					if (signal.aborted || (!added && !deferred)) return;
					const messages = [];
					if (added === 1) messages.push(getText('migration.single'));
					if (added > 1) messages.push(getText('migration.completed').replace('{count}', String(added)));
					if (deferred) messages.push(getText('migration.retry'));
					new Notice(messages.join(' '));
				})
				.catch(() => {
					if (!signal.aborted) new Notice(getText('migration.retry'));
				});
			return Promise.all([discovery, backfill]);
		});
	}

	addInfostackerCommands(){
		this.addCommand({
			id: 'action.listPosts',
			name: getText('actions.listPosts.name'),
			callback: () => this.showPublishedPosts(),
		})
		this.addCommand({
			id: 'action.create',
			name: getText('actions.create.name'),
			editorCheckCallback: (checking, _, view) => {
				if (checking){
					return !this.InfostackerClient.getUrl(view.file)
				}
				this.publishFile(view.file)
			}
		})
		this.addCommand({
			id: 'action.syncLink',
			name: getText('actions.syncLink.name'),
			editorCheckCallback: (checking, _, view) => {
				if (checking) return !!view.file;
				void this.InfostackerClient.syncLink(view.file)
					.then(() => new Notice(getText('actions.syncLink.success')))
					.catch(error => this.showFailure(error, 'syncLink'));
			}
		})
		this.addCommand({
			id: 'action.update',
			name: getText('actions.update.name'),
			editorCheckCallback: (checking, _, view) => {
				if (checking){
					return !!this.InfostackerClient.getUrl(view.file)
				}
				this.updateFile(view.file)
			}
		})
		this.addCommand({
			id: 'action.copyUrl',
			name: getText('actions.copyUrl.name'),
			editorCheckCallback: (checking, _, view) => {
				if (checking){
					return !!this.InfostackerClient.getUrl(view.file)
				}
				this.copyUrl(view.file)
			}
		})
		this.addCommand({
			id: 'action.remove',
			name: getText('actions.remove.name'),
			editorCheckCallback: (checking, _, view) => {
				if (checking){
					return !!this.InfostackerClient.getUrl(view.file)
				}
				this.deleteFile(view.file)
			}
		})
	}

	registerFileMenuEvent(){
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (file instanceof TFile && file.extension === 'md') {
					menu.addSeparator();
					if (!this.InfostackerClient.getUrl(file)) {
						menu
							.addItem(item => item
								.setTitle(getText('actions.create.name'))
								.setIcon('up-chevron-glyph')
								.onClick(() => this.publishFile(file))
							);
					} else {
						menu
							.addItem(item => item
								.setTitle(getText('actions.update.name'))
								.setIcon('double-up-arrow-glyph')
								.onClick(() => this.updateFile(file))
							)
							.addItem(item => item
								.setTitle(getText('actions.copyUrl.name'))
								.setIcon('link')
								.onClick(() => this.copyUrl(file))
							)
							.addItem(item => item
								.setTitle(getText('actions.remove.name'))
								.setIcon('cross')
								.onClick(() => this.deleteFile(file))
							);
					}
					menu.addSeparator();
				}
			})
		);
	}

	showPublishedPosts(){
		new PublishedPostsModal(this.app, this.InfostackerClient).open();
	}

	private showFailure(error: unknown, action: string) {
		let message = getText(`actions.${action}.failure`);
		if (error instanceof FileSizeLimitError) message = getText('errors.tooLarge');
		if (error instanceof AttachmentError) message = getText('errors.attachment');
		if (error instanceof MissingVersionError) message = getText('errors.missingVersion');
		if (error instanceof PublishingBusyError) message = getText('errors.busy');
		if (error instanceof PublicationConflictError) message = getText('errors.alreadyPublished');
		if (error instanceof PublicationMarkerError) message = getText('errors.marker');
		if (error instanceof PublishingError) {
			switch (error.status) {
				case 409:
					message = getText('errors.differentUpload');
					break;
				case 410:
					message = getText('errors.removed');
					break;
				case 428:
					message = getText('errors.missingVersion');
					break;
				case 429:
				case 503:
					message = error.retryAfter && /^\d+$/.test(error.retryAfter)
						? `Infostacker is busy. Retry in ${error.retryAfter} seconds.`
						: getText('errors.busy');
					break;
				default:
					message += ` (HTTP ${error.status})`;
			}
		}
		if (error instanceof PublicationRemovedError) message = getText('errors.removed');
		new Notice(message);
	}

	async publishFile(file: TFile) {
		let url: string;
		try {
			url = await this.InfostackerClient.createPost(file);
		} catch (error) {
			this.showFailure(error, 'create');
			return;
		}

		try {
			await navigator.clipboard.writeText(url);
			new Notice(getText('actions.create.success'));
		} catch {
			new Notice(getText('actions.create.clipboardFailure'));
		}
	}

	async updateFile(file: TFile, reviewedVersion?: string) {
		try {
			await this.InfostackerClient.updatePost(file, reviewedVersion);
			new Notice(getText('actions.update.success'));
		} catch (error) {
			if (error instanceof PublishingError && error.status === 412) {
				try {
					const post = this.InfostackerClient.data().posts[file.path];
					const version = await currentVersion(post.id);
					new ReviewUpdateModal(this.app, this.InfostackerClient.getUrl(file), () => {
						if (this.InfostackerClient.data().posts[file.path]?.id === post.id) {
							void this.updateFile(file, version);
						}
					}).open();
				} catch (readError) {
					this.showFailure(readError, 'update');
				}
				return;
			}
			this.showFailure(error, 'update');
		}
	}

	async copyUrl(file: TFile) {
		const url = this.InfostackerClient.getUrl(file);
		if (!url) {
			new Notice(getText('actions.copyUrl.failure'));
			return;
		}
		try {
			await navigator.clipboard.writeText(url);
			new Notice(getText('actions.copyUrl.success'));
		} catch {
			new Notice(getText('errors.clipboard'));
		}
	}

	async deleteFile(file: TFile) {
		try {
			await this.InfostackerClient.deletePost(file);
			new Notice(getText('actions.remove.success'));
		} catch (error) {
			this.showFailure(error, 'remove');
		}
	}
}
