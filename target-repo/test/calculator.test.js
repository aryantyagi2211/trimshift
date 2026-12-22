
import test from 'node:test';
import assert from 'node:assert';
import { add, subtract } from '../src/calculator.js';

test('calculator add', () => {
  assert.strictEqual(add(2, 3), 5);
});

test('calculator subtract', () => {
  assert.strictEqual(subtract(5, 2), 3);
});
