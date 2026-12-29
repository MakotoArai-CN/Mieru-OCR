import { OCREngine } from '@core/ocr-engine';
import { AutoFill } from '@core/auto-fill';
import { CONSTANTS, Logger, STYLE_EXCLUDE_PATTERNS } from '@core/config';
import { pushEvent } from '@core/diagnostics';
import { Calculator } from '@core/calculator';
import { CaptchaDetector, type DetectedCaptcha, type GuessedElement } from '@core/captcha-detector';
import { solveSlider } from '@core/interaction/slider-solver';
import { solveClickSelect, labelBoxesWithEngines } from '@core/interaction/click-select-solver';
import { assistCloudflare, isCloudflareFrame, detectTurnstile } from '@core/interaction/cloudflare';
import { DetectionEngine } from '@core/detection-engine';
import { EventEmitter, type OCREvents, type OCRConfig, type SiteRule } from '@core/types';
import { initLocale, setLocale, t } from '@core/i18n';
import type { Locale } from '@core/i18n';
import { loadModel, loadDetModel, clearModelCache } from './model-loader';
import { setupWASMCache, clearWASMCache } from './wasm-cache';
import { SettingsUI } from './settings-ui';
import { LoadingIndicator } from './loading-indicator';
import { Dialog } from './dialog';
import {
  getConfig,
  saveConfig,
  getSiteRules,
  saveSiteRule,
  deleteSiteRule,
  statsManager,
  isWhitelisted,
  shouldExecuteScript
} from './storage';
import { autoUpdateSubscriptions } from './subscription-manager';

function isMobileDevice(): boolean {
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
    (window.innerWidth <= 768);
}

class DdddOCR {
  private engine: OCREngine;
  /** 文字点选用的检测引擎，懒加载（仅在开启点选辅助且首次遇到点选验证码时构建）。 */
  private detEngine: DetectionEngine | null = null;
  private detEngineInit: Promise<DetectionEngine> | null = null;

  constructor() {
    this.engine = new OCREngine({
      getModel: loadModel,
      wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.0/dist/',
    });
  }

  async init(): Promise<void> {
    await setupWASMCache();
    await this.engine.init();
  }

  async recognize(input: string | Blob | HTMLImageElement) {
    return this.engine.recognize(input);
  }

  /** 暴露底层 OCR 引擎，供点选求解器逐框识别字符。 */
  getOCREngine(): OCREngine {
    return this.engine;
  }

  /** 懒加载检测引擎；下载 common_det.onnx（首次较慢）并初始化会话。 */
  async getDetectionEngine(): Promise<DetectionEngine> {
    if (this.detEngine) return this.detEngine;
    if (this.detEngineInit) return this.detEngineInit;

    this.detEngineInit = (async () => {
      const engine = new DetectionEngine({
        getModel: loadDetModel,
        wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.0/dist/',
      });
      await engine.init();
      this.detEngine = engine;
      return engine;
    })();

    try {
      return await this.detEngineInit;
    } catch (e) {
      this.detEngineInit = null; // 允许重试
      throw e;
    }
  }
}

class AutoDetector {
  private ocr: DdddOCR;
  private detector: CaptchaDetector;
  private observer: MutationObserver | null = null;
  private enabled = false;
  private checkInterval: number | null = null;
  private eventEmitter: EventEmitter<OCREvents> | null = null;
  private autoFill = new AutoFill();
  private initialScanDone = false;
  private initialScanTimer: number | null = null;
  private processingElements = new WeakSet<Element>();
  private processedElements = new WeakMap<Element, string>();
  private customCaptchaElement: Element | null = null;
  private customInputElement: HTMLInputElement | null = null;
  /** 命中的站点规则子类型；非交互式规则为 null（按图片/canvas OCR 处理）。 */
  private customRuleSubType: 'slider' | 'click-select' | null = null;
  /** 已尝试求解的交互式验证码容器（滑块等），避免每个扫描周期重复拖拽。 */
  private solvedInteractive = new WeakSet<Element>();
  /**
   * 交互式验证码求解冷却表。容器多为普通 div，hasElementChanged 恒为 true，
   * 失败会每轮扫描重试 → 日志刷屏 + CPU 空转 + 观感"卡"。失败后设短冷却退避。
   */
  private interactiveCooldown = new WeakMap<Element, number>();
  /**
   * OCR 失败退避：hasElementChanged 对未标记元素恒为 true，而 markElementProcessed
   * 只在成功后调用——识别失败（跨域画布 / 加载超时 / 下载失败）会每 2s 重发一次 OCR。
   */
  private ocrCooldown = new WeakMap<Element, number>();
  private static readonly OCR_COOLDOWN_FAIL_MS = 15000;
  /** CF Turnstile 辅助是否已触发（每 frame 一次；assist-manual 模式会定时复位以便重复提示）。 */
  private cfAssisted = false;

  constructor(ocr: DdddOCR, eventEmitter?: EventEmitter<OCREvents>) {
    this.ocr = ocr;
    this.detector = new CaptchaDetector();
    this.eventEmitter = eventEmitter || null;
  }

