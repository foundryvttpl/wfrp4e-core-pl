import {documentPatch, documentChanges, unsupportedChild, copyUpdate, changeCounts} from './content-diff.js';
import {sourceReadContext} from './content-source-reader.js';
import {hasActorReference} from './content-reference-scan.js';
import {
    SCOPE, clone, values, variantFlag, sourceFlag, actorSource, compendiumModule,
    comparable, digest, referenceMaps, rewriteReferences, unscopedActorIds
} from './actor-variants-core.js';
import {SourceCatalogUnavailableError} from './content-localization.js';
import './v14-migration-compatibility.js';
import './crew-defaults-compatibility.js';
import {withSourceActorContext, withSourceSceneContext, automaticActorValues} from './source-import-compatibility.js';
import {inspectDocumentWrite, inspectionHtml, problemsHtml} from './content-plan-diagnostics.js';
import {
    automaticActorBaseline, actorBaselineValues, automaticActorNoop, keepAutomaticEffects, keepWorldWounds
} from './content-actor-baseline.js';
import {sceneDigest, automaticSceneChange, keepAutomaticTokenValues} from './content-scene-data.js';
import {
    KEY, foldersChildrenFirst, loadState as loadStoredState, saveState as saveStoredState,
    storeSnapshot, readSnapshot as readStoredSnapshot, clearSnapshotSlot,
    restoreSnapshotFolders, restoreSnapshotDocuments
} from './content-snapshot-store.js';
import {
    protectedActor, folderModule, optionalPacksFor as findOptionalPacks,
    readActorCatalog, buildActorPlan
} from './content-actor-planner.js';
import {
    preloadSceneActorDependencies, buildOtherPlans, resolveSharedDocuments
} from './content-other-planner.js';

const PATCH = Symbol.for(`${SCOPE}.${KEY}`);
const TYPES = {Actor: 'actors', JournalEntry: 'journals', Item: 'items', Scene: 'scenes',
    RollTable: 'tables', Macro: 'macros', Playlist: 'playlists', Cards: 'cards', Adventure: 'adventures'};
const COLLECTIONS = {...TYPES, JournalEntry: 'journal', RollTable: 'tables'};
// Foundry mutates operation arguments (parent, pack, data, ids, updates).
// This is an immutable template: every database call must get a fresh copy.
const OP = Object.freeze({pack: null, keepId: true, keepEmbeddedIds: true, skipItems: true,
    skipSpecialisationChoice: true, skipDeletingItems: true, wfrp4eContentLifecycle: true});
let policyPromise;
let queue = Promise.resolve();
let writingActors = false;
let operationStatus = null;
let activeOperationControls = null;
let lastOperation = null;
let lastInspection = null;
let lastProblems = [];

function operationProgress(callback) {
    const started = Date.now();
    const stages = {};
    let stage = 'przygotowanie', stageStarted = started;
    const counters = {};
    const notification = ui.notifications.info('Przygotowywanie zawartości modułu…', {progress: true, console: false});
    const controls = new Map();
    for (const button of globalThis.document?.querySelectorAll?.('.module-list button, .wfrp4e-update-all') ?? []) {
        controls.set(button, button.disabled);
        button.disabled = true;
    }
    for (const button of globalThis.document?.querySelectorAll?.('.wfrp4e-undo-content') ?? []) {
        button.disabled = true;
    }
    activeOperationControls = controls;
    let lastYield = 0, lastUpdate = 0, lastPct = 0;
    const report = async (message, pct, force = false) => {
        const now = Date.now();
        lastPct = Math.max(lastPct, pct ?? lastPct);
        operationStatus = {message, pct: lastPct, updatedAt: now, elapsedMs: now - started, counters: {...counters}};
        if (force || now - lastUpdate >= 80) {
            callback?.(message);
            notification?.update?.({message, pct: lastPct});
            lastUpdate = now;
        }
        // Awaiting already-resolved promises never gives Chromium a chance to
        // paint. Yield to a browser task during CPU-heavy preparation as well.
        if (force || Date.now() - lastYield >= 25) {
            await new Promise(resolve => setTimeout(resolve, 0));
            lastYield = Date.now();
        }
    };
    report.stage = name => {
        const now = Date.now();
        stages[stage] = (stages[stage] ?? 0) + now - stageStarted;
        stage = name; stageStarted = now;
    };
    report.count = values => Object.assign(counters, values);
    report.close = outcome => {
        report.stage('koniec');
        lastOperation = {outcome, elapsedMs: Date.now() - started, stages, counters: {...counters}};
        notification?.remove?.(); operationStatus = null;
        if (activeOperationControls === controls) activeOperationControls = null;
        for (const [button, disabled] of controls) button.disabled = disabled;
        const savedState = (() => {try {return game.settings?.get?.(scope(), KEY);} catch {return null;}})();
        for (const button of globalThis.document?.querySelectorAll?.('.wfrp4e-undo-content') ?? []) {
            button.disabled = !savedState?.backup && !savedState?.pending;
        }
    };
    return report;
}

const scope = () => game.wfrp4eCorePl?.MODULE_ID ?? 'wfrp4e-core-pl';
const enabled = () => game.system.id === 'wfrp4e' && game.i18n.lang === 'pl';
const collection = type => game[COLLECTIONS[type]];
const dataOf = document => document.toObject();
const idOf = document => document.id ?? document._id;
const moduleOf = pack => pack.metadata?.packageName ?? pack.collection?.split('.')[0];
const moduleLabel = module => game.wfrp4eCorePl?.contentOrganization?.titleFor?.(module.id, module.title)
    ?? (typeof premiumModuleTitle === 'function' ? premiumModuleTitle(module.id, module.title) : module.title);
const packLabel = pack => {
    const module = game.modules.get(moduleOf(pack));
    return module ? moduleLabel(module) : pack.metadata?.label ?? 'zawartość modułu';
};

export const managedModule = module => enabled() && module?.id?.startsWith('wfrp4e-')
    && (module.protected || Object.hasOwn(game.wfrp4e?.config?.premiumModules ?? {}, module.id));

/** Return optional Actor/Macro compendium packs outside `flags.initializationPacks`. */
export const optionalPacksFor = module => findOptionalPacks(module, moduleOf);

function initialized(id) {try {return !!game.settings.get(id, 'initialized');} catch {return false;}}
function documentModule(document) {
    if (document?.flags?.[SCOPE]?.privateCopy) return null;
    return sourceFlag(document)
        ?? compendiumModule(document?._stats?.compendiumSource)
        ?? compendiumModule(document?.flags?.core?.sourceId);
}

async function policy() {
    policyPromise ??= (async () => {
        const response = await fetch(`modules/${scope()}/modules/actor-source-policy.json`);
        if (!response.ok) throw new Error('Nie można wczytać dat publikacji aktorów.');
        return response.json();
    })();
    return policyPromise;
}

const loadState = () => loadStoredState(scope());
const saveState = state => saveStoredState(scope(), state);
const readSnapshot = pointer => readStoredSnapshot(scope(), pointer);

function sourceUuid(pack, data, type) {return `Compendium.${pack.collection}.${type}.${data._id}`;}

function noteProblem(problems, problem, error) {
    if (!problems || error instanceof SourceCatalogUnavailableError) throw error;
    console.error(`WFRP PL | Pominięto „${problem.name}”`, error);
    problems.push({...problem, reason: error?.message ?? String(error)});
}

