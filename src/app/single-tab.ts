const LOCK = "blossom.painting";
const CHANNEL = "blossom.tab";
/** A reloading tab can still be letting go of the lock as its replacement asks for it. */
const RELEASE_WAIT_MS = 1500;
/** Only for plain HTTP, where a busy tab that answers late is mistaken for no tab at all. */
const WAIT_MS = 400;

type Message =
  | { readonly type: "hello"; readonly id: number }
  | { readonly type: "taken"; readonly to: number };

/**
 * Resolves true if this tab may have the painting, since two tabs saving to the same place would
 * overwrite each other's work. A Web Lock holds however busy its tab gets, and goes away with the tab.
 * While the lock is taken this keeps waiting, so a slow reload or a closed tab opens by itself, and
 * `onWaiting` runs if the wait is long enough to need explaining.
 */
export function claimSingleTab(onWaiting: () => void): Promise<boolean> {
  const locks = navigator.locks as LockManager | undefined;
  return locks === undefined ? claimByAsking() : claimByLock(locks, onWaiting);
}

function claimByLock(locks: LockManager, onWaiting: () => void): Promise<boolean> {
  return new Promise((resolve) => {
    const patience = setTimeout(onWaiting, RELEASE_WAIT_MS);
    locks
      .request(LOCK, () => {
        clearTimeout(patience);
        resolve(true);
        // Held for as long as this tab lives.
        return new Promise<void>(() => {});
      })
      .catch(() => {
        // Refused because the browser blocks site data, and then there is nothing to overwrite.
        clearTimeout(patience);
        resolve(claimByAsking());
      });
  });
}

/** Web Locks are missing on plain HTTP, so tabs ask each other. If two start together, the higher
 * random id wins. */
function claimByAsking(): Promise<boolean> {
  if (typeof BroadcastChannel === "undefined") return Promise.resolve(true);
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(CHANNEL);
  } catch {
    return Promise.resolve(true);
  }
  const id = Math.random();
  let owner = false;
  return new Promise((resolve) => {
    channel.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data.type === "hello" && (owner || data.id < id)) {
        channel.postMessage({ type: "taken", to: data.id } satisfies Message);
      } else if (data.type === "taken" && data.to === id && !owner) {
        channel.close();
        resolve(false);
      }
    };
    channel.postMessage({ type: "hello", id } satisfies Message);
    setTimeout(() => {
      owner = true;
      resolve(true);
    }, WAIT_MS);
  });
}
