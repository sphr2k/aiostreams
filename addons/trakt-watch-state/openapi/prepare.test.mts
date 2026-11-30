import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareTraktOpenApi } from './prepare.mts';

const history = '/sync/history/{type}/{id}';
const historyByType = '/sync/history/{type}';
const original = {
  openapi: '3.0.2',
  paths: {
    [history]: {
      get: {
        operationId: 'getSyncHistoryGet',
        parameters: [
          { in: 'path', name: 'type' },
          { in: 'path', name: 'id' },
          { in: 'query', name: 'page' },
        ],
        responses: { 200: { description: 'OK' } },
      },
    },
  },
};

test('adds the unfiltered path and preserves the upstream operation', () => {
  const patched = prepareTraktOpenApi(original);
  const operation = patched.paths[historyByType]?.get;
  assert.equal(operation?.operationId, 'getSyncHistoryByType');
  assert.deepEqual(operation?.parameters?.map(({ name }) => name), ['type', 'page']);
  assert.deepEqual(operation?.responses, original.paths[history].get.responses);
  assert.equal(Object.hasOwn(original.paths, historyByType), false);
  assert.strictEqual(patched.paths[history], original.paths[history]);
  assert.strictEqual(prepareTraktOpenApi(patched), patched);
});

test('rejects unknown upstream route layouts', () => {
  assert.throws(() => prepareTraktOpenApi({ openapi: '3.0.2', paths: {} }), /changed upstream/);
});