async function readDocuments(sources, pack, ids, optionsFor, failed) {
    try {return await sources.read(pack, ids, optionsFor(ids));}
    catch (error) {
        if (!failed) throw error;
        if (ids.length === 1) {failed(ids[0], error); return [];}
        const documents = [];
        for (const id of ids) documents.push(...await readDocuments(sources, pack, [id], optionsFor, failed));
        return documents;
    }
}

function assertDeletionCurrent(plan) {
    const document = collection(plan.type).get(plan.id);
    if (!document || document.hasPlayerOwner || (plan.type === 'Actor' && protectedActor(document))
        || JSON.stringify(dataOf(document)) !== JSON.stringify(plan.data)) {
        throw new Error(`Dokument „${plan.data.name ?? plan.id}” zmienił się lub jest chroniony. Ponów operację.`);
    }
}

function legacyMatches(current, incoming, raw) {
    const one = JSON.parse(comparable(current));
    const two = JSON.parse(comparable(incoming));
    const three = JSON.parse(comparable(raw ?? incoming));
    function match(a, b, c) {
        if (a === b || a === c) return true;
        if (Array.isArray(a)) {
            if (!Array.isArray(b) || !Array.isArray(c)) return false;
            if (a.some(v => v?._id)) {
                const left = new Map(b.map(v => [v._id, v])), right = new Map(c.map(v => [v._id, v]));
                return a.length === b.length && a.every(v => left.has(v._id) && match(v, left.get(v._id), right.get(v._id)));
            }
            return a.length === b.length && a.every((v, i) => match(v, b[i], c[i]));
        }
        if (a && typeof a === 'object') return Object.keys(a).every(key => match(a[key], b?.[key], c?.[key]));
        return false;
    }
    return match(one, two, three);
}

function rootUpdate(document, incoming) {
    return documentPatch(document, incoming);
}

// Fingerprint of the prepared source payload, not of the saved world copy.
function sourceDigest(data) {
    const {active, ...source} = data;
    return digest(`${comparable(source)}\n${JSON.stringify(data.flags?.[SCOPE] ?? null)}`);
}

// Resolve existing placements before deciding which documents need backup.
function comparableTarget(plan) {
    const current = collection(plan.type).get(plan.id);
    if (!current) return null;
    const data = {...plan.data};
    if (plan.preserveFolder && plan.current && (!plan.currentFolder || game.folders.has(plan.currentFolder))) data.folder = plan.currentFolder;
    else if (plan.referencesOnly && plan.current) data.folder = plan.current.folder?.id ?? plan.current.folder ?? null;
    else {
        const folder = game.folders.get(plan.sourceFolder);
        const moduleId = plan.record?.module ?? plan.module;
        if (folder && (plan.type !== 'Actor' || folderModule(plan.sourceFolder) === moduleId)) data.folder = plan.sourceFolder;
        else {
            const roots = values(game.folders).filter(folder => folder.type === plan.type
                && sourceFlag(folder) === moduleId && folder.flags?.['warhammer-lib']?.contentRoot === true);
            if (plan.sourceFolder != null || roots.length !== 1) return null;
            data.folder = roots[0].id;
        }
    }
    if (plan.ownership) data.ownership = clone(plan.ownership);
    else data.ownership ??= {default: 0, [game.user.id]: 3};
    if (plan.type === 'Scene') data.active = current.active ?? dataOf(current).active;
    return data;
}

async function rememberPlan(state, plan, verifiedHash = null) {
    const document = collection(plan.type).get(plan.id);
    const data = verifiedHash ? null : dataOf(document);
    const hash = verifiedHash ?? await digest(data);
    const automaticBaseline = plan.type === 'Actor' ? plan.comparedBaseline ?? actorBaselineValues(data) : undefined;
    const currentSceneHash = async () => plan.comparedSceneHash ?? sceneDigest(data ?? dataOf(document));
    if (plan.type === 'Actor' && plan.record) {
        const sourceAutomaticBaseline = plan.record.existingOnly ? state.variants[plan.record.uuid]?.sourceAutomaticBaseline : actorBaselineValues(plan.record.data);
        state.variants[plan.record.uuid] = {worldId: plan.id, originalId: plan.record.originalId,
            module: plan.record.module, publicationKey: plan.record.publication?.key ?? null,
            baseName: plan.record.baseName, retained: !!plan.record.retained, hash, hashVersion: 2, automaticBaseline,
            ...(sourceAutomaticBaseline ? {sourceAutomaticBaseline} : {}),
            ...(plan.sourceHash ? {sourceHash: plan.sourceHash} : {}),
            ...(plan.sourceHash && plan.record.sourceRevision ? {sourceRevision: plan.record.sourceRevision} : {})};
    } else if (plan.referencesOnly) {
        const flag = variantFlag(document);
        const entry = flag ? state.variants[flag.sourceUuid] : state.documents[`${plan.type}:${plan.id}`];
        if (entry) {
            entry.hash = hash; entry.hashVersion = 2;
            if (automaticBaseline) entry.automaticBaseline = automaticBaseline;
            if (plan.type === 'Scene') entry.sceneHash = await currentSceneHash();
        }
    } else {
        state.documents[`${plan.type}:${plan.id}`] = {module: plan.module,
            sourceUuid: `Compendium.${plan.pack}.${plan.type}.${plan.id}`, hash, hashVersion: 2,
            ...(plan.sourceHash ? {sourceHash: plan.sourceHash} : {}),
            ...(plan.sourceHash && plan.sourceRevision ? {sourceRevision: plan.sourceRevision} : {}),
            ...(plan.type === 'Scene' ? {sceneHash: await currentSceneHash()} : {})};
    }
}

