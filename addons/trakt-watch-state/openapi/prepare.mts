import { readFileSync } from 'node:fs';

type Parameter = {
  in?: string;
  name?: string;
  $ref?: string;
};

type Operation = {
  operationId?: string;
  parameters?: Parameter[];
  summary?: string;
  description?: string;
  [key: string]: unknown;
};

type PathItem = { get?: Operation; [key: string]: unknown };
type Spec = { openapi: string; paths: Record<string, PathItem>; [key: string]: unknown };

const historyWithId = '/sync/history/{type}/{id}';
const historyByType = '/sync/history/{type}';

export function prepareTraktOpenApi(spec: Spec): Spec {
  if (spec.paths[historyByType]?.get) return spec;

  const operation = spec.paths[historyWithId]?.get;
  const parameters = operation?.parameters;
  if (!parameters?.some((parameter) => parameter.in === 'path' && parameter.name === 'id')) {
    throw new Error('Trakt history operation changed upstream. Review the OpenAPI shim.');
  }

  return {
    ...spec,
    paths: {
      ...spec.paths,
      [historyByType]: {
        ...spec.paths[historyByType],
        get: {
          ...operation,
          operationId: 'getSyncHistoryByType',
          summary: 'Get watched history by type',
          description: 'Returns a page of watched history for the authenticated user and media type.',
          parameters: parameters.filter((parameter) => !(parameter.in === 'path' && parameter.name === 'id')),
        },
      },
    },
  };
}

if (import.meta.main) {
  const input = process.argv[2];
  if (!input) throw new Error('Usage: node prepare.mts <trakt-openapi.json>');
  const spec = JSON.parse(readFileSync(input, 'utf8')) as Spec;
  process.stdout.write(JSON.stringify(prepareTraktOpenApi(spec)) + '\n');
}
