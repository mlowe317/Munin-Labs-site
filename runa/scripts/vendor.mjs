// Copies the browser build of supabase-js into web/vendor so the UI needs no CDN.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkgDir = path.dirname(require.resolve('@supabase/supabase-js/package.json'));
const { version } = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
fs.mkdirSync(path.join(root, 'web/vendor'), { recursive: true });
fs.copyFileSync(path.join(pkgDir, 'dist/umd/supabase.js'), path.join(root, 'web/vendor/supabase.js'));
fs.writeFileSync(path.join(root, 'web/vendor/VERSIONS.json'), JSON.stringify({ '@supabase/supabase-js': version }, null, 2) + '\n');
console.log(`vendored @supabase/supabase-js ${version}`);