async function waitForSceneCanvas(document) {
    let scene = document;
    while (scene && scene.documentName !== 'Scene') scene = scene.parent;
    const board = globalThis.canvas;
    if (!scene || !board?.initialized) return;
    // Scene/Level update callbacks may start Canvas#draw without returning its
    // promise to the database operation. Let it start and wait on public state.
    await new Promise(resolve => setTimeout(resolve, 0));
    const deadline = Date.now() + 60_000;
    while (board.loading) {
        if (Date.now() >= deadline) throw new Error('Rysowanie mapy trwa zbyt długo. Kopia operacji jest zachowana; przeładuj widok Foundry przed ponowieniem.');
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (board.scene === scene && !board.ready) throw new Error('Widok mapy nie jest gotowy do aktualizacji. Przeładuj Foundry i przywróć przerwaną operację.');
}

function embeddedUpdateSatisfied(document, update) {
    if (!document || typeof document.constructor.cleanData !== 'function' || typeof document.updateSource !== 'function') return false;
    try {
        // Foundry omits successful no-ops from the returned array after native
        // migration, sanitization and validation. Verify that exact condition;
        // a missing ID with a remaining change must still abort and roll back.
        const input = copyUpdate(update);
        const changes = document.constructor.cleanData(input, {
            migrate: true, sanitize: true, partial: true
        }, {creation: false, model: document, source: document._source});
        const diff = document.updateSource(changes, {clean: true, dryRun: true, fallback: false, recursive: true});
        return diff != null && Object.keys(diff).length === 0;
    } catch {return false;}
}

// Items of an inactive package stay in the Actor's source, outside its collection.
const writableItemIds = (actor, data) => (data.items ?? [])
    .filter(item => !unsupportedChild(actor.items, 'Item', item)).map(item => item._id).sort();

async function replaceEmbedded(document, incoming, changes) {
    for (const group of changes.collections) {
        const {type, remove, create, update} = group;
        const existing = document.getEmbeddedCollection(type);
        if (remove.length) {
            await waitForSceneCanvas(document);
            await document.deleteEmbeddedDocuments(type, [...remove], {...OP});
            if (remove.some(id => existing.has(id))) throw new Error(`Foundry nie usunęło wszystkich elementów dokumentu „${document.name}”. Kopia operacji jest zachowana.`);
            await waitForSceneCanvas(document);
        }
        const updates = [];
        for (const child of update) {
            const present = existing.get(child.id);
            if (!present) throw new Error(`Brakuje elementu dokumentu „${document.name}”. Kopia operacji jest zachowana.`);
            await replaceEmbedded(present, null, child.changes);
            if (child.changes.patch) updates.push({_id: child.id, ...copyUpdate(child.changes.patch)});
        }
        if (updates.length) {
            await waitForSceneCanvas(document);
            const result = await document.updateEmbeddedDocuments(type, updates, {...OP, diff: true, recursive: true});
            if (Array.isArray(result) && updates.some(child => !result.some(value => idOf(value) === child._id)
                && !embeddedUpdateSatisfied(existing.get(child._id), child))) {
                throw new Error(`Foundry odrzuciło aktualizację elementów dokumentu „${document.name}”. Kopia operacji jest zachowana.`);
            }
            await waitForSceneCanvas(document);
        }
        if (create.length) {
            await waitForSceneCanvas(document);
            const result = await document.createEmbeddedDocuments(type, copyUpdate(create), {...OP});
            if (Array.isArray(result) && create.some(child => !result.some(value => idOf(value) === child._id))) {
                throw new Error(`Foundry nie utworzyło wszystkich elementów dokumentu „${document.name}”. Kopia operacji jest zachowana.`);
            }
            await waitForSceneCanvas(document);
        }
    }
}

async function replaceDocument(document, incoming, reconcile = true, changes = null, preserveAutomatic = false) {
    const invoke = () => replaceDocumentInContext(document, incoming, reconcile, changes, preserveAutomatic);
    if (document.documentName === 'Scene') return withSourceSceneContext([idOf(document)], invoke);
    return withSourceActorContext(document.documentName === 'Actor' ? [idOf(document)] : [], invoke);
}

async function replaceDocumentInContext(document, incoming, reconcile = true, changes = null, preserveAutomatic = false) {
    changes ??= documentChanges(document, incoming);
    await waitForSceneCanvas(document);
    await replaceEmbedded(document, incoming, changes);
    if (changes.patch) {
        await waitForSceneCanvas(document);
        const update = copyUpdate(changes.patch);
        const result = await document.update(update, {...OP, diff: true, recursive: true});
        if (!result && !embeddedUpdateSatisfied(document, update)) throw new Error(`Foundry odrzuciło aktualizację dokumentu „${document.name}”. Kopia operacji jest zachowana.`);
        await waitForSceneCanvas(document);
    }
    if (document.documentName === 'Actor') {
        const expected = JSON.stringify(writableItemIds(document, incoming));
        const matches = () => JSON.stringify(values(document.items).map(idOf).sort()) === expected;
        if (!matches() && reconcile) {
            let nextIncoming = incoming;
            let nextChanges = null;
            if (preserveAutomatic) {
                const currentData = dataOf(document);
                nextIncoming = keepWorldWounds(incoming, currentData);
                nextChanges = keepAutomaticEffects(documentChanges(document, nextIncoming, currentData), currentData);
            }
            await replaceDocument(document, nextIncoming, false, nextChanges, false);
        }
        if (!matches()) throw new Error(`Niezgodny zestaw elementów aktora ${incoming.name}. Kopia operacji jest zachowana.`);
    }
}

async function createWorldDocuments(type, data) {
    const target = type === 'Folder' ? game.folders : collection(type);
    const documentClass = type === 'Folder' ? CONFIG.Folder.documentClass : target.documentClass;
    const create = () => documentClass.createDocuments(data, {...OP});
    const created = type === 'Scene' ? await withSourceSceneContext(data.map(child => child._id), create)
        : await withSourceActorContext(type === 'Actor' ? data.map(child => child._id) : [], create);
    if (data.some(child => !target.has(child._id)
        || (Array.isArray(created) && !created.some(document => idOf(document) === child._id)))) {
        throw new Error(`Foundry nie utworzyło wszystkich dokumentów (${type}). Kopia operacji jest zachowana.`);
    }
    return created;
}

async function deleteWorldDocument(type, id) {
    const target = type === 'Folder' ? game.folders : collection(type);
    const document = target.get(id);
    if (!document) return;
    const documentClass = type === 'Folder' ? CONFIG.Folder.documentClass : target.documentClass;
    await waitForSceneCanvas(document);
    const deleted = await documentClass.deleteDocuments([id], {...OP,
        ...(type === 'Folder' ? {deleteSubfolders: false, deleteContents: false} : {})});
    await waitForSceneCanvas(document);
    // preDelete hooks may filter IDs without throwing. Never clear the source
    // registry or report completion while the requested document still exists.
    if (target.has(id) || (Array.isArray(deleted) && !deleted.some(value => idOf(value) === id))) {
        throw new Error(`Foundry nie usunęło dokumentu „${document.name}”. Kopia operacji jest zachowana.`);
    }
}

async function restoreSnapshot(snapshot, progress) {
    writingActors = true;
    try {
        await restoreSnapshotFolders(snapshot, progress, {createWorldDocuments, OP});
        await restoreSnapshotDocuments(snapshot, progress, {
            collection, replaceDocument, createWorldDocuments, deleteWorldDocument, sourceFlag, OP
        });
    } finally {writingActors = false;}
}

async function assertPlanCurrent(plan) {
    const current = collection(plan.type).get(plan.id);
    let changed = plan.comparedHash ? !current : !!current;
    if (current && plan.comparedHash) {
        const data = dataOf(current), guard = plan.comparedGuard;
        const ownership = data.ownership ?? {}, expected = guard.ownership;
        changed = await digest(data) !== plan.comparedHash || (data.folder ?? null) !== guard.folder
            || data.sort !== guard.sort || Object.keys(ownership).length !== Object.keys(expected).length
            || Object.keys(ownership).some(key => ownership[key] !== expected[key])
            || (variantFlag(data)?.sourceUuid ?? null) !== guard.sourceUuid
            || (sourceFlag(data) ?? null) !== guard.module
            || (data._stats?.compendiumSource ?? null) !== guard.compendiumSource;
        if (current.hasPlayerOwner || (plan.type === 'Actor' && protectedActor(current))) changed = true;
    }
    if (changed) throw new Error(`Dokument „${plan.data.name ?? plan.id}” zmienił się podczas przygotowania. Ponów aktualizację; nie zapisano zmian zawartości.`);
}

async function execute(requests, progress, {inspectOnly = false} = {}) {
    if (!game.user.isGM || (game.users.activeGM && game.users.activeGM.id !== game.user.id)) {
        throw new Error('Operację może wykonać tylko aktywny Mistrz Gry.');
    }
    if (requests.some(request => !managedModule(request.module))) throw new Error('Wybrano książkę spoza zarządzanego importu.');
    const storedRegistry = clone(game.settings.get(scope(), KEY) ?? {});
    delete storedRegistry.backup; delete storedRegistry.pending;
    const state = loadState();
    if (state.pending) throw new Error('Poprzednia operacja została przerwana. Użyj „Cofnij ostatnią operację” przed kolejnym importem.');
    const originalRegistry = clone(state);
    const originalBackup = originalRegistry.backup;
    delete originalRegistry.backup;
    const rules = await policy();
    progress.stage?.('źródła');
    await progress('Sprawdzanie źródeł i odnośników…', 0.01, true);
    const sources = requests.some(request => request.mode !== 'delete')
        ? await sourceReadContext(progress) : {current() {}};
    // Only an update may finish without a faulty element: initialization and
    // removal must stay complete or leave the world as it was.
    const problems = requests.every(request => request.mode === 'update') ? [] : null;
    const plannerHelpers = {
        TYPES, collection, dataOf, documentModule, managedModule, moduleOf,
        moduleLabel, packLabel, noteProblem, readDocuments, sourceUuid, withSourceSceneContext
    };
    const sceneDeps = await preloadSceneActorDependencies(requests, state, progress, sources, problems, plannerHelpers);
    const catalog = await readActorCatalog(requests, state, rules, progress, sources, problems, plannerHelpers, {
        sceneActorIdsByModule: sceneDeps.sceneActorIdsByModule
    });
    const actorPlan = await buildActorPlan(requests, state, catalog, progress, problems, plannerHelpers);
    progress.stage?.('pozostała zawartość');
    const conflicts = [];
    const otherResult = await buildOtherPlans(requests, state, progress, sources, problems, plannerHelpers, {
        preloadedByPack: sceneDeps.preloadedByPack, packIndices: sceneDeps.packIndices
    });
    const skippedOtherCount = otherResult.skippedCount;
    const plans = [...actorPlan.plans, ...resolveSharedDocuments(otherResult.plans, conflicts, documentModule)];
    const maps = referenceMaps(actorPlan.assignments);
    const affectedIds = new Set(actorPlan.touched);
    for (const record of actorPlan.assignments) if (actorPlan.touched.has(record.originalId)) affectedIds.add(record.worldId);
    for (const [id, uuid] of actorPlan.oldBindings) if (actorPlan.touched.has(actorSource(uuid)?.id)) affectedIds.add(id);
    const referenceIds = [...affectedIds].filter(id => /^[A-Za-z0-9]{16}$/u.test(id));
    const referencePattern = referenceIds.length ? new RegExp(referenceIds.join('|'), 'u') : null;
    const movedIds = new Set(actorPlan.ambiguities);
    for (const [id, uuid] of actorPlan.oldBindings) {
        const nextId = maps.explicit.get(uuid);
        if (nextId && nextId !== id) movedIds.add(id);
    }
    const unmanagedIds = [...movedIds].filter(id => /^[A-Za-z0-9]{16}$/u.test(id));
    const unmanagedPattern = unmanagedIds.length ? new RegExp(unmanagedIds.join('|'), 'u') : null;
    const referenceNames = new Map();
    for (const [key, id] of maps.names) {
        if (!id || !affectedIds.has(id)) continue;
        const split = key.indexOf(':'), moduleId = key.slice(0, split), name = key.slice(split + 1);
        if (!referenceNames.has(moduleId)) referenceNames.set(moduleId, new Set());
        referenceNames.get(moduleId).add(name);
    }
    const deleting = [];
    const planned = new Map(plans.map(p => [`${p.type}:${p.id}`, p]));
    let referenceChecked = 0, referenceCandidates = 0;
    progress.stage?.('odnośniki');
    if (referencePattern || unmanagedPattern || catalog.deleted.size || actorPlan.touched.size) for (const [type] of Object.entries(TYPES)) {
        for (const document of values(collection(type))) {
            await progress('Sprawdzanie odnośników w świecie…', 0.4);
            const module = documentModule(document);
            const key = `${type}:${document.id}`;
            const flag = variantFlag(document);
            if (type === 'Actor' && catalog.deleted.has(module) && protectedActor(document)) actorPlan.skipped.push(document.name);
            if (type === 'Actor' && flag && actorPlan.touched.has(flag.originalId)
                && !planned.has(key) && actorPlan.assignments.some(r => r.uuid === flag.sourceUuid && r.worldId !== document.id)) {
                deleting.push({type, id: document.id, data: dataOf(document)});
                continue;
            }
            if (catalog.deleted.has(module) && !document.hasPlayerOwner
                && (type !== 'Actor' || !protectedActor(document))) {
                if (type !== 'Actor' || flag || actorPlan.touched.has(document.id)) {
                    if (!planned.has(key)) deleting.push({type, id: document.id, data: dataOf(document)});
                    continue;
                }
            }
            const isManaged = Boolean(module && managedModule(game.modules.get(module)));
            const scanPattern = isManaged ? referencePattern : unmanagedPattern;
            if (planned.has(key) || !scanPattern) continue;
            referenceChecked++;
            if (!hasActorReference(document, scanPattern, isManaged ? referenceNames.get(module) : null)) continue;
            referenceCandidates++;
            const before = dataOf(document);
            if (!isManaged && [...unscopedActorIds(before)].some(id => actorPlan.ambiguities.has(id))) {
                noteProblem(problems, {type, id: document.id, name: document.name, modules: module ? [module] : []},
                    new Error('Odwołuje się do mieszanego aktora bez wskazania książki. Najpierw wskaż jego źródło.'));
                continue;
            }
            const references = rewriteReferences(before, module, maps, actorPlan.oldBindings, {rewriteCompendium: isManaged});
            if (references !== before && comparable(references) !== comparable(before)) {
                plans.push({type, id: document.id, data: references, current: document,
                    module, preserveFolder: true, currentFolder: document.folder?.id ?? document.folder ?? null, referencesOnly: true});
            }
        }
    }
    progress.count?.({referenceChecked, referenceCandidates});
    for (const removed of deleting.filter(p => p.type === 'Actor')) {
        const uuid = variantFlag(removed.data)?.sourceUuid;
        const consumers = plans.filter(p => p.type !== 'Actor' && (JSON.stringify(p.data).includes(`Actor.${removed.id}`)
            || (uuid && JSON.stringify(p.data).includes(uuid))));
        if (consumers.length && !actorPlan.assignments.some(r => r.uuid === uuid)) {
            throw new Error(`Nie można usunąć aktora „${removed.data.name}”: nadal używają go inne dokumenty. Cofnij wybór usuwania tego modułu.`);
        }
    }
    const changed = [], diagnostics = [];
    let diagnosticBudget = 400;
    const writePlans = [], skippedPlans = [];
    let automaticUnchanged = 0, sourceUnchangedCount = 0;
    const rejected = [];
    progress.stage?.('porównanie');
    for (const plan of plans) {
        await progress('Sprawdzanie istniejącej zawartości…', 0.45);
        if (!plan.referencesOnly) {
            const module = plan.record?.module ?? plan.module;
            plan.data = rewriteReferences(plan.data, module, maps, actorPlan.oldBindings);
        }
        const existing = collection(plan.type).get(plan.id);
        const sameActor = plan.type === 'Actor' && (!plan.record || plan.current === existing);
        if (existing?.hasPlayerOwner || (plan.type === 'Actor' && existing && protectedActor(existing))) {
            const error = new Error(`Dokument „${existing.name}” jest chroniony (postać gracza lub aktor w walce). Jego odnośniki do aktorów nie zostały zmienione.`);
            if (plan.type === 'Actor' && !plan.referencesOnly) throw error;
            noteProblem(problems, {type: plan.type, id: plan.id, name: existing.name, modules: plan.module ? [plan.module] : []}, error);
            rejected.push(plan);
            continue;
        }
        const marker = existing ? state.documents[`${plan.type}:${plan.id}`]
            ?? (plan.type === 'Actor' ? state.variants[variantFlag(existing)?.sourceUuid] : null) : null;
        if (!plan.referencesOnly) plan.sourceHash = plan.record?.unchangedSource ? marker?.sourceHash ?? null : await sourceDigest(plan.data);
        if (plan.record && plan.current && plan.current !== existing) {
            plan.data = keepWorldWounds(plan.data, dataOf(plan.current));
        }
        const target = existing ? comparableTarget(plan) : null;
        const before = existing ? dataOf(existing) : null;
        let projected = null;
        if (existing) {
            projected = target ?? {...plan.data, folder: before.folder,
                ownership: plan.ownership ?? plan.data.ownership ?? {default: 0, [game.user.id]: 3},
                ...(plan.type === 'Scene' ? {active: before.active} : {})};
            if (plan.type === 'Scene') keepAutomaticTokenValues(projected, before, existing);
            if (sameActor) projected = keepWorldWounds(projected, before);
        }
        if (before) plan.comparedGuard = {folder: before.folder ?? null, sort: before.sort,
            ownership: {...before.ownership}, sourceUuid: variantFlag(before)?.sourceUuid ?? null,
            module: sourceFlag(before) ?? null, compendiumSource: before._stats?.compendiumSource ?? null};
        plan.folderUnresolved = !!existing && !target;
        const beforeHash = before ? await digest(before) : null;
        const sourceUnchanged = !!(plan.sourceHash && target && marker?.sourceHash === plan.sourceHash
            && marker.hash === beforeHash && (before.folder ?? null) === (target.folder ?? null)
            && (plan.data._stats?.compendiumSource === undefined
                || plan.data._stats.compendiumSource === before._stats?.compendiumSource));
        if (existing) {
            plan.changes = sourceUnchanged ? {patch: null, collections: [], changed: false}
                : documentChanges(existing, projected, before);
            if (plan.changes.kept?.length) {
                const types = [...new Set(plan.changes.kept.map(child => child.type))].join(', ');
                const error = new Error(`Elementy typu ${types} nie zostały zmienione, bo ich moduł nie jest aktywny.`);
                if (problems) noteProblem(problems, {type: plan.type, id: plan.id, name: existing.name, modules: plan.module ? [plan.module] : []}, error);
                else console.warn(`WFRP PL | „${existing.name}”: ${error.message}`);
            }
            if (sameActor) keepAutomaticEffects(plan.changes, before);
            if (!sourceUnchanged && sameActor && automaticActorNoop(plan.changes, before, projected, marker, automaticActorValues(existing))) {
                plan.changes = {patch: null, collections: [], changed: false};
                automaticUnchanged++;
            }
        }
        if (sourceUnchanged) sourceUnchangedCount++;
        if (existing && target && !plan.changes.changed) {
            plan.comparedHash = beforeHash;
            if (plan.type === 'Actor') plan.comparedBaseline = actorBaselineValues(before);
            if (plan.type === 'Scene') plan.comparedSceneHash = await sceneDigest(before);
            skippedPlans.push(plan);
            continue;
        }
        writePlans.push(plan);
        if (!existing) continue;
        const hash = beforeHash;
        plan.comparedHash = hash;
        const unchanged = marker?.hash && (hash === marker.hash || (!marker.hashVersion
            && await digest(comparable(before, {legacy: true})) === marker.hash));
        const sameRuntimeActivation = marker?.hash && hash !== marker.hash && plan.type === 'Scene' && typeof before.active === 'boolean'
            && (marker.hash === await digest({...before, active: !before.active}) || (!marker.hashVersion
                && marker.hash === await digest(comparable({...before, active: !before.active}, {legacy: true}))));
        const automaticChanges = !unchanged && plan.type === 'Actor' && !plan.mixed
            ? await automaticActorBaseline(before, plan.data, marker, automaticActorValues(existing)) : null;
        const automaticScene = !unchanged && plan.type === 'Scene'
            && await automaticSceneChange(before, target ?? projected, marker);
        const warning = !!(plan.mixed || (marker?.hash ? !unchanged && !sameRuntimeActivation && !automaticChanges && !automaticScene
            : !legacyMatches(before, plan.data, plan.raw ?? plan.originalSource?.())));
        if (warning) changed.push(plan.data.name ?? existing.name);
        if (warning || inspectOnly) {
            const details = inspectDocumentWrite(existing, target ?? plan.data, rootUpdate, Math.min(160, diagnosticBudget), plan.changes, before);
            diagnosticBudget -= details.changes.length;
            diagnostics.push({id: plan.id, type: plan.type,
                name: plan.data.name ?? existing.name, module: plan.record?.module ?? plan.module,
                sourceUuid: plan.record?.uuid ?? marker?.sourceUuid ?? null,
                warning, reason: automaticScene ? 'automaticScene' : automaticChanges ? 'automatic' : !warning ? 'source' : plan.mixed ? 'mixed' : marker?.hash ? 'baseline' : 'legacy',
                automaticChanges: automaticChanges ?? [],
                expectedHash: marker?.hash ?? null, currentHash: hash, hashVersion: marker?.hashVersion ?? null,
                targetResolved: !!target, referencesOnly: !!plan.referencesOnly,
                ...details});
        }
    }
    for (const plan of rejected) plans.splice(plans.indexOf(plan), 1);
    lastProblems = [...problems ?? [], ...conflicts, ...[...new Set(actorPlan.skipped)].map(name => ({type: 'Actor', name,
        modules: [], reason: 'Postać gracza lub aktor w walce: dokument jest chroniony.'}))];
    const plannedWrites = {rootWrites: 0, embeddedCreates: 0, embeddedUpdates: 0, embeddedDeletes: 0};
    for (const plan of writePlans) for (const [key, count] of Object.entries(changeCounts(plan.changes))) plannedWrites[key] += count;
    const totalChecked = plans.length + skippedOtherCount;
    const totalUnchanged = skippedPlans.length + skippedOtherCount;
    const createCount = writePlans.filter(plan => !collection(plan.type).has(plan.id)).length;
    const updateCount = writePlans.filter(plan => collection(plan.type).has(plan.id)).length;
    progress.count?.({...plannedWrites, automaticUnchanged, sourceUnchanged: sourceUnchangedCount,
        checked: totalChecked, unchanged: totalUnchanged, create: createCount, update: updateCount, delete: deleting.length});
    progress.stage?.('sprawdzenie folderów');
    const handlers = new Map(), changedFolderPacks = new Set();
    const sourcePacks = new Set(plans.filter(plan => !plan.referencesOnly).map(plan => plan.record?.pack ?? plan.pack));
    for (const packId of sourcePacks) {
        const pack = game.packs.get(packId);
        if (!pack) continue;
        const moduleId = moduleOf(pack);
        const packPlans = plans.filter(plan => !plan.referencesOnly && (plan.record?.pack ?? plan.pack) === packId);
        const needsPlacement = packPlans.some(plan => !plan.current || !plan.preserveFolder
            || (plan.currentFolder && !game.folders.has(plan.currentFolder)));
        const ownsFolders = values(game.folders).some(folder => folder.type === pack.documentName && sourceFlag(folder) === moduleId);
        if (!needsPlacement && !ownsFolders) continue;
        await progress('Sprawdzanie układu folderów…', 0.46);
        const handler = handlers.get(moduleId) ?? new WarhammerModuleContentHandler(game.modules.get(moduleId));
        handlers.set(moduleId, handler);
        const folderIds = packPlans.map(plan => plan.sourceFolder).filter(Boolean);
        if (!handler.folderChangesRequired || await handler.folderChangesRequired(pack, {folderIds})) changedFolderPacks.add(packId);
    }
    progress.count?.({folderPacks: changedFolderPacks.size});
    lastInspection = {time: Date.now(), inspectOnly, modules: requests.map(request => request.module.id),
        summary: {...sources.counts, referenceChecked, referenceCandidates, ...plannedWrites, automaticUnchanged,
            sourceUnchanged: sourceUnchangedCount, checked: totalChecked, unchanged: totalUnchanged,
            create: createCount, update: updateCount, delete: deleting.length, folderPacks: changedFolderPacks.size},
        documents: diagnostics, problems: clone(lastProblems)};
    if (diagnostics.length) console.info('WFRP PL | Diagnostyka planu przed zapisem', clone(lastInspection));
    sources.current();
    if (inspectOnly) return clone(lastInspection);
    if (changed.length && !await foundry.applications.api.DialogV2.confirm({
        window: {title: 'Zmiany w istniejącej zawartości'},
        content: `<p>Wykryto różnice wymagające zatwierdzenia (${changed.length}). Rozwiń nazwę dokumentu, aby zobaczyć planowane zmiany. Przed zapisem zachowam kopię bezpieczeństwa całej operacji.</p><ul style="max-height: min(45vh, 24rem); overflow-y: auto;">${inspectionHtml(lastInspection)}</ul><p>Kontynuować?</p>`,
        yes: {label: 'Zaktualizuj i zachowaj kopię'}, no: {label: 'Anuluj'}
    })) return false;
    sources.current();

    for (const plan of plans) await assertPlanCurrent(plan);
    for (const plan of deleting) assertDeletionCurrent(plan);
    for (const plan of skippedPlans) await rememberPlan(state, plan, plan.comparedHash);
    const registry = clone(state); delete registry.backup; delete registry.pending;
    const registryChanged = JSON.stringify(registry) !== JSON.stringify(storedRegistry);
    const initializationChanged = requests.some(request => request.mode === 'delete'
        || (request.mode === 'initialize' && !initialized(request.module.id)));
    if (!writePlans.length && !deleting.length && !changedFolderPacks.size && !initializationChanged) {
        if (registryChanged) await saveState(state);
        ui.notifications.info(`Brak zmian. Sprawdzono ${totalChecked} dokumentów; kopia poprzedniej operacji pozostaje dostępna.`);
        return true;
    }

    progress.stage?.('kopia bezpieczeństwa');
    const folderWork = changedFolderPacks.size > 0 || deleting.length > 0
        || requests.some(request => request.mode === 'initialize')
        || writePlans.some(plan => !collection(plan.type).has(plan.id) || plan.folderUnresolved || Object.hasOwn(plan.changes?.patch ?? {}, 'folder'));
    const beforeKeys = new Set();
    const snapshot = {modules: [...new Set([...requests.map(r => r.module.id),
        ...plans.map(plan => plan.record?.module ?? plan.module)].filter(Boolean))], before: [], created: [],
        folderMode: folderWork ? 'full' : 'dependencies',
        folders: folderWork ? values(game.folders).map(dataOf) : [], placements: [], initialized: {},
        packPlacements: folderWork ? values(game.packs).map(pack => ({id: pack.collection, folder: pack.folder?.id ?? null})) : [],
        registry: originalRegistry, time: Date.now()};
    if (folderWork) for (const [type] of Object.entries(TYPES)) for (const doc of values(collection(type))) {
        snapshot.placements.push({type, id: doc.id, folder: doc.folder?.id ?? doc.folder ?? null});
    }
    for (const plan of [...writePlans, ...deleting]) {
        await progress('Przygotowywanie kopii bezpieczeństwa…', 0.49);
        const key = `${plan.type}:${plan.id}`;
        if (beforeKeys.has(key)) continue;
        beforeKeys.add(key);
        const current = collection(plan.type).get(plan.id);
        if (current) snapshot.before.push({type: plan.type, id: plan.id, data: dataOf(current)});
        else snapshot.created.push({type: plan.type, id: plan.id});
    }
    if (!folderWork) {
        const needed = new Set();
        for (const saved of snapshot.before) {
            let id = saved.data.folder;
            while (id && !needed.has(id)) {
                needed.add(id);
                const folder = game.folders.get(id);
                if (!folder) break;
                snapshot.folders.push(dataOf(folder));
                id = folder.folder?.id ?? folder.folder ?? null;
            }
        }
    }
    for (const request of requests) snapshot.initialized[request.module.id] = initialized(request.module.id);
    const snapshotPointer = await storeSnapshot(scope(), snapshot, state.backup, progress, metrics => {
        if (lastInspection) Object.assign(lastInspection.summary, metrics);
    });
    sources.current();
    for (const plan of writePlans) await assertPlanCurrent(plan);
    for (const plan of deleting) assertDeletionCurrent(plan);
    state.pending = snapshotPointer;
    await saveState(state);
    writingActors = true;
    const attemptedDeletes = new Set();
    try {
        progress.stage?.('foldery');
        const folderPacks = new Set([...changedFolderPacks,
            ...writePlans.filter(p => !p.referencesOnly && !comparableTarget(p)).map(p => p.record?.pack ?? p.pack)]);
        for (const packId of folderPacks) {
            await progress('Przygotowywanie katalogów zawartości…', 0.56);
            const pack = game.packs.get(packId);
            if (!pack) continue;
            const moduleId = moduleOf(pack);
            const handler = handlers.get(moduleId) ?? new WarhammerModuleContentHandler(game.modules.get(moduleId));
            handlers.set(moduleId, handler);
            const folderPlans = plans.filter(p => !p.referencesOnly && (p.record?.pack ?? p.pack) === packId);
            game.babele?.translatePackFolders?.(pack);
            await handler.createFolders(pack, {folderIds: folderPlans.map(p => p.sourceFolder).filter(Boolean), organize: false});
        }
        let index = 0;
        progress.stage?.('zapis');
        for (const plan of writePlans) {
            await progress(`Zapis zmian ${++index}/${writePlans.length}: ${plan.data.name ?? plan.id}`, 0.6 + 0.38 * index / Math.max(writePlans.length, 1));
            const target = collection(plan.type);
            const current = target.get(plan.id);
            const data = clone(plan.data);
            if (plan.preserveFolder && plan.current && (!plan.currentFolder || game.folders.has(plan.currentFolder))) data.folder = plan.currentFolder;
            else if (plan.referencesOnly && plan.current) data.folder = plan.current.folder?.id ?? plan.current.folder ?? null;
            else if (!plan.referencesOnly) {
                const projected = comparableTarget(plan);
                const packId = plan.record?.pack ?? plan.pack;
                const handler = handlers.get(plan.record?.module ?? plan.module);
                const sourceFolder = game.folders.get(plan.sourceFolder);
                const ownFolder = sourceFolder && (plan.type !== 'Actor'
                    || folderModule(plan.sourceFolder) === (plan.record?.module ?? plan.module));
                data.folder = projected ? projected.folder : ownFolder ? plan.sourceFolder : handler?.rootFolders[packId] ?? null;
            }
            if (plan.ownership) data.ownership = clone(plan.ownership);
            else data.ownership ??= {default: 0, [game.user.id]: 3};
            if (plan.type === 'Scene' && current) data.active = current.active ?? dataOf(current).active;
            if (current) {
                const changes = copyUpdate(plan.changes);
                const beforeFolder = current.folder?.id ?? current.folder ?? null;
                if (beforeFolder !== (data.folder ?? null)) (changes.patch ??= {}).folder = data.folder ?? null;
                else if (changes.patch) delete changes.patch.folder;
                if (changes.patch && !Object.keys(changes.patch).length) changes.patch = null;
                const preserveAutomatic = plan.type === 'Actor' && (!plan.record || plan.current === current);
                await replaceDocument(current, data, true, changes, preserveAutomatic);
            } else {
                await createWorldDocuments(plan.type, [data]);
                if (plan.type === 'Actor') await replaceDocument(target.get(plan.id), data);
            }
            if (plan.type === 'Actor' && plan.record) {
                const actor = target.get(plan.id);
                const actualIds = values(actor.items).map(idOf).sort();
                const expectedIds = writableItemIds(actor, data);
                if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) throw new Error(`Niezgodny zestaw elementów aktora ${data.name}.`);
            }
            await rememberPlan(state, plan);
        }
        for (const plan of deleting) {
            await progress(`Usuwanie zawartości: ${plan.data.name ?? plan.id}`, 0.99);
            assertDeletionCurrent(plan);
            attemptedDeletes.add(`${plan.type}:${plan.id}`);
            await deleteWorldDocument(plan.type, plan.id);
            delete state.documents[`${plan.type}:${plan.id}`];
            for (const [uuid, entry] of Object.entries(state.variants)) if (entry.worldId === plan.id) delete state.variants[uuid];
        }
        for (const request of requests) {
            if (request.mode === 'delete') {
                state.excludedModules[request.module.id] = true;
                for (const [uuid, entry] of Object.entries(state.variants)) if (entry.module === request.module.id && !entry.retained) delete state.variants[uuid];
                for (const folder of foldersChildrenFirst()) {
                    if (sourceFlag(folder) === request.module.id && !folder.contents.length
                        && !values(game.folders).some(f => (f.folder?.id ?? f.folder) === folder.id)) await deleteWorldDocument('Folder', folder.id);
                }
            } else delete state.excludedModules[request.module.id];
            if (request.mode === 'initialize' || request.mode === 'delete') {
                await game.settings.set(request.module.id, 'initialized', request.mode !== 'delete');
            }
        }
        progress.stage?.('porządkowanie');
        await progress('Porządkowanie zawartości…', 0.99, true);
        const involvedModules = new Set([...requests.map(request => request.module.id),
            ...plans.map(plan => plan.record?.module ?? plan.module)].filter(Boolean));
        if (folderWork) for (const folder of foldersChildrenFirst()) {
            if (folder.type !== 'Compendium' && involvedModules.has(sourceFlag(folder))
                && !folder.contents.length
                && !values(game.folders).some(child => (child.folder?.id ?? child.folder) === folder.id)) {
                await deleteWorldDocument('Folder', folder.id);
            }
        }
        if (folderWork) {
            await game.wfrp4eCorePl?.contentOrganization?.consolidate?.([...involvedModules]);
            await game.wfrp4eCorePl?.contentOrganization?.organize({moduleIds: [...involvedModules], managed: true});
            ui.sidebar?.render?.();
        }
        delete state.pending;
        state.backup = snapshotPointer;
        await saveState(state);
        if ([1, 2].includes(originalBackup?.storage) && originalBackup.slot !== snapshotPointer.slot) {
            await clearSnapshotSlot(scope(), originalBackup.slot);
        }
        ui.notifications.info(`Zakończono: zapisano ${writePlans.length}, bez zmian ${totalUnchanged}, usunięto ${deleting.length}. Zachowano kopię bezpieczeństwa.`);
        return true;
    } catch (error) {
        try {
            await progress('Błąd zapisu — przywracanie kopii bezpieczeństwa…', 0.99, true);
            const untouched = new Set(deleting.map(plan => `${plan.type}:${plan.id}`).filter(key => !attemptedDeletes.has(key)));
            const keep = saved => !untouched.has(`${saved.type}:${saved.id}`);
            await restoreSnapshot({...snapshot, before: snapshot.before.filter(keep), placements: snapshot.placements.filter(keep)}, progress);
            await saveState({...snapshot.registry, backup: originalBackup});
        } catch (restoreError) {
            console.error('WFRP PL | Przywracanie przerwane', restoreError);
            ui.notifications.error('Nie udało się dokończyć przywracania. Kopia bezpieczeństwa pozostaje zapisana; użyj „Cofnij ostatnią operację”.', {permanent: true});
        }
        throw error;
    } finally {writingActors = false;}
}

