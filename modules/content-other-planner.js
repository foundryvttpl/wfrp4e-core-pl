import {values, digest} from './actor-variants-core.js';
import {localizedSourceData, nativeSourceData} from './content-localization.js';
import {applySceneMapCorrections} from './scene-map-compatibility.js';
import {declaredPackIds, optionalPacksFor} from './content-actor-planner.js';

/**
 * List packs processed for a module. Under Variant B, optional Actor packs
 * are handled selectively by the actor catalog unless `includeOptional` is true.
 */
export function packsFor(module, moduleOf, {includeOptional = false} = {}) {
    const declaredIds = declaredPackIds(module);
    const declared = [...declaredIds].map(id => game.packs.get(id)).filter(Boolean);
    const extra = values(game.packs).filter(pack => moduleOf(pack) === module.id
        && !declaredIds.has(pack.collection)
        && (pack.documentName === 'Macro' || (includeOptional && pack.documentName === 'Actor')));
    return [...new Set([...declared, ...extra])];
}

async function packIndexMap(pack, packIndices) {
    if (!packIndices.has(pack.collection)) {
        packIndices.set(pack.collection, new Map(
            values(await pack.getIndex({fields: ['_stats.modifiedTime']})).map(entry => [entry._id, entry])
        ));
    }
    return packIndices.get(pack.collection);
}

/** Collect document keys appearing in more than one requested non-delete pack. */
async function collectContestedKeys(requests, helpers, packIndices, problems) {
    const {TYPES, moduleOf, packLabel, noteProblem} = helpers;
    const activeRequests = requests.filter(r => r.mode !== 'delete');
    if (activeRequests.length <= 1) return new Set();
    const seen = new Map();
    const contested = new Set();
    for (const request of activeRequests) {
        for (const pack of packsFor(request.module, moduleOf, {includeOptional: Boolean(request.includeOptional)})) {
            const type = pack.documentName;
            if (type === 'Actor' || !TYPES[type] || !request.settings[TYPES[type]]) continue;
            let index;
            try {index = await packIndexMap(pack, packIndices);}
            catch (error) {
                noteProblem(problems, {type, id: pack.collection, name: packLabel(pack), modules: [request.module.id]}, error);
                continue;
            }
            for (const id of index.keys()) {
                const key = `${type}:${id}`;
                if (seen.has(key) && seen.get(key) !== pack.collection) contested.add(key);
                else seen.set(key, pack.collection);
            }
        }
    }
    return contested;
}

/**
 * Plan non-Actor compendium documents for one pack, skipping compendium reads on
 * updates when sourceRevision, stored baseline hash and folder validity match.
 */
