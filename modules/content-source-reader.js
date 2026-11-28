import {readyTranslations} from './content-localization.js';
import {digest} from './actor-variants-core.js';

// Bump when the preparation of source Documents changes in a way that file
// ETags or module versions would not reveal.
const REVISION_VERSION = 3;
const MODULE_ROOT = new URL('../', import.meta.url);
const PREPARATION_FILES = [
    'babele-register.js',
    'modules/content-localization.js',
    'modules/actor-variants-core.js',
    'modules/actor-source-policy.json',
    'modules/legacy-actor-items-converter.js',
    'modules/source-import-compatibility.js',
    'modules/scene-map-compatibility.js',
    'modules/wom-embedded-compatibility.js',
    'modules/content-snapshot-store.js',
    'modules/content-actor-planner.js',
    'modules/content-other-planner.js',
    'modules/content-lifecycle.js',
    'modules/content-source-reader.js'
];

async function headTag(url, session) {
    session.headTags ??= new Map();
    if (!session.headTags.has(url)) {
        session.headTags.set(url, (async () => {
            const response = await fetch(url, {method: 'HEAD', cache: 'no-store'});
            const tag = response.ok ? response.headers.get('etag') ?? response.headers.get('last-modified') : null;
            if (!tag) throw new Error(url);
            return tag;
        })());
    }
    return await session.headTags.get(url);
}

function collectTranslationFiles(babele, diagnostics, packCollection) {
    const packs = diagnostics?.translation?.packs;
    if (!packCollection || !Array.isArray(packs)) {
        return diagnostics?.translation?.uniqueFiles ?? [];
    }
    const byCollection = new Map(packs.map(entry => [entry.collection, entry]));
    const files = new Set();
    const visited = new Set();
    const addCollection = col => {
        if (!col || visited.has(col)) return;
        visited.add(col);
        for (const file of byCollection.get(col)?.files ?? []) files.add(file);
        const refs = babele.mappedCompendiumFor?.(col)?.reference;
        for (const ref of Array.isArray(refs) ? refs : refs ? [refs] : []) {
            addCollection(ref);
        }
    };
    addCollection(packCollection);
    const packType = babele.mappedCompendiumFor?.(packCollection)?.metadata?.type
        ?? game.packs?.get?.(packCollection)?.documentName;
    if (!packType || packType === 'Actor') {
        for (const entry of packs) {
            const type = babele.mappedCompendiumFor?.(entry.collection)?.metadata?.type
                ?? game.packs?.get?.(entry.collection)?.documentName;
            if (type === 'Item' || type === 'ActiveEffect'
                || (!type && /\.(?:items|effects)$/u.test(entry.collection))) {
                addCollection(entry.collection);
            }
        }
    }
    return [...files];
}

// Everything besides the compendium entry that shapes a prepared source
// Document: Foundry, system and module versions, relevant translation/mapping
// files and this module's preparation code. File ETags (size + mtime) are
// cached once per operation. Any unknown input gives null: then nothing is skipped.
async function packRevision(babele, language, cache, packCollection = null) {
    try {
        cache.diagnostics ??= Promise.resolve().then(() => babele.sourceDiagnostics?.(language)).catch(() => null);
        const diagnostics = await cache.diagnostics;
        const uniqueTranslation = diagnostics?.translation?.uniqueFiles;
        if (!Array.isArray(uniqueTranslation) || !uniqueTranslation.length) return null;
        if (packCollection && diagnostics?.translation?.packs?.some(entry => entry.collection === packCollection && entry.files?.length)
            && typeof babele.translatedCompendiumFor === 'function'
            && !babele.translatedCompendiumFor(packCollection)) {
            return null;
        }
        const baseUri = globalThis.document?.baseURI ?? new URL('../../', MODULE_ROOT).href;
        const translationFiles = collectTranslationFiles(babele, diagnostics, packCollection);
        const mappingFiles = diagnostics?.mapping?.uniqueFiles ?? [];
        const files = [...new Set([
            ...translationFiles.map(path => new URL(path, baseUri).href),
            ...mappingFiles.map(path => new URL(path, baseUri).href),
            ...PREPARATION_FILES.map(path => new URL(path, MODULE_ROOT).href)
        ])].sort();
        const tags = [];
        for (let offset = 0; offset < files.length; offset += 24) {
            tags.push(...await Promise.all(files.slice(offset, offset + 24).map(async url =>
                [url.replace(baseUri, ''), await headTag(url, cache)])));
        }
        const modules = Array.from(game.modules?.values?.() ?? game.modules ?? [])
            .filter(module => module?.active)
            .map(module => `${module.id}@${module.version}`)
            .sort();
        return await digest(JSON.stringify({
            version: REVISION_VERSION,
            language,
            core: game.release?.version ?? null,
            system: `${game.system?.id ?? ''}@${game.system?.version ?? ''}`,
            modules,
            pack: packCollection ?? '*',
            files: tags
        }));
    } catch {return null;}
}

