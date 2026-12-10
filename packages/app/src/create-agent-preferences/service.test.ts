import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { observeFormPreferenceChanges } from "@/hooks/use-form-preferences";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  AsyncStorageCreateAgentPreferenceStorage,
  CREATE_AGENT_PREFERENCES_STORAGE_KEY,
  DEFAULT_MODE_STORAGE_KEY,
} from "./storage";
import "@/test/window-local-storage";
import { CreateAgentPreferencesService } from "./service";
import { FakeCreateAgentPreferenceStorage } from "./test-utils/fake-preference-storage";

it("keeps the old reader's format and never promotes a mode changed by an older client", async () => {
  const storage = new AsyncStorageCreateAgentPreferenceStorage();
  try {
    await storage.write({
      providerPreferences: { codex: { mode: "full-access", modeIsDefault: true } },
    });
    expect(JSON.parse((await AsyncStorage.getItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY))!)).toEqual(
      {
        providerPreferences: { codex: { mode: "full-access" } },
      },
    );
    expect(await storage.read()).toEqual({
      providerPreferences: { codex: { mode: "full-access", modeIsDefault: true } },
    });
    await AsyncStorage.setItem(
      CREATE_AGENT_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        providerPreferences: { codex: { mode: "auto-review" } },
      }),
    );
    expect(await storage.read()).toEqual({
      providerPreferences: { codex: { mode: "auto-review" } },
    });
  } finally {
    await AsyncStorage.removeItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY);
    await AsyncStorage.removeItem(DEFAULT_MODE_STORAGE_KEY);
  }
});

it("keeps another window's saved access mode when changing an unrelated preference", async () => {
  const storage = new FakeCreateAgentPreferenceStorage({
    stored: { providerPreferences: { claude: { mode: "auto" } } },
  });
  const project = new CreateAgentPreferencesService(storage);
  const settings = new CreateAgentPreferencesService(storage);
  await project.load();

  const save = settings.update({ providerPreferences: { claude: { mode: "bypassPermissions" } } });
  await storage.nextWrite();
  storage.finishOldestWrite();
  await save;

  const changeIsolation = project.update({ isolation: "worktree" });
  await storage.nextWrite();
  storage.finishOldestWrite();
  await changeIsolation;
  expect(await project.load()).toEqual({
    isolation: "worktree",
    providerPreferences: { claude: { mode: "bypassPermissions" } },
  });
});

it("restores the previous default marker when writing the compatible record fails", async () => {
  const storage = new AsyncStorageCreateAgentPreferenceStorage();
  const originalSet = AsyncStorage.setItem.bind(AsyncStorage);
  const configured = {
    providerPreferences: { codex: { mode: "auto-review", modeIsDefault: true as const } },
  };
  await storage.write(configured);
  const failed = vi.spyOn(AsyncStorage, "setItem").mockImplementation((key, value) => {
    if (key === CREATE_AGENT_PREFERENCES_STORAGE_KEY)
      return Promise.reject(new Error("storage full"));
    return originalSet(key, value);
  });
  try {
    await expect(
      storage.write({
        providerPreferences: { codex: { mode: "full-access", modeIsDefault: true } },
      }),
    ).rejects.toThrow("storage full");
    expect(await storage.read()).toEqual(configured);
  } finally {
    failed.mockRestore();
    await AsyncStorage.removeItem(CREATE_AGENT_PREFERENCES_STORAGE_KEY);
    await AsyncStorage.removeItem(DEFAULT_MODE_STORAGE_KEY);
  }
});

it("refreshes cached defaults on another window's storage change, including a clear", async () => {
  const browser = Object.assign(new EventTarget(), { localStorage: {} });
  vi.stubGlobal("window", browser);
  const client = new QueryClient();
  const read = vi
    .fn()
    .mockResolvedValueOnce("auto")
    .mockResolvedValueOnce("bypassPermissions")
    .mockResolvedValueOnce(null);
  const key = ["form-preferences"];
  const notify = (changedKey: string | null) =>
    browser.dispatchEvent(
      Object.assign(new Event("storage"), { storageArea: browser.localStorage, key: changedKey }),
    );
  const stop = observeFormPreferenceChanges(client);
  try {
    await client.fetchQuery({ queryKey: key, queryFn: read, staleTime: Infinity });
    notify("other-setting");
    expect(read).toHaveBeenCalledTimes(1);
    notify(CREATE_AGENT_PREFERENCES_STORAGE_KEY);
    await vi.waitFor(() => expect(client.getQueryData(key)).toBe("bypassPermissions"));
    notify(null);
    await vi.waitFor(() => expect(client.getQueryData(key)).toBeNull());
    stop?.();
    notify(CREATE_AGENT_PREFERENCES_STORAGE_KEY);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    stop?.();
    client.clear();
    vi.unstubAllGlobals();
  }
});
