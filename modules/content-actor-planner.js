import {
    SCOPE, clone, values, variantFlag, sourceFlag, actorSource, publicationFor,
    choosePrimary, faithfulActor, digest, legacySources, displayName, unscopedActorIds
} from './actor-variants-core.js';
import {localizedSourceData, nativeSourceData} from './content-localization.js';

export const ACTOR_READ_BATCH = 16;

export const protectedActor = actor => actor.hasPlayerOwner || actor.inCombat
    || values(game.users).some(user => user.character?.id === actor.id);

export const declaredPackIds = module => new Set(module?.flags?.initializationPacks ?? []);

/**
 * Return optional Actor/Macro compendium packs belonging to `module` that are
 * intentionally omitted from `flags.initializationPacks`.
 */
export function optionalPacksFor(module, moduleOf) {
    if (!module?.id || !game.packs) return [];
    const declared = declaredPackIds(module);
    return values(game.packs).filter(pack => moduleOf(pack) === module.id
        && ['Actor', 'Macro'].includes(pack.documentName)
        && !declared.has(pack.collection));
}

export function knownOwner(document, records, dataOf) {
    const flag = variantFlag(document);
    if (flag?.sourceUuid) return new Set([flag.sourceUuid]);
    const imported = records.filter(record => record.module === sourceFlag(document) && record.originalId === document.id);
    if (imported.length === 1) return new Set([imported[0].uuid]);
    return legacySources(dataOf(document), records);
}

export function folderModule(id) {
    const seen = new Set();
    while (id && !seen.has(id)) {
        seen.add(id);
        const folder = game.folders.get(id);
        if (!folder) return null;
        if (sourceFlag(folder)) return sourceFlag(folder);
        id = folder.folder?.id ?? folder.folder;
    }
    return null;
}

/**
 * Collect original IDs of Actors from an optional pack that already exist in
 * the world (managed variant, alias or untracked legacy import from this pack).
 */
export function worldPresentPackActorIds(pack, module, state, index) {
    const present = new Set();
    const prefix = `Compendium.${pack.collection}.Actor.`;
    for (const [uuid, entry] of Object.entries(state.variants)) {
        if (!uuid.startsWith(prefix) || !game.actors.has(entry.worldId)) continue;
        const originalId = entry.originalId ?? uuid.slice(prefix.length);
        if (index.has(originalId)) present.add(originalId);
    }
    for (const actor of values(game.actors)) {
        if (actor.flags?.[SCOPE]?.privateCopy) continue;
        const flag = variantFlag(actor);
        if (flag) {
            if ((flag.sourceUuid?.startsWith(prefix) || (flag.module === module.id && !flag.retained))
                && index.has(flag.originalId)) {
                present.add(flag.originalId);
            }
            continue;
        }
        const source = actorSource(actor._stats?.compendiumSource ?? actor.flags?.core?.sourceId);
        if (index.has(actor.id) && (sourceFlag(actor) === module.id || source?.pack === pack.collection || source?.module === module.id)) {
            present.add(actor.id);
        }
    }
    return present;
}

function packIdsFor(pack, module, requestsForModule, state, index, sceneActorIds) {
    const declared = declaredPackIds(module).has(pack.collection);
    if (requestsForModule.some(r => !r.actorIds && (declared || r.includeOptional))) {
        return [...index.keys()];
    }
    const selected = new Set();
    for (const req of requestsForModule) {
        if (req.actorIds) {
            for (const id of req.actorIds) if (index.has(id)) selected.add(id);
        } else {
            for (const id of worldPresentPackActorIds(pack, module, state, index)) selected.add(id);
            for (const id of sceneActorIds ?? []) if (index.has(id)) selected.add(id);
        }
    }
    return [...selected];
}

