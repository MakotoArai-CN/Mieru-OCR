import { afterEach, expect, test } from 'bun:test';
import { ensureArrayReduce } from '../src/core/env-guard';

const nativeDesc = Object.getOwnPropertyDescriptor(Array.prototype, 'reduce')!;
afterEach(() => { Object.defineProperty(Array.prototype, 'reduce', nativeDesc); });

/** Prototype.js 1.6 的实现：忽略参数，多元素返回数组本身，单元素返回该元素。 */
function installPrototypeReduce() {
  // eslint-disable-next-line no-extend-native
  (Array.prototype as any).reduce = function (this: unknown[]) {
    return this.length > 1 ? this : this[0];
  };
}

test('native reduce is left untouched', () => {
  expect(ensureArrayReduce()).toBe(false);
  expect(Array.prototype.reduce).toBe(nativeDesc.value);
});

test('Prototype.js-style reduce is repaired for callback calls', () => {
  installPrototypeReduce();
  const dims = [1, 28];
  // 复现 onnxruntime-web 的算法：被覆盖时得到的是数组而不是 28
  expect(dims.reduce((a, b) => a * b, 1)).toBe(dims as any);

  expect(ensureArrayReduce()).toBe(true);
  expect(dims.reduce((a, b) => a * b, 1)).toBe(28);
  expect([1, 1, 64, 217].reduce((a, b) => a * b)).toBe(64 * 217);
  expect(() => new BigInt64Array(dims.reduce((a, b) => a * b, 1))).not.toThrow();
  expect(() => ([] as number[]).reduce((a, b) => a + b)).toThrow(TypeError);
  expect([, 2, , 3].reduce((a: number, b: number) => a + b)).toBe(5);
});

test('page code calling reduce() without a callback keeps the page behaviour', () => {
  installPrototypeReduce();
  ensureArrayReduce();
  const arr = [7, 8];
  expect((arr as any).reduce()).toBe(arr);
  expect(([9] as any).reduce()).toBe(9);
});

test('patching is idempotent', () => {
  installPrototypeReduce();
  expect(ensureArrayReduce()).toBe(true);
  const patched = Array.prototype.reduce;
  expect(ensureArrayReduce()).toBe(false);
  expect(Array.prototype.reduce).toBe(patched);
});
