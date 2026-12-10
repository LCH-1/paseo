import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { readValidatedJson } from "@/storage/validated-storage";
import {
  FormPreferencesSchema,
  StoredFormPreferencesSchema,
  type FormPreferences,
} from "./preferences";

export const CREATE_AGENT_PREFERENCES_STORAGE_KEY = "@paseo:create-agent-preferences";
export const DEFAULT_MODE_STORAGE_KEY = "@paseo:create-agent-default-modes";
const defaultModesSchema = z.record(z.string(), z.string());

export interface CreateAgentPreferenceStorage {
  read(): Promise<unknown>;
  write(preferences: FormPreferences): Promise<void>;
  withWriteLock?(write: () => Promise<FormPreferences>): Promise<FormPreferences>;
}

export class AsyncStorageCreateAgentPreferenceStorage implements CreateAgentPreferenceStorage {
  withWriteLock(write: () => Promise<FormPreferences>): Promise<FormPreferences> {
    const locks = typeof window !== "undefined" && window.navigator?.locks;
    return locks ? locks.request(CREATE_AGENT_PREFERENCES_STORAGE_KEY, write) : write();
  }

  async read(): Promise<unknown> {
    const [preferences, defaults] = await Promise.all([
      readValidatedJson(
        AsyncStorage,
        CREATE_AGENT_PREFERENCES_STORAGE_KEY,
        StoredFormPreferencesSchema,
      ),
      readValidatedJson(AsyncStorage, DEFAULT_MODE_STORAGE_KEY, defaultModesSchema),
    ]);
    if (preferences?.providerPreferences && defaults) {
      for (const [id, provider] of Object.entries(preferences.providerPreferences)) {
        // An older client can change the mode without updating its default marker.
        if (provider.mode && defaults[id] === provider.mode) provider.modeIsDefault = true;
      }
    }
    return preferences;
  }

  async write(preferences: FormPreferences): Promise<void> {
    const stored = FormPreferencesSchema.parse(preferences);
    const defaults: Record<string, string> = Object.create(null);
    for (const [id, provider] of Object.entries(stored.providerPreferences ?? {})) {
      if (provider.modeIsDefault && provider.mode) defaults[id] = provider.mode;
      // Older clients discard their entire preference record on an unknown field.
      delete provider.modeIsDefault;
    }
    const value = JSON.stringify(stored);
    const previous = await AsyncStorage.getItem(DEFAULT_MODE_STORAGE_KEY);
    // An absent marker store predates explicit defaults. An empty one can
    // be synchronized as an intentional reset by a client that supports them.
    const next =
      previous !== null || Object.keys(defaults).length ? JSON.stringify(defaults) : null;
    if (next === previous) {
      await AsyncStorage.setItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY, value);
      return;
    }
    await writeDefaultModes(next);
    try {
      await AsyncStorage.setItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY, value);
    } catch (error) {
      await writeDefaultModes(previous);
      throw error;
    }
  }
}

function writeDefaultModes(value: string | null): Promise<void> {
  return value === null
    ? AsyncStorage.removeItem(DEFAULT_MODE_STORAGE_KEY)
    : AsyncStorage.setItem(DEFAULT_MODE_STORAGE_KEY, value);
}
