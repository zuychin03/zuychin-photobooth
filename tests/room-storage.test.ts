import assert from "node:assert/strict";
import test from "node:test";
import { openTransferJournal } from "../lib/rtc/transfer-store";
import type { TransferManifest } from "../lib/rtc/protocol";
import { openRoomWorkspaceStore, type WorkspaceCheckpoint } from "../lib/rtc/workspace-store";
import { hashRecipe, initialRecipeCommit, type RecipeCommit } from "../lib/rtc/recipe-v2";
import type { RoomCapture, RoomState } from "../lib/server/room-contract";
import type { ProjectScope } from "../lib/projects/model";
import { CAPTURE_ID, EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID } from "./helpers/room-fixture";
import { memoryIndexedDB } from "./helpers/memory-indexeddb";
import { projectToEdit } from "../lib/projects/recent";
import { keepsPhotos } from "../lib/rtc/entry-v2";
import { roomStillUses } from "../lib/rtc/local-cleanup";

// Node 22, which GitHub's checks run on, has no navigator.locks.
if (!navigator.locks) {
  const last = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, "locks", { value: { request(name: string, _: unknown, work: () => Promise<unknown>) { const turn = (last.get(name) ?? Promise.resolve()).then(work); last.set(name, turn.catch(() => {})); return turn; } } });
}
const binding = { scope: { kind: "device" as const }, roomId: ROOM_ID, sessionId: SESSION_ID, selfId: MEMBER_A }, CHECKPOINTS = "photobooth-room-workspaces-v2";
const roster = (): RoomState => ({ roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: MEMBER_A, selfRole: "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, serverNow: Date.now(), expiresAt: Date.now() + 60000, capture: null,
  members: [{ id: MEMBER_A, role: "A", displayName: "A", status: "admitted", connectionEpoch: EPOCH }, { id: MEMBER_B, role: "B", displayName: "B", status: "admitted", connectionEpoch: EPOCH }] });
const inspect = async () => ({ mime: "image/png" as const, width: 1, height: 1 });
const open = (indexedDB: IDBFactory) => openRoomWorkspaceStore(binding, { indexedDB, inspect });

test("photos of several rounds can wait side by side, up to 64 MB", async () => {
  const journal = await openTransferJournal(binding, { indexedDB: memoryIndexedDB() });
  const photo = (captureId: string, shot: number, bytes: number): TransferManifest => ({ id: crypto.randomUUID(), roomId: ROOM_ID, sessionId: SESSION_ID, memberId: MEMBER_B, captureId, shotId: `shot-${shot}`, role: "B", mime: "image/png", width: 4, height: 4, bytes, sha256: "0".repeat(64), chunkSize: 16384, chunks: Math.ceil(bytes / 16384), expiresAt: Date.now() + 60000 });
  // Four people, four photos each, three rounds.
  for (let round = 0; round < 3; round++) { const captureId = crypto.randomUUID(); for (let shot = 0; shot < 16; shot++) await journal.reserve(photo(captureId, shot, 1024 * 1024), "receive"); }
  assert.equal((await journal.list()).length, 48);
  for (let shot = 0; shot < 16; shot++) await journal.reserve(photo(CAPTURE_ID, shot, 1024 * 1024), "receive");
  await assert.rejects(journal.reserve(photo(CAPTURE_ID, 16, 1), "receive"), /transfer_storage_full/); journal.close();
});