  start(): void {
    if (this.enabled) return;
    this.enabled = true;
    Logger.info('启动验证码自动检测');

    this.applyStoredSiteRule();
    this.scheduleInitialDetect();

    this.observer = new MutationObserver((mutations) => {
      if (document.hidden) {
        this.detector.invalidateScan();
        return;
      }
      let shouldCheckAgreements = false;
      for (const mutation of mutations) {
        this.detector.invalidateScan(mutation.target);
        mutation.addedNodes.forEach((node) => {
          if (node instanceof HTMLElement) {
            this.checkElement(node);
            if (node.matches('input[type="checkbox"]') || node.querySelector('input[type="checkbox"]')) {
              shouldCheckAgreements = true;
            }
          }
        });
        if (mutation.type === 'attributes') {
          const target = mutation.target;
          if (target instanceof HTMLElement) {
            if (target instanceof HTMLImageElement) {
              if (mutation.attributeName === 'src' || mutation.attributeName === 'data-src') {
                this.recheckImage(target);
              }
            } else if (target instanceof HTMLCanvasElement) {
              this.recheckCanvas(target);
            } else if (mutation.attributeName === 'style' && target.style.backgroundImage) {
              this.recheckDiv(target);
            }
          }
        }
        if (mutation.type === 'childList' && mutation.target instanceof SVGElement) {
          this.recheckSVG(mutation.target as SVGElement);
        }
      }
      if (shouldCheckAgreements) {
        setTimeout(() => this.checkAgreementBoxes(), 300);
      }
    });

    this.observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'data-src', 'srcset', 'style', 'href'],
      characterData: true,
    });

    this.startIntervalCheck();
    this.checkAgreementBoxes();
  }

  stop(): void {
    if (!this.enabled) return;
    this.enabled = false;
    Logger.info('停止验证码自动检测');
    this.observer?.disconnect();
    this.observer = null;
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    if (this.initialScanTimer) {
      clearTimeout(this.initialScanTimer);
      this.initialScanTimer = null;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private applyStoredSiteRule(): void {
    const rules = getSiteRules();
    const currentUrl = window.location.href;
    const currentHostname = window.location.hostname;

    let matchedRule: (SiteRule & { hostname: string }) | null = null;
    for (const key of Object.keys(rules)) {
      const rule = rules[key];
      if (!rule.enabled) continue;
      if (rule.fullUrl && currentUrl === rule.fullUrl) {
        matchedRule = rule;
        break;
      }
      if (rule.urlPattern && currentUrl.startsWith(rule.urlPattern)) {
        matchedRule = rule;
        break;
      }
      if (rule.hostname === currentHostname && !rule.fullUrl && !rule.urlPattern) {
        matchedRule = rule;
      }
    }

    if (matchedRule) {
      const element = document.querySelector(matchedRule.selector);
      if (element) {
        this.customCaptchaElement = element;
        this.customRuleSubType = matchedRule.subType === 'slider' || matchedRule.subType === 'click-select'
          ? matchedRule.subType
          : null;
        if (matchedRule.inputSelector) {
          this.customInputElement = document.querySelector(matchedRule.inputSelector) as HTMLInputElement;
        }
        Logger.info('应用站点规则:', matchedRule.selector);
      }
    }
  }

  /**
   * 站点规则命中的元素：不依赖关键词扫描，直接构造成 captcha 交给求解流程。
   * 之前这里只把元素存进 customCaptchaElement 就再没人读，导致 userscript 的
   * 站点规则实际不生效。规则元素可能是懒加载的，因此每轮都重试一次匹配。
   */
  private processCustomRuleCaptcha(): boolean {
    if (!this.customCaptchaElement || !this.customCaptchaElement.isConnected) {
      this.applyStoredSiteRule();
    }
    const element = this.customCaptchaElement;
    if (!element || !element.isConnected) return false;

    if (this.customRuleSubType) {
      if (this.isInteractiveCoolingDown(element)) return false;
      const captcha = this.detector.buildInteractiveCaptcha(element, this.customRuleSubType, 'rule');
      if (!captcha) return false;
      this.processDetectedCaptcha(captcha);
      return true;
    }

    const tag = element.tagName.toLowerCase();
    if (tag !== 'img' && tag !== 'canvas') return false;
    if (this.isOcrCoolingDown(element)) return false;
    if (!this.hasElementChanged(element)) return false;

    const rect = element.getBoundingClientRect();
    const captcha: DetectedCaptcha = {
      id: `captcha-rule-${tag}`,
      type: tag === 'canvas' ? 'canvas' : 'image',
      element,
      src: tag === 'img' ? (element as HTMLImageElement).src : undefined,
      rect,
      confidence: 100,
      inputElement: this.customInputElement || this.detector.findRelatedInput(element),
      elementInfo: {
        tagName: tag,
        id: (element as HTMLElement).id || null,
        className: (element as HTMLElement).className?.toString?.() || '',
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        src: (element as HTMLImageElement).src,
      },
    };
    this.processDetectedCaptcha(captcha);
    return true;
  }

  private checkAgreementBoxes(): void {
    const config = getConfig();
    if (!config.autoCheckAgreement) return;

    let selectors: string[] = [];
    if (config.agreementSelectors && config.agreementSelectors.length > 0) {
      selectors = config.agreementSelectors;
    }

    const agreements = this.detector.guessAgreementCheckboxes();
    for (const agreement of agreements) {
      const checkbox = agreement.element as HTMLInputElement;
      if (checkbox.checked) continue;
      const clickTarget = agreement.clickTarget;
      if (clickTarget) {
        clickTarget.click();
        Logger.info('点击协议复选框容器');
      } else {
        checkbox.checked = true;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        checkbox.dispatchEvent(new Event('input', { bubbles: true }));
        Logger.info('直接勾选协议复选框');
      }
      this.detector.markAgreementChecked(checkbox);
    }

    for (const selector of selectors) {
      if (!selector.trim()) continue;
      try {
        const elements = document.querySelectorAll(selector);
        elements.forEach(el => {
          if (el instanceof HTMLInputElement && el.type === 'checkbox' && !el.checked) {
            el.checked = true;
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('input', { bubbles: true }));
            Logger.info('通过选择器勾选协议:', selector);
          }
        });
      } catch (e) {
        Logger.warn('无效的协议选择器:', selector);
      }
    }
  }

  private scheduleInitialDetect(): void {
    if (this.initialScanDone) return;
    this.detectExistingCaptchas(false);
    this.initialScanTimer = window.setTimeout(() => {
      if (!this.initialScanDone) {
        this.detectExistingCaptchas(true);
      }
    }, 3000);
  }

  private startIntervalCheck(): void {
    this.checkInterval = window.setInterval(() => {
      if (document.hidden) return;
      void this.maybeAssistCloudflare();
      // 站点规则优先：规则元素即便没有任何验证码关键词也要识别（懒加载元素每轮重试匹配）
      if (this.processCustomRuleCaptcha()) return;
      // userscript 沿用交互式盲扫（滑块/点选仍受用户开关 gate）。扩展侧已改为订阅/规则驱动，
      // 故盲扫在 scan() 里默认关闭，这里显式开启。订阅化的 userscript 交互式列为后续跟进。
      const captchas = this.detector.scanCached({ includeInteractive: true });
      if (!captchas || captchas.length === 0) return;
      for (const c of captchas) {
        if (this.isOcrCoolingDown(c.element)) continue;
        if (this.hasElementChanged(c.element)) {
          this.processDetectedCaptcha(c);
          break;
        }
      }
    }, CONSTANTS.AUTO_DETECT_INTERVAL);
  }

  /**
   * Cloudflare Turnstile 辅助（受 enableInteractiveCaptchaAssist 控制，默认关闭）。
   * 只在顶层/普通 frame 做「滚动到可视 + 高亮」提示用户亲自点击——不在 CF 跨域 iframe
   * 内自动合成点击（isTrusted=false 不会通过，且像 bot 行为反伤评分）。每 frame 触发一次，
   * assist-manual 模式一段时间后复位以便重复提示。
   */
  private async maybeAssistCloudflare(): Promise<void> {
    const config = getConfig();
    if (!config.enableInteractiveCaptchaAssist) return;
    if (this.cfAssisted) return;
    if (isCloudflareFrame()) return;            // 不在 CF iframe 内自动点击
    if (detectTurnstile().length === 0) return; // 顶层无 Turnstile 部件则跳过
    this.cfAssisted = true;
    try {
      const res = await assistCloudflare({ onLog: (m) => Logger.info('[cloudflare]', m) });
      Logger.info('CF 辅助结果:', res);
      if (res.mode === 'assist-manual') {
        window.setTimeout(() => { this.cfAssisted = false; }, 8000);
      }
    } catch (e) {
      Logger.warn('CF 辅助异常:', e);
      this.cfAssisted = false;
    }
  }

  private detectExistingCaptchas(triggerRecognize: boolean): void {
    Logger.debug('检测页面已存在的验证码');
    document.querySelectorAll('img').forEach((img) => this.checkImage(img as HTMLImageElement, triggerRecognize));
    document.querySelectorAll('canvas').forEach((canvas) => this.checkCanvas(canvas as HTMLCanvasElement, triggerRecognize));
    document.querySelectorAll('svg').forEach((svg) => this.checkSVG(svg as SVGElement, triggerRecognize));
    document.querySelectorAll('div[style*="background"]').forEach((div) => this.checkDiv(div as HTMLDivElement, triggerRecognize));
    if (triggerRecognize) {
      this.initialScanDone = true;
    }
  }

  private checkElement(element: HTMLElement): void {
    if (element instanceof HTMLImageElement) this.checkImage(element, true);
    if (element instanceof HTMLCanvasElement) this.checkCanvas(element, true);
    if (element instanceof SVGElement) this.checkSVG(element, true);
    if (element.style.backgroundImage) this.checkDiv(element, true);
    element.querySelectorAll('img').forEach((img) => this.checkImage(img as HTMLImageElement, true));
    element.querySelectorAll('canvas').forEach((canvas) => this.checkCanvas(canvas as HTMLCanvasElement, true));
    element.querySelectorAll('svg').forEach((svg) => this.checkSVG(svg as SVGElement, true));
  }

  private async waitForImageLoad(img: HTMLImageElement, timeout = 5000): Promise<boolean> {
    if (img.complete && img.naturalWidth > 0) return true;
    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeout);
      const onLoad = () => {
        cleanup();
        resolve(true);
      };
      const onError = () => {
        cleanup();
        resolve(false);
      };
      const cleanup = () => {
        clearTimeout(timeoutId);
        img.removeEventListener('load', onLoad);
        img.removeEventListener('error', onError);
      };
      img.addEventListener('load', onLoad);
      img.addEventListener('error', onError);
      if (img.complete && img.naturalWidth > 0) {
        cleanup();
        resolve(true);
      }
    });
  }

  private async recheckImage(img: HTMLImageElement): Promise<void> {
    const loaded = await this.waitForImageLoad(img);
    if (!loaded) return;
    await this.checkImage(img, true);
  }

  private async recheckCanvas(canvas: HTMLCanvasElement): Promise<void> {
    await new Promise(resolve => requestAnimationFrame(resolve));
    await this.checkCanvas(canvas, true);
  }

  private async recheckSVG(svg: SVGElement): Promise<void> {
    await new Promise(resolve => requestAnimationFrame(resolve));
    await this.checkSVG(svg, true);
  }

  private async recheckDiv(div: HTMLElement): Promise<void> {
    await new Promise(resolve => requestAnimationFrame(resolve));
    await this.checkDiv(div, true);
  }

  private async checkImage(img: HTMLImageElement, triggerRecognize: boolean): Promise<void> {
    const config = getConfig();
    if (config.captchaSelector) {
      if (!img.matches(config.captchaSelector)) return;
    } else {
      if (!this.isCaptchaImage(img)) return;
    }
    if (!this.hasElementChanged(img)) return;
    if (this.isOcrCoolingDown(img)) return;
    if (this.processingElements.has(img)) return;
    this.eventEmitter?.emit('detect:found', { element: img, type: 'img' });
    if (!triggerRecognize) return;
    const input = this.findNearbyInput(img);
    if (!input) return;
    if (input.value.trim()) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const loaded = await this.waitForImageLoad(img);
    if (!loaded || !img.naturalWidth) return;
    await this.recognizeAndFill(img, input);
  }

  private async checkCanvas(canvas: HTMLCanvasElement, triggerRecognize: boolean): Promise<void> {
    const config = getConfig();
    if (config.captchaSelector) {
      if (!canvas.matches(config.captchaSelector)) return;
    } else {
      if (!this.isCaptchaCanvas(canvas)) return;
    }
    if (!this.hasElementChanged(canvas)) return;
    if (this.isOcrCoolingDown(canvas)) return;
    if (this.processingElements.has(canvas)) return;
    this.eventEmitter?.emit('detect:found', { element: canvas, type: 'canvas' });
    if (!triggerRecognize) return;
    const input = this.findNearbyInput(canvas);
    if (!input) return;
    await new Promise(resolve => requestAnimationFrame(resolve));
    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => {
          if (b) resolve(b);
          else reject(new Error('Canvas转换失败'));
        }, 'image/png');
      });
      await this.recognizeAndFillBlob(canvas, blob, input);
    } catch (error) {
      Logger.warn('Canvas 验证码处理失败:', error);
      this.setOcrCooldown(canvas, false);
    }
  }

  private async checkSVG(svg: SVGElement, triggerRecognize: boolean): Promise<void> {
    const config = getConfig();
    if (config.captchaSelector) {
      if (!svg.matches(config.captchaSelector)) return;
    } else {
      if (!this.isCaptchaSVG(svg)) return;
    }
    if (!this.hasElementChanged(svg)) return;
    if (this.isOcrCoolingDown(svg)) return;
    if (this.processingElements.has(svg)) return;
    this.eventEmitter?.emit('detect:found', { element: svg, type: 'svg' });
    if (!triggerRecognize) return;
    const input = this.findNearbyInput(svg);
    if (!input) return;
    try {
      const blob = await this.svgToBlob(svg);
      await this.recognizeAndFillBlob(svg, blob, input);
    } catch (error) {
      Logger.warn('SVG 验证码处理失败:', error);
      this.setOcrCooldown(svg, false);
    }
  }

  private async checkDiv(div: HTMLElement, triggerRecognize: boolean): Promise<void> {
    const config = getConfig();
    if (config.captchaSelector) {
      if (!div.matches(config.captchaSelector)) return;
    } else {
      if (!this.isCaptchaDiv(div)) return;
    }
    const bgImage = div.style.backgroundImage;
    if (!bgImage) return;
    if (!this.hasElementChanged(div)) return;
    if (this.isOcrCoolingDown(div)) return;
    if (this.processingElements.has(div)) return;
    this.eventEmitter?.emit('detect:found', { element: div, type: 'div' });
    if (!triggerRecognize) return;
    const input = this.findNearbyInput(div);
    if (!input) return;
    const urlMatch = bgImage.match(/url\(['"]?(.+?)['"]?\)/);
    if (!urlMatch) return;
    const imageUrl = urlMatch[1];
    const startTime = Date.now();
    try {
      let resultText = '';
      if (imageUrl.startsWith('data:')) {
        const response = await fetch(imageUrl);
        const blob = await response.blob();
        const result = await this.ocr.recognize(blob);
        resultText = result.text;
      } else {
        const result = await this.ocr.recognize(imageUrl);
        resultText = result.text;
      }
      const elapsed = Date.now() - startTime;
      const processedText = this.processResult(resultText);
      await this.fillInput(input, processedText);
      this.markElementProcessed(div);
      this.setOcrCooldown(div, true);
      statsManager.record(window.location.hostname, elapsed);
    } catch (error) {
      // checkDiv 由 MutationObserver / 定时器以 fire-and-forget 方式调用，
      // 这里必须自己吞掉异常，否则会是未处理的 Promise rejection。
      Logger.warn('背景图验证码识别失败:', error);
      this.setOcrCooldown(div, false);
    }
  }

  private async svgToBlob(svg: SVGElement): Promise<Blob> {
    const svgData = new XMLSerializer().serializeToString(svg);
    const svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.src = url;
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      setTimeout(reject, 5000);
    });
    const canvas = document.createElement('canvas');
    canvas.width = svg.clientWidth || 150;
    canvas.height = svg.clientHeight || 50;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('SVG转换失败'));
      }, 'image/png');
    });
  }

  private async recognizeAndFill(element: Element, input: HTMLInputElement): Promise<void> {
    if (this.processingElements.has(element)) return;
    this.processingElements.add(element);
    const startTime = Date.now();
    Logger.time('recognizeAndFill');
    try {
      this.eventEmitter?.emit('recognize:start', { element });
      const result = await this.ocr.recognize(element as HTMLImageElement);
      const processedText = this.processResult(result.text);
      this.eventEmitter?.emit('recognize:complete', { element, result: { text: processedText } });
      await this.fillInput(input, processedText);
      this.markElementProcessed(element);
      this.setOcrCooldown(element, true);
      const elapsed = Date.now() - startTime;
      statsManager.record(window.location.hostname, elapsed);
      Logger.timeEnd('recognizeAndFill');
      Logger.info('识别完成:', processedText);
    } catch (error) {
      Logger.error('识别失败:', error);
      this.setOcrCooldown(element, false);
      this.eventEmitter?.emit('recognize:error', { element, error: error as Error });
    } finally {
      this.processingElements.delete(element);
    }
  }

  private async recognizeAndFillBlob(element: Element, blob: Blob, input: HTMLInputElement): Promise<void> {
    if (this.processingElements.has(element)) return;
    this.processingElements.add(element);
    const startTime = Date.now();
    try {
      this.eventEmitter?.emit('recognize:start', { element });
      const result = await this.ocr.recognize(blob);
      const processedText = this.processResult(result.text);
      this.eventEmitter?.emit('recognize:complete', { element, result: { text: processedText } });
      await this.fillInput(input, processedText);
      this.markElementProcessed(element);
      this.setOcrCooldown(element, true);
      const elapsed = Date.now() - startTime;
      statsManager.record(window.location.hostname, elapsed);
      Logger.info('识别完成:', processedText);
    } catch (error) {
      Logger.error('识别失败:', error);
      this.setOcrCooldown(element, false);
      this.eventEmitter?.emit('recognize:error', { element, error: error as Error });
    } finally {
      this.processingElements.delete(element);
    }
  }

  private processResult(text: string): string {
    const config = getConfig();
    if (config.autoCalculate) {
      return Calculator.processResult(
        text, {
        autoCalculate: true,
        outputMode: config.calculateOutputMode,
        rules: config.calculateRules || [],
      },
        window.location.hostname
      );
    }
    return text;
  }

  private async fillInput(input: HTMLInputElement, text: string): Promise<void> {
    const config = getConfig();
    // 先复制再填充：开启自动提交时页面可能在填充后立即跳转；填充失败时也仍可手动粘贴。
    if (config.copyResultToClipboard && text && typeof GM_setClipboard !== 'undefined') {
      try {
        GM_setClipboard(text, 'text');
      } catch (e) {
        Logger.warn('写入剪贴板失败:', e);
      }
    }
    await this.autoFill.fill(input, text, {
      simulate: true,
      autoSubmit: config.autoSubmit ?? false,
      typewriterEffect: config.typewriterEffect,
      preserveFocus: config.preserveFocus ?? false,
    });
    if (config.enableNotification && typeof GM_notification !== 'undefined') {
      GM_notification({
        title: t('us.captchaFilled'),
        text: t('us.captchaFilledResult', text),
        timeout: 3000,
      });
    }
  }

  private processDetectedCaptcha(captcha: DetectedCaptcha): void {
    // 交互式验证码（滑块）：走辅助拖拽而非 OCR 填充。仅在用户开启对应开关后启用。
    if (captcha.subType === 'slider') {
      const config = getConfig();
      if (!config.enableSliderPuzzleAssist && !config.enableSingleSliderAssist) {
        Logger.debug('检测到滑块，但滑块辅助开关未开启，跳过');
        return;
      }
      if (this.solvedInteractive.has(captcha.element)) return;
      if (this.isInteractiveCoolingDown(captcha.element)) return;
      void this.solveSliderCaptcha(captcha);
      return;
    }
    // 文字点选：端到端求解（检测模型 common_det + OCR 标字 + 贝塞尔轨迹逐个点击）。
    // 与扩展不同，userscript 同一页面内同时持有两个引擎，直接本地编排即可。
    if (captcha.subType === 'click-select') {
      const config = getConfig();
      if (!config.enableClickSelectAssist) {
        Logger.debug('检测到文字点选，但点选辅助开关未开启，跳过');
        return;
      }
      if (this.solvedInteractive.has(captcha.element)) return;
      if (this.isInteractiveCoolingDown(captcha.element)) return;
      void this.solveClickSelectCaptcha(captcha);
      return;
    }

    const input = captcha.inputElement || this.detector.findRelatedInput(captcha.element);
    if (!input) return;
    if (captcha.type === 'image') {
      this.recognizeAndFill(captcha.element, input);
    } else if (captcha.type === 'canvas') {
      const canvas = captcha.element as HTMLCanvasElement;
      canvas.toBlob((blob) => {
        if (blob) {
          this.recognizeAndFillBlob(canvas, blob, input);
        }
      }, 'image/png');
    }
  }

  private async solveSliderCaptcha(captcha: DetectedCaptcha): Promise<void> {
    if (this.processingElements.has(captcha.element)) return;
    this.processingElements.add(captcha.element);
    const startTime = Date.now();
    try {
      this.eventEmitter?.emit('recognize:start', { element: captcha.element });
      const res = await solveSlider(captcha, { onLog: (m) => Logger.info('[slider]', m) });
      if (res.success) {
        Logger.info('滑块辅助拖拽完成:', res);
        this.solvedInteractive.add(captcha.element);
        this.markElementProcessed(captcha.element);
        statsManager.record(window.location.hostname, Date.now() - startTime);
      } else {
        Logger.warn('滑块辅助未执行:', res.reason ?? res);
      }
      this.setInteractiveCooldown(captcha.element, res.success);
      pushEvent('slider', {
        ok: res.success,
        ms: Date.now() - startTime,
        data: {
          reason: res.reason,
          score: Number.isFinite(res.score) ? Math.round(res.score * 1000) / 1000 : undefined,
          distance: Math.round(res.distance),
          method: res.method,
        },
      });
    } catch (error) {
      Logger.error('滑块辅助异常:', error);
      this.setInteractiveCooldown(captcha.element, false);
      this.setOcrCooldown(captcha.element, false);
      pushEvent('error', { data: { where: 'slider', message: String((error as Error)?.message || error) } });
      this.eventEmitter?.emit('recognize:error', { element: captcha.element, error: error as Error });
    } finally {
      this.processingElements.delete(captcha.element);
    }
  }

  /** 交互式求解冷却：成功 30s、失败 8s 退避，避免对同一容器每轮扫描重试。 */
  private isInteractiveCoolingDown(el: Element): boolean {
    const until = this.interactiveCooldown.get(el);
    return until !== undefined && Date.now() < until;
  }
  private setInteractiveCooldown(el: Element, ok: boolean): void {
    this.interactiveCooldown.set(el, Date.now() + (ok ? 30000 : 8000));
  }

  /** OCR 失败退避：失败后短时间内不再对同一元素重试（成功则清除）。 */
  private isOcrCoolingDown(el: Element): boolean {
    const until = this.ocrCooldown.get(el);
    return until !== undefined && Date.now() < until;
  }
  private setOcrCooldown(el: Element, ok: boolean): void {
    if (ok) this.ocrCooldown.delete(el);
    else this.ocrCooldown.set(el, Date.now() + AutoDetector.OCR_COOLDOWN_FAIL_MS);
  }

  /**
   * 文字点选端到端求解：懒加载检测引擎 → 题序解析 → det 检测 + OCR 标字 → 按序贝塞尔点击。
   * 首次会下载 common_det.onnx（数 MB），失败则记录并跳过，不影响普通 OCR。
   */
  private async solveClickSelectCaptcha(captcha: DetectedCaptcha): Promise<void> {
    if (this.processingElements.has(captcha.element)) return;
    this.processingElements.add(captcha.element);
    const startTime = Date.now();
    try {
      this.eventEmitter?.emit('recognize:start', { element: captcha.element });
      const det = await this.ocr.getDetectionEngine();
      const ocrEngine = this.ocr.getOCREngine();
      const res = await solveClickSelect(captcha, {
        labelBoxes: (img) => labelBoxesWithEngines(img, det, ocrEngine),
        onLog: (m) => Logger.info('[click-select]', m),
      });
      if (res.success) {
        Logger.info('文字点选辅助点击完成:', res);
        this.solvedInteractive.add(captcha.element);
        this.markElementProcessed(captcha.element);
        statsManager.record(window.location.hostname, Date.now() - startTime);
      } else {
        Logger.warn('文字点选辅助未执行:', res.reason ?? res);
      }
      this.setInteractiveCooldown(captcha.element, res.success);
      pushEvent('click', { ok: res.success, ms: Date.now() - startTime, data: { reason: res.reason, detReady: true } });
    } catch (error) {
      Logger.error('文字点选辅助异常:', error);
      this.setInteractiveCooldown(captcha.element, false);
      pushEvent('error', { data: { where: 'click-select', message: String((error as Error)?.message || error) } });
      this.eventEmitter?.emit('recognize:error', { element: captcha.element, error: error as Error });
    } finally {
      this.processingElements.delete(captcha.element);
    }
  }

  private isCaptchaImage(img: HTMLImageElement): boolean {
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width < CONSTANTS.MIN_CAPTCHA_WIDTH || height < CONSTANTS.MIN_CAPTCHA_HEIGHT) return false;
    if (width > CONSTANTS.MAX_CAPTCHA_WIDTH || height > CONSTANTS.MAX_CAPTCHA_HEIGHT) return false;
    // URL/alt 用完整排除词表；className/id 用剔除 'ad'/'bg' 的版本，避免误伤 Tailwind 工具类。
    const urlText = (img.src + img.alt + (img.getAttribute('data-src') || '')).toLowerCase();
    const styleText = (img.className + ' ' + img.id).toLowerCase();
    if (CONSTANTS.EXCLUDE_PATTERNS.some(pattern => urlText.includes(pattern))) return false;
    if (STYLE_EXCLUDE_PATTERNS.some(pattern => styleText.includes(pattern))) return false;
    const text = `${urlText} ${styleText}`;
    return CONSTANTS.CAPTCHA_KEYWORDS.some((keyword) => text.includes(keyword));
  }

  private isCaptchaCanvas(canvas: HTMLCanvasElement): boolean {
    const width = canvas.width;
    const height = canvas.height;
    if (width < CONSTANTS.MIN_CAPTCHA_WIDTH || height < CONSTANTS.MIN_CAPTCHA_HEIGHT) return false;
    if (width > CONSTANTS.MAX_CAPTCHA_WIDTH || height > CONSTANTS.MAX_CAPTCHA_HEIGHT) return false;
    const text = (canvas.className + ' ' + canvas.id + ' ' + (canvas.getAttribute('data-type') || '')).toLowerCase();
    if (STYLE_EXCLUDE_PATTERNS.some(pattern => text.includes(pattern))) return false;
    return CONSTANTS.CAPTCHA_KEYWORDS.some((keyword) => text.includes(keyword));
  }

  private isCaptchaSVG(svg: SVGElement): boolean {
    const width = svg.clientWidth || parseInt(svg.getAttribute('width') || '0');
    const height = svg.clientHeight || parseInt(svg.getAttribute('height') || '0');
    if (width < CONSTANTS.MIN_CAPTCHA_WIDTH || height < CONSTANTS.MIN_CAPTCHA_HEIGHT) return false;
    if (width > CONSTANTS.MAX_CAPTCHA_WIDTH || height > CONSTANTS.MAX_CAPTCHA_HEIGHT) return false;
    const text = ((svg.className?.baseVal || '') + (svg.id || '')).toLowerCase();
    if (CONSTANTS.CAPTCHA_KEYWORDS.some((keyword) => text.includes(keyword))) return true;
    let parent = svg.parentElement;
    let depth = 0;
    while (parent && depth < 3) {
      const parentText = ((parent.className?.toString?.() || '') + (parent.id || '')).toLowerCase();
      if (CONSTANTS.CAPTCHA_KEYWORDS.some((keyword) => parentText.includes(keyword))) return true;
      parent = parent.parentElement;
      depth++;
    }
    const input = this.findNearbyInput(svg);
    if (!input) return false;
    const inputText = (input.name + input.id + input.className + input.placeholder).toLowerCase();
    return CONSTANTS.INPUT_KEYWORDS.some(keyword => inputText.includes(keyword));
  }

  private isCaptchaDiv(div: HTMLElement): boolean {
    const width = div.clientWidth;
    const height = div.clientHeight;
    if (width < CONSTANTS.MIN_CAPTCHA_WIDTH || height < CONSTANTS.MIN_CAPTCHA_HEIGHT) return false;
    if (width > CONSTANTS.MAX_CAPTCHA_WIDTH || height > CONSTANTS.MAX_CAPTCHA_HEIGHT) return false;
    const text = (div.className + ' ' + div.id).toLowerCase();
    if (STYLE_EXCLUDE_PATTERNS.some(pattern => text.includes(pattern))) return false;
    return CONSTANTS.CAPTCHA_KEYWORDS.some((keyword) => text.includes(keyword));
  }

  private findNearbyInput(element: Element): HTMLInputElement | null {
    const config = getConfig();
    if (config.inputSelector) {
      const input = document.querySelector(config.inputSelector);
      if (input instanceof HTMLInputElement) return input;
    }
    return this.detector.findRelatedInput(element);
  }

  private getElementHash(element: Element): string {
    if (element instanceof HTMLImageElement) {
      return element.src + '_' + element.naturalWidth + '_' + element.naturalHeight;
    } else if (element instanceof HTMLCanvasElement) {
      try {
        return element.toDataURL();
      } catch {
        return 'canvas_' + Date.now();
      }
    } else if (element instanceof SVGElement) {
      return element.outerHTML;
    } else if (element instanceof HTMLElement && element.style.backgroundImage) {
      return element.style.backgroundImage;
    }
    return '';
  }

  private hasElementChanged(element: Element): boolean {
    const currentHash = this.getElementHash(element);
    const previousHash = this.processedElements.get(element);
    if (!previousHash) return true;
    return currentHash !== previousHash;
  }

  private markElementProcessed(element: Element): void {
    const hash = this.getElementHash(element);
    this.processedElements.set(element, hash);
  }
}

