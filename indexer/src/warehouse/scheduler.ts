import type { WarehouseExporter } from "./exporter.js";
import type { WarehouseManifest } from "./types.js";

/**
 * Scheduled incremental warehouse export runner with overlap protection.
 */
export class WarehouseExportScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly exporter: WarehouseExporter,
    private readonly intervalMs: number = 60 * 60 * 1000,
    private readonly onError?: (err: unknown) => void
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<WarehouseManifest | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await this.exporter.export({ mode: "incremental" });
    } catch (err) {
      this.onError?.(err);
      return null;
    } finally {
      this.running = false;
    }
  }
}