test("rooms that ran out of time make space for a new one, and the rest stay", async () => {
  const seed = async (indexedDB: IDBFactory, old: (index: number) => Partial<WorkspaceCheckpoint>) => {
    const store = await open(indexedDB); await store.loadDraft(roster()); await store.close();
    const db = await new Promise<IDBDatabase>(resolve => { const request = indexedDB.open(CHECKPOINTS); request.onsuccess = () => resolve(request.result); });
    await new Promise<void>(resolve => { const tx = db.transaction("checkpoints", "readwrite"); for (let index = 0; index < 127; index++) tx.objectStore("checkpoints").put({ key: `device/old-${index}`, ...old(index) }); tx.oncomplete = () => resolve(); });
    return () => new Promise<string[]>(resolve => { const request = db.transaction("checkpoints").objectStore("checkpoints").getAll(); request.onsuccess = () => resolve(request.result.map((row: WorkspaceCheckpoint) => row.key).filter(key => key.startsWith("device/old-"))); });
  };
  const past = Date.now() - 1, later = Date.now() + 60000, saving = {} as WorkspaceCheckpoint["pending"], full = memoryIndexedDB();
  const left = await seed(full, index => index < 100 ? { expiresAt: past } : index < 120 ? { expiresAt: past, pending: saving } : { expiresAt: later });
  const state = roster(); state.members[1].id = crypto.randomUUID(); const store = await open(full); assert((await store.loadDraft(state)).project); await store.close(); assert.equal((await left()).length, 27);
  const busy = memoryIndexedDB(), kept = await seed(busy, () => ({ expiresAt: later })), another = await open(busy); await assert.rejects(another.loadDraft(state), (error: { code?: string }) => error.code === "capacity"); await another.close(); assert.equal((await kept()).length, 127);
});

test("a round its room can still change opens as a copy, until the room has run out of time", async () => {
  const indexedDB = memoryIndexedDB(), store = await open(indexedDB), { project } = await store.loadDraft(roster()), names: (string | undefined)[] = [];
  const recipe = await initialRecipeCommit({ project, hostId: MEMBER_A, members: project.participants, availableMediaIds: new Set() }); await store.saveRecipe(recipe);
  await store.prepareRound({ captureId: CAPTURE_ID, rosterRevision: 1, recipeHash: recipe.recipeHash, shotIds: Array.from({ length: project.capture.requiredShots }, (_, index) => `shot-${index}`), fireAt: Date.now(), intervalMs: 1000, profile: { shotsPerMember: project.capture.requiredShots, maxPhotoBytes: 1000, maxPhotoPixels: 1000 }, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "prepared" }, recipe); await store.close();
  const edit = (id: string, now: number, scope = binding.scope as ProjectScope) => projectToEdit(id, scope, async () => ({ duplicate: async (_id, options) => { names.push(options?.name); return { ...project, id: "copy" }; }, close() {} }), (owner, round) => roomStillUses(owner, round, { indexedDB, now: () => now }));
  assert.equal(await edit(CAPTURE_ID, Date.now()), "copy"); assert.deepEqual(names, ["My room copy"]);
  assert.equal(await edit(CAPTURE_ID, Date.now() + 120000), CAPTURE_ID); assert.equal(await edit("beach-day", Date.now()), "beach-day"); assert.equal(await edit(CAPTURE_ID, Date.now(), { kind: "account", ownerId: "somebody" }), CAPTURE_ID);
  assert.equal(await projectToEdit(CAPTURE_ID, binding.scope, undefined, async () => { throw new Error("room_cleanup_blocked"); }), CAPTURE_ID); assert.equal(names.length, 1);
});

test("a device whose clock is hours ahead still counts its own room as open", async () => {
  const indexedDB = memoryIndexedDB(), ahead = 3 * 3600000, serverNow = Date.now() - ahead, store = await open(indexedDB), { project } = await store.loadDraft({ ...roster(), serverNow, expiresAt: serverNow + 7200000 });
  const recipe = await initialRecipeCommit({ project, hostId: MEMBER_A, members: project.participants, availableMediaIds: new Set() }), shots = project.capture.requiredShots; await store.saveRecipe(recipe);
  await store.prepareRound({ captureId: CAPTURE_ID, rosterRevision: 1, recipeHash: recipe.recipeHash, shotIds: Array.from({ length: shots }, (_, index) => `shot-${index}`), fireAt: serverNow, intervalMs: 1000, profile: { shotsPerMember: shots, maxPhotoBytes: 1000, maxPhotoPixels: 1000 }, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "prepared" }, recipe); await store.close();
  const stillOpen = (after: number) => roomStillUses(binding.scope, CAPTURE_ID, { indexedDB, now: () => Date.now() + after });
  assert.deepEqual([await stillOpen(0), await stillOpen(7000000), await stillOpen(7300000)], [true, true, false]);
});