class OCRApp {
  private ocr: DdddOCR;
  private detector: AutoDetector;
  private settingsUI: SettingsUI;
  private loadingIndicator: LoadingIndicator | null = null;
  private initialized = false;
  private eventEmitter: EventEmitter<OCREvents>;
  private menuCommandIds: Map<string, number> = new Map();

  constructor() {
    this.eventEmitter = new EventEmitter<OCREvents>();
    this.ocr = new DdddOCR();
    this.detector = new AutoDetector(this.ocr, this.eventEmitter);
    this.settingsUI = new SettingsUI();
    const config = getConfig();
    initLocale(config.language);
    Logger.setDebugMode(config.debugMode || false);
    this.registerMenuCommands();
    this.settingsUI.setOnConfigChange((config) => this.handleConfigChange(config));
  }

  async init(): Promise<void> {
    if (!shouldExecuteScript()) {
      Logger.debug('当前站点不满足执行条件');
      return;
    }
    if (this.initialized) return;
    this.initialized = true;
    this.loadingIndicator = new LoadingIndicator();
    Logger.info('Mieru-OCR 启动');
    try {
      this.loadingIndicator.show(t('us.loading'));
      this.loadingIndicator.updateText(t('us.loadingModel'));
      await this.ocr.init();
      Logger.info('OCR 已就绪');
      this.loadingIndicator.updateText(t('us.ready'));
      const config = getConfig();
      if (config.autoDetect) {
        this.detector.start();
        Logger.info('自动检测已启动');
      }
      setTimeout(() => this.loadingIndicator?.hide(), 2000);
      this.showNotification(t('us.ready'), config.autoDetect ? t('us.readyAutoDetect') : t('us.readyManual'));

      // 后台自动更新订阅
      autoUpdateSubscriptions().catch((e) => Logger.warn('订阅自动更新失败:', e));
    } catch (error) {
      Logger.error('初始化失败:', error);
      this.loadingIndicator?.updateText(t('us.initFailedMsg', String(error)));
      setTimeout(() => this.loadingIndicator?.hide(), 3000);
      this.showNotification(t('us.initFailed'), String(error), true);
    }
  }

