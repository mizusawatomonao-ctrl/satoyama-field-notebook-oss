import type { RuntimePrimitives } from "./runtime";

export type RuntimeTestMessage = Parameters<
  ReturnType<RuntimePrimitives["createChannel"]>["postMessage"]
>[0];

/** Fair shared/exclusive lock harness, with controllable notification delivery. */
export class CoordinationHub {
  private channels = new Map<string, Set<TestChannel>>();
  private locks = new Map<string, { shared: number; exclusive: boolean; queue: Task[] }>();
  readonly messages: { target: TestChannel; message: RuntimeTestMessage }[] = [];
  delayed = false;

  primitives(): RuntimePrimitives {
    return {
      createChannel: (name) => {
        const channel = new TestChannel(name, this);
        const group = this.channels.get(name) ?? new Set<TestChannel>();
        group.add(channel);
        this.channels.set(name, group);
        return channel;
      },
      requestLock: <T>(name: string, mode: "shared" | "exclusive", callback: () => Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          const lock = this.locks.get(name) ?? { shared: 0, exclusive: false, queue: [] };
          this.locks.set(name, lock);
          lock.queue.push({ mode, run: () => callback().then(resolve, reject) });
          this.pump(name);
        }),
    };
  }

  private pump(name: string): void {
    const lock = this.locks.get(name)!;
    while (!lock.exclusive && lock.queue.length) {
      const task = lock.queue[0];
      if (task.mode === "exclusive" && lock.shared) return;
      lock.queue.shift();
      if (task.mode === "exclusive") lock.exclusive = true;
      else lock.shared++;
      void Promise.resolve()
        .then(task.run)
        .finally(() => {
          if (task.mode === "exclusive") lock.exclusive = false;
          else lock.shared--;
          this.pump(name);
        });
    }
  }

  broadcast(source: TestChannel, message: RuntimeTestMessage): void {
    for (const target of this.channels.get(source.name) ?? []) {
      if (target === source) continue;
      if (this.delayed) this.messages.push({ target, message });
      else target.deliver(message);
    }
  }

  deliver(index = 0): void {
    const [delivery] = this.messages.splice(index, 1);
    delivery.target.deliver(delivery.message);
  }

  close(channel: TestChannel): void {
    this.channels.get(channel.name)?.delete(channel);
  }
}

type Task = { mode: "shared" | "exclusive"; run: () => Promise<unknown> };

class TestChannel {
  onmessage: ((event: MessageEvent<RuntimeTestMessage>) => unknown) | null = null;
  constructor(
    readonly name: string,
    private readonly hub: CoordinationHub,
  ) {}
  postMessage(message: RuntimeTestMessage): void {
    this.hub.broadcast(this, message);
  }
  deliver(message: RuntimeTestMessage): void {
    this.onmessage?.({ data: message } as MessageEvent<RuntimeTestMessage>);
  }
  close(): void {
    this.hub.close(this);
  }
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
