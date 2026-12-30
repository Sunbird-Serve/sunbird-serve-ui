// Run: node --test tests/admin-actions.test.mjs
// Exercise the component action callbacks with controlled state setters and fetch.
// This project has no component-test setup; no API or browser is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';

const base = new URL('../src/', import.meta.url);
function compile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
const exports = {};
vm.runInNewContext(compile(readFileSync(new URL('shared/utils/apiError.ts', base), 'utf8')), { exports, Error });

// Compile the exact callback from the page's AST, not an imitation of the implementation.
function handler(file, name, globals) {
  const source = readFileSync(new URL(file, base), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let node;
  function visit(n) {
    if (ts.isVariableDeclaration(n) && n.name.getText(ast) === name) node = n.initializer;
    if (!node) ts.forEachChild(n, visit);
  }
  visit(ast);
  assert.ok(node, 'handler exists: ' + name);
  // Transpile dynamic imports to mocked require; import.meta.env isn't needed in these offline tests.
  const expression = node.getText(ast).replaceAll('import.meta.env.', '');
  const sandbox = { ...exports, ...globals, console };
  vm.runInNewContext(compile('globalThis.handle = ' + expression + ';'), sandbox);
  return sandbox.handle;
}

const pages = {
  agency: 'features/entities/pages/AgenciesPage.tsx',
  approvals: 'features/approvals/pages/ApprovalsPage.tsx',
  coordinators: 'features/approvals/pages/CoordinatorsPage.tsx',
  onboarding: 'features/onboarding/pages/OnboardingRequestsPage.tsx',
};
const target = { id: 'test-id', name: 'Example' };
function setup(status, args = {}) {
  const calls = { errors: [], success: [], updates: 0, closed: 0, loading: [], fetch: 0, reviewed: 0 };
  const update = () => { calls.updates++; };
  const closed = (open) => { if (!open) calls.closed++; };
  const globals = {
    BASE_URL: 'https://invalid.example.test',
    VITE_API_BASE_URL_VOLUNTEERING: 'https://invalid.example.test',
    apiUrl: path => path, getAuthHeaders: () => ({}), getAuthHeadersWithJson: () => ({}),
    fetch: async () => {
      calls.fetch++;
      return status >= 400
        ? new Response(JSON.stringify({ message: 'Server rejected test' }), { status })
        : new Response(JSON.stringify({ id: 'account-test' }), { status });
    },
    Error, setError: msg => calls.errors.push(msg), setSuccess: msg => calls.success.push(msg),
    setTimeout: () => {}, setActionLoading: val => calls.loading.push(val),
    setSaving: val => calls.loading.push(val), setSubmitting: val => calls.loading.push(val),
    setPendingEntities: update, setPendingNeeds: update, setSelectedEntity: update,
    refetch: update, setDialog: closed, setRejectDialog: closed, setAssignDialog: closed,
    setReviewDialog: closed, form: { name: 'Example', type: 'Need Agency' },
    editingId: null, rejectTarget: { ...target, type: 'entity' }, rejectReason: 'reason',
    assignTarget: { osid: 'person-test', identityDetails: { fullname: 'Example' } }, selectedEntity: target,
    submitting: false, reviewTarget: { id: 'request-test', agencyId: 'agency-test', email: 'example.invalid@example.test', mobile: 'test', coordinatorName: 'Example' },
    reviewAction: 'Authorise', reviewNotes: '', createdAccounts: { current: new Map() },
    require: name => name.includes('authHeaders') ? { getAuthHeadersWithJson: () => ({}) } : { default: { updateToken: async () => {} } },
    reviewRequest: () => ({ unwrap: async () => { calls.reviewed++; } }),
    ...args,
  };
  return { globals, calls };
}

const actions = [
  ['create agency', pages.agency, 'handleSave', {}, []],
  ['update agency', pages.agency, 'handleSave', { editingId: 'test-id' }, []],
  ['activate entity', pages.approvals, 'handleActivateEntity', {}, [target]],
  ['approve need', pages.approvals, 'handleApproveNeed', {}, [target]],
  ['reject entity', pages.approvals, 'handleRejectConfirm', {}, []],
  ['reject need', pages.approvals, 'handleRejectConfirm', { rejectTarget: { ...target, type: 'need' } }, []],
  ['assign coordinator', pages.coordinators, 'handleAssignEntity', {}, []],
  ['authorise coordinator (account creation)', pages.onboarding, 'handleReviewConfirm', {}, []],
];
for (const [label, page, name, config, params] of actions) {
  for (const status of [400, 403, 409, 503]) {
    test(label + ': HTTP ' + status + ' leaves state unchanged and reports failure', async () => {
      const { globals, calls } = setup(status, config);
      await handler(page, name, globals)(...params);
      assert.equal(calls.fetch, 1);
      assert.equal(calls.success.filter(Boolean).length, 0);
      assert.equal(calls.closed, 0);
      assert.equal(calls.updates, 0);
      assert.equal(calls.reviewed, 0);
      assert.equal(calls.loading.at(-1), false);
      assert.match(calls.errors.at(-1), status === 503 ? /try again/i : /Server rejected test/);
    });
  }
  test(label + ': successful response still completes', async () => {
    const { globals, calls } = setup(200, config);
    await handler(page, name, globals)(...params);
    assert.equal(calls.fetch, 1);
    assert.ok(calls.success.some(Boolean));
    assert.ok(calls.closed > 0 || calls.updates > 0);
    assert.equal(calls.errors.filter(Boolean).length, 0);
    assert.equal(calls.loading.at(-1), false);
  });
}
for (const status of [400, 403, 409, 503]) {
  test('Authorise review HTTP ' + status + ': retry does not repeat the account creation', async () => {
    const { globals, calls } = setup(200);
    globals.reviewRequest = payload => ({ unwrap: async () => {
      calls.reviewed++;
      assert.equal(payload.userId, 'account-test');
      if (calls.reviewed === 1) throw { status, data: { message: 'Review rejected test' } };
    } });
    const action = handler(pages.onboarding, 'handleReviewConfirm', globals);
    await action();
    assert.equal(calls.fetch, 1);
    assert.equal(calls.closed, 0);
    assert.equal(calls.success.filter(Boolean).length, 0);
    assert.match(calls.errors.at(-1), /account created.*review failed: Review rejected test/);
    await action();
    assert.equal(calls.fetch, 1);
    assert.equal(calls.reviewed, 2);
    assert.equal(calls.closed, 1);
    assert.ok(calls.success.some(Boolean));
  });
}

test('Authorise account network failure identifies the first step', async () => {
  const { globals, calls } = setup(200);
  globals.fetch = async () => { throw new Error('Connection lost'); };
  await handler(pages.onboarding, 'handleReviewConfirm', globals)();
  assert.equal(calls.reviewed, 0);
  assert.equal(calls.success.filter(Boolean).length, 0);
  assert.equal(calls.closed, 0);
  assert.match(calls.errors.at(-1), /Failed to create coordinator account: Connection lost/);
  assert.equal(calls.loading.at(-1), false);
});