export async function planPackDocuments(request, pack, state, progress, sources, problems, helpers, {
    optionalOnlyExisting = false, contestedKeys = new Set(), packIndices = new Map(), pctStart = 0.33, pctSpan = 0.05
} = {}) {
    const {
        collection, dataOf, documentModule, moduleLabel, packLabel,
        noteProblem, readDocuments, sourceUuid, withSourceSceneContext
    } = helpers;
    const type = pack.documentName;
    await progress(`Sprawdzanie zawartości: ${moduleLabel(request.module)}`, pctStart, true);
    let index;
    try {index = await packIndexMap(pack, packIndices);}
    catch (error) {
        noteProblem(problems, {type, id: pack.collection, name: packLabel(pack), modules: [request.module.id]}, error);
        return {plans: [], skippedCount: 0, skippedWorldDocs: []};
    }
    let ids = [...index.keys()];
    if (optionalOnlyExisting) {
        ids = ids.filter(id => {
            const existing = collection(type)?.get(id);
            const owner = existing ? documentModule(existing) : null;
            return !!existing && (!owner || owner === request.module.id);
        });
    }
    if (!ids.length) return {plans: [], skippedCount: 0, skippedWorldDocs: []};

    let skippedCount = 0;
    const skippedWorldDocs = [];
    let idsToRead = ids;
    if (request.mode === 'update' && typeof sources.sourceRevision === 'function') {
        const read = [];
        for (const id of ids) {
            await progress(`Sprawdzanie zmian zawartości: ${moduleLabel(request.module)}`, pctStart);
            if (contestedKeys.has(`${type}:${id}`)) {read.push(id); continue;}
            const current = collection(type)?.get(id);
            if (!current || current.hasPlayerOwner) {read.push(id); continue;}
            if (current._source?.folder && !game.folders.has(current._source.folder)) {read.push(id); continue;}
            const entry = state.documents[`${type}:${id}`];
            const expectedUuid = sourceUuid(pack, {_id: id}, type);
            if (!entry || entry.module !== request.module.id || entry.sourceUuid !== expectedUuid
                || !entry.sourceRevision || !entry.sourceHash || entry.hashVersion !== 2) {
                read.push(id); continue;
            }
            const revision = await sources.sourceRevision(index.get(id), pack.collection);
            if (!revision || revision !== entry.sourceRevision) {read.push(id); continue;}
            const before = dataOf(current);
            const beforeHash = await digest(before);
            const matchesWorld = beforeHash === entry.hash || (type === 'Scene' && typeof before.active === 'boolean'
                && await digest({...before, active: !before.active}) === entry.hash);
            if (matchesWorld) {
                skippedCount++;
                if (type === 'Scene') skippedWorldDocs.push(current);
            } else {
                read.push(id);
            }
        }
        if (skippedCount) sources.skipped?.(skippedCount);
        idsToRead = read;
    }

    const plans = [];
    let prepared = 0;
    const readPct = pctStart + pctSpan * 0.4;
    for (let offset = 0; offset < idsToRead.length; offset += 20) {
        await progress(`Przygotowywanie zawartości: ${moduleLabel(request.module)} (${prepared}/${idsToRead.length})`, readPct, true);
        const batch = idsToRead.slice(offset, offset + 20);
        const failed = problems && ((id, name, error) => noteProblem(problems,
            {type, id, name, modules: [request.module.id]}, error));
        const documents = await readDocuments(sources, pack, batch, part => ({index,
            reuse: id => request.mode === 'update' && collection(type).has(id),
            invoke: read => type === 'Scene' ? withSourceSceneContext(part, read) : read()}),
            failed && ((id, error) => failed(id, index.get(id)?.name ?? id, error)));
        for (const document of documents) {
            prepared++;
            let data;
            try {data = await localizedSourceData(pack, document, sources);}
            catch (error) {
                if (!failed) throw error;
                failed(document.id, document.name, error);
                continue;
            }
            const current = collection(type).get(data._id);
            if (request.settings.excludeNameChange && current && current.name !== data.name) continue;
            if (current?.hasPlayerOwner) continue;
            if (type === 'Scene') {
                applySceneMapCorrections(pack.collection, data);
                if (current) data.active = current.active ?? dataOf(current).active;
            }
            data.flags ??= {};
            data.flags['warhammer-lib'] = {...data.flags['warhammer-lib'], source: request.module.id};
            const revision = typeof sources.sourceRevision === 'function'
                ? await sources.sourceRevision(index.get(data._id), pack.collection) : null;
            plans.push({type, id: data._id, data, originalSource: () => nativeSourceData(pack, type, data),
                module: request.module.id, pack: pack.collection, current,
                sourceFolder: data.folder, preserveFolder: !!current,
                currentFolder: current?.folder?.id ?? current?.folder ?? null, ownership: current?.ownership,
                ...(revision ? {sourceRevision: revision} : {})});
            await progress(`Przygotowywanie zawartości: ${moduleLabel(request.module)} (${prepared}/${idsToRead.length})`,
                readPct + pctSpan * 0.6 * prepared / Math.max(idsToRead.length, 1));
        }
    }
    return {plans, skippedCount, skippedWorldDocs};
}

/**
 * Under Variant B, pre-read Scene packs for modules that keep Actors optional so
 * token actor dependencies (such as Expedition Crew in Zoo) import once without
 * re-reading the Scene pack later in `buildOtherPlans`.
 */
