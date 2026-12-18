const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = (request, parent, isMain) => {
  if (request === 'obsidian') {
    return {
      Plugin: class {},
      PluginSettingTab: class {},
      Setting: class {},
      Notice: class {},
      TFile: class {},
      TFolder: class {},
      addIcon() {},
    };
  }
  if (request === 'showdown-highlight') {
    return { default: { type: 'lang', regex: /$^/, replace: '' } };
  }
  return originalLoad(request, parent, isMain);
};
const pluginModule = require('../../main.ts');
const Plugin = pluginModule.default || pluginModule;
const anki = require('../../src/anki');
const settings = require('../../src/setting-to-data');
const { FileManager } = require('../../src/files-manager');
Module._load = originalLoad;

function makePlugin() {
  const plugin = Object.create(Plugin.prototype);
  plugin.settings = { Defaults: { 'Scan Directory': '' } };
  plugin.fields_dict = {};
  plugin.file_hashes = {};
  plugin.added_media = [];
  plugin.plugin_managed_tags = [];
  plugin.app = {
    vault: {
      getAbstractFileByPath: () => null,
      getMarkdownFiles: () => [],
      getName: () => 'test-vault',
    },
  };
  plugin.saveAllData = async () => {};
  return plugin;
}

test('logs successful connection and scan completion when no Markdown files changed', async () => {
  const originalInvoke = anki.invoke;
  const originalSettingToData = settings.settingToData;
  const originalInitialiseFiles = FileManager.prototype.initialiseFiles;
  const originalRequests1 = FileManager.prototype.requests_1;
  const originalGetAddedMedia = FileManager.prototype.getAddedMedia;
  const originalGetManagedTags = FileManager.prototype.getManagedTags;
  const originalGetHashes = FileManager.prototype.getHashes;
  const originalInfo = console.info;
  const messages = [];

  anki.invoke = async () => [];
  settings.settingToData = async () => ({ ignored_file_globs: [], plugin_managed_tags: [] });
  FileManager.prototype.initialiseFiles = async () => {};
  FileManager.prototype.requests_1 = async () => {};
  FileManager.prototype.getAddedMedia = () => [];
  FileManager.prototype.getManagedTags = () => [];
  FileManager.prototype.getHashes = () => ({});
  console.info = (...args) => messages.push(args.join(' '));

  try {
    await Plugin.prototype.scanVaultOnce.call(makePlugin());
  } finally {
    anki.invoke = originalInvoke;
    settings.settingToData = originalSettingToData;
    FileManager.prototype.initialiseFiles = originalInitialiseFiles;
    FileManager.prototype.requests_1 = originalRequests1;
    FileManager.prototype.getAddedMedia = originalGetAddedMedia;
    FileManager.prototype.getManagedTags = originalGetManagedTags;
    FileManager.prototype.getHashes = originalGetHashes;
    console.info = originalInfo;
  }

  assert.ok(messages.includes('Anki connection check succeeded.'));
  assert.ok(messages.includes('Vault sync completed.'));
});

test('logs Anki connection request failures to the console', async () => {
  const originalInvoke = anki.invoke;
  const originalError = console.error;
  let loggedError;
  anki.invoke = async () => { throw new Error('connection refused'); };
  console.error = (...args) => { loggedError = args; };

  try {
    await Plugin.prototype.scanVaultOnce.call(makePlugin());
  } finally {
    anki.invoke = originalInvoke;
    console.error = originalError;
  }

  assert.match(loggedError[0], /Anki connection check failed/);
  assert.match(String(loggedError[1]), /connection refused/);
});

test('ignores a scheduled tick while a scan is already running', async () => {
  const plugin = makePlugin();
  plugin.scan_promise = Promise.resolve();
  let calls = 0;
  plugin.scanVault = async () => { calls++; };
  await plugin.runScheduledScan();
  assert.equal(calls, 0);
});

test('a missing custom scan folder never falls back to the full vault', async (t) => {
  t.mock.method(anki, 'invoke', async () => ['Basic']);
  t.mock.method(settings, 'settingToData', async () => ({ ignored_file_globs: [] }));
  const plugin = makePlugin();
  plugin.settings.Defaults['Scan Directory'] = 'moved/subfolder';
  plugin.fields_dict = { Basic: ['Front'] };
  t.mock.method(plugin.app.vault, 'getMarkdownFiles', () => { assert.fail('must not enumerate the vault'); });
  const save = t.mock.method(plugin, 'saveAllData');
  const error = t.mock.method(console, 'error', () => {});
  await plugin.scanVaultOnce();
  assert.equal(save.mock.callCount(), 0);
  assert.deepEqual(error.mock.calls[0].arguments, ['Vault scan aborted: invalid scan directory', 'moved/subfolder']);
});