function showProblems(problems) {
    if (!problems.length) return;
    const titled = problems.map(problem => ({...problem,
        modules: problem.modules.map(id => game.modules.get(id)?.title ?? id)}));
    ui.notifications.warn(`Operację zakończono z pominiętymi elementami (${problems.length}).`, {permanent: true});
    foundry.applications.api.DialogV2.prompt?.({window: {title: 'Pominięte elementy aktualizacji'}, position: {width: 560}, rejectClose: false,
        content: problemsHtml(titled), ok: {label: 'Zamknij'}}).catch(error => console.error('WFRP PL | Raport pominiętych elementów', error));
}

export function runContentOperation(requests, progress, options = {}) {
    const typeKeys = Object.values(TYPES);
    const normalized = requests.map(request => {
        const rawSettings = request.settings;
        const hasExplicitType = rawSettings && typeKeys.some(key => Object.hasOwn(rawSettings, key));
        const baseTypes = hasExplicitType
            ? rawSettings
            : Object.fromEntries(typeKeys.map(key => [key, true]));
        return {
            ...request,
            includeOptional: Boolean(request.includeOptional ?? rawSettings?.includeOptional),
            settings: {
                ...rawSettings,
                ...baseTypes,
                excludeNameChange: Boolean(rawSettings?.excludeNameChange || rawSettings?.excludeNameChanges)
            }
        };
    });
    const task = queue.then(async () => {
        const report = operationProgress(progress);
        let outcome = 'błąd';
        lastProblems = [];
        try {const result = await execute(normalized, report, options); outcome = result ? 'ukończono' : 'anulowano'; return result;}
        finally {
            report.close(outcome);
            if (outcome === 'ukończono' && !options.inspectOnly) showProblems(lastProblems);
        }
    });
    queue = task.catch(() => {});
    return task;
}