export async function preloadSceneActorDependencies(requests, state, progress, sources, problems, helpers) {
    const {TYPES, moduleOf} = helpers;
    const packIndices = new Map();
    const preloadedByPack = new Map();
    const sceneActorIdsByModule = new Map();
    const candidateRequests = requests.filter(request => request.mode !== 'delete'
        && request.settings.scenes && request.settings.actors
        && !request.includeOptional && !request.actorIds
        && optionalPacksFor(request.module, moduleOf).some(pack => pack.documentName === 'Actor'));
    if (!candidateRequests.length) return {sceneActorIdsByModule, preloadedByPack, packIndices};

    const contestedKeys = await collectContestedKeys(requests, helpers, packIndices, problems);
    for (const request of candidateRequests) {
        const declared = declaredPackIds(request.module);
        for (const id of request.module.flags?.initializationPacks ?? []) {
            const pack = game.packs.get(id);
            if (!pack || pack.documentName !== 'Scene' || !declared.has(pack.collection) || preloadedByPack.has(pack.collection)) continue;
            if (!TYPES.Scene || !request.settings.scenes) continue;
            const result = await planPackDocuments(request, pack, state, progress, sources, problems, helpers, {
                optionalOnlyExisting: false, contestedKeys, packIndices, pctStart: 0.015, pctSpan: 0.025
            });
            preloadedByPack.set(pack.collection, result);
            const refs = sceneActorIdsByModule.get(request.module.id) ?? new Set();
            for (const plan of result.plans) {
                for (const token of plan.data.tokens ?? []) if (token?.actorId) refs.add(token.actorId);
            }
            for (const doc of result.skippedWorldDocs) {
                for (const token of values(doc.tokens)) {
                    const actorId = token?.actorId ?? token?._source?.actorId;
                    if (actorId) refs.add(actorId);
                }
            }
            if (refs.size) sceneActorIdsByModule.set(request.module.id, refs);
        }
    }
    return {sceneActorIdsByModule, preloadedByPack, packIndices};
}

/** Plan all non-Actor packs across `requests`, reusing preloaded Scene results. */
export async function buildOtherPlans(requests, state, progress, sources, problems, helpers, {
    preloadedByPack = new Map(), packIndices = new Map()
} = {}) {
    const {TYPES, moduleOf, noteProblem} = helpers;
    const contestedKeys = await collectContestedKeys(requests, helpers, packIndices, problems);
    const plans = [];
    let skippedCount = 0;
    const seenPacks = new Set();
    for (const request of requests) {
        if (request.mode === 'delete') continue;
        const declared = request.module.flags?.initializationPacks ?? [];
        const declaredSet = declaredPackIds(request.module);
        for (const id of declared.filter(id => !game.packs.has(id))) {
            noteProblem(problems, {type: 'Kompendium', id, name: id, modules: [request.module.id]},
                new Error('Brakuje paczki inicjalizacji.'));
        }
        for (const pack of packsFor(request.module, moduleOf, {includeOptional: Boolean(request.includeOptional)})) {
            const type = pack.documentName;
            if (type === 'Actor' || !TYPES[type] || !request.settings[TYPES[type]] || seenPacks.has(pack.collection)) continue;
            seenPacks.add(pack.collection);
            const preloaded = preloadedByPack.get(pack.collection);
            if (preloaded) {
                plans.push(...preloaded.plans);
                skippedCount += preloaded.skippedCount;
                continue;
            }
            const optionalOnlyExisting = !declaredSet.has(pack.collection) && !request.includeOptional;
            const result = await planPackDocuments(request, pack, state, progress, sources, problems, helpers, {
                optionalOnlyExisting, contestedKeys, packIndices, pctStart: 0.33, pctSpan: 0.05
            });
            plans.push(...result.plans);
            skippedCount += result.skippedCount;
        }
    }
    return {plans, skippedCount};
}

/** Resolve ID collisions among non-Actor documents within one operation. */
export function resolveSharedDocuments(plans, conflicts, documentModule) {
    const groups = new Map();
    for (const plan of plans) {
        const key = `${plan.type}:${plan.id}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(plan);
    }
    const resolved = [];
    for (const group of groups.values()) {
        const owner = documentModule(group[0].current ?? {});
        const ordered = [...group].sort((a, b) => a.pack.localeCompare(b.pack));
        const winner = owner ? ordered.find(plan => plan.module === owner) : ordered[0];
        if (winner) resolved.push(winner);
        for (const plan of ordered) if (plan !== winner) {
            const retained = winner?.module ?? owner;
            conflicts.push({type: plan.type, id: plan.id, name: plan.data.name, modules: [plan.module],
                reason: `Wspólne ID dokumentu. Zachowano źródło ${game.modules.get(retained)?.title ?? retained}.`});
        }
    }
    return resolved;
}
