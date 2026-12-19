import { AsyncStorageCreateAgentPreferenceStorage } from "./storage";
import { FormPreferencesSchema, parseFormPreferences, type FormPreferences } from "./preferences";
import type { CreateAgentPreferenceStorage } from "./storage";

export type FormPreferenceUpdate =
  | Partial<FormPreferences>
  | ((current: FormPreferences) => FormPreferences);

export class CreateAgentPreferencesService {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly storage: CreateAgentPreferenceStorage) {}

  async load(): Promise<FormPreferences> {
    return parseFormPreferences(await this.storage.read());
  }

  async update(update: FormPreferenceUpdate): Promise<FormPreferences> {
    const write = () => this.applyUpdate(update);
    const operation = this.writeQueue.then(() =>
      this.storage.withWriteLock ? this.storage.withWriteLock(write) : write(),
    );

    this.writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async applyUpdate(update: FormPreferenceUpdate): Promise<FormPreferences> {
    const current = await this.load();
    const next = typeof update === "function" ? update(current) : { ...current, ...update };
    // The empty fallback is for loading legacy data, never for committing a failed update.
    const parsed = FormPreferencesSchema.parse(next);
    await this.storage.write(parsed);
    return parsed;
  }
}

export const createAgentPreferencesService = new CreateAgentPreferencesService(
  new AsyncStorageCreateAgentPreferenceStorage(),
);