export function repairFolderDuplicates() {
    const task = queue.then(async () => {
        if (!enabled() || !game.user.isGM || (game.users.activeGM && game.users.activeGM.id !== game.user.id)) return;
        const organization = game.wfrp4eCorePl?.contentOrganization;
        const groups = organization?.duplicateRoots?.() ?? [];
        if (!groups.length) return;
        const state = loadState();
        if (state.pending) return;
        const originalRegistry = clone(state);
        const originalBackup = originalRegistry.backup;
        delete originalRegistry.backup;
        const progress = operationProgress();
        let outcome = 'błąd';
        const snapshot = {modules: [...new Set(groups.map(roots => roots[0].flags?.['warhammer-lib']?.source
            ?? roots[0].flags?.['warhammer-lib']?.contentModule))], before: [], created: [], initialized: {},
            folders: values(game.folders).map(dataOf), placements: [],
            packPlacements: values(game.packs).map(pack => ({id: pack.collection, folder: pack.folder?.id ?? null})),
            registry: originalRegistry, time: Date.now()};
        for (const [type] of Object.entries(TYPES)) for (const document of values(collection(type))) {
            snapshot.placements.push({type, id: document.id, folder: document.folder?.id ?? document.folder ?? null});
        }
        let pointer;
        try {
            await progress('Scalanie folderów: zapisywanie kopii bezpieczeństwa…', 0.01, true);
            pointer = await storeSnapshot(scope(), snapshot, state.backup, progress);
            state.pending = pointer;
            await saveState(state);
            await progress('Scalanie folderów tej samej książki…', 0.6, true);
            const count = await organization.withFolderWrites(() => organization.consolidate());
            delete state.pending;
            state.backup = pointer;
            await saveState(state);
            if ([1, 2].includes(originalBackup?.storage) && originalBackup.slot !== pointer.slot) {
                await clearSnapshotSlot(scope(), originalBackup.slot);
            }
            outcome = 'ukończono';
            ui.notifications.info(`Scalono nadmiarowe foldery: ${count}. Zachowano kopię — operację można cofnąć.`);
            return count;
        } catch (error) {
            if (pointer) {
                try {await restoreSnapshot(snapshot, progress); await saveState({...snapshot.registry, backup: originalBackup});}
                catch (restoreError) {console.error('WFRP PL | Przywracanie folderów przerwane', restoreError);}
            }
            throw error;
        } finally {progress.close(outcome);}
    });
    queue = task.catch(() => {});
    return task;
}

