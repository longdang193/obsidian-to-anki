const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const load = Module._load;
Module._load = (name, ...args) => {
  if (name === 'obsidian') return {};
  if (name === 'showdown-highlight') return { default: { type: 'lang', regex: /$^/, replace: '' } };
  return load(name, ...args);
};
const anki = require('../../src/anki');
const { AllFile } = require('../../src/file');
const { FileManager } = require('../../src/files-manager');
const { settingToData } = require('../../src/setting-to-data');
Module._load = load;

function useXhr(t, onSend) {
  let sends = 0;
  let timeout = 0;
  class FakeXhr {
    listeners = {};
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send(body) {
      sends++;
      timeout = this.timeout;
      onSend(this, JSON.parse(body), sends);
    }
    respond(status, payload) {
      this.status = status;
      this.responseText = JSON.stringify(payload);
      this.listeners.load();
    }
  }
  const original = global.XMLHttpRequest;
  global.XMLHttpRequest = FakeXhr;
  t.after(() => { global.XMLHttpRequest = original; });
  return { sends: () => sends, timeout: () => timeout };
}

test('ambiguous network failure does not replay a nested mutation', async (t) => {
  const xhr = useXhr(t, request => request.listeners.error());
  await assert.rejects(anki.invoke('multi', { actions: [
    anki.multi([anki.notesInfo([123]), anki.deleteNotes([123])]),
  ] }), /Failed to issue/);
  assert.equal(xhr.sends(), 1);
});

test('read-only network failures can retry, but a stalled connection check fails once', async (t) => {
  let mode = 'retry';
  const xhr = useXhr(t, (request, _body, count) => {
    if (mode === 'timeout') request.listeners.timeout();
    else if (count === 1) request.listeners.error();
    else request.respond(200, { error: null, result: ['Basic'], extra: 'accepted' });
  });
  assert.deepEqual(await anki.invoke('modelNames'), ['Basic']);
  assert.equal(xhr.sends(), 2);
  mode = 'timeout';
  await assert.rejects(anki.invoke('modelNames'), /timed out/);
  assert.equal(xhr.sends(), 3);
  assert.equal(xhr.timeout(), 5000);
});

test('HTTP error cannot look like success even with a valid-looking JSON envelope', async (t) => {
  const xhr = useXhr(t, request => request.respond(503, { error: null, result: [] }));
  await assert.rejects(anki.invoke('findNotes', { query: '' }), /HTTP 503/);
  assert.equal(xhr.sends(), 1);
});

test('truncated nested responses cannot silently certify a file', () => {
  const mutations = [
    anki.multi([anki.createDeck('A'), anki.createDeck('B')]),
    anki.multi([anki.createDeck('C')]),
  ];
  const resp = anki.validateMultiResults(mutations, [
    { error: null, result: [{ error: null, result: 1 }] },
    { error: null, result: [{ error: null, result: 3 }] },
  ]);
  assert.throws(() => anki.parse(resp[0]), /incomplete/);
  assert.deepEqual(anki.parse(resp[1]), [{ error: null, result: 3 }]);
  assert.throws(() => anki.validateMultiResults(mutations, []), /incomplete/);
});

const app = { vault: { getName: () => 'test' } };
const settings = {
  CUSTOM_REGEXPS: {}, CONTEXT_FIELDS: {}, FILE_LINK_FIELDS: {}, FOLDER_TAGS: {}, FOLDER_DECKS: {},
  Defaults: { Deck: 'Default', Tag: 'test', 'ID Comments': true },
  Syntax: {
    'Begin Note': 'START', 'End Note': 'END', 'Begin Inline Note': 'STARTI',
    'End Inline Note': 'ENDI', 'Frozen Fields Line': 'FROZEN', 'Target Deck Line': 'DECK',
    'File Tags Line': 'FILE TAGS', 'Delete Note Line': 'DELETE',
  },
};
const makeBlock = (text, id) => `START\nBasic\n${text}\n${id ? `<!--ID: ${id}-->\n` : ''}END`;
let nextId = 100;
function simulate(action, overrides = () => undefined) {
  const result = overrides(action);
  if (result !== undefined) return result;
  if (action.action === 'multi') return { result: action.params.actions.map(child => simulate(child, overrides)), error: null };
  return { result: action.action === 'addNote' ? nextId++ : null, error: null };
}

