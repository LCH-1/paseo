import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { garbageCollectAttachments } from "@/attachments/service";
import { createDesktopAttachmentStore } from "@/desktop/attachments/desktop-attachment-store";
import { createFakeDesktopAttachmentBridge } from "@/desktop/attachments/test-utils/fake-desktop-attachment-bridge";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { projectWindowStorageKey } from "@/project-window/state";
import { flushDraftPersistStorage, useDraftStore } from "./index";
import { DRAFT_STORE_VERSION } from "./state";

const project = {
  serverId: "host",
  projectId: "project",
  projectName: "Project",
  directory: "/project",
  windowId: "first",
};
const key = "paseo-drafts";
const agent = "agent-a";

function update(storageKey: string, text: string, storageArea = window.localStorage) {
  const record = {
    input: { text, attachments: [] },
    lifecycle: "active",
    version: 100,
    updatedAt: Date.now(),
  };
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: storageKey,
      newValue: JSON.stringify({
        version: DRAFT_STORE_VERSION,
        state: { drafts: { [agent]: record }, createModalDraft: null },
      }),
      storageArea,
    }),
  );
}

describe("draft storage across desktop windows and mobile backgrounding", () => {
  beforeEach(async () => {
    await useDraftStore.persist.rehydrate();
    useDraftStore.setState({ drafts: {}, createModalDraft: null });
    await flushDraftPersistStorage();
    // Drain sweeps queued by rehydration before installing each test's bridge.
    const bootstrap = createFakeDesktopAttachmentBridge();
    __setAttachmentStoreForTests(createDesktopAttachmentStore(bootstrap.bridge));
    try {
      await garbageCollectAttachments({ referencedIds: new Set() });
    } finally {
      __setAttachmentStoreForTests(null);
    }
  });
  afterEach(async () => {
    useDraftStore.getState().flushDraftText(agent);
    await flushDraftPersistStorage();
    await AsyncStorage.removeItem(projectWindowStorageKey(key));
    delete window.paseoDesktop;
  });

  it("stores the final input before pagehide even inside the checkpoint interval", async () => {
    const store = useDraftStore.getState();
    store.editDraftText({ draftKey: agent, text: "before" });
    await flushDraftPersistStorage();
    store.stageDraftText({ draftKey: agent, text: "last keystroke" });
    // The store subscribes before the mounted composer. A queued frame may never run.
    window.addEventListener("pagehide", () => store.flushDraftText(agent), { once: true });
    window.dispatchEvent(new Event("pagehide"));
    const envelope = JSON.parse((await AsyncStorage.getItem(key))!);
    expect(envelope.state.drafts[agent].input.text).toBe("last keystroke");
  });

  it("does not mix the main window draft into a project window", () => {
    window.paseoDesktop = { platform: "win32", projectWindow: project };
    update(key, "from the main window");
    expect(useDraftStore.getState().drafts[agent]).toBeUndefined();
  });

  it("accepts updates for the current scope and ignores a different project window", () => {
    window.paseoDesktop = { platform: "win32", projectWindow: project };
    update(projectWindowStorageKey(key, { ...project, windowId: "second" }), "other project");
    expect(useDraftStore.getState().drafts[agent]).toBeUndefined();
    update(projectWindowStorageKey(key), "local project");
    expect(useDraftStore.getState().drafts[agent]?.input.text).toBe("local project");
  });

  it("still accepts a peer update in an unscoped window", () => {
    update(key, "unrelated session storage", window.sessionStorage);
    expect(useDraftStore.getState().drafts[agent]).toBeUndefined();
    update(key, "from the main window");
    expect(useDraftStore.getState().drafts[agent]?.input.text).toBe("from the main window");
  });

  it("defers cleanup if a closed window uses an unknown draft format", async () => {
    window.paseoDesktop = { platform: "win32" };
    const fake = createFakeDesktopAttachmentBridge();
    const other = projectWindowStorageKey(key, project);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    __setAttachmentStoreForTests(createDesktopAttachmentStore(fake.bridge));
    try {
      await AsyncStorage.setItem(other, JSON.stringify({ version: DRAFT_STORE_VERSION + 1 }));
      useDraftStore.getState().clearDraftInput({ draftKey: agent, lifecycle: "abandoned" });
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith(
          "[DraftStore] Attachment garbage collection failed",
          expect.objectContaining({
            message: "Cannot verify attachment references for a saved window",
          }),
        );
      });
      expect(fake.garbageCollections).toHaveLength(0);
    } finally {
      warn.mockRestore();
      __setAttachmentStoreForTests(null);
      await AsyncStorage.removeItem(other);
    }
  });

  it("keeps images from a closed project when the main window collects attachments", async () => {
    window.paseoDesktop = { platform: "win32" };
    const fake = createFakeDesktopAttachmentBridge();
    __setAttachmentStoreForTests(createDesktopAttachmentStore(fake.bridge));
    const other = projectWindowStorageKey(key, project);
    const image = {
      kind: "image",
      metadata: {
        id: "att_closed_window",
        mimeType: "image/png",
        storageType: "desktop-file",
        storageKey: "/managed/att_closed_window.png",
        createdAt: 1,
      },
    };
    const record = {
      input: { text: "private", attachments: [image] },
      lifecycle: "active",
      version: 2,
      updatedAt: 1,
    };
    try {
      await AsyncStorage.setItem(
        other,
        JSON.stringify({
          version: DRAFT_STORE_VERSION,
          state: { drafts: { peer: record }, createModalDraft: null },
        }),
      );
      useDraftStore.getState().clearDraftInput({ draftKey: agent, lifecycle: "abandoned" });
      await vi.waitFor(() => expect(fake.garbageCollections.length).toBeGreaterThan(0));
      expect(fake.garbageCollections.at(-1)?.referencedIds).toContain(image.metadata.id);
      expect(useDraftStore.getState().drafts.peer).toBeUndefined();
    } finally {
      __setAttachmentStoreForTests(null);
      await AsyncStorage.removeItem(other);
    }
  });
});