export async function actorRecords(pack, rules, ids, progress, packIndex, packCount, sources, index, reuse, failed, helpers) {
    const {moduleOf, packLabel, noteProblem, readDocuments, sourceUuid} = helpers;
    const folders = values(pack.folders).map(f => f.toObject());
    const records = [], lost = new Set();
    const fail = failed && ((id, name, error) => {lost.add(id); failed(id, name, error);});
    for (let offset = 0; offset < ids.length; offset += ACTOR_READ_BATCH) {
        await progress(`Wczytywanie aktorów: ${packLabel(pack)} (${offset}/${ids.length})`,
            0.1 + 0.2 * (packIndex + offset / ids.length) / Math.max(packCount, 1), true);
        const docs = await readDocuments(sources, pack, ids.slice(offset, offset + ACTOR_READ_BATCH), () => ({index, reuse}),
            fail && ((id, error) => fail(id, index?.get(id)?.name ?? id, error)));
        for (const document of docs) {
            try {
                if (!ids.includes(document.id)) throw new Error(`Paczka ${pack.collection} zwróciła niewłaściwego aktora.`);
                const translated = await localizedSourceData(pack, document, sources);
                const original = nativeSourceData(pack, 'Actor', translated);
                const data = faithfulActor(original, translated);
                records.push({uuid: sourceUuid(pack, data, 'Actor'), module: moduleOf(pack), pack: pack.collection,
                    originalId: data._id, sourceFolder: data.folder, data, raw: original,
                    sourceRevision: await sources.sourceRevision?.(index?.get(document.id), pack.collection),
                    baseName: data.name, publication: publicationFor(moduleOf(pack), data.folder, folders, rules)});
            } catch (error) {
                if (!fail) throw error;
                fail(document.id, document.name, error);
            }
            await progress(`Przygotowywanie aktorów: ${packLabel(pack)} (${records.length}/${ids.length})`,
                0.1 + 0.2 * (packIndex + records.length / ids.length) / Math.max(packCount, 1));
        }
    }
    const missing = ids.filter(id => !lost.has(id) && !records.some(record => record.originalId === id));
    if (missing.length) {
        const error = new Error(`Nie wczytano wszystkich wymaganych aktorów z ${pack.collection}.`);
        if (!fail) throw error;
        for (const id of missing) fail(id, index?.get(id)?.name ?? id, error);
    }
    return records;
}

/**
 * Index and read Actor sources for this operation only (honoring Variant B for
 * optional packs unless `includeOptional` or explicit `actorIds` are set), plus
 * any affected world variants that already exist outside those requests.
 */
