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
    for (const [id, provider] of Object.entries(preferences?.providerPreferences ?? {})) {
      if (provider.mode && defaults?.[id] === provider.mode) provider.modeIsDefault = true;
    }
    return preferences;
  }

  async write(preferences: FormPreferences): Promise<void> {
    const result = FormPreferencesSchema.safeParse(preferences);
    if (!result.success) {
      await AsyncStorage.removeItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY);
      return;
    }
    const defaults: Record<string, string> = Object.create(null);
    for (const [id, provider] of Object.entries(result.data.providerPreferences ?? {})) {
      if (provider.mode && provider.modeIsDefault) defaults[id] = provider.mode;
      // Keep the marker separate for clients with a strict preference schema.
      delete provider.modeIsDefault;
    }
    const previous = await AsyncStorage.getItem(DEFAULT_MODE_STORAGE_KEY);
    const next =
      previous !== null || Object.keys(defaults).length ? JSON.stringify(defaults) : null;
    if (previous !== next && next !== null) {
      await AsyncStorage.setItem(DEFAULT_MODE_STORAGE_KEY, next);
    }
    try {
      await AsyncStorage.setItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY, JSON.stringify(result.data));
    } catch (error) {
      if (previous !== next) {
        if (previous === null) await AsyncStorage.removeItem(DEFAULT_MODE_STORAGE_KEY);
        else await AsyncStorage.setItem(DEFAULT_MODE_STORAGE_KEY, previous);
      }
      throw error;
    }
  }
}
