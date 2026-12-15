import type { Rect } from "../engine/geometry";
import type {
  Command,
  DocumentState,
  RequestName,
  Requests,
  WorkerEvent,
} from "../worker/protocol";

interface Pending {
  readonly resolve: (value: never) => void;
  readonly reject: (reason: Error) => void;
}

/** The main thread's handle on the painting worker. */
export interface ClientEvents {
  readonly state: (state: DocumentState) => void;
  readonly unsupported: (reason: string, canBackUp: boolean) => void;
  readonly notice: (message: string) => void;
  readonly alert: (message: string) => void;
  readonly storage: (ok: boolean) => void;
  readonly selection: (bounds: Rect | null, path: string) => void;
  readonly thumbnail: (layerId: number, image: ImageData) => void;
  readonly historyFull: () => void;
}

export class PaintingClient {
  readonly #worker: Worker;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  /** Told about every command, which is how the history stays complete. */
  onSent: ((command: Command) => void) | null = null;

  constructor(events: ClientEvents) {
    this.#worker = new Worker(new URL("../worker/painting.worker.ts", import.meta.url), {
      type: "module",
    });
    this.#worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
      const message = event.data;
      if (message.type === "state") events.state(message.state);
      else if (message.type === "unsupported")
        events.unsupported(message.reason, message.canBackUp === true);
      else if (message.type === "notice") events.notice(message.message);
      else if (message.type === "alert") events.alert(message.message);
      else if (message.type === "storage") events.storage(message.ok);
      else if (message.type === "selection") events.selection(message.bounds, message.path);
      else if (message.type === "history.full") events.historyFull();
      else if (message.type === "thumbnail") {
        const image = new ImageData(message.pixels, message.width, message.height);
        events.thumbnail(message.layerId, image);
      } else {
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.type === "reply") pending?.resolve(message.result as never);
        else {
          const error = new Error(message.message);
          error.name = message.name;
          pending?.reject(error);
        }
      }
    };
    this.#worker.onerror = (event) => {
      events.unsupported(event.message || "The painting worker stopped.", false);
    };
  }

  send(command: Command, transfer: Transferable[] = []): void {
    this.#worker.postMessage(command, transfer);
    this.onSent?.(command);
  }

  request<Name extends RequestName>(
    name: Name,
    input: Requests[Name]["input"],
    transfer: Transferable[] = [],
  ): Promise<Requests[Name]["output"]> {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: never) => void, reject });
      this.#worker.postMessage({ type: "request", id, name, input }, transfer);
    });
  }
}
