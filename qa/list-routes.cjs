// Prints the access policy of every route from the built controllers, to
// refresh qa/api/routes.json after an intended change:
//   pnpm run build && node qa/list-routes.cjs > qa/api/routes.json
require('reflect-metadata');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { RequestMethod } = require('@nestjs/common');

const dist = join(__dirname, '..', 'dist');
const { ROLES_KEY } = require(join(dist, 'common/decorators/roles.decorator'));
const { IS_PUBLIC_KEY } = require(join(dist, 'common/decorators/public.decorator'));

const rows = [];
for (const file of readdirSync(dist, { recursive: true }).filter((f) => f.endsWith('.controller.js'))) {
  for (const type of Object.values(require(join(dist, file)))) {
    const base = typeof type === 'function' ? Reflect.getMetadata('path', type) : undefined;
    if (base === undefined) continue;
    for (const name of Object.getOwnPropertyNames(type.prototype)) {
      const handler = type.prototype[name];
      const method = name === 'constructor' ? undefined : Reflect.getMetadata('method', handler);
      if (method === undefined) continue;
      const read = (key) => Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, type);
      const path = `/${base}/${Reflect.getMetadata('path', handler)}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
      const roles = read(ROLES_KEY);
      rows.push({
        method: RequestMethod[method],
        path,
        access: read(IS_PUBLIC_KEY) ? 'public' : roles?.length ? roles : 'any',
      });
    }
  }
}
rows.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
console.log(`[\n${rows.map((r) => `  ${JSON.stringify(r)}`).join(',\n')}\n]`);
