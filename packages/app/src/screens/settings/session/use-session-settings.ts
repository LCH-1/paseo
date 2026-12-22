import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useFetchQuery } from "@/data/query";
import { useToast } from "@/contexts/toast-api-context";
import { useFormPreferences } from "@/hooks/use-form-preferences";
import { usePickerSnapshot } from "@/hooks/use-providers-snapshot";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import {
  filterSelectableModels,
  pickerModelOptions,
  findModelByReference,
  groupPickerEntries,
} from "@/provider-selection/model-catalog";
import {
  applySessionSettings,
  hasSessionSettings,
  openSessionSettings,
  resolveSpeedFeature,
  resolveSpeedSetting,
  resolveSessionSettingsHostId,
  selectSessionSettingsHosts,
  saveSessionDefaults,
  withSessionSettingsHosts,
  type SessionSettingsSelection,
} from "./model";

type SessionFormState = ReturnType<ReturnType<typeof openSessionSettings>["getState"]>;

function useSessionCatalog(state: SessionFormState) {
  const { t } = useTranslation("sessionSettings");
  const hosts = useHosts();
  const hostId = resolveSessionSettingsHostId({ ...state, hosts });
  const registered = hosts.some((host) => host.serverId === hostId);
  useEffect(() => {
    if (registered) return getHostRuntimeStore().acquireConnectionDemand(hostId);
  }, [hostId, registered]);
  const client = useHostRuntimeClient(hostId);
  const connected = useHostRuntimeIsConnected(hostId);
  const catalog = usePickerSnapshot(hostId || null);
  const defaults = useFormPreferences();
  const preferredProvider = state.provider || defaults.preferences.provider;
  const ready = catalog.entries?.filter((entry) => entry.enabled && entry.status === "ready") ?? [];
  const providers = groupPickerEntries(ready, preferredProvider ?? null).map(({ entry }) => entry);
  const preferredEntry = providers.find((item) => item.provider === preferredProvider);
  const entry = state.provider ? preferredEntry : (preferredEntry ?? providers[0]);
  return { t, hosts, hostId, client, connected, catalog, defaults, providers, entry };
}

type SessionCatalog = ReturnType<typeof useSessionCatalog>;

function resolveSessionModel(catalog: SessionCatalog, selection: SessionSettingsSelection) {
  const { entry, defaults } = catalog;
  const models = filterSelectableModels(entry?.models ?? []) ?? [];
  const savedModel = defaults.preferences.providerPreferences?.[entry?.provider ?? ""]?.model;
  const modelId = selection.model || savedModel;
  const model = modelId
    ? findModelByReference(models, modelId)
    : (models.find((item) => item.isDefault) ?? models[0] ?? null);
  return { models: pickerModelOptions(models), model };
}

function useSessionFeatures(
  catalog: SessionCatalog,
  selection: SessionSettingsSelection,
  modelId: string | undefined,
) {
  const { client, connected, hostId, defaults, entry, t } = catalog;
  const provider = entry?.provider ?? "";
  const saved = defaults.preferences.providerPreferences?.[provider];
  const model = modelId;
  const mode = selection.mode || saved?.mode;
  const thinkingOptionId = selection.thinking || undefined;
  return useFetchQuery({
    queryKey: ["session-settings-features", hostId, provider, model, mode, thinkingOptionId],
    dataShape: "value",
    staleTimeMs: 0,
    enabled: Boolean(client && connected && provider),
    queryFn: async () => {
      if (!client) throw new Error(t("offline"));
      const payload = await client.listProviderFeatures({
        provider,
        cwd: ".",
        model,
        modeId: mode,
        thinkingOptionId,
      });
      if (payload.error) throw new Error(payload.error);
      return payload.features ?? [];
    },
  });
}

interface SettingsActionInput {
  action: "apply" | "defaults";
  catalog: SessionCatalog;
  state: SessionFormState;
  features: NonNullable<ReturnType<typeof useSessionFeatures>["data"]>;
  modelId?: string;
}

