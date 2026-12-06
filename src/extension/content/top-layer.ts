import { Logger } from '@core/config';

/**
 * 承载页面级 UI 的 top layer 容器。
 *
 * 只靠 z-index 压不住站点弹窗：验证码常把遮罩写成 2147483647，或者直接用 <dialog>/popover
 * 进入 top layer，普通 div 无论 z-index 多高都会排在它下面。给容器加 popover="manual"
 * 可以让它进入 top layer；不用 dialog.showModal() 是因为后者会把页面其余部分变成 inert，
 * 框选时连底下的验证码都点不到。挂在 documentElement 上还能避开 body 上的
 * transform/filter 导致 position:fixed 失效、以及被困在 body 层叠上下文里的问题。
 *
 * 注意能力边界：不支持 Popover API 的浏览器只能退回普通 z-index，那种情况下仍会被站点的
 * 原生 modal dialog / 已打开的 popover 盖住——fallback 是兼容兜底，不是等价方案。
 * 另外 top layer 内部按进入顺序叠，站点在 picker 之后又打开新的 dialog 时会压在 picker 之上。
 */
export function createTopLayerHost(id: string): { host: HTMLElement; root: ShadowRoot } {
  const host = document.createElement('div');
  host.id = id;
  host.setAttribute('popover', 'manual');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;background:transparent;border:0;margin:0;padding:0;';
  // closed shadow root：站点的 CSS（含 !important）进不来，UI 不会被站点样式改写
  const root = host.attachShadow({ mode: 'closed' });
  (document.documentElement || document.body).appendChild(host);

  // showPopover() 要求元素已经在文档中，所以必须 append 之后再调用
  const popoverHost = host as HTMLElement & { showPopover?: () => void };
  let opened = false;
  if (typeof popoverHost.showPopover === 'function') {
    try {
      popoverHost.showPopover();
      opened = true;
    } catch (e) {
      // 打开失败时必须摘掉属性：否则 UA 的 [popover]:not(:popover-open) 会把整个 UI 变成
      // display:none，比没进 top layer 更糟
      host.removeAttribute('popover');
      Logger.warn('picker top layer 打开失败，回退到固定层级', e);
    }
  }
  if (!opened) host.style.zIndex = '2147483647';
  return { host, root };
}

/**
 * 取鼠标位置下的元素栈（自顶向下）。
 * elementFromPoint 只给最上面一个元素，而最上面的往往只是验证码自己的遮罩，
 * 里面没有图片就框不到，所以这里要拿整条栈逐个尝试。
 */
export function elementsAtPoint(x: number, y: number, skip: Element): Element[] {
  const list: Element[] = typeof document.elementsFromPoint === 'function'
    ? document.elementsFromPoint(x, y)
    : [document.elementFromPoint(x, y)].filter((el): el is Element => !!el);
  // 只按引用排除 picker 自己的 host：closed shadow root 下命中自身 UI 时也只会返回 host。
  // 不再用 id 子串匹配（旧项目名遗留），否则会误过滤页面自身 id 里带该字样的合法元素。
  return list.filter((el) => el !== skip);
}
