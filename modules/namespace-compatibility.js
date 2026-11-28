// Foundry 14 evaluates package ES modules while `game` is still a temporary
// plain object. Game.create() then replaces `globalThis.game`, so everything
// attached to game.wfrp4eCorePl during module evaluation (script translations,
// MODULE_ID, effect helpers, config localizers) would be lost before init.
// Keep that load-time namespace and reattach it to the real Game instance,
// merging anything other hooks already created there.
//
// This file must be the first import of babele-register.js, so its init hook
// runs before every other hook registered by this module.

const NAMESPACE_KEY = "wfrp4eCorePl";

const loadTimeGame = globalThis.game;
const namespace = (loadTimeGame && typeof loadTimeGame[NAMESPACE_KEY] === "object" && loadTimeGame[NAMESPACE_KEY]) || {};
if (loadTimeGame && typeof loadTimeGame === "object") {
	loadTimeGame[NAMESPACE_KEY] = namespace;
}

export function restoreNamespace() {
	const game = globalThis.game;
	if (!game || typeof game !== "object") return namespace;
	const current = game[NAMESPACE_KEY];
	if (current !== namespace) {
		if (current && typeof current === "object") Object.assign(namespace, current);
		game[NAMESPACE_KEY] = namespace;
	}
	return namespace;
}

if (globalThis.Hooks) {
	Hooks.once("init", restoreNamespace);
}
