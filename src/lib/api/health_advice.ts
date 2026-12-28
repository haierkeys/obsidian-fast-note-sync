type Advice = "shutdown" | "integrity" | "resources";

// Only use known markers, never server-provided text or paths in a notice.
export class HealthAdvice {
  private base = "";
  private lastEvent = "";
  private constrained = false;

  read(base: string, value: unknown): Advice[] {
    if (!value || typeof value !== "object") return [];
    if (this.base !== base) {
      this.base = base;
      this.lastEvent = "";
      this.constrained = false;
    }
    const data = value as {
      integrity?: { status?: unknown; available?: unknown; events?: unknown };
      resourceHints?: { cpuLimited?: unknown; memoryLimited?: unknown };
    };
    const advice: Advice[] = [];
    const integrity = data.integrity;
    if (integrity?.available !== false && integrity?.status === "risk") {
      const events: unknown[] = Array.isArray(integrity.events) ? integrity.events : [];
      const event = events[0] as { id?: unknown; type?: unknown } | undefined;
      const key = typeof event?.id === "string" && event.id ? event.id.slice(0, 128) : "risk";
      if (!this.lastEvent || key !== this.lastEvent) {
        advice.push(event?.type === "unclean_shutdown" ? "shutdown" : "integrity");
        this.lastEvent = key;
      }
    } else if (integrity?.status === "healthy") {
      this.lastEvent = "";
    }
    const hints = data.resourceHints;
    if (hints) {
      const limited = hints.cpuLimited === true || hints.memoryLimited === true;
      if (!this.constrained && limited) advice.push("resources");
      this.constrained = limited;
    }
    return advice;
  }
}
