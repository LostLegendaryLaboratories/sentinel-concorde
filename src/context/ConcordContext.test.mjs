import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ConcordProvider, useConcord } from './ConcordContext';
import { ADVERSARIAL_TESTS } from '../lib/constants';

let window;
let root;
let concord;

function Probe() {
  concord = useConcord();
  return null;
}

beforeEach(async () => {
  window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(ConcordProvider, null, createElement(Probe))));
  // Allow the async genesis hash to settle before exercising the writers.
  for (let attempts = 0; concord.ledger.length === 0 && attempts < 20; attempts++) {
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  }
  assert.equal(concord.ledger.length, 1);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await window.happyDOM.close();
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

test('a freshly written suite ledger verifies and still detects a modified block', async () => {
  assert.deepEqual(await concord.verifyLedgerIntegrity(), { isValid: true });

  await act(async () => concord.runAllAdversarialTests());
  assert.deepEqual(await concord.verifyLedgerIntegrity(), { isValid: true });
  assert.deepEqual(concord.ledger.map(block => block.blockNumber), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  await act(async () => concord.simulateLedgerTamper(1));
  assert.deepEqual(await concord.verifyLedgerIntegrity(), { isValid: false, brokenAtBlock: 2 });
});

test('overlapping ledger writers share a single tail, including after a clear', async () => {
  await act(async () => concord.clearLedger());
  assert.equal(concord.ledger.length, 0);
  assert.deepEqual(await concord.verifyLedgerIntegrity(), { isValid: true });

  const scenario = ADVERSARIAL_TESTS[0];
  await act(async () => Promise.all([
    concord.submitProposal(scenario.proposal, false),
    concord.runAdversarialTest(scenario.id),
    concord.triggerEmergencyStop(),
    concord.toggleMitigationMode()
  ]));

  assert.deepEqual(await concord.verifyLedgerIntegrity(), { isValid: true });
  assert.deepEqual(concord.ledger.map(block => block.blockNumber), [1, 2, 3, 4]);
});
