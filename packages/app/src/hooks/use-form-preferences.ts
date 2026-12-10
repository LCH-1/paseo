import { useCallback } from "react";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CREATE_AGENT_PREFERENCES_STORAGE_KEY,
  DEFAULT_MODE_STORAGE_KEY,
} from "@/create-agent-preferences/storage";
import {
  DEFAULT_FORM_PREFERENCES,
  mergeProviderPreferences,
  type FormPreferences,
  type ProviderPreferences,
} from "@/create-agent-preferences/preferences";
import {
  createAgentPreferencesService,
  type FormPreferenceUpdate,
} from "@/create-agent-preferences/service";

const FORM_PREFERENCES_QUERY_KEY = ["form-preferences"];

export function observeFormPreferenceChanges(client: QueryClient): (() => void) | undefined {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const refresh = (event: StorageEvent) => {
    if (event.storageArea !== window.localStorage) return;
    if (
      event.key !== null &&
      event.key !== CREATE_AGENT_PREFERENCES_STORAGE_KEY &&
      event.key !== DEFAULT_MODE_STORAGE_KEY
    )
      return;
    void client.invalidateQueries({ queryKey: FORM_PREFERENCES_QUERY_KEY, refetchType: "all" });
  };
  window.addEventListener("storage", refresh);
  return () => window.removeEventListener("storage", refresh);
}

export type { FormPreferences, ProviderPreferences };

export { mergeProviderPreferences };

async function loadFormPreferences(): Promise<FormPreferences> {
  return createAgentPreferencesService.load();
}

export interface UseFormPreferencesReturn {
  preferences: FormPreferences;
  isLoading: boolean;
  updatePreferences: (updates: FormPreferenceUpdate) => Promise<FormPreferences>;
}

export function useFormPreferences(): UseFormPreferencesReturn {
  const queryClient = useQueryClient();
  const { data, isPending } = useQuery({
    queryKey: FORM_PREFERENCES_QUERY_KEY,
    queryFn: loadFormPreferences,
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const preferences = data ?? DEFAULT_FORM_PREFERENCES;

  const updatePreferences = useCallback(
    async (updates: FormPreferenceUpdate) => {
      const next = await createAgentPreferencesService.update(updates);
      queryClient.setQueryData<FormPreferences>(FORM_PREFERENCES_QUERY_KEY, next);
      return next;
    },
    [queryClient],
  );

  return {
    preferences,
    isLoading: isPending,
    updatePreferences,
  };
}