export async function readActorCatalog(requests, state, rules, progress, sources, problems, helpers, {sceneActorIdsByModule = new Map()} = {}) {
    const {TYPES, collection, dataOf, documentModule, managedModule, moduleOf, packLabel, noteProblem, readDocuments, sourceUuid} = helpers;
    const deleted = new Set(requests.filter(r => r.mode === 'delete').map(r => r.module.id));
    const reimported = new Set(requests.filter(r => r.mode !== 'delete').map(r => r.module.id));
    const excluded = new Set([...Object.keys(state.excludedModules).filter(id => state.excludedModules[id]
        && !reimported.has(id)), ...deleted]);
    const actorRequests = requests.filter(r => r.mode !== 'delete' && r.settings.actors);
    const actorPacks = values(game.packs).filter(pack => pack.documentName === 'Actor');
    const packs = [];
    const seenPacks = new Set();
    const wantedIds = new Set();
    for (const actor of values(game.actors)) if (deleted.has(sourceFlag(actor))) wantedIds.add(variantFlag(actor)?.originalId ?? actor.id);
    const records = new Map(), removedRecords = new Map(), protectedRecords = [], failedIds = new Set();
    for (const {module} of actorRequests) {
        if (!managedModule(module) || !module.active) continue;
        const reqs = actorRequests.filter(r => r.module.id === module.id);
        for (const pack of actorPacks.filter(pack => moduleOf(pack) === module.id)) {
            if (seenPacks.has(pack.collection)) continue;
            seenPacks.add(pack.collection);
            packs.push({module, pack, requestsForModule: reqs});
        }
    }
    const indices = new Map();
    const indexFor = async pack => {
        if (!indices.has(pack.collection)) {
            await progress(`Sprawdzanie indeksów aktorów: ${packLabel(pack)}`, 0.05, true);
            indices.set(pack.collection, values(await pack.getIndex({fields: ['_stats.modifiedTime']})));
        }
        return indices.get(pack.collection);
    };
    const packSelection = new Map();
    for (const {module, pack, requestsForModule} of packs) {
        try {
            const index = new Map((await indexFor(pack)).map(entry => [entry._id, entry]));
            const ids = packIdsFor(pack, module, requestsForModule, state, index, sceneActorIdsByModule.get(module.id));
            packSelection.set(pack.collection, {index, ids});
            for (const id of ids) wantedIds.add(id);
        } catch (error) {
            noteProblem(problems, {type: 'Actor', id: pack.collection, name: packLabel(pack), modules: [module.id]}, error);
            return {records, removedRecords, protectedRecords, deleted, failedIds};
        }
    }
    const unchanged = new Map();
    for (const [packIndex, {module, pack, requestsForModule}] of packs.entries()) {
        if (!wantedIds.size) break;
        const request = requestsForModule[0];
        const {index, ids: selectedIds} = packSelection.get(pack.collection) ?? {index: new Map(), ids: []};
        let ids = selectedIds;
        if (request.mode === 'update' && ids.length) {
            const read = [];
            for (const id of ids) {
                await progress(`Sprawdzanie zmian aktorów: ${packLabel(pack)}`, 0.1 * (packIndex + 1) / packs.length);
                const uuid = sourceUuid(pack, {_id: id}, 'Actor'), entry = state.variants[uuid];
                const actor = entry ? game.actors.get(entry.worldId) : null;
                const revision = entry?.sourceRevision && entry.sourceHash && entry.hashVersion === 2
                    && variantFlag(actor)?.sourceUuid === uuid ? await sources.sourceRevision(index.get(id), pack.collection) : null;
                if (revision && revision === entry.sourceRevision && await digest(dataOf(actor)) === entry.hash) unchanged.set(uuid, revision);
                else read.push(id);
            }
            sources.skipped?.(ids.length - read.length);
            ids = read;
        }
        if (ids.length) {
            const reuse = id => request.mode === 'update' && !!game.actors.get(state.variants[sourceUuid(pack, {_id: id}, 'Actor')]?.worldId);
            const failed = problems && ((id, name, error) => {
                failedIds.add(id);
                noteProblem(problems, {type: 'Actor', id, name, modules: [module.id]}, error);
            });
            for (const record of await actorRecords(pack, rules, ids, progress, packIndex, packs.length, sources, index, reuse, failed, helpers)) {
                records.set(record.uuid, record);
            }
        }
    }
    const worldActors = wantedIds.size ? values(game.actors) : [];
    const foldersByPack = new Map();
    for (const [index, actor] of worldActors.entries()) {
        await progress(`Sprawdzanie aktorów świata: ${index + 1}/${worldActors.length}`,
            actorRequests.length ? 0.3 : 0.02 + 0.08 * (index + 1) / worldActors.length, index === 0);
        if (actor.flags?.[SCOPE]?.privateCopy) continue;
        const flag = variantFlag(actor);
        let source = actorSource(flag?.sourceUuid ?? actor._stats?.compendiumSource ?? actor.flags?.core?.sourceId);
        if (!flag && wantedIds.has(actor.id) && sourceFlag(actor) && (!source || source.module !== sourceFlag(actor))) {
            const ownPacks = actorPacks.filter(pack => moduleOf(pack) === sourceFlag(actor));
            source = ownPacks.length === 1 ? actorSource(`Compendium.${ownPacks[0].collection}.Actor.${actor.id}`) : null;
        }
        if (source && !game.packs.get(source.pack)) {
            const ownPacks = actorPacks.filter(pack => moduleOf(pack) === source.module);
            source = ownPacks.length === 1 ? actorSource(`Compendium.${ownPacks[0].collection}.Actor.${source.id}`) : null;
        }
        if (!source || !wantedIds.has(source.id) || records.has(source.uuid)) continue;
        if (!flag && !rules.modules[source.module] && !managedModule(game.modules.get(source.module))) continue;
        if (!flag && actor.id !== source.id && state.variants[source.uuid]?.worldId !== actor.id) continue;
        const data = dataOf(actor);
        const pack = game.packs.get(source.pack);
        let sourceFolder = flag && Object.hasOwn(flag, 'sourceFolder') ? flag.sourceFolder : data.folder;
        if (!foldersByPack.has(source.pack)) foldersByPack.set(source.pack, values(pack?.folders).map(dataOf));
        const sourceFolders = foldersByPack.get(source.pack);
        if (pack && sourceFolder && !sourceFolders.some(folder => folder._id === sourceFolder)) sourceFolder = null;
        const record = {uuid: source.uuid, module: source.module, pack: source.pack,
            originalId: source.id, sourceFolder, data, raw: clone(data),
            baseName: flag?.baseName ?? data.name, publication: rules.publications[flag?.publicationKey]
                ? {key: flag.publicationKey, ...rules.publications[flag.publicationKey]}
                : publicationFor(source.module, sourceFolder, sourceFolders, rules),
            existingOnly: true, retained: excluded.has(source.module) || !!flag?.retained};
        if (unchanged.has(source.uuid)) Object.assign(record, {unchangedSource: true, sourceRevision: unchanged.get(source.uuid), raw: null});
        (excluded.has(source.module) ? removedRecords : records).set(source.uuid, record);
    }
    const unused = new Map(), byId = new Map();
    for (const record of removedRecords.values()) {
        const entry = state.variants[record.uuid];
        const old = entry ? game.actors.get(entry.worldId) : game.actors.get(record.originalId);
        if (!old || !knownOwner(old, [record], dataOf).has(record.uuid)) continue;
        if (protectedActor(old)) {
            protectedRecords.push({...record, worldId: old.id});
            continue;
        }
        const candidate = {record, old};
        unused.set(record.uuid, candidate);
        for (const id of new Set([old.id, record.originalId])) {
            if (!byId.has(id)) byId.set(id, []);
            byId.get(id).push(candidate);
        }
    }
    if (unused.size) {
        const pattern = new RegExp([...byId.keys()].join('|'), 'gu');
        const sourceModules = new Set([...unused.values()].map(value => value.record.module));
        const documents = Object.keys(TYPES).flatMap(type => values(collection(type)).map(document => ({type, document})));
        for (const [index, {type, document}] of documents.entries()) {
            if (!unused.size) break;
            await progress(`Sprawdzanie użycia aktorów w świecie: ${index + 1}/${documents.length}`,
                actorRequests.length ? 0.305 : 0.1 + 0.2 * (index + 1) / documents.length, index === 0);
            const owner = documentModule(document);
            const protectedDocument = document.hasPlayerOwner || (type === 'Actor' && protectedActor(document));
            if (sourceModules.size === 1 && sourceModules.has(owner) && !protectedDocument) continue;
            const data = dataOf(document), serialized = JSON.stringify(data);
            const matches = new Set(serialized.match(pattern) ?? []);
            let unscoped;
            for (const id of matches) for (const {record, old} of byId.get(id)) {
                if (!unused.has(record.uuid) || document === old || (owner === record.module && !protectedDocument)) continue;
                if (!serialized.includes(record.uuid)) {
                    unscoped ??= unscopedActorIds(data);
                    if (!unscoped.has(old.id)) continue;
                }
                records.set(record.uuid, {...record, data: variantFlag(old) ? dataOf(old) : clone(record.data),
                    baseName: variantFlag(old)?.baseName ?? record.baseName, retained: true, existingOnly: true});
                unused.delete(record.uuid);
            }
        }
    }
    return {records, removedRecords, protectedRecords, deleted, failedIds};
}

