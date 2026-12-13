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
