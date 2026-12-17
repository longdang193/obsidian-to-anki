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
