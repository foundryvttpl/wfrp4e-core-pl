import {documentPatch, copyUpdate} from './content-diff.js';
import {encodeSnapshot, decodeSnapshot, MAX_SNAPSHOT_CHARACTERS} from './content-snapshot-codec.js';
import {SCOPE, clone, values, variantFlag} from './actor-variants-core.js';

export const KEY = 'contentLifecycle';
// Bound both individual writes and the combined settings sent at world login.
// The previous backup stays intact until all compressed new parts exist.
export const SNAPSHOT_CHARS = 2_000_000;

/**
 * Return all existing World Folders ordered from deepest child to root so
 * empty container pruning never rejects a parent that still holds children.
 */
export function foldersChildrenFirst() {
    const depth = folder => {
        let result = 0, current = folder;
        const seen = new Set();
        while (current && !seen.has(current.id)) {
            seen.add(current.id);
            result++;
            const parent = current.folder?.id ?? current.folder;
            current = game.folders.get(parent);
        }
        return result;
    };
    return values(game.folders).sort((a, b) => depth(b) - depth(a));
}

/**
 * Load lifecycle state from world settings and reconcile variant ownership
 * directly from live Actor flags so DEV/production swaps never duplicate aliases.
 */
export function loadState(scope) {
    const state = clone(game.settings.get(scope, KEY) ?? {});
    state.schema ??= 1;
    state.variants ??= {};
    state.documents ??= {};
    state.aliases ??= {};
    state.excludedModules ??= {};
    for (const actor of values(game.actors)) {
        const flag = variantFlag(actor);
        if (!flag || actor.flags?.[SCOPE]?.privateCopy) continue;
        const existing = state.variants[flag.sourceUuid];
        if (!existing || variantFlag(game.actors.get(existing.worldId))?.sourceUuid !== flag.sourceUuid) {
            state.variants[flag.sourceUuid] = {worldId: actor.id, originalId: flag.originalId,
                module: flag.module, publicationKey: flag.publicationKey, baseName: flag.baseName,
                retained: !!flag.retained};
        }
        if (state.excludedModules[flag.module]) state.variants[flag.sourceUuid].retained = true;
        if (actor.id !== flag.originalId) state.aliases[flag.sourceUuid] ??= actor.id;
    }
    for (const [uuid, entry] of Object.entries(state.variants)) {
        const actor = game.actors.get(entry.worldId);
        if (!actor || (variantFlag(actor) && variantFlag(actor).sourceUuid !== uuid)) delete state.variants[uuid];
    }
    return state;
}

/** Persist lifecycle state and refresh the undo button availability state. */
export async function saveState(scope, state) {
    await game.settings.set(scope, KEY, state);
    for (const button of globalThis.document?.querySelectorAll?.('.wfrp4e-undo-content') ?? []) {
        button.disabled = !state.backup && !state.pending;
    }
}

export function snapshotKey(scope, slot, part) {
    const key = `${KEY}Snapshot${slot}_${part}`;
    if (!game.settings.settings?.has(`${scope}.${key}`)) {
        game.settings.register(scope, key, {scope: 'world', config: false, type: String, default: ''});
    }
    return key;
}

function highestPersistedChunkCount(scope, slot, countKey) {
    let count = Number(game.settings.get(scope, countKey) || 0);
    // WorldSettings exposes all rows including unregistered tail chunks.
    const prefix = `${scope}.${KEY}Snapshot${slot}_`;
    for (const setting of values(game.settings.storage?.get('world'))) {
        const suffix = setting.key?.startsWith(prefix) ? setting.key.slice(prefix.length) : '';
        if (/^\d+$/u.test(suffix)) count = Math.max(count, Number(suffix) + 1);
    }
    return count;
}

/**
 * Compress and store a pre-operation snapshot in the alternating slot so the
 * previous backup stays intact until every new chunk has persisted.
 */