test('unchanged vaults skip collection lookup, and a touch only updates cache metadata', async (t) => {
  const root = { parent: null };
  const path = 'example.md';
  const file = { path, extension: 'md', stat: { ctime: 1, mtime: 2, size: 5 }, parent: root };
  const app = {
    metadataCache: { getCache: () => ({}) },
    vault: {
      read: async () => 'hello',
      getAbstractFileByPath: () => null,
    },
  };
  const read = t.mock.method(app.vault, 'read');
  const getIds = t.mock.method(anki, 'invoke', async () => { assert.fail('unchanged files must not query Anki'); });
  const { Md5 } = require('ts-md5/dist/md5');
  const data = {
    cache_fingerprint: 'settings', template: { tags: [], deckName: 'Default' },
    folder_decks: {}, folder_tags: {}, ignored_file_globs: [],
  };
  const cache = { [path]: { content_hash: Md5.hashStr('hello'), fingerprint: 'settings', mtime: 2, size: 5 } };
  const manager = new FileManager(app, data, [file], cache, []);
  await manager.initialiseFiles();
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(manager.getHashes(), {});
  const touched = { ...file, stat: { ...file.stat, mtime: 3 } };
  const next = new FileManager(app, data, [touched], cache, []);
  await next.initialiseFiles();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(getIds.mock.callCount(), 0);
  assert.deepEqual(next.getHashes()[path], { ...cache[path], mtime: 3 });
});

test('changed files use validated Anki IDs before parsing', async (t) => {
  const { AllFile } = require('../../src/file');
  const config = {
    cache_fingerprint: 'settings', template: { tags: [], deckName: 'Default' },
    folder_decks: {}, folder_tags: {}, ignored_file_globs: [], EXISTING_IDS: new Set(),
  };
  const input = {
    path: 'example.md', extension: 'md', stat: { ctime: 1, mtime: 2, size: 5 }, parent: { parent: null },
  };
  const app = {
    metadataCache: { getCache: () => ({}) },
    vault: { read: async () => 'hello', getAbstractFileByPath: () => null },
  };
  const parse = t.mock.method(AllFile.prototype, 'scanFile', function () {
    assert.deepEqual([...this.data.EXISTING_IDS], [123]);
  });
  const invoke = t.mock.method(anki, 'invoke', async (action, params) => {
    assert.equal(action, 'findNotes');
    assert.deepEqual(params, { query: '' });
    return ['123'];
  });
  await assert.rejects(new FileManager(app, config, [input], {}, []).initialiseFiles(), /invalid note IDs/);
  assert.equal(parse.mock.callCount(), 0);
  invoke.mock.mockImplementation(async () => [123]);
  await new FileManager(app, config, [input], {}, []).initialiseFiles();
  assert.equal(parse.mock.callCount(), 1);
});

test('fresh plugin startup requests model metadata and saves initialized state once', async (t) => {
  const plugin = makePlugin();
  plugin.loadData = async () => null;
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.configureSchedule = () => {};
  const actions = [];
  t.mock.method(anki, 'invoke', async (action, params) => {
    actions.push(action);
    if (action === 'modelNames') return ['Basic'];
    assert.equal(params.actions[0].action, 'modelFieldNames');
    return [{ error: null, result: ['Front', 'Back'] }];
  });
  const save = t.mock.method(plugin, 'saveAllData');
  await plugin.onload();
  assert.deepEqual(actions, ['modelNames', 'multi']);
  assert.deepEqual(plugin.fields_dict, { Basic: ['Front', 'Back'] });
  assert.equal(plugin.settings.FILE_LINK_FIELDS.Basic, 'Front');
  assert.equal(save.mock.callCount(), 1);
});

test('resets inherited plugin settings but preserves the rest of the fixture', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { tmpdir } = require('node:os');
  const { id } = require('../../manifest.json');
  const { resetPluginSettings } = require('../helpers/fixtures.ts');
  const vault = fs.mkdtempSync(path.join(tmpdir(), 'anki-scan-fixture-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const pluginDir = path.join(vault, '.obsidian', 'plugins', id);
  fs.mkdirSync(pluginDir, { recursive: true });
  const settings = path.join(pluginDir, 'data.json');
  const bundle = path.join(pluginDir, 'main.js');
  const folderScanConfig = path.join(
    __dirname, '../defaults/test_vault_suites/folder_scan/.obsidian/plugins', id, 'data.json'
  );
  fs.copyFileSync(folderScanConfig, settings);
  fs.writeFileSync(bundle, 'plugin bundle');
  resetPluginSettings(vault);
  assert.ok(!fs.existsSync(settings));
  assert.equal(fs.readFileSync(bundle, 'utf8'), 'plugin bundle');
  resetPluginSettings(vault); // A clean fixture is not an error.
});

test('releases the fixture even if closing Obsidian fails', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { tmpdir } = require('node:os');
  const { finishFixture } = require('../helpers/fixtures.ts');
  const vault = fs.mkdtempSync(path.join(tmpdir(), 'anki-scan-fixture-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  await assert.rejects(finishFixture(async () => { throw new Error('browser disconnected'); }, vault), /disconnected/);
  assert.ok(fs.existsSync(path.join(vault, 'unlock')));
});
