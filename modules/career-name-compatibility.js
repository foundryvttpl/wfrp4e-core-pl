import {display, localizedSpecializedName, matches} from "./name-compatibility.js";

const MODULE_ID = "wfrp4e-core-pl";
const CAREER_NAME_PATCH_MARK = Symbol.for(MODULE_ID + ".careerNameCompatibility");
const CAREER_NAME_FIELDS = Object.freeze([["skills", "skill"], ["talents", "talent"]]);
const EMBED_LABELS = new Set(["Status", "Skills", "Income", "Talents", "Trappings"]);

const compendiumNames = new Map();

function translatedSpecializedName(name, type) {
	const utility = game.wfrp4e.utility;
	const base = utility.extractBaseName(name);
	for (const pack of game.packs) {
		for (const entry of pack.index) {
			if (entry.type === type && typeof entry.originalName === "string"
				&& entry.originalName !== entry.name
				&& utility.extractBaseName(entry.originalName) === base) {
				return localizedSpecializedName(utility, entry, name, entry.originalName);
			}
		}
	}
	return name;
}

function compendiumName(name, type) {
	const displayed = display(name, type);
	if (displayed !== name) return displayed;
	return name.includes("(") ? translatedSpecializedName(name, type) : name;
}

export function localizedCareerName(name, type, ownedItems) {
	if (typeof name !== "string" || !name.length || game.i18n.lang !== "pl") return name;
	const caseInsensitive = type === "skill";
	const expected = name.toLocaleLowerCase();
	const hasSameName = caseInsensitive
		? item => item.name.toLocaleLowerCase() === expected
		: item => item.name === name;
	if (ownedItems.some(hasSameName)) return name;

	const owned = ownedItems.find(item => matches(item, name, {caseInsensitive}));
	if (owned) return owned.name;

	const key = type + "\u0000" + name;
	if (!compendiumNames.has(key)) {
		compendiumNames.set(key, compendiumName(name, type));
	}
	return compendiumNames.get(key);
}

export function localizeEmbedLabels(element) {
	for (const label of element.querySelectorAll("strong")) {
		const text = label.textContent.trim();
		if (EMBED_LABELS.has(text)) {
			label.textContent = game.i18n.localize(text);
		}
	}
}

export function installCareerNameCompatibility() {
	const prototype = globalThis.CONFIG?.Item?.dataModels?.career?.prototype;
	if (!prototype || prototype[CAREER_NAME_PATCH_MARK]
		|| typeof prototype.computeBase !== "function") return false;
	const originalComputeBase = prototype.computeBase;
	const originalToEmbed = prototype.toEmbed;

	prototype.computeBase = function (...args) {
		const result = originalComputeBase.apply(this, args);
		const items = this.parent?.actor?.items;
		for (const [field, type] of CAREER_NAME_FIELDS) {
			if (!Array.isArray(this[field])) continue;
			const ownedItems = items?.filter(item => item.type === type) ?? [];
			this[field] = this[field].map(name => localizedCareerName(name, type, ownedItems));
		}
		return result;
	};

	if (typeof originalToEmbed === "function") {
		prototype.toEmbed = async function (...args) {
			const element = await originalToEmbed.apply(this, args);
			if (typeof element?.querySelectorAll === "function") {
				localizeEmbedLabels(element);
			}
			return element;
		};
	}

	Object.defineProperty(prototype, CAREER_NAME_PATCH_MARK, {value: true});
	return true;
}

if (globalThis.Hooks) {
	Hooks.once("init", installCareerNameCompatibility);
	Hooks.once("ready", installCareerNameCompatibility);
	Hooks.on("babele.ready", () => {
		compendiumNames.clear();
		for (const actor of game.actors) {
			if (actor.type !== "character" || !actor.items.some(item => item.type === "career")) continue;
			actor.reset();
			// render(false) refreshes only an already open sheet.
			actor.render(false);
		}
	});
}
