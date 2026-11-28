export class SourceCatalogUnavailableError extends Error {}

const catalogs = new Map();

async function hasLocalCatalog(pack) {
    if (!catalogs.has(pack.collection)) {
        const moduleId = game.wfrp4eCorePl?.MODULE_ID ?? 'wfrp4e-core-pl';
        catalogs.set(pack.collection, (async () => {
            const response = await fetch(`modules/${moduleId}/compendium/${pack.collection}.json`);
            if (response.status === 404) return false;
            if (!response.ok) throw new Error(`Nie można sprawdzić tłumaczenia paczki ${pack.collection}.`);
            await response.json();
            return true;
        })());
    }
    return catalogs.get(pack.collection);
}

// getDocuments can return native data when a database wrapper is unavailable or
// translation fails. Never silently persist that fallback over Polish content.
export async function readyTranslations() {
    const babele = game.babele;
    if (!babele?.init || !await babele.init()) {
        throw new Error('Tłumaczenia Babele nie są gotowe. Przeładuj Foundry i ponów aktualizację. Zawartość świata nie została zmieniona.');
    }
    return babele;
}

const hasBabeleMarker = data => Boolean(data && typeof data === 'object'
    && (data.flags?.babele || data.translated !== undefined
        || data.hasTranslation !== undefined || data.originalName !== undefined));

export async function localizedSourceData(pack, document, context = null) {
    const babele = await readyTranslations();
    context?.current();
    const data = document.toObject();
    const mapped = babele.translatedCompendiumFor(pack.collection);
    if (!mapped) {
        let available;
        try {available = await hasLocalCatalog(pack);}
        catch (error) {
            catalogs.delete(pack.collection);
            throw new SourceCatalogUnavailableError(`Nie można sprawdzić polskiego tłumaczenia paczki ${pack.collection}.`, {cause: error});
        }
        if (available) throw new SourceCatalogUnavailableError(`Nie wczytano polskiego tłumaczenia paczki ${pack.collection}. Przeładuj Foundry przed ponowieniem.`);
        return data;
    }
    // Babele's database wrapper sets flags.babele while Foundry schema cleaning
    // drops root `translated`, which would otherwise re-run Babele on every doc.
    const babeleFlag = data.flags?.babele;
    if (babeleFlag?.lang === 'pl' && (babeleFlag.translated === true || babeleFlag.hasTranslation === true)) {
        return data;
    }
    // Fallback when documents were fetched without Babele's database wrapper.
    const expectsTranslation = mapped.hasTranslation(data);
    const translated = babele.translate(pack.collection, data);
    if (!translated || (expectsTranslation && translated.flags?.babele?.lang !== 'pl')) {
        throw new Error(`Nie udało się przetłumaczyć „${data.name}” (${pack.collection}).`);
    }
    return translated;
}

function rollbackTree(rollback, pack, type, node, isRoot) {
    // Restore embedded documents first so root rollback cannot leave translated
    // children inside an otherwise English comparison copy.
    const embedded = CONFIG[type]?.documentClass?.metadata?.embedded ?? {};
    for (const [childType, field] of Object.entries(embedded)) {
        if (Array.isArray(node[field]) && node[field].length) {
            node[field] = node[field].map(child => rollbackTree(rollback, pack, childType, child, false));
        }
    }
    if (!isRoot && !hasBabeleMarker(node)) return node;
    return rollback(type, node, {pack: pack.collection,
        ...(type !== pack.documentName ? {customMapping: {}, runtime: {}} : {})}) ?? node;
}

export function nativeSourceData(pack, type, data) {
    const rollback = game.babele?.rollbackDocument?.bind(game.babele);
    const source = structuredClone(data);
    if (!rollback) return source;
    return rollbackTree(rollback, pack, type, source, true);
}
