import type { WebSocket } from 'ws';
import { NOWCODER_ARTICLE_CAPABILITY, articleActionSchema, articleResultSchema,
  type ArticleAction, type ArticleResult, type BrowserFamily } from '@data-collector/shared';
import { HttpError } from '../server/http.js';

interface Runtime {
  socket?: WebSocket | undefined;
  ready: boolean;
  capabilities: string[];
  browserFamily?: BrowserFamily | undefined;
  runtimeId?: string | undefined;
}
interface Pending {
  socket: WebSocket;
  resolve(result: ArticleResult): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Article requests route Chrome to the dedicated articles socket and Edge to the idle Edge collector socket. */
export class ArticleTransport {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly runtime: () => Runtime,
    private readonly timeout = 90_000,
    private readonly edgeRuntime?: () => Runtime,
  ) {}
  get busy(): boolean { return this.pending.size > 0; }
  busyOn(socket?: WebSocket): boolean {
    if (!socket) return this.busy;
    for (const flight of this.pending.values()) if (flight.socket === socket) return true;
    return false;
  }

  private available(browser?: BrowserFamily): { runtime: Runtime; wire: 'article.execute' | 'edge-article.execute' } {
    const primary = this.runtime();
    const primaryReady = primary.ready && primary.socket?.readyState === 1
      && primary.capabilities.includes(NOWCODER_ARTICLE_CAPABILITY)
      && Boolean(primary.browserFamily);
    if (primaryReady && (!browser || primary.browserFamily === browser)) {
      return { runtime: primary, wire: 'article.execute' };
    }
    if (browser === 'edge' && this.edgeRuntime) {
      const edge = this.edgeRuntime();
      if (edge.ready && edge.socket?.readyState === 1 && edge.browserFamily === 'edge') {
        return { runtime: edge, wire: 'edge-article.execute' };
      }
      throw new HttpError(409, 'ARTICLE_EXTENSION_REQUIRED', 'Edge 插件未连接或正在执行采集/评论任务，暂无法发文');
    }
    if (!primaryReady) {
      throw new HttpError(409, 'ARTICLE_EXTENSION_REQUIRED', '需要已连接且已识别浏览器的发文插件');
    }
    throw new HttpError(409, 'ARTICLE_BROWSER_MISMATCH', '发文插件所在浏览器与草稿绑定不符');
  }

  assertAvailable(browser?: BrowserFamily): void { this.available(browser); }

  async execute(raw: ArticleAction, requestId: string, browser?: BrowserFamily): Promise<ArticleResult> {
    const action = articleActionSchema.parse(raw), { runtime, wire } = this.available(browser);
    if (this.pending.has(requestId)) throw new Error('重复的发文插件请求编号');
    const socket = runtime.socket!;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new HttpError(409, 'ARTICLE_TIMEOUT', '发文插件操作超时；结果需人工核验，禁止自动重发'));
      }, this.timeout);
      this.pending.set(requestId, { socket, resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ protocolVersion: 1, type: wire, requestId, timestamp: new Date().toISOString(), payload: action }));
      } catch {
        clearTimeout(timer); this.pending.delete(requestId);
        reject(new HttpError(409, 'ARTICLE_DISPATCH_FAILED', '发文插件发送中断；结果需核验，禁止自动重发'));
      }
    });
  }

  receive(socket: WebSocket, requestId: string, raw: unknown): boolean {
    const flight = this.pending.get(requestId);
    if (!flight || flight.socket !== socket) return false;
    const result = articleResultSchema.safeParse(raw);
    clearTimeout(flight.timer); this.pending.delete(requestId);
    if (!result.success) flight.reject(new Error('发文插件回执格式无效，需核验，禁止自动重发'));
    else flight.resolve(result.data);
    return true;
  }

  disconnect(socket?: WebSocket): void {
    for (const [id, flight] of this.pending) {
      if (socket && flight.socket !== socket) continue;
      clearTimeout(flight.timer); this.pending.delete(id);
      flight.reject(new Error('发文插件连接已断开，结果需核验，禁止自动重发'));
    }
  }
}