async function executeSettingsAction({
  action,
  catalog,
  state,
  features,
  modelId,
}: SettingsActionInput) {
  const { t, entry, hosts, defaults } = catalog;
  const provider = entry?.provider ?? "";
  if (action === "defaults") {
    await defaults.updatePreferences((current) =>
      saveSessionDefaults({
        preferences: current,
        provider,
        selection: state.selection,
        features,
        modelId,
      }),
    );
    return {
      message: t("saved", { provider: entry?.label ?? provider }),
      failures: [],
      skippedHosts: [],
      notices: [],
    };
  }
  const targetHosts = selectSessionSettingsHosts({ target: state.target, hosts });
  const runtime = getHostRuntimeStore();
  const result = await withSessionSettingsHosts({ hosts: targetHosts, runtime }, (connectedHosts) =>
    applySessionSettings({ provider, selection: state.selection, hosts: connectedHosts }),
  );
  return {
    message: t("result", {
      applied: result.applied,
      failed: result.failed,
      hosts: result.failures.filter((failure) => !failure.session).length,
      skipped: result.skippedHosts.length,
    }),
    failures: result.failures.map((failure) => {
      const missingDirectory = "Working directory does not exist: ";
      if (!failure.message.startsWith(missingDirectory)) return failure;
      return {
        ...failure,
        message: t("missingDirectory", { path: failure.message.slice(missingDirectory.length) }),
      };
    }),
    skippedHosts: result.skippedHosts,
    notices: [...new Set(result.notices)],
  };
}

export function useSessionSettings() {
  const toast = useToast();
  const [form] = useState(openSessionSettings);
  const state = useSyncExternalStore(form.subscribe, form.getState, form.getState);
  const catalog = useSessionCatalog(state);
  const { models, model } = resolveSessionModel(catalog, state.selection);
  const features = useSessionFeatures(catalog, state.selection, model?.id);
  const mutation = useMutation({
    mutationFn: async (action: SettingsActionInput["action"]) => {
      let currentFeatures = features.data ?? [];
      if (action === "defaults" && state.selection.speed) {
        const refreshed = await features.refetch();
        if (refreshed.error) throw refreshed.error;
        currentFeatures = refreshed.data ?? [];
      }
      return executeSettingsAction({
        action,
        catalog,
        state,
        features: currentFeatures,
        modelId: model?.id,
      });
    },
    onSuccess: (result) => {
      if (result.skippedHosts.length)
        toast.show(catalog.t("skippedHosts", { hosts: result.skippedHosts.join(", ") }), {
          variant: "warning",
          durationMs: 7000,
          testID: "session-settings-skipped-warning",
        });
    },
  });
  const { reset, mutate, isPending: busy } = mutation;
  const selectHost = useCallback(
    (value: string) => {
      reset();
      form.setHost(value);
    },
    [form, reset],
  );
  const selectProvider = useCallback(
    (value: string) => {
      reset();
      form.setProvider(value);
    },
    [form, reset],
  );
  const selectModel = useCallback(
    (value: string) => {
      reset();
      form.setModel(value);
    },
    [form, reset],
  );
  const selectMode = useCallback(
    (value: string) => {
      reset();
      form.select({ mode: value, speed: "" });
    },
    [form, reset],
  );
  const selectSpeed = useCallback(
    (value: string) => {
      reset();
      form.select({ speed: value });
    },
    [form, reset],
  );
  const selectThinking = useCallback(
    (value: string) => {
      reset();
      form.select({ thinking: value });
    },
    [form, reset],
  );
  const selectTarget = useCallback(
    (value: string) => {
      reset();
      form.setTarget(value);
    },
    [form, reset],
  );
  const apply = useCallback(() => mutate("apply"), [mutate]);
  const save = useCallback(() => mutate("defaults"), [mutate]);
  const speedFeature = resolveSpeedFeature(features.data ?? []);
  const speedUnavailable = Boolean(
    state.selection.speed && !resolveSpeedSetting(features.data ?? [], state.selection.speed),
  );
  const waitingForSpeed = Boolean(state.selection.speed && features.isFetching);
  const disabled =
    busy ||
    catalog.defaults.isLoading ||
    !catalog.connected ||
    !catalog.entry ||
    !hasSessionSettings(state.selection) ||
    waitingForSpeed ||
    speedUnavailable;
  return {
    ...catalog,
    state,
    features,
    mutation,
    busy,
    disabled,
    speedFeature,
    speedUnavailable,
    models,
    thinkingOptions: model?.thinkingOptions ?? [],
    selectHost,
    selectProvider,
    selectModel,
    selectMode,
    selectSpeed,
    selectThinking,
    selectTarget,
    apply,
    save,
  };
}

export type SessionSettings = ReturnType<typeof useSessionSettings>;
