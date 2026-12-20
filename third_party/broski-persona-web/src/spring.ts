/**
 * Critically damped spring, ported from PersonaEngine.swift. Semi-implicit
 * integration with sub-steps keeps it stable when a frame arrives late.
 */
export class Spring {
  value: number;
  velocity = 0;

  constructor(value = 0) {
    this.value = value;
  }

  step(target: number, dt: number, omega: number): number {
    const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const accel = omega * omega * (target - this.value) - 2 * omega * this.velocity;
      this.velocity += accel * h;
      this.value += this.velocity * h;
    }
    return this.value;
  }
}