/** Plan writes and alias assignments for one source Actor family. */
export async function planActorFamily(originalId, candidates, family, {state, catalog, wanted, usedIds, skipped, excludeNameChange, dataOf}) {
    const available = candidates.filter(record => !record.retained && !record.unavailable);
    const primary = available.length ? choosePrimary(available) : {uuid: null};
    const original = game.actors.get(originalId);
    const knownCandidates = [...candidates, ...[...catalog.removedRecords.values()].filter(r => r.originalId === originalId)];
    let owners = original ? knownOwner(original, knownCandidates, dataOf) : new Set();
    if (original && !owners.size && catalog.deleted.has(sourceFlag(original))) {
        const source = actorSource(original._stats?.compendiumSource ?? original.flags?.core?.sourceId);
        if (source) owners.add(source.uuid);
        else if (variantFlag(original)) owners.add(variantFlag(original).sourceUuid);
    }
    if (original && protectedActor(original)) {
        skipped.push(original.name);
        return;
    }
    if (original && !owners.size) {
        throw new Error(`Nie można przejąć ID aktora „${original.name}”: brak potwierdzonego źródła.`);
    }
    if (owners.size === 1) family.bindings.set(originalId, [...owners][0]);
    family.ambiguous = owners.size > 1;
    for (const record of candidates) {
        const previous = state.variants[record.uuid];
        let current = previous ? game.actors.get(previous.worldId) : null;
        if (current && variantFlag(current)?.sourceUuid !== record.uuid) current = null;
        if (!current && original && owners.size === 1 && owners.has(record.uuid)) current = original;
        let worldId = originalId;
        if (record.uuid !== primary.uuid) {
            worldId = state.aliases[record.uuid];
            if (!worldId || (game.actors.has(worldId) && variantFlag(game.actors.get(worldId))?.sourceUuid !== record.uuid)) {
                let salt = 0;
                do {worldId = (await digest(`${SCOPE}:${record.uuid}:${salt++}`)).slice(0, 16);} while (usedIds.has(worldId));
                family.aliases.set(record.uuid, worldId);
            }
        }
        usedIds.add(worldId);
        for (const actor of [current, game.actors.get(worldId)]) {
            if (actor && protectedActor(actor)) throw new Error(`Aktor „${actor.name}” jest postacią gracza lub uczestniczy w walce.`);
        }
        const currentFolder = current?.folder?.id ?? current?.folder ?? null;
        const canRestoreFolder = !!game.packs.get(record.pack) || game.folders.has(record.sourceFolder);
        const currentFolderModule = folderModule(currentFolder);
        const foreignFolder = currentFolderModule && currentFolderModule !== record.module;
        const preserveFolder = !!current && (!canRestoreFolder
            || (record.uuid === primary.uuid && worldId === current.id && !foreignFolder));
        const refresh = wanted.has(record.module) || !current || !variantFlag(current);
        const data = refresh ? {...record.data, flags: {...record.data.flags}} : dataOf(current);
        const baseName = refresh ? record.baseName : variantFlag(current).baseName;
        data._id = worldId;
        data.name = displayName({...record, baseName}, primary);
        if (excludeNameChange?.has(record.module) && current && worldId === current.id && current.name !== data.name) {
            const aliases = [...new Set([
                ...(current.flags?.[SCOPE]?.nameAliases ?? []), baseName, data.flags?.babele?.originalName,
                record.raw?.name, current.name
            ].filter(Boolean))];
            family.assignments.push({...record, worldId, referenceNames: aliases});
            family.bindings.set(current.id, record.uuid);
            continue;
        }
        data.flags ??= {};
        data.flags['warhammer-lib'] = {...data.flags['warhammer-lib'], source: record.module};
        data.flags.core = {...data.flags.core, sourceId: record.uuid};
        data._stats = {...data._stats, compendiumSource: record.uuid};
        data.flags[SCOPE] = {...data.flags[SCOPE], nameAliases: [...new Set([
            ...(current?.flags?.[SCOPE]?.nameAliases ?? []), baseName, data.flags.babele?.originalName, record.raw?.name
        ].filter(Boolean))], actorVariant: {sourceUuid: record.uuid, originalId, module: record.module,
            baseName, publicationKey: record.publication?.key ?? null, sourceFolder: record.sourceFolder,
            role: record.uuid === primary.uuid ? 'primary' : 'secondary', retained: !!record.retained, schema: 1}};
        family.assignments.push({...record, worldId, referenceNames: [...data.flags[SCOPE].nameAliases, current?.name].filter(Boolean)});
        family.plans.push({type: 'Actor', id: worldId, data, raw: record.raw, record, current,
            sourceFolder: record.sourceFolder, preserveFolder, currentFolder,
            ownership: current?.ownership ?? original?.ownership,
            mixed: !!original && owners.size > 1, refresh});
        if (current) family.bindings.set(current.id, record.uuid);
    }
    const worldIds = new Map();
    for (const {module, worldId} of family.assignments) {
        if (worldIds.has(module) && worldIds.get(module) !== worldId) throw new Error(`Kilka źródeł aktora ${originalId} w tym samym module.`);
        worldIds.set(module, worldId);
    }
}

