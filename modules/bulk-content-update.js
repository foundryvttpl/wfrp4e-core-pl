import {managedModule, optionalPacksFor, runContentOperation} from './content-lifecycle.js';

// Add a single bulk action and managed single-module update dialog to the
// upstream initializer without replacing its template.
let bulkUpdateRunning = false;
const updatingModules = new Set();
const UPDATE_PATCH = Symbol.for('wfrp4e-core-pl.managedModuleUpdateAction');
const lockedButtons = new Map();
const lockedUndoButtons = new Map();
const text = key => game.i18n.localize(`WH.Initializer.BulkUpdate.${key}`);
const contentTypes = {actors: 'Aktorzy', journals: 'Dzienniki', items: 'Przedmioty',
    tables: 'Tabele', scenes: 'Sceny i mapy', macros: 'Makra'};
const PACK_TYPES = {Actor: 'actors', JournalEntry: 'journals', Item: 'items',
    RollTable: 'tables', Scene: 'scenes', Macro: 'macros'};
const escapeHtml = value => String(value).replace(/[&<>"']/gu,
    char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));

function renderContentTypesFieldset(availableTypes = null) {
    return `<fieldset><legend>Zawartość</legend><div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0.4rem">
        ${Object.entries(contentTypes).map(([key, label]) => {
            const checked = !availableTypes || availableTypes.has(key) ? ' checked' : '';
            return `<label style="display:flex;align-items:center;gap:0.4rem"><input type="checkbox" name="wfrp-type" value="${key}"${checked}>${label}</label>`;
        }).join('')}</div></fieldset>`;
}

function moduleAvailableTypes(module) {
    const types = new Set();
    const packs = [
        ...(module?.flags?.initializationPacks ?? []).map(id => game.packs?.get?.(id)),
        ...Array.from(game.packs ?? []).filter(pack =>
            (pack.metadata?.packageName ?? pack.collection?.split('.')[0]) === module?.id
            && ['Actor', 'Macro'].includes(pack.documentName))
    ].filter(Boolean);
    for (const pack of packs) {
        const typeKey = PACK_TYPES[pack.documentName ?? pack.metadata?.type];
        if (typeKey) types.add(typeKey);
    }
    return types.size ? types : new Set(Object.keys(contentTypes));
}

async function selectModuleUpdateSettings(module, moduleTitle) {
    const dialog = foundry.applications.api.DialogV2;
    const availableTypes = moduleAvailableTypes(module);
    const hasOptional = optionalPacksFor(module).length > 0;
    const title = `Aktualizuj zawartość: ${moduleTitle}`;
    if (typeof dialog.wait !== 'function') {
        if (!await dialog.confirm({window: {title},
            content: `<p>Sprawdzić i zaktualizować zawartość modułu <strong>${escapeHtml(moduleTitle)}</strong>? Przed zapisem wykryte różnice zostaną przedstawione do potwierdzenia i powstanie kopia bezpieczeństwa.</p>`,
            classes: ['initialization']})) return null;
        return {...Object.fromEntries(Object.keys(contentTypes).map(key => [key, availableTypes.has(key)])), excludeNameChange: false, includeOptional: false};
    }
    const excludeLabel = game.i18n?.localize?.('WH.Initializer.UpdaterExclude') || 'Pomiń zmiany nazw';
    const excludeHint = game.i18n?.localize?.('WH.Initializer.UpdaterExcludeHint') || 'Po zaznaczeniu dokumenty ze zmienionymi nazwami nie zostaną zaktualizowane';
    const optionalSection = hasOptional ? `
        <hr>
        <label style="display:flex;align-items:center;gap:0.4rem"><input type="checkbox" name="includeOptional">Importuj też niezaimportowanych aktorów i makra z kompendium (opcja niedomyślna)</label>
        <p class="hint">Domyślnie aktualizowane są tylko dokumenty już obecne w świecie oraz standardowe paczki inicjalizacji modułu; pozostałe zostają w Kompendiach.</p>` : '';
    while (true) {
        const selection = await dialog.wait({
            window: {title},
            rejectClose: false,
            classes: ['initialization'],
            content: `<p>Wybierz rodzaje zawartości do aktualizacji z modułu <strong>${escapeHtml(moduleTitle)}</strong>. Zmiany w Twoich dokumentach zostaną sprawdzone przed zapisem i poprzedzone kopią bezpieczeństwa.</p>
                ${renderContentTypesFieldset(availableTypes)}
                <hr>
                <label style="display:flex;align-items:center;gap:0.4rem"><input type="checkbox" name="excludeNameChange">${escapeHtml(excludeLabel)}</label>
                <p class="hint">${escapeHtml(excludeHint)}</p>${optionalSection}`,
            buttons: [
                {action: 'update', label: 'Sprawdź i aktualizuj', default: true,
                    callback: (_event, _button, app) => ({
                        typeIds: Array.from(app.element.querySelectorAll('input[name="wfrp-type"]:checked'), input => input.value),
                        excludeNameChange: Boolean(app.element.querySelector('input[name="excludeNameChange"]')?.checked),
                        includeOptional: Boolean(app.element.querySelector('input[name="includeOptional"]')?.checked)
                    })},
                {action: 'cancel', label: 'Anuluj', callback: () => null}
            ]
        });
        if (!selection || selection === 'cancel') return null;
        const settings = Object.fromEntries(Object.keys(contentTypes).map(key => [key, selection.typeIds?.includes(key) === true]));
        if (Object.values(settings).some(Boolean)) {
            return {
                ...settings,
                excludeNameChange: Boolean(selection.excludeNameChange),
                includeOptional: Boolean(selection.includeOptional)
            };
        }
        ui.notifications.warn('Wybierz co najmniej jeden rodzaj zawartości.');
    }
}

