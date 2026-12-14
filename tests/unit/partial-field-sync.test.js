const test = require('node:test');
const assert = require('node:assert/strict');

const { Note, InlineNote, RegexNote } = require('../../src/note');
const { buildUpdateFields } = require('../../src/partial-field-sync');

const parserFields = { Basic: ['Front', 'Back'] };
const identityFormatter = { format: (value) => value };

test('block notes mark the implicit first field and named fields as present', () => {
  const note = new Note(
    'Basic\nquestion text\nBack: answer',
    parserFields,
    false,
    false,
    identityFormatter,
  );

  assert.deepEqual(note.getFields(), { Front: 'question text', Back: 'answer' });
  assert.deepEqual([...note.explicit_fields], ['Front', 'Back']);
});

test('an explicitly empty block field remains present so it can clear Anki', () => {
  const note = new Note(
    'Basic\nFront:\nBack: answer',
    parserFields,
    false,
    false,
    identityFormatter,
  );

  assert.deepEqual(note.getFields(), { Front: '', Back: 'answer' });
  assert.deepEqual([...note.explicit_fields], ['Front', 'Back']);
});

test('the last repeated block field value takes precedence', () => {
  const note = new Note(
    'Basic\nFront: first value\nFront: replacement\nBack: answer',
    parserFields,
    false,
    false,
    identityFormatter,
  );

  assert.deepEqual(note.getFields(), { Front: 'replacement', Back: 'answer' });
});

test('inline notes track implicit and named fields', () => {
  const note = new InlineNote(
    '[Basic] question text Back: answer',
    parserFields,
    false,
    false,
    identityFormatter,
  );

  assert.deepEqual(note.getFields(), { Front: 'question text', Back: 'answer' });
  assert.deepEqual([...note.explicit_fields], ['Front', 'Back']);
});

test('regex notes treat empty capture groups as present fields', () => {
  const note = new RegexNote(
    ['Basic question ', 'question', ''],
    'Basic',
    parserFields,
    false,
    false,
    false,
    false,
    identityFormatter,
  );

  assert.deepEqual(note.getFields(), { Front: 'question', Back: '' });
  assert.deepEqual([...note.explicit_fields], ['Front', 'Back']);
});

test('preserves prose containing a colon without reporting it as an unknown field', () => {
  const note = new Note(
    'Basic\nIch würde INSTARTc1: so formulieren',
    parserFields,
    false,
    false,
    identityFormatter,
  );
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    assert.deepEqual(note.getFields(), { Front: 'Ich würde INSTARTc1: so formulieren', Back: '' });
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warnings, []);
});

test('continues to ignore and report single-token unknown field labels', () => {
  const note = new Note(
    'Basic\nMissingField: ignored\nBack: answer',
    parserFields,
    false,
    false,
    identityFormatter,
  );
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    assert.deepEqual(note.getFields(), { Front: '', Back: 'answer' });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /Unknown field "MissingField"/);
});

test('preserves INSTARTcN double-colon markers as note content', () => {
  const content = 'INSTARTc1::Allerdings::INEND INSTARTc2::kommt::INEND man INSTARTc2::eine Zeit lang ⚫ nicht an das Geld ran::INEND.';
  const note = new Note(
    `Basic\n${content}`,
    parserFields,
    false,
    false,
    identityFormatter,
  );
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    assert.deepEqual(note.getFields(), { Front: content, Back: '' });
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warnings, []);
});

test('updates include present fields only and preserve empty values', () => {
  assert.deepEqual(
    buildUpdateFields({ Front: 'new question', Back: '' }, ['Front', 'Back']),
    { Front: 'new question', Back: '' },
  );
  assert.deepEqual(
    buildUpdateFields({ Front: 'new question', Back: 'existing answer' }, ['Front']),
    { Front: 'new question' },
  );
});
