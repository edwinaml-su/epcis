export interface HealthPort {
  /** true si la base responde. Nunca expone versiones ni detalles. */
  pingDb(): Promise<boolean>;
}