async function selectScope(modules) {
    const dialog = foundry.applications.api.DialogV2;
    const hasOptional = modules.some(entry => optionalPacksFor(game.modules.get(entry.key)).length > 0);
    // Older dialog adapters still support the previous all-content action.
    if (typeof dialog.wait !== 'function') {
        if (!await dialog.confirm({window: {title: text('Label')},
            content: `<p>${game.i18n.format('WH.Initializer.BulkUpdate.Confirm', {count: modules.length})}</p>`
                + game.i18n.localize('WH.Initializer.UpdaterText'), classes: ['initialization']})) return null;
        return {moduleIds: modules.map(entry => entry.key), settings: {...Object.fromEntries(Object.keys(contentTypes).map(key => [key, true])), excludeNameChange: false, includeOptional: false}};
    }
    const optionalSection = hasOptional ? `
        <hr>
        <label style="display:flex;align-items:center;gap:0.4rem"><input type="checkbox" name="includeOptional">Importuj też brakujących opcjonalnych aktorów i makra z kompendiów (opcja niedomyślna)</label>
        <p class="hint">Domyślnie moduły źródłowe i bestiariusze aktualizują w świecie tylko swoje już użyte lub powiązane ze scenami egzemplarze.</p>` : '';
    while (true) {
        const selection = await dialog.wait({window: {title: text('Label')}, rejectClose: false,
            content: `<p>Wybierz książki i zawartość do aktualizacji. Przed zapisem zostaną sprawdzone Twoje zmiany.</p>
                <fieldset><legend>Książki</legend><div style="max-height:32vh;overflow:auto;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0.4rem">
                ${modules.map(entry => `<label style="display:flex;align-items:center;gap:0.4rem"><input type="checkbox" name="wfrp-module" value="${escapeHtml(entry.key)}" checked>${escapeHtml(entry.title ?? entry.key)}</label>`).join('')}</div></fieldset>
                ${renderContentTypesFieldset()}${optionalSection}`,
            buttons: [{action: 'update', label: 'Sprawdź i aktualizuj', default: true,
                callback: (_event, _button, app) => ({
                    moduleIds: Array.from(app.element.querySelectorAll('input[name="wfrp-module"]:checked'), input => input.value),
                    typeIds: Array.from(app.element.querySelectorAll('input[name="wfrp-type"]:checked'), input => input.value),
                    includeOptional: Boolean(app.element.querySelector('input[name="includeOptional"]')?.checked)
                })}, {action: 'cancel', label: 'Anuluj', callback: () => null}]});
        if (!selection || selection === 'cancel') return null;
        const moduleIds = modules.filter(entry => selection.moduleIds?.includes(entry.key)).map(entry => entry.key);
        const settings = Object.fromEntries(Object.keys(contentTypes).map(key => [key, selection.typeIds?.includes(key) === true]));
        if (moduleIds.length && Object.values(settings).some(Boolean)) {
            return {moduleIds, settings: {...settings, excludeNameChange: false, includeOptional: Boolean(selection.includeOptional)}};
        }
        ui.notifications.warn('Wybierz co najmniej jedną książkę i jeden rodzaj zawartości.');
    }
}

async function availableModules(app) {
    const context = await app._prepareContext({});
    return (context.modules ?? []).filter(entry => {
        const module = game.modules.get(entry.key);
        const packs = module?.flags?.initializationPacks;
        return entry.installed && entry.active && entry.initialized && module?.active
            && managedModule(module) && Array.isArray(packs) && packs.length > 0
            && packs.every(id => game.packs.has(id));
    });
}

function lockControls(root) {
    for (const button of root?.querySelectorAll?.('.module-list button, .wfrp4e-update-all') ?? []) {
        if (!lockedButtons.has(button)) lockedButtons.set(button, button.disabled);
        button.disabled = true;
    }
    for (const button of root?.querySelectorAll?.('.wfrp4e-undo-content') ?? []) {
        if (!lockedUndoButtons.has(button)) lockedUndoButtons.set(button, button.disabled);
        button.disabled = true;
    }
}