  private registerMenuCommands(): void {
    this.refreshMenuCommands();
  }

  private refreshMenuCommands(): void {
    // 先清除旧菜单
    for (const id of this.menuCommandIds.values()) {
      try { GM_unregisterMenuCommand(id); } catch {}
    }
    this.menuCommandIds.clear();

    const settingsId = GM_registerMenuCommand(t('us.menuOpenSettings'), () => this.settingsUI.show(), 's');
    this.menuCommandIds.set('settings', settingsId);

    const cacheId = GM_registerMenuCommand(t('us.menuClearCache'), async () => {
      Dialog.confirm({
        title: t('us.clearCacheTitle'),
        content: t('us.clearCacheMsg'),
        confirmText: t('us.clearCacheConfirm'),
        cancelText: t('common.cancel'),
        onConfirm: async () => {
          await clearModelCache();
          await clearWASMCache();
          this.showNotification(t('us.cacheCleared'), t('us.cacheClearedMsg'));
        },
      });
    }, 'd');
    this.menuCommandIds.set('cache', cacheId);

    const statusId = GM_registerMenuCommand(t('us.menuViewStatus'), () => this.showStatus(), 'i');
    this.menuCommandIds.set('status', statusId);
  }

  private showStatus(): void {
    const config = getConfig();
    const whitelisted = isWhitelisted();
    const rules = getSiteRules();
    const stats = statsManager.getStats();

    const yn = (v: boolean) => v ? t('common.enabled') : t('common.disabled');
    const content = `
<b>${t('status.scriptStatus')}</b> ${this.initialized ? t('status.initialized') : t('status.notInitialized')}
<b>${t('status.currentSite')}</b> ${window.location.hostname}
<b>${t('status.whitelistStatus')}</b> ${yn(config.enableWhitelist)}
<b>${t('status.whitelistCount')}</b> ${config.whitelist?.length || 0} ${t('common.sites')}
<b>${t('status.siteMatch')}</b> ${whitelisted ? t('status.inWhitelist') : t('status.notInWhitelist')}
<b>${t('status.autoDetect')}</b> ${yn(config.autoDetect)}
<b>${t('status.typewriterEffect')}</b> ${yn(config.typewriterEffect)}
<b>${t('status.autoCheckAgreement')}</b> ${yn(config.autoCheckAgreement)}
<b>${t('status.agreementSelectorCount')}</b> ${config.agreementSelectors?.length || 0}
<b>${t('status.autoCalculate')}</b> ${yn(config.autoCalculate)}
<b>${t('status.calcOutput')}</b> ${config.calculateOutputMode === 'result' ? t('status.calcOutputResult') : t('status.calcOutputEquation')}
<b>${t('status.calcRuleCount')}</b> ${config.calculateRules?.length || 0}
<b>${t('status.siteRuleCount')}</b> ${Object.keys(rules).length}
<b>${t('status.debugMode')}</b> ${yn(config.debugMode)}
<b>${t('status.uploadedModel')}</b> ${config.useUploadedModel ? t('common.enabled') : t('common.notEnabled')}
<b>${t('status.autoDownload')}</b> ${yn(config.autoDownload)}
<b>${t('status.totalRecognitions')}</b> ${stats.total} ${t('common.times')}`;

    Dialog.show({ title: t('status.title'), html: content });
  }

  private handleConfigChange(config: OCRConfig): void {
    // 更新 locale
    if (config.language === 'auto') {
      initLocale('auto');
    } else {
      setLocale(config.language as Locale);
    }

    Logger.setDebugMode(config.debugMode || false);
    if (config.autoDetect && !this.initialized) {
      this.init();
    }
    if (config.autoDetect) {
      this.detector.start();
    } else {
      this.detector.stop();
    }
    this.refreshMenuCommands();
  }

  private showNotification(title: string, text: string, isError = false): void {
    const config = getConfig();
    if (config.enableNotification && typeof GM_notification !== 'undefined') {
      GM_notification({ title, text, timeout: isError ? 5000 : 3000 });
    }
  }
}

function bootstrap(): void {
  const app = new OCRApp();
  if (!shouldExecuteScript()) {
    Logger.debug('Mieru-OCR 不满足执行条件，仅注册菜单命令');
    return;
  }
  setTimeout(() => app.init(), 500);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}

export { getSiteRules, saveSiteRule, deleteSiteRule, statsManager };
