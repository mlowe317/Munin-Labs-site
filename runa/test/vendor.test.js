import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('the vendored supabase-js matches the installed version (run npm run vendor)', () => {
  const vendored = JSON.parse(fs.readFileSync(new URL('../web/vendor/VERSIONS.json', import.meta.url)))['@supabase/supabase-js'];
  const installed = JSON.parse(fs.readFileSync(new URL('../node_modules/@supabase/supabase-js/package.json', import.meta.url))).version;
  assert.equal(vendored, installed);
});