test('partial sync writes acknowledged IDs at the right offsets and leaves failed files retryable', async (t) => {
  t.mock.method(anki, 'invoke', async () => []);
  const data = await settingToData(app, settings, { Basic: ['Front', 'Back'] });
  const original = [
    makeBlock('old reference', 999), makeBlock('new reference'), 'DELETE\n<!--ID: 456-->',
  ].join('\n\n');
  const file = new AllFile(original, 'a.md', '', data, null);
  file.scanFile();
  const updated = [];
  const manager = new FileManager({ ...app, vault: {
    ...app.vault, process: async (target, replace) => updated.push(replace(original)),
  } }, data, [], {}, []);
  manager.work_items = [{ sourceFile: { path: 'a.md' }, ownFile: file }];
  anki.invoke.mock.mockImplementation(async (action, params) => (
    simulate({ action, params }, request => request.action === 'deleteNotes'
      ? { result: null, error: 'could not delete note' } : undefined).result
  ));
  t.mock.method(console, 'error', () => {});
  await manager.requests_1();
  assert.equal(file.sync_failed, true);
  assert.equal(updated.length, 1);
  assert.match(updated[0], /old reference\n+<!--ID: \d+-->\nEND/);
  assert.match(updated[0], /new reference\n+<!--ID: \d+-->\nEND/);
  assert.match(updated[0], /DELETE\n<!--ID: 456-->/);
  assert.doesNotMatch(updated[0], /ID: 999/);
  assert.deepEqual(manager.getHashes(), {});
});

test('shared media uploads once per batch and failure leaves all owners retryable', async (t) => {
  const invoke = t.mock.method(anki, 'invoke', async () => []);
  const data = await settingToData(app, settings, { Basic: ['Front', 'Back'] });
  const content = makeBlock('![[shared.png]]');
  const metadata = { embeds: [{ original: '![[shared.png]]', link: 'shared.png', displayText: '' }] };
  const makeFile = path => {
    const file = new AllFile(content, path, '', data, metadata);
    file.scanFile();
    return { sourceFile: { path }, ownFile: file };
  };
  const items = [makeFile('a.md'), makeFile('b.md')];
  const manager = new FileManager({
    vault: { adapter: { getFullPath: path => '/vault/' + path }, process: async (_, replace) => replace(content) },
    metadataCache: { getFirstLinkpathDest: () => ({ path: 'shared.png', stat: { mtime: 1, size: 2 } }) },
  }, data, [], {}, []);
  manager.work_items = items;
  let uploads = 0;
  invoke.mock.mockImplementation(async (action, params) => (
    simulate({ action, params }, request => {
      if (request.action !== 'storeMediaFile') return;
      uploads++;
      return { result: null, error: 'unavailable' };
    }).result
  ));
  t.mock.method(console, 'error', () => {});
  await manager.requests_1();
  assert.equal(uploads, 1);
  assert.ok(items.every(item => item.ownFile.failed_operations.has('storeMediaFile')));
  assert.deepEqual(manager.getAddedMedia(), []);
});

test('unresolved attachments do not publish notes with broken links', async (t) => {
  const invoke = t.mock.method(anki, 'invoke', async () => []);
  const data = await settingToData(app, settings, { Basic: ['Front', 'Back'] });
  const metadata = { embeds: [{ original: '![[missing.png]]', link: 'missing.png', displayText: '' }] };
  const makeFile = (path, text, cache) => {
    const file = new AllFile(makeBlock(text), path, '', data, cache);
    file.scanFile();
    return { sourceFile: { path }, ownFile: file };
  };
  const items = [makeFile('broken.md', '![[missing.png]]', metadata), makeFile('good.md', 'good', {})];
  const manager = new FileManager({
    vault: {
      process: async (target, replace) => replace(items.find(item => item.sourceFile === target).ownFile.original_file),
    },
    metadataCache: { getFirstLinkpathDest: () => null },
  }, data, [], {}, []);
  manager.work_items = items;
  const attempted = [];
  invoke.mock.mockImplementation(async (action, params) => (
    simulate({ action, params }, request => {
      if (request.action === 'addNote') attempted.push(request.params.note.fields.Front);
    }).result
  ));
  t.mock.method(console, 'error', () => {});
  await manager.requests_1();
  assert.equal(attempted.length, 1);
  assert.match(attempted[0], /good/);
  assert.deepEqual(Object.keys(manager.getHashes()), ['good.md']);
});

