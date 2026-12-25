/**
 * 页面环境防护：部分老站点加载的库（典型是 Prototype.js 1.6）会覆盖
 * Array.prototype.reduce，覆盖后的版本忽略回调、对多元素数组直接返回数组本身。
 *
 * onnxruntime-web 用 `dims.reduce((a, b) => a * b, 1)` 计算张量元素个数，
 * 被覆盖后得到的是 [1, 28] 而不是 28，于是出现：
 *   - TypeError: Cannot convert 1 to a BigInt（new BigInt64Array([1, 28])）
 *   - Tensor's size(28) does not match data length(2)
 *
 * 用户脚本与页面共用同一套内置原型，扩展（offscreen / 事件页）不受影响。
 * 修法：检测到 reduce 行为异常时换成一个分派函数——带回调的调用走标准实现，
 * 不带回调的调用仍交给页面原来的实现，页面自身的代码不受影响。
 */

type ReduceFn = (this: ArrayLike<unknown>, ...args: any[]) => unknown;

const PATCHED = Symbol.for('mieru.reducePatched');

function specReduce(this: ArrayLike<unknown>, callback: (acc: any, cur: any, i: number, arr: any) => any, ...rest: any[]): unknown {
  const o = Object(this) as ArrayLike<unknown>;
  const len = o.length >>> 0;
  let k = 0;
  let acc: unknown;
  if (rest.length > 0) {
    acc = rest[0];
  } else {
    while (k < len && !(k in o)) k++;
    if (k >= len) throw new TypeError('Reduce of empty array with no initial value');
    acc = o[k++];
  }
  for (; k < len; k++) {
    if (k in o) acc = callback(acc, o[k], k, o);
  }
  return acc;
}

function reduceWorks(): boolean {
  try {
    return [2, 3].reduce((a, b) => a * b, 1) === 6 && [2, 3].reduce((a, b) => a + b) === 5;
  } catch {
    return false;
  }
}

/**
 * 确保 Array.prototype.reduce 符合标准。页面可能在脚本启动后才加载相关库，
 * 所以每次推理前都调用一次；检测本身只是两次小数组运算。
 * @returns 本次是否打了补丁
 */
export function ensureArrayReduce(): boolean {
  const current = Array.prototype.reduce as ReduceFn & { [PATCHED]?: boolean };
  if (current[PATCHED] || reduceWorks()) return false;

  const pageReduce = current;
  const dispatch = function reduce(this: ArrayLike<unknown>, ...args: any[]): unknown {
    return typeof args[0] === 'function'
      ? specReduce.apply(this, args as [any, ...any[]])
      : pageReduce.apply(this, args);
  } as ReduceFn & { [PATCHED]?: boolean };
  dispatch[PATCHED] = true;

  const desc = Object.getOwnPropertyDescriptor(Array.prototype, 'reduce');
  Object.defineProperty(Array.prototype, 'reduce', {
    value: dispatch,
    writable: true,
    configurable: true,
    enumerable: desc?.enumerable ?? false,
  });
  console.warn('[Mieru-OCR] 页面覆盖了 Array.prototype.reduce（如 Prototype.js），已为带回调的调用恢复标准行为');
  return true;
}