/** Build the complete Actor variant write plan across all touched Actor IDs. */
export async function buildActorPlan(requests, state, catalog, progress, problems, {dataOf, noteProblem}) {
    const wanted = new Set(requests.filter(r => r.mode !== 'delete' && r.settings.actors).map(r => r.module.id));
    const excludeNameChange = new Set(requests.filter(r => r.mode !== 'delete' && r.settings.actors && r.settings.excludeNameChange).map(r => r.module.id));
    const touched = new Set();
    for (const record of catalog.records.values()) if (wanted.has(record.module)
        && requests.some(r => r.module.id === record.module && (!r.actorIds || r.actorIds.includes(record.originalId)))) touched.add(record.originalId);
    for (const entry of Object.values(state.variants)) if (catalog.deleted.has(entry.module)) touched.add(entry.originalId);
    for (const actor of values(game.actors)) if (catalog.deleted.has(sourceFlag(actor))) touched.add(actor.id);
    const groups = new Map();
    for (const record of catalog.records.values()) {
        if (!groups.has(record.originalId)) groups.set(record.originalId, []);
        groups.get(record.originalId).push(record);
    }
    const plans = [], assignments = [], oldBindings = new Map(), ambiguities = new Set();
    const usedIds = new Set(values(game.actors).map(actor => actor.id ?? actor._id));
    const skipped = [], frozen = new Map();
    for (const [originalId, candidates] of groups) {
        if (!touched.has(originalId)) continue;
        await progress('Planowanie wariantów aktorów…', 0.31);
        if (catalog.failedIds.has(originalId)) {
            frozen.set(originalId, candidates);
            touched.delete(originalId);
            continue;
        }
        const family = {plans: [], assignments: [], bindings: new Map(), aliases: new Map(), ambiguous: false};
        try {
            await planActorFamily(originalId, candidates, family, {state, catalog, wanted, usedIds, skipped, excludeNameChange, dataOf});
        } catch (error) {
            if (!problems) throw error;
            noteProblem(problems, {type: 'Actor', id: originalId, name: candidates[0]?.baseName ?? originalId,
                modules: [...new Set(candidates.map(candidate => candidate.module))]}, error);
            frozen.set(originalId, candidates);
            touched.delete(originalId);
            continue;
        }
        plans.push(...family.plans);
        assignments.push(...family.assignments);
        for (const [id, uuid] of family.bindings) oldBindings.set(id, uuid);
        for (const [uuid, id] of family.aliases) state.aliases[uuid] = id;
        if (family.ambiguous) ambiguities.add(originalId);
    }
    for (const candidates of frozen.values()) {
        for (const record of candidates) {
            const actor = record.existingOnly ? game.actors.get(state.variants[record.uuid]?.worldId ?? record.originalId) : null;
            if (!actor) continue;
            const data = dataOf(actor);
            assignments.push({...record, worldId: actor.id,
                referenceNames: [...(data.flags?.[SCOPE]?.nameAliases ?? []), data.name].filter(Boolean)});
            oldBindings.set(actor.id, record.uuid);
        }
    }
    for (const record of catalog.protectedRecords) {
        assignments.push(record);
        oldBindings.set(record.worldId, record.uuid);
        state.variants[record.uuid] = {...state.variants[record.uuid], worldId: record.worldId,
            originalId: record.originalId, module: record.module, publicationKey: record.publication?.key ?? null,
            baseName: record.baseName, retained: true};
    }
    return {plans, assignments, oldBindings, ambiguities, touched, skipped};
}