export async function storeSnapshot(scope, snapshot, previous, progress, onMetrics) {
    if (previous?.storage === 1 && previous.chunks * SNAPSHOT_CHARS > MAX_SNAPSHOT_CHARACTERS) {
        throw new Error('Zapisana duża kopia w starym formacie wymaga bezpiecznej kompresji przed kolejną operacją. Nie zmieniono zawartości świata ani poprzedniej kopii.');
    }
    const slot = [1, 2].includes(previous?.storage) ? 1 - previous.slot : 0;
    await progress?.('Kompresowanie kopii bezpieczeństwa…', 0.5, true);
    const packed = await encodeSnapshot(snapshot), data = packed.data;
    const count = Math.ceil(data.length / SNAPSHOT_CHARS);
    const metrics = {snapshotCharacters: packed.characters, snapshotStoredCharacters: data.length, snapshotChunks: count,
        snapshotDocuments: snapshot.before.length, snapshotFolders: snapshot.folders.length};
    progress?.count?.(metrics);
    onMetrics?.(metrics);
    const countKey = snapshotKey(scope, slot, 'count');
    const oldCount = highestPersistedChunkCount(scope, slot, countKey);
    // Record high-water mark before writing chunk 0 so failed retries clean tails.
    await game.settings.set(scope, countKey, String(Math.max(count, oldCount)));
    for (let part = 0; part < count; part++) {
        await progress?.(`Zapisywanie kopii bezpieczeństwa: ${part + 1}/${count}`, 0.5 + 0.05 * (part / count));
        await game.settings.set(scope, snapshotKey(scope, slot, part), data.slice(part * SNAPSHOT_CHARS, (part + 1) * SNAPSHOT_CHARS));
    }
    for (let part = count; part < oldCount; part++) await game.settings.set(scope, snapshotKey(scope, slot, part), '');
    await game.settings.set(scope, countKey, String(count));
    return {storage: 2, encoding: packed.encoding, characters: packed.characters, slot, chunks: count, time: snapshot.time};
}

/** Reassemble and decode a stored snapshot pointer. */
export async function readSnapshot(scope, pointer) {
    if (![1, 2].includes(pointer?.storage)) return pointer;
    if (![0, 1].includes(pointer.slot) || !Number.isInteger(pointer.chunks) || pointer.chunks < 1
        || (pointer.storage === 2 && pointer.chunks > Math.ceil(MAX_SNAPSHOT_CHARACTERS / SNAPSHOT_CHARS))) {
        throw new Error('Nieprawidłowy wskaźnik kopii bezpieczeństwa. Kopia pozostaje zachowana.');
    }
    const parts = [];
    for (let part = 0; part < pointer.chunks; part++) {
        const value = game.settings.get(scope, snapshotKey(scope, pointer.slot, part));
        if (typeof value !== 'string' || !value.length) throw new Error('Brakuje części zapisanej kopii bezpieczeństwa.');
        parts.push(value);
    }
    return pointer.storage === 2 ? decodeSnapshot(parts.join(''), pointer) : JSON.parse(parts.join(''));
}

/** Wipe a superseded or consumed snapshot slot so settings stay compact. */
export async function clearSnapshotSlot(scope, slot) {
    if (![0, 1].includes(slot)) return;
    try {
        const countKey = snapshotKey(scope, slot, 'count');
        const count = highestPersistedChunkCount(scope, slot, countKey);
        for (let part = 0; part < count; part++) {
            await game.settings.set(scope, snapshotKey(scope, slot, part), '');
        }
        if (count > 0 || Number(game.settings.get(scope, countKey) || 0) !== 0) {
            await game.settings.set(scope, countKey, '0');
        }
    } catch (error) {
        console.warn('WFRP PL | Nie udało się wyczyścić poprzedniego slotu kopii bezpieczeństwa', error);
    }
}

/**
 * Recreate deleted snapshot folders and reparent existing ones topologically so
 * reparenting never temporarily exceeds Foundry's FOLDER_MAX_DEPTH = 4.
 */