async function updateAll(app, button) {
    if (bulkUpdateRunning || !game.user?.isGM || game.i18n?.lang !== 'pl') return;
    // Set the guard before awaiting context or confirmation, including across
    // multiple initializer windows. Always release it on cancel or failure.
    bulkUpdateRunning = true;
    let started = false;
    try {
        lockControls(app.element);
        const available = await availableModules(app);
        if (!available.length) return;
        const selection = await selectScope(available);
        if (!selection) return;
        const modules = available.filter(entry => selection.moduleIds.includes(entry.key));
        for (const entry of modules) {
            const module = game.modules.get(entry.key);
            if (!module?.active || !managedModule(module) || !game.settings.get(entry.key, 'initialized')
                || !module.flags?.initializationPacks?.every(id => game.packs.has(id))) {
                throw new Error(`Książka nie jest już dostępna: ${entry.title ?? entry.key}`);
            }
        }
        started = true;
        const settings = selection.settings;
        await runContentOperation(modules.map(entry => ({
            module: game.modules.get(entry.key), mode: 'update', settings: {...settings}
        })), message => {button.textContent = message;});
    } catch (error) {
        console.error('WFRP PL | Bulk content update failed', error);
        ui.notifications.error(error.message || text('Error'), {permanent: true});
    } finally {
        bulkUpdateRunning = false;
        for (const [control, disabled] of lockedButtons) control.disabled = disabled;
        lockedButtons.clear();
        if (!started) {
            for (const [control, disabled] of lockedUndoButtons) control.disabled = disabled;
        }
        lockedUndoButtons.clear();
        button.textContent = text('Label');
        if (started && app.rendered) app.render();
    }
}

export function installManagedUpdateAction() {
    const AppClass = globalThis.WarhammerModuleInitializationV2;
    if (!AppClass || AppClass[UPDATE_PATCH]) return;
    const originalUpdate = AppClass.DEFAULT_OPTIONS?.actions?.update ?? AppClass.update;
    if (typeof originalUpdate !== 'function') return;
    const managedUpdate = async function(ev, target) {
        const key = target?.closest?.('[data-module]')?.dataset?.module;
        const module = game.modules.get(key);
        if (!managedModule(module)) return originalUpdate.call(this, ev, target);
        if (!game.user?.isGM || updatingModules.has(key)) return false;
        updatingModules.add(key);
        try {
            const title = game.wfrp4eCorePl?.contentOrganization?.titleFor?.(key, module.title)
                ?? (typeof globalThis.premiumModuleTitle === 'function'
                    ? globalThis.premiumModuleTitle(key, module.title) : module.title);
            const settings = await selectModuleUpdateSettings(module, title);
            if (!settings) return false;
            const completed = await new WarhammerModuleContentHandler(module).update(settings);
            if (completed && this?.rendered) await this.render();
            return completed;
        } catch (error) {
            console.error(`Could not update content of ${key}`, error);
            ui.notifications.error(error.message || 'Nie udało się zaktualizować zawartości modułu. Szczegóły w konsoli.', {permanent: true});
            return false;
        } finally {
            updatingModules.delete(key);
        }
    };
    AppClass.update = managedUpdate;
    if (AppClass.DEFAULT_OPTIONS?.actions) AppClass.DEFAULT_OPTIONS.actions.update = managedUpdate;
    Object.defineProperty(AppClass, UPDATE_PATCH, {value: true});
}

installManagedUpdateAction();
for (const event of ['init', 'ready']) {
    Hooks.once(event, installManagedUpdateAction);
}

Hooks.on('renderWarhammerModuleInitializationV2', async (app, element) => {
    if (!game.user?.isGM || game.i18n?.lang !== 'pl') return;
    const root = element?.[0] ?? element;
    const instructions = root?.querySelector('.initializer .instructions');
    if (!instructions || instructions.querySelector('.wfrp4e-update-all')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wfrp4e-update-all';
    button.textContent = text('Label');
    button.title = text('Hint');
    button.style.cssText = 'display:inline-flex;width:auto;margin:0 0 0 1em;padding:2px 10px;vertical-align:middle';
    button.disabled = true;
    button.addEventListener('click', () => updateAll(app, button));
    // Place beside the help link, in the space above the flat module grid.
    (instructions.querySelector('p:last-child') ?? instructions).append(button);
    try {
        button.disabled = !(await availableModules(app)).length;
        if (bulkUpdateRunning || game.wfrp4eCorePl?.contentLifecycle?.status) lockControls(root);
    } catch (error) {
        console.error('WFRP PL | Could not prepare bulk content update', error);
    }
});