// Keep no second copy of source payloads. Only recognize Documents that this
// reader obtained in the current Babele session; Foundry owns their cache and
// its expiration. Reloading the world/session drops all eligibility.
let identity;
let fetched = new WeakMap();

export async function sourceReadContext(progress) {
    const babele = await readyTranslations(), mappings = babele.documentMappings;
    const world = game, language = game.i18n.lang;
    const version = `${game.release?.version ?? ''}:${game.system.version ?? ''}`;
    if (!identity || identity.babele !== babele || identity.mappings !== mappings
        || identity.world !== world || identity.language !== language || identity.version !== version) {
        identity = {babele, mappings, world, language, version};
        fetched = new WeakMap();
    }
    const session = identity, seen = fetched;
    const revisionCache = {diagnostics: null, headTags: new Map(), packRevisions: new Map()};
    const counts = {sourceFetched: 0, sourceCached: 0, sourceSkipped: 0};
    const current = () => {
        if (game !== world || game.babele !== babele || game.i18n.lang !== language
            || babele.documentMappings !== mappings || `${game.release?.version ?? ''}:${game.system.version ?? ''}` !== version) {
            throw new Error('Źródła lub tłumaczenia zmieniły się podczas przygotowania. Ponów aktualizację; nie zapisano zmian zawartości.');
        }
        return babele;
    };
    return {current, counts,
        // Revision of one prepared compendium entry; null when unknown.
        async sourceRevision(entry, packCollection = null) {
            const time = entry?._stats?.modifiedTime;
            if (!Number.isFinite(time)) return null;
            const key = packCollection ?? '*';
            if (!revisionCache.packRevisions.has(key)) {
                revisionCache.packRevisions.set(key, packRevision(babele, language, revisionCache, packCollection));
            }
            const revision = await revisionCache.packRevisions.get(key);
            return revision ? digest(`${revision}:${time}`) : null;
        },
        skipped(count) {counts.sourceSkipped += count; progress?.count?.(counts);},
        async read(pack, ids, {index, reuse = () => false, invoke = read => read()} = {}) {
        current();
        const docs = new Map(), missing = [];
        const packageVersion = game.modules.get(pack.metadata?.packageName ?? pack.collection.split('.')[0])?.version ?? '';
        // No revision/session information means a full read, never a guess
        // based just on the installed module version or last import time.
        for (const id of ids) {
            const document = mappings && typeof mappings === 'object' && reuse(id) ? pack.get?.(id) : null;
            const revision = index?.get(id)?._stats?.modifiedTime;
            if (document && document.id === id && seen.get(document) === packageVersion && document.pack === pack.collection
                && document.documentName === pack.documentName && !document.invalid
                && Number.isFinite(revision) && revision === document._stats?.modifiedTime) {
                docs.set(id, document);
                counts.sourceCached++;
            } else {
                if (document) seen.delete(document);
                missing.push(id);
            }
        }
        if (missing.length) {
            // The caller bounds this batch (Actor <=16, other types <=20).
            const loaded = await invoke(() => pack.getDocuments({_id__in: missing}));
            current();
            const wanted = new Set(missing);
            for (const document of loaded) {
                if (document.documentName !== pack.documentName || !wanted.delete(document.id)) throw new Error(`Paczka ${pack.collection} zwróciła niewłaściwy lub powtórzony dokument.`);
                docs.set(document.id, document);
                if (identity === session) seen.set(document, packageVersion);
            }
            if (wanted.size) throw new Error(`Nie wczytano wszystkich wymaganych dokumentów z ${pack.collection}.`);
            counts.sourceFetched += loaded.length;
        }
        progress?.count?.(counts);
        return ids.map(id => docs.get(id));
    }};
}