export async function restoreSnapshotFolders(snapshot, progress, {createWorldDocuments, OP}) {
    const missing = snapshot.folders.filter(data => !game.folders.has(data._id));
    while (missing.length) {
        const ready = missing.filter(data => !data.folder || game.folders.has(data.folder));
        if (!ready.length) throw new Error('Nie można odtworzyć powiązań folderów z kopii bezpieczeństwa.');
        await progress?.('Przywracanie brakujących folderów…', 0.1);
        await createWorldDocuments('Folder', ready.map(clone));
        for (const data of ready) missing.splice(missing.indexOf(data), 1);
    }
    if (snapshot.folderMode === 'dependencies') return;
    const byId = new Map(snapshot.folders.map(data => [data._id, data]));
    const depthOf = (id, getParent) => {
        let depth = 0;
        const seen = new Set();
        while (id && !seen.has(id)) {seen.add(id); depth++; id = getParent(id);}
        return depth;
    };
    const worldDepth = id => depthOf(id, currentId => {
        const current = game.folders.get(currentId);
        return current ? (current.folder?.id ?? current.folder ?? null) : null;
    });
    const targetDepth = id => depthOf(id, currentId => byId.get(currentId)?.folder ?? null);
    const isDescendant = (candidateId, ancestorId) => {
        let id = candidateId;
        const seen = new Set();
        while (id && !seen.has(id)) {
            if (id === ancestorId) return true;
            seen.add(id);
            const current = game.folders.get(id);
            id = current ? (current.folder?.id ?? current.folder ?? null) : null;
        }
        return false;
    };
    const existing = snapshot.folders
        .map(data => ({data, folder: game.folders.get(data._id)}))
        .filter(entry => entry.folder);
    for (const {data, folder} of [...existing].sort((a, b) => targetDepth(a.data._id) - targetDepth(b.data._id))) {
        const targetParent = data.folder ?? null;
        const currentParent = folder.folder?.id ?? folder.folder ?? null;
        if (currentParent === targetParent) continue;
        if (targetParent && (!game.folders.has(targetParent) || isDescendant(targetParent, folder.id))) continue;
        const parentDepth = targetParent ? worldDepth(targetParent) : 0;
        if (targetDepth(data._id) <= worldDepth(folder.id) && parentDepth + 1 <= worldDepth(folder.id)) {
            await folder.update({folder: targetParent}, {...OP});
        }
    }
    const remaining = [...existing];
    while (remaining.length) {
        const pendingIds = new Set(remaining.map(entry => entry.data._id));
        const ready = remaining.filter(entry => !pendingIds.has(entry.data.folder));
        const batch = ready.length ? ready : remaining;
        for (const entry of batch) {
            const patch = documentPatch(entry.folder, entry.data);
            if (patch) await entry.folder.update(copyUpdate(patch), {...OP});
        }
        if (!ready.length) break;
        for (const entry of ready) remaining.splice(remaining.indexOf(entry), 1);
    }
}

/**
 * Restore all snapshot document payloads, remove documents created by the
 * aborted/undone operation, and restore folder/pack placements and flags.
 */
export async function restoreSnapshotDocuments(snapshot, progress, {
    collection, replaceDocument, createWorldDocuments, deleteWorldDocument, sourceFlag, OP
}) {
    let restored = 0;
    for (const saved of snapshot.before) {
        await progress?.(`Przywracanie dokumentów: ${++restored}/${snapshot.before.length} — ${saved.data.name ?? saved.id}`,
            0.2 + 0.6 * restored / Math.max(snapshot.before.length, 1));
        const target = collection(saved.type);
        const existing = target.get(saved.id);
        if (existing) await replaceDocument(existing, saved.data);
        else {
            await createWorldDocuments(saved.type, [clone(saved.data)]);
            if (saved.type === 'Actor') await replaceDocument(target.get(saved.id), saved.data);
        }
    }
    for (const created of snapshot.created) {
        if (collection(created.type)?.has(created.id)) await deleteWorldDocument(created.type, created.id);
    }
    for (const placement of snapshot.placements) {
        const document = collection(placement.type)?.get(placement.id);
        if (document && (document.folder?.id ?? document.folder ?? null) !== placement.folder) {
            await document.update({folder: placement.folder}, {...OP});
        }
    }
    for (const placement of snapshot.packPlacements ?? []) {
        const pack = game.packs.get(placement.id);
        if (pack && (pack.folder?.id ?? null) !== placement.folder) await pack.setFolder(placement.folder);
    }
    const beforeIds = new Set(snapshot.folders.map(f => f._id));
    for (const folder of snapshot.folderMode === 'dependencies' ? [] : foldersChildrenFirst()) {
        if (!beforeIds.has(folder.id) && (snapshot.modules.includes(sourceFlag(folder))
            || snapshot.modules.includes(folder.flags?.['warhammer-lib']?.contentModule)
            || folder.flags?.['warhammer-lib']?.contentCategory)) {
            if (!folder.contents.length && !values(game.folders).some(f => (f.folder?.id ?? f.folder) === folder.id)) {
                await deleteWorldDocument('Folder', folder.id);
            }
        }
    }
    for (const [module, value] of Object.entries(snapshot.initialized)) await game.settings.set(module, 'initialized', value);
}