export async function undoLastOperation() {
    const task = queue.then(async () => {
        if (!enabled() || !game.user.isGM || (game.users.activeGM && game.users.activeGM.id !== game.user.id)) return;
        const state = loadState(), pointer = state.pending ?? state.backup;
        if (!pointer) return ui.notifications.info('Brak zapisanej operacji do cofnięcia.');
        if (!await foundry.applications.api.DialogV2.confirm({window: {title: 'Cofnij ostatnią operację'},
            content: '<p>Przywrócić dokumenty do stanu sprzed ostatniej operacji? Późniejsze zmiany w tych dokumentach zostaną zastąpione kopią bezpieczeństwa.</p>',
            yes: {label: 'Przywróć kopię'}, no: {label: 'Anuluj'}})) return;
        const progress = operationProgress();
        let outcome = 'błąd';
        try {
            await progress(state.pending ? 'Wczytywanie kopii przerwanej operacji…' : 'Wczytywanie kopii bezpieczeństwa…', 0.01, true);
            const snapshot = await readSnapshot(pointer);
            state.pending = pointer;
            await saveState(state);
            await restoreSnapshot(snapshot, progress);
            await progress('Przywracanie rejestru zawartości…', 0.99, true);
            await saveState(snapshot.registry);
            if ([1, 2].includes(pointer?.storage)) {
                await clearSnapshotSlot(scope(), pointer.slot);
                if (!snapshot.registry?.backup) await clearSnapshotSlot(scope(), 1 - pointer.slot);
            }
            outcome = 'ukończono';
            ui.notifications.info('Przywrócono stan sprzed ostatniej operacji.');
        } catch (error) {
            console.error('WFRP PL | Nie udało się przywrócić kopii operacji', error);
            throw error;
        } finally {progress.close(outcome);}
    });
    queue = task.catch(() => {});
    return task;
}

