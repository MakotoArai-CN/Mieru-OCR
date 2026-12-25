/**
 * 把页面级 UI 抬进 top layer。
 *
 * 只调 z-index 挡不住站点自己的验证码弹窗：对方常用 2147483647，或者直接
 * <dialog>.showModal() / popover 进 top layer，普通 div 永远排在下面。
 * 给元素加 popover="manual" 再 showPopover() 就能进同一层；用 manual 而不是
 * dialog.showModal() 是因为后者会把页面其余部分变成 inert，连底下的验证码都点不到。
 *
 * 注意：进入 top layer 后元素会带上 UA 的 popover 默认样式（margin:auto、
 * width/height:fit-content、边框、内边距），所以下面用 :where() 零特异性重置，
 * 组件自己的 class 规则仍然优先生效。
 *
 * 能力边界：不支持 Popover API 的浏览器只能沿用普通 z-index，仍会被站点原生 modal
 * dialog 或已打开的 popover 盖住；top layer 内部也按进入顺序叠，站点在 UI 之后新开的
 * dialog 会压在上面。这两点都不是本模块能解决的。
 */

const LAYER_CLASS = 'Mieru-top-layer';
let stylesInjected = false;

function injectStyles(): void {
  if (stylesInjected) return;
  const style = document.createElement('style');
  style.id = 'Mieru-top-layer-styles';
  style.textContent = `
:where([popover].${LAYER_CLASS}) {
  inset: auto;
  width: auto;
  height: auto;
  margin: 0;
  padding: 0;
  border: 0;
  overflow: visible;
  color: inherit;
  background: transparent;
}
[popover].${LAYER_CLASS}::backdrop {
  background: transparent;
}
`;
  (document.head || document.documentElement).appendChild(style);
  stylesInjected = true;
}

/** 让元素进入 top layer；浏览器不支持 popover 时沿用原有的 z-index 方案。 */
export function openTopLayer(el: HTMLElement): void {
  injectStyles();
  el.classList.add(LAYER_CLASS);

  // 站点若用 [popover] 属性选择器统一写弹层样式（0,1,0），会盖掉下面 :where() 的零特异性
  // 重置，给弹窗加上边框/外边距。这两个属性没有任何组件自己设置，用内联样式兜住即可
  // （内联只输给站点的 !important，而 !important 属于无法防御的范畴）。
  el.style.setProperty('margin', '0');
  el.style.setProperty('border', '0');

  const popoverEl = el as HTMLElement & { showPopover?: () => void };
  if (typeof popoverEl.showPopover !== 'function') return; // Firefox < 125 等

  // 已经打开就直接返回：重复调用 showPopover() 会抛 InvalidStateError，落进下面的
  // catch 反而会把已经打开的 popover 关掉。工具函数必须可重复调用。
  if (isPopoverOpen(el)) return;

  el.setAttribute('popover', 'manual');
  try {
    popoverEl.showPopover();
  } catch (e) {
    // 打开失败就摘掉属性，否则 UA 的 [popover]:not(:popover-open) 会把它 display:none
    el.removeAttribute('popover');
    console.warn('[Mieru-OCR] 进入 top layer 失败，回退到 z-index', e);
  }
}

/** 让元素退出 top layer。元素被 remove() 时会自动退出，这里用于「隐藏但不销毁」的场景。 */
export function closeTopLayer(el: HTMLElement): void {
  const popoverEl = el as HTMLElement & { hidePopover?: () => void };
  if (typeof popoverEl.hidePopover !== 'function') return;
  if (!isPopoverOpen(el)) return;
  try {
    popoverEl.hidePopover();
  } catch (e) {
    console.warn('[Mieru-OCR] 退出 top layer 失败', e);
  }
}

function isPopoverOpen(el: HTMLElement): boolean {
  try {
    return el.matches(':popover-open');
  } catch {
    // 个别实现不认识这个伪类时会抛 SyntaxError
    return false;
  }
}
