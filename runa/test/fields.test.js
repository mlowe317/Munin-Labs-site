import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanExtracted, classificationSchema, extractionSchema, normalizeFields, toFieldKey } from '../src/fields.js';

test('normalizeFields derives keys, defaults types and rejects duplicates', () => {
  const { fields } = normalizeFields([{ label: 'Invoice Number', required: 1 }, { label: '2nd line', type: 'bogus' }]);
  assert.deepEqual(fields.map((f) => [f.key, f.type, f.required]), [['invoice_number', 'text', true], ['f_2nd_line', 'text', false]]);
  assert.match(normalizeFields([{ key: 'a' }, { key: 'a' }]).error, /duplicate/);
  assert.match(normalizeFields([{ key: 'Bad Key' }]).error, /lowercase/);
  assert.match(normalizeFields('nope').error, /array/);
  assert.equal(toFieldKey('  Total (EUR) '), 'total_eur');
});

test('extraction schema makes every field present and nullable', () => {
  const s = extractionSchema([{ key: 'total', label: 'Total', type: 'currency' }, { key: 'items', label: 'Items', type: 'list' }]);
  assert.deepEqual(s.properties.fields.required, ['total', 'items']);
  assert.equal(s.properties.fields.additionalProperties, false);
  assert.deepEqual(s.properties.fields.properties.total.anyOf, [{ type: 'number' }, { type: 'null' }]);
  assert.equal(s.properties.fields.properties.items.anyOf[0].type, 'array');
  assert.equal(s.additionalProperties, false);
});

test('classification schema offers UNMATCHED', () => {
  assert.deepEqual(classificationSchema(['Invoice']).properties.document_type.enum, ['Invoice', 'UNMATCHED']);
});

test('cleanExtracted coerces values and reports missing required fields', () => {
  const fields = [
    { key: 'total', type: 'currency', required: true },
    { key: 'qty', type: 'integer', required: false },
    { key: 'paid', type: 'boolean', required: false },
    { key: 'tags', type: 'list', required: false },
    { key: 'ref', type: 'text', required: true },
  ];
  const { data, missing } = cleanExtracted(fields, { total: '$1,234.50', qty: '3.6', paid: 'yes', tags: 'a; b', ref: '' });
  assert.deepEqual(data, { total: 1234.5, qty: 4, paid: true, tags: ['a', 'b'], ref: null });
  assert.deepEqual(missing, ['ref']);
});