test("after a reload the browser's storage gives back the last round that has a photo", async () => {
  const indexedDB = memoryIndexedDB(), store = await open(indexedDB), { project } = await store.loadDraft(roster());
  const recipe = await initialRecipeCommit({ project, hostId: MEMBER_A, members: project.participants, availableMediaIds: new Set() }); await store.saveRecipe(recipe);
  const round = (captureId: string, fireAt: number): RoomCapture => ({ captureId, rosterRevision: 1, recipeHash: recipe.recipeHash, shotIds: Array.from({ length: project.capture.requiredShots }, (_, index) => `shot-${index}`), fireAt, intervalMs: 1000, profile: { shotsPerMember: project.capture.requiredShots, maxPhotoBytes: 1000, maxPhotoPixels: 1000 }, memberIds: [MEMBER_A, MEMBER_B], acks: [MEMBER_A, MEMBER_B], state: "committed" });
  const taken = round(CAPTURE_ID, Date.now() - 9000), empty = round(crypto.randomUUID(), Date.now() - 1000);
  await store.prepareRound(taken, recipe); await store.saveFrame({ capture: taken, role: "A", shotIndex: 0, blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) }); await store.prepareRound(empty, recipe); await store.close();
  const again = await open(indexedDB); await again.loadDraft(roster()); const last = await again.lastRound(); assert.equal(last?.capture.captureId, CAPTURE_ID); assert.equal(last?.project.media.length, 1); await again.close();
});

test("a design can still be saved after the device's clock was set back", async () => {
  const indexedDB = memoryIndexedDB(), state = roster(); let time = "2026-12-26T10:00:00.000Z";
  const store = await openRoomWorkspaceStore(binding, { indexedDB, inspect, now: () => time }), { project } = await store.loadDraft(state), context = { project, hostId: MEMBER_A, members: project.participants, availableMediaIds: new Set<string>() };
  const blank = await initialRecipeCommit(context); await store.saveRecipe(blank); const edit = async (base: RecipeCommit, caption: string): Promise<RecipeCommit> => { const recipe = { ...base.recipe, editor: { ...base.recipe.editor, caption } }; return { ...base, revision: base.revision + 1, proposalId: crypto.randomUUID(), authorId: MEMBER_A, recipe, recipeHash: await hashRecipe(recipe) }; };
  const first = await edit(blank, "Before"); await store.saveRecipe(first); time = "2026-12-26T09:00:00.000Z";
  const saved = await store.saveRecipe(await edit(first, "After")); assert.equal(saved.project.editor.caption, "After"); await store.close();
});

test("a browser that refuses photos in a private tab is found out before anyone joins", async () => {
  // Safari before 18.4: https://github.com/WebKit/WebKit/blob/webkitglib/2.46/Source/WebCore/Modules/indexeddb/IDBObjectStore.cpp
  const browser = (refuses: boolean) => { let undone = 0; const factory = { open() {
    const request = { transaction: { abort: () => { undone++; queueMicrotask(() => request.onerror?.({ preventDefault() {} })); } }, result: { createObjectStore: () => ({ put: () => { if (refuses) throw new DOMException("BlobURLs are not yet supported.", "DataCloneError"); } }) } } as unknown as { onupgradeneeded?(): void; onerror?(event: unknown): void };
    queueMicrotask(() => request.onupgradeneeded?.()); return request; } } as unknown as IDBFactory; return { factory, undone: () => undone }; };
  for (const refuses of [true, false]) { const { factory, undone } = browser(refuses); assert.equal(await keepsPhotos(factory), !refuses); assert.equal(undone(), 1, "nothing is left behind"); }
  assert.equal(await keepsPhotos(), true, "a browser without storage gets its own message");
});