function install() {
    if (typeof WarhammerModuleContentHandler === 'undefined') return;
    const prototype = WarhammerModuleContentHandler.prototype;
    if (prototype[PATCH]) return;
    for (const method of ['initialize', 'update', 'delete']) {
        const original = prototype[method];
        prototype[method] = function(settings) {
            if (!managedModule(this.module)) return original.apply(this, arguments);
            return runContentOperation([{module: this.module, mode: method, settings}]).catch(error => {
                console.error('WFRP PL | Operacja zawartości nie powiodła się', error);
                ui.notifications.error(error.message, {permanent: true});
                return false;
            });
        };
    }
    Object.defineProperty(prototype, PATCH, {value: true});
}

const lifecycleApi = {run: runContentOperation, undo: undoLastOperation, repairFolders: repairFolderDuplicates,
    inspect: requests => runContentOperation(requests, undefined, {inspectOnly: true}),
    optionalPacksFor,
    get lastInspection() {return lastInspection ? clone(lastInspection) : null;},
    get lastProblems() {return clone(lastProblems);},
    get status() {return operationStatus ? {...operationStatus} : null;},
    get lastOperation() {return lastOperation ? clone(lastOperation) : null;},
    get strictActorImport() {return writingActors;}};

function exposeApi() {
    game.wfrp4eCorePl ??= {};
    game.wfrp4eCorePl.contentLifecycle = lifecycleApi;
}

