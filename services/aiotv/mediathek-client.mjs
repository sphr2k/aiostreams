import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const assemblies = new URL('./dotnet/', import.meta.url);
let bridge;

export async function searchMediathek(channel, search, size, offset) {
  if (!bridge) {
    const dotnet = require('node-api-dotnet/net10.0');
    const libraries = new Set(readdirSync(assemblies));
    dotnet.addListener('resolving', name => {
      const file = `${name}.dll`;
      if (libraries.has(file)) dotnet.load(fileURLToPath(new URL(file, assemblies)));
    });
    dotnet.load(fileURLToPath(new URL('Aiotv.Mediathek.dll', assemblies)));
    bridge = dotnet.Aiotv.Mediathek.SearchBridge;
  }
  return JSON.parse(await bridge.SearchAsync(channel, search, size, offset));
}
