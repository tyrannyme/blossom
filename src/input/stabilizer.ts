export interface StabilizerPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * A brush on a string: it follows the pen only once the pen pulls `radius` away. It works in screen
 * pixels and by distance alone, so neither zoom nor a device's event rate changes how it feels.
 */
export class Stabilizer {
  readonly #radius: number;
  #x = 0;
  #y = 0;
  #started = false;

  constructor(radius: number) {
    this.#radius = radius;
  }

  follow(point: StabilizerPoint): StabilizerPoint {
    if (!this.#started) {
      this.#started = true;
      this.#x = point.x;
      this.#y = point.y;
      return point;
    }
    const dx = point.x - this.#x;
    const dy = point.y - this.#y;
    const distance = Math.hypot(dx, dy);
    if (distance > this.#radius) {
      const pull = (distance - this.#radius) / distance;
      this.#x += dx * pull;
      this.#y += dy * pull;
    }
    return { x: this.#x, y: this.#y };
  }
}