test('recovers a lost addNote response with file links off, then removes the tag after writing the ID', async (t) => {
  const invoke = t.mock.method(anki, 'invoke', async () => []);
  const data = await settingToData(app, {
    ...settings, Defaults: { ...settings.Defaults, 'Add File Link': false },
  }, { Basic: ['Front', 'Back'] });
  const path = 'folder/My source note.md';
  let markdown = makeBlock('A question');
  let saved;
  let loseResponse = true;
  let cleanups = 0;
  let failWrite = false;
  const scan = () => {
    const file = new AllFile(markdown, path, '', data, null);
    file.scanFile();
    const manager = new FileManager({ vault: { process: async (_, replace) => {
      if (failWrite) throw Error('disk write failed');
      markdown = replace(markdown);
    } } }, data, [], {}, []);
    manager.work_items = [{ sourceFile: { path }, ownFile: file }];
    return { manager, file };
  };
  invoke.mock.mockImplementation(async (action, params) => {
    if (action === 'findNotes') {
      assert.equal(params.query, `tag:${saved.tags.find(tag => tag.startsWith('obstoanki_recovery_v1_'))}`);
      return [123];
    }
    if (action === 'notesInfo') {
      assert.deepEqual(params.notes, [123]);
      return [{
        noteId: 123, modelName: saved.modelName, tags: saved.tags,
        fields: Object.fromEntries(Object.entries(saved.fields).map(([name, value]) => [name, { value }])),
      }];
    }
    const result = simulate({ action, params }, request => {
      if (request.action === 'addNote') {
        if (saved) return { result: null, error: 'cannot create note because it is a duplicate' };
        saved = request.params.note;
        return { result: 123, error: null };
      }
      if (request.action === 'removeTags') {
        cleanups++;
        assert.match(markdown, /<!--ID: 123-->/);
        assert.deepEqual(request.params.notes, [123]);
        assert.match(request.params.tags, /^obstoanki_recovery_v1_[a-f0-9]{32}$/);
      }
    }).result;
    if (loseResponse) { loseResponse = false; throw Error('connection lost after writing'); }
    return result;
  });
  t.mock.method(console, 'error', () => {});
  await assert.rejects(scan().manager.requests_1(), /connection lost/);
  assert.doesNotMatch(JSON.stringify(saved), /obsidian:\/\/|My source note/);
  assert.doesNotMatch(markdown, /ID:/);
  failWrite = true;
  const failed = scan();
  await failed.manager.requests_1();
  assert.equal(failed.file.sync_failed, true);
  assert.equal(cleanups, 0);
  assert.doesNotMatch(markdown, /ID:/);
  failWrite = false;
  const retried = scan();
  await retried.manager.requests_1();
  assert.equal(retried.file.sync_failed, false);
  assert.equal(cleanups, 1);
  assert.match(markdown, /<!--ID: 123-->/);
});

test('does not adopt untagged, ambiguous, changed or already assigned duplicates', async (t) => {
  const invoke = t.mock.method(anki, 'invoke', async () => []);
  const data = await settingToData(app, settings, { Basic: ['Front', 'Back'] });
  data.EXISTING_IDS.add(123);
  t.mock.method(console, 'error', () => {});
  for (const mode of ['untagged', 'ambiguous Anki candidates', 'changed empty field', 'assigned', 'ambiguous Markdown blocks']) {
    const original = [
      makeBlock('same question'),
      ...(mode === 'assigned' ? [makeBlock('existing question', 123)] : []),
      ...(mode === 'ambiguous Markdown blocks' ? [makeBlock('same question')] : []),
    ].join('\n\n');
    const file = new AllFile(original, 'duplicates.md', '', data, null);
    file.scanFile();
    const manager = new FileManager({ vault: { process: async () => assert.fail('must not link a duplicate') } }, data, [], {}, []);
    manager.work_items = [{ sourceFile: { path: file.path }, ownFile: file }];
    const ids = mode === 'ambiguous Anki candidates' ? [123, 124] : [123];
    const note = file.all_notes_to_add[0];
    const fields = Object.fromEntries(Object.entries(note.fields).map(([name, value]) => [name, { value }]));
    if (mode === 'changed empty field') fields.Back.value = 'unrelated answer';
    invoke.mock.mockImplementation(async (action, params) => {
      if (action === 'findNotes') return ids;
      if (action === 'notesInfo') return ids.map(noteId => ({
        noteId, modelName: note.modelName, fields, tags: mode === 'untagged' ? [] : [file.getRecoveryTag()],
      }));
      return simulate({ action, params }, request => {
        if (request.action === 'addNote') return { result: null, error: 'duplicate' };
        if (request.action === 'notesInfo') return { result: [], error: null };
      }).result;
    });
    await manager.requests_1();
    assert.ok(file.failed_operations.has('addNote'), mode);
    assert.ok(file.note_ids.every(id => id === null), mode);
  }
});
