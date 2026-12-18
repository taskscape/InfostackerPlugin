export class TFile {
	constructor(path, vault) {
		this.path = path;
		this.vault = vault;
	}
	get name() { return this.path.split('/').pop(); }
	get extension() { return this.name.split('.').pop(); }
	get basename() { return this.name.replace(/\.[^.]*$/, ''); }
}

export let requestUrl;
export function useTransport(transport) {
	requestUrl = transport;
}

export class Modal {}
export class Plugin {
	cleanup = [];
	register(callback) { this.cleanup.push(callback); }
	commands = new Map();
	registerEvent(unsubscribe) { this.register(unsubscribe); }
	addCommand(command) { this.commands.set(command.id, command); }
	unload() { for (const callback of this.cleanup) callback(); }
}

export const notices = [];
export class Notice {
	constructor(text) { notices.push(text); }
}
export function setIcon() {}