exposeApi();
Hooks.once('init', () => {
    exposeApi();
    game.settings.register(scope(), KEY, {scope: 'world', config: false, type: Object, default: {schema: 1}});
    install();
});
Hooks.once('ready', () => {
    exposeApi();
    install();
    if (enabled() && game.user.isGM && loadState().pending) {
        ui.notifications.warn('Poprzedni import został przerwany. Otwórz inicjalizację modułów i użyj „Cofnij ostatnią operację”.', {permanent: true});
    }
    const actors = game.actors;
    if (!actors || actors[PATCH]) return;
    const original = actors.importDocument;
    actors.importDocument = async function(document, options = {}) {
        const module = document.pack && game.modules.get(document.pack.split('.')[0]);
        if (!managedModule(module) || options.wfrp4ePrivateCopy) return original.call(this, document, options);
        const succeeded = await runContentOperation([{module, mode: 'update', actorIds: [document.id], settings: {actors: true}}]);
        const source = actorSource(document.uuid);
        const entry = source && loadState().variants[source.uuid];
        return succeeded && entry ? this.get(entry.worldId) : null;
    };
    Object.defineProperty(actors, PATCH, {value: true});
});
Hooks.on('preCreateActor', (actor, data, options) => {
    if (!enabled() || options.wfrp4eContentLifecycle || !variantFlag(actor)) return;
    actor.updateSource({[`flags.${SCOPE}.-=actorVariant`]: null,
        [`flags.${SCOPE}.privateCopy`]: true, 'flags.warhammer-lib.-=source': null});
});
Hooks.on('renderWarhammerModuleInitializationV2', (app, element) => {
    if (!enabled() || !game.user.isGM) return;
    const root = element?.[0] ?? element;
    const instructions = root?.querySelector('.initializer .instructions');
    if (instructions && !instructions.querySelector('.wfrp4e-undo-content')) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'wfrp4e-undo-content';
        button.textContent = 'Cofnij ostatnią operację';
        button.style.cssText = 'display:inline-flex;width:auto;margin-left:1em;padding:2px 10px';
        button.disabled = !!operationStatus || (!loadState().backup && !loadState().pending);
        button.addEventListener('click', () => undoLastOperation()
            .then(() => {if (app.rendered) app.render();})
            .catch(error => ui.notifications.error(error.message)));
        (instructions.querySelector('p:last-child') ?? instructions).append(button);
    }
    if (operationStatus && root) {
        for (const control of root.querySelectorAll?.('.module-list button, .wfrp4e-update-all') ?? []) {
            if (activeOperationControls && !activeOperationControls.has(control)) {
                activeOperationControls.set(control, control.disabled);
            }
            control.disabled = true;
        }
        for (const control of root.querySelectorAll?.('.wfrp4e-undo-content') ?? []) {
            control.disabled = true;
        }
    }
});
