import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Workspace } from "../components/rooms/RoomWorkspace";
import type { useCamera } from "../hooks/useCamera";
import { AuthProvider } from "../lib/auth";
import { appendProjectMedia, createProject, type ProjectMedia } from "../lib/projects/model";
import { initialRecipeCommit } from "../lib/rtc/recipe-v2";
import type { RoomWorkspaceController, WorkspaceSnapshot } from "../lib/rtc/workspace-controller";
import { SessionProvider } from "../lib/session";
import { CAPTURE_ID, EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID, captureFixture } from "./helpers/room-fixture";

const people = [{ id: MEMBER_A, role: "A" as const }, { id: MEMBER_B, role: "B" as const }];
async function finishedRound(): Promise<WorkspaceSnapshot> {
  const media: ProjectMedia[] = people.flatMap(person => Array.from({ length: 4 }, (_, index) => ({ id: `source-${person.role}-${index}`, kind: "photo" as const, participantId: person.id, mime: "image/jpeg" as const, bytes: 10, width: 1600, height: 1200 })));
  const base = createProject({ id: CAPTURE_ID, mode: "duo", role: "A", participants: people });
  const project = appendProjectMedia(base, media, { A: media.slice(0, 4).map(item => item.id), B: media.slice(4).map(item => item.id), C: [], D: [] }, base.createdAt);
  const recipe = await initialRecipeCommit({ project, hostId: MEMBER_A, members: people, availableMediaIds: new Set(media.map(item => item.id)) });
  return {
    room: { roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: MEMBER_A, selfRole: "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, expiresAt: Date.now() + 60000, serverNow: Date.now(),
      members: people.map(person => ({ ...person, status: "admitted", displayName: person.role, connectionEpoch: EPOCH })), capture: { ...captureFixture(), state: "committed", shotIds: ["one", "two", "three", "four"], recipeHash: recipe.recipeHash } },
    draft: project, recipe, round: project, peers: [], status: "", error: null, busy: false, cameraConnected: false, capturing: false, starting: false, sending: false, canCancel: false, pendingProposal: false, captureRequest: null, savedShots: 8, pendingLocalFrames: [], remoteStreamRevision: 0, photosWaiting: 0, roundOn: false, quiet: false, earlierRound: null,
  };
}
const CAMERA = { videoRef: { current: null }, stream: { current: null }, ready: true, attachVideo: () => {}, error: null, retry: () => {} } as unknown as ReturnType<typeof useCamera>;
function page(snapshot: WorkspaceSnapshot, { camera = false, designWaiting = false } = {}) {
  const controller = { subscribe: () => () => {}, getSnapshot: () => snapshot, scope: { kind: "device" }, serverNow: Date.now(), remoteStreams: new Map(), designWaiting } as unknown as RoomWorkspaceController;
  const html = renderToStaticMarkup(h(AppRouterContext.Provider, { value: {} as AppRouterInstance }, h(AuthProvider, { accountsEnabled: false, children: h(SessionProvider, null, h(Workspace, { controller, fixtureCamera: camera ? CAMERA : undefined })) })));
  return { html, text: html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ") };
}
function button(snapshot: WorkspaceSnapshot, label: RegExp, options?: Parameters<typeof page>[1]): "on" | "off" | "missing" {
  const found = [...page(snapshot, options).html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].find(match => label.test(match[2].replace(/<[^>]+>/g, "")));
  return !found ? "missing" : / disabled=""/.test(found[1]) ? "off" : "on";
}

test("people can leave with a copy after the room closes, unless this device is still busy", async () => {
  const open = await finishedRound(), closed: WorkspaceSnapshot = { ...open, room: { ...open.room, status: "ended" } };
  const photo = (persisted: boolean) => [{ id: "photo", captureId: CAPTURE_ID, shotIndex: 0, bytes: 10, persisted, downloaded: false }];
  assert.equal(button(open, /^Leave with a copy/), "on");
  assert.equal(button(closed, /^Leave with a copy/), "on");
  assert.equal(button({ ...closed, savedShots: 5 }, /^Leave with what we have/), "on");
  // Without a round there are no photos to take along, only an empty design.
  const before = { round: null, savedShots: 0 }; for (const room of [open, closed]) { assert.equal(button({ ...room, ...before, room: { ...room.room, capture: null } }, /^Leave with a copy/), "missing"); assert.equal(button({ ...room, ...before, earlierRound: CAPTURE_ID }, /^Leave with a copy/), "on"); }
  assert.equal(button({ ...open, ...before, earlierRound: CAPTURE_ID, busy: true }, /^Leave with a copy/), "off"); assert.match(page({ ...open, ...before, earlierRound: CAPTURE_ID }).text, /Your last round/); assert.doesNotMatch(page({ ...open, earlierRound: CAPTURE_ID }).text, /Your last round/);
  assert.equal(button({ ...closed, pendingLocalFrames: photo(true) }, /^Leave with a copy/), "on");
  assert.equal(button({ ...closed, pendingLocalFrames: photo(false) }, /^Leave with a copy/), "off");
  assert.equal(button({ ...closed, busy: true }, /^Leave with a copy/), "off");
  assert.equal(button({ ...open, capturing: true }, /^Leave with a copy/), "off");
  assert.equal(button({ ...open, pendingProposal: true }, /^Leave with a copy/), "off");
});

const everyone = (connected: boolean) => [{ id: MEMBER_B, connected }];
test("another round can only start while the camera is on and everyone is connected", async () => {
  const some: WorkspaceSnapshot = { ...await finishedRound(), savedShots: 5, peers: everyone(true) }, keep = /^Keep this round as it is/;
  assert.equal(button(some, keep, { camera: true }), "on"); assert.equal(button(some, keep), "off");
  assert.equal(button({ ...some, peers: everyone(false) }, keep, { camera: true }), "off");
  assert.equal(button({ ...some, peers: [] }, keep, { camera: true }), "off");
  assert.equal(button({ ...some, savedShots: 8 }, /^Take another round/, { camera: true }), "on");
});

test("a request to join is near the top of the page, and says why the host can't let someone in", async () => {
  const open = await finishedRound(), sam = { id: "77777777-7777-4777-8777-777777777777", role: null, status: "pending" as const, displayName: "Sam", connectionEpoch: EPOCH };
  const asked: WorkspaceSnapshot = { ...open, peers: everyone(true), room: { ...open.room, members: [...open.room.members, sam] } }, letIn = /^Let in$/;
  const { html, text } = page(asked);
  assert(html.indexOf("Asking to join") > 0 && html.indexOf("Asking to join") < html.indexOf("Your camera"));
  assert.equal(button(asked, letIn), "on"); assert.doesNotMatch(text, /Unlock the room to let|once the photos are done|room is full|already here/);
  const cases: [WorkspaceSnapshot, RegExp][] = [
    [{ ...asked, room: { ...asked.room, locked: true } }, /Unlock the room to let people in/],
    [{ ...asked, roundOn: true }, /let people in once the photos are done/],
    [{ ...asked, room: { ...asked.room, members: [...asked.room.members, ...(["C", "D"] as const).map((role, index) => ({ ...sam, id: `7777777${index}-7777-4777-8777-777777777777`, role, status: "admitted" as const, displayName: role }))] } }, /The room is full/],
  ];
  for (const [snapshot, reason] of cases) { assert.equal(button(snapshot, letIn), "off"); assert.match(page(snapshot).text, reason); assert.equal(button(snapshot, /^Decline$/), "on"); }
  const again = (connected: boolean) => page({ ...asked, peers: everyone(connected), room: { ...asked.room, members: asked.room.members.map(person => person.id === MEMBER_B ? { ...person, displayName: "sam" } : person) } }).text;
  assert.match(again(false), /sam is already here but isn't connected\. If it's the same person, remove the old one under Who's here first/); assert.doesNotMatch(again(true), /already here/);
  assert.doesNotMatch(page({ ...asked, room: { ...asked.room, selfId: MEMBER_B, selfRole: "B" } }).text, /Asking to join/);
});

test("a request to join is read out, stays in view at every size, and its buttons say who it's from", async () => {
  const open = await finishedRound(), ask = (displayName: string, last: number) => ({ id: `7777777${last}-7777-4777-8777-777777777777`, role: null, status: "pending" as const, displayName, connectionEpoch: EPOCH });
  const said = (...members: ReturnType<typeof ask>[]) => page({ ...open, peers: everyone(true), room: { ...open.room, members: [...open.room.members, ...members] } }).html, region = /<p role="status" class="sr-only">([^<]*)<\/p>/;
  assert.equal(said().match(region)?.[1], ""); assert.equal(said(ask("Sam", 1), ask("Kim", 2)).match(region)?.[1], "Asking to join: Sam, Kim.");
  const html = said(ask("Sam", 1)); assert.match(html, /aria-label="Let in Sam"/); assert.match(html, /aria-label="Decline Sam"/);
  assert.equal(html.split(">Asking to join<").length, 2); assert.doesNotMatch(html.match(/<div class="([^"]*)"><h3[^>]*>Asking to join</)![1], /hidden/);
});

test("the invite can't be copied while another press is still running", async () => {
  const open = await finishedRound(); assert.equal(button(open, /^Copy invite$/), "on"); assert.equal(button({ ...open, busy: true }, /^Copy invite$/), "off");
});

test("somebody who wasn't let in can ask again", async () => {
  const open = await finishedRound(), out: WorkspaceSnapshot = { ...open, recipe: null, draft: null, round: null, savedShots: 0, room: { ...open.room, selfId: MEMBER_B, selfRole: null, members: open.room.members.filter(member => member.id !== MEMBER_B), capture: null } };
  const { html, text } = page(out);
  assert.match(html, /<a[^>]*href="\/room\/ABC234\?v=2"[^>]*>Ask to join again/); assert.doesNotMatch(text, /no longer in this room|already saved/);
  const removed = page({ ...out, room: { ...out.room, selfRole: "B" } }); assert.match(removed.text, /You're no longer in this room/); assert.doesNotMatch(removed.text, /Ask to join again/);
  const ended = page({ ...out, room: { ...out.room, status: "ended" } }); assert.match(ended.text, /This room has closed/); assert.doesNotMatch(ended.text, /Ask to join again/);
});

test("the page says what to do about photos that haven't reached everyone", async () => {
  const some: WorkspaceSnapshot = { ...await finishedRound(), savedShots: 5, peers: everyone(true) };
  assert.match(page({ ...some, peers: everyone(false) }, { camera: true }).text, /Reconnect to keep sharing/); assert.match(page(some).text, /Turn on your camera to keep sharing/); assert.doesNotMatch(page(some).text, /Reconnect to keep sharing/);
  const over = page({ ...some, room: { ...some.room, status: "ended" } }).text; assert.match(over, /Missing photos will be left blank/); assert.doesNotMatch(over, /keep sharing/);
  assert.match(page({ ...some, photosWaiting: 2 }).text, /2 of your photos haven't reached everyone yet\. Turn your camera back on to send them/);
  assert.match(page({ ...some, photosWaiting: 1 }).text, /1 of your photos hasn't reached everyone yet/);
  assert.doesNotMatch(page({ ...some, photosWaiting: 2 }, { camera: true }).text, /Turn your camera back on/);
});

test("an error only offers to save the design again when there's a design to save", async () => {
  const failed: WorkspaceSnapshot = { ...await finishedRound(), error: "Someone isn't connected." }, again = /^Try saving the design again$/;
  assert.equal(button(failed, again), "missing"); assert.equal(button(failed, again, { designWaiting: true }), "on");
});

test("a photo that can't reach the room any more isn't offered to it again", async () => {
  const open = await finishedRound(), photo = (persisted: boolean) => [{ id: "photo", captureId: CAPTURE_ID, shotIndex: 0, bytes: 10, persisted, downloaded: false }], again = /^Try again$/;
  const sending: WorkspaceSnapshot = { ...open, pendingLocalFrames: photo(true) }, over: WorkspaceSnapshot = { ...sending, room: { ...open.room, status: "ended" } };
  assert.equal(button(sending, again), "on"); assert.match(page(sending).text, /Try again to send it to the room/);
  assert.equal(button(over, again), "missing"); assert.match(page(over).text, /It's still saved on this device/); assert.equal(button(over, /^Download photo 1$/), "on");
  // One that never reached this device's storage can still be saved.
  assert.match(page({ ...over, pendingLocalFrames: photo(false) }).text, /Keep this tab open/); assert.equal(button({ ...over, pendingLocalFrames: photo(false) }, again), "on");
});

test("the page doesn't say people are connecting, or getting ready, when they aren't", async () => {
  const open = await finishedRound(), apart: WorkspaceSnapshot = { ...open, peers: everyone(false) }, during: WorkspaceSnapshot = { ...open, peers: everyone(true), capturing: true };
  assert.match(page(apart, { camera: true }).text, /Connecting/); assert.match(page(apart).text, /Not connected/); assert.doesNotMatch(page(apart).text, /Connecting/);
  assert.doesNotMatch(page({ ...apart, room: { ...open.room, status: "ended" } }, { camera: true }).text, /Connecting/);
  assert.equal(button({ ...during, canCancel: true, room: { ...open.room, capture: { ...open.room.capture!, state: "prepared" } } }, /^Getting everyone ready/, { camera: true }), "off");
  assert.equal(button(during, /^Taking photos/, { camera: true }), "off");
  // The last round stays on the page until the next one has started.
  assert.equal(button({ ...during, starting: true }, /^Getting everyone ready/, { camera: true }), "off");
});

test("the page doesn't say somebody left when nobody did", async () => {
  const open = await finishedRound(), { recipe } = open.recipe!, wide: WorkspaceSnapshot = { ...open, recipe: { ...open.recipe!, recipe: { ...recipe, editor: { ...recipe.editor, layoutId: "quad" } } } };
  assert.match(page(wide).text, /Spots without a person stay empty/); assert.doesNotMatch(page(wide).text, /people who left/); assert.doesNotMatch(page(open).text, /Spots without a person/);
});

test("nobody is told to reconnect in the middle of a round that's going well", async () => {
  const some: WorkspaceSnapshot = { ...await finishedRound(), savedShots: 5, peers: everyone(true) };
  assert.doesNotMatch(page({ ...some, capturing: true }, { camera: true }).text, /Reconnect to keep sharing|will be left blank/);
  assert.doesNotMatch(page(some, { camera: true }).text, /will be left blank/);
  assert.match(page({ ...some, peers: everyone(false) }, { camera: true }).text, /Missing photos will be left blank\. Reconnect to keep sharing\./);
  assert.match(page(some).text, /Missing photos will be left blank\. Turn on your camera to keep sharing\./);
});

test("somebody who isn't in the room yet doesn't see an empty one", async () => {
  const open = await finishedRound(), self = { ...open.room.members[1], role: null, status: "pending" as const };
  const waiting: WorkspaceSnapshot = { ...open, recipe: null, draft: null, round: null, savedShots: 0, room: { ...open.room, selfId: MEMBER_B, selfRole: null, members: [self], capture: null } }, turnedAway: WorkspaceSnapshot = { ...waiting, room: { ...waiting.room, members: [] } };
  assert.match(page(open).text, /2\/4 people/);
  for (const snapshot of [waiting, turnedAway]) { const { text } = page(snapshot); assert.doesNotMatch(text, /\/4 people/); assert.match(text, /You'll see who's here once the host lets you in/); }
  assert.doesNotMatch(page({ ...turnedAway, room: { ...turnedAway.room, status: "ended" } }).text, /Who's here|who's here/);
});

test("the design only counts as up to date while this device is connected to the people who share it", async () => {
  const open = await finishedRound(), guest: WorkspaceSnapshot = { ...open, room: { ...open.room, selfId: MEMBER_B, selfRole: "B" } }, host = (connected: boolean) => [{ id: MEMBER_A, connected }];
  assert.match(page({ ...open, peers: everyone(true) }, { camera: true }).text, /Up to date/); assert.match(page({ ...guest, peers: host(true) }, { camera: true }).text, /Up to date/);
  for (const text of [page({ ...open, peers: everyone(false) }, { camera: true }).text, page(open).text]) { assert.doesNotMatch(text, /Up to date/); assert.match(text, /Shared once everyone's connected/); }
  for (const text of [page({ ...guest, peers: host(false) }, { camera: true }).text, page(guest).text]) { assert.doesNotMatch(text, /Up to date/); assert.match(text, /Updates once you're connected/); }
});

test("before a round, the page says who picks the frame", async () => {
  const open: WorkspaceSnapshot = { ...await finishedRound(), round: null, savedShots: 0 }, guest = (snapshot: WorkspaceSnapshot): WorkspaceSnapshot => ({ ...snapshot, room: { ...snapshot.room, selfId: MEMBER_B, selfRole: "B" } }), later = { ...open, earlierRound: CAPTURE_ID };
  assert.match(page(open).text, /Pick a frame before the first round/); assert.match(page(later).text, /Pick a frame for the next round/); assert.match(page(guest(open)).text, /The host picks the frame before the first round/); assert.match(page(guest(later)).text, /The host picks the frame for the next round/);
  assert.doesNotMatch(page({ ...open, room: { ...open.room, status: "ended" } }).text, /Pick a frame|Your strip/);
});

test("the caption box starts with the caption that's on the strip", async () => {
  const open = await finishedRound(), recipe = open.recipe!, captioned: WorkspaceSnapshot = { ...open, recipe: { ...recipe, recipe: { ...recipe.recipe, editor: { ...recipe.recipe.editor, caption: "Our day" } } } };
  const box = (snapshot: WorkspaceSnapshot) => page(snapshot).html.match(/<input[^>]*id="room-caption"[^>]*>/)![0]; assert.match(box(captioned), / value="Our day"/); assert.match(box(open), / value=""/);
  // As long as in the editor. More than that gets squeezed until nobody can read it.
  assert.match(box(open), / maxlength="30"/i);
});

test("a closed room doesn't promise photos or a round that can't come any more", async () => {
  const open: WorkspaceSnapshot = { ...await finishedRound(), savedShots: 5, captureRequest: "Sam" }, closed: WorkspaceSnapshot = { ...open, room: { ...open.room, status: "ended" } };
  assert.match(page(open).text, /Photos are still coming in/); assert.match(page(open).text, /Sam wants to take some photos/);
  assert.doesNotMatch(page({ ...open, capturing: true }).text, /wants to take some photos/);
  assert.match(page({ ...open, quiet: true }).text, /Some photos didn't arrive/); assert.doesNotMatch(page({ ...open, quiet: true }).text, /still coming in/);
  assert.match(page(closed).text, /Some photos didn't arrive/); assert.doesNotMatch(page(closed).text, /still coming in|wants to take some photos/); assert.match(page({ ...closed, savedShots: 8 }).text, /All the photos are in/);
});

test("a full strip says so instead of failing on one more sticker", async () => {
  const open = await finishedRound(), recipe = open.recipe!, sticker = { key: 0, emoji: "❤️", slug: "red_heart", x: .5, y: .5, scale: 1, rotation: 0 };
  const covered = (count: number): WorkspaceSnapshot => ({ ...open, recipe: { ...recipe, recipe: { ...recipe.recipe, editor: { ...recipe.recipe.editor, stickers: Array.from({ length: count }, (_, key) => ({ ...sticker, key })) } } } });
  const add = (snapshot: WorkspaceSnapshot) => page(snapshot).html.match(/<button[^>]*aria-label="Add [^"]*"[^>]*>/g)!; assert(add(covered(31)).every(item => !item.includes("disabled"))); assert.doesNotMatch(page(covered(31)).text, /32-sticker limit/);
  assert(add(covered(32)).every(item => item.includes(' disabled=""'))); assert.match(page(covered(32)).text, /You've hit the 32-sticker limit. Remove one to add another/);
});

test("the advice to reconnect is only there when somebody isn't connected", async () => {
  const done = await finishedRound(), peers = (connected: boolean) => [{ id: MEMBER_B, connected }], some = { ...done, savedShots: 5, cameraConnected: true };
  assert.doesNotMatch(page({ ...some, peers: peers(true) }, { camera: true }).text, /Reconnect to keep sharing/); assert.match(page({ ...some, peers: peers(false) }, { camera: true }).text, /Reconnect to keep sharing/);
  assert.match(page({ ...some, peers: [] }).text, /Turn on your camera to keep sharing/);
});

test("a downloaded photo no longer keeps people on the page", async () => {
  const open = await finishedRound(), photo = (downloaded: boolean) => ({ ...open, savedShots: 7, pendingLocalFrames: [{ id: "photo", captureId: CAPTURE_ID, shotIndex: 0, bytes: 10, persisted: false, downloaded }] });
  assert.match(page(photo(false)).text, /Keep this tab open/); assert.equal(button(photo(false), /Leave with what we have/), "off");
  assert.match(page(photo(true)).text, /You've downloaded it/); assert.doesNotMatch(page(photo(true)).text, /Keep this tab open/); assert.equal(button(photo(true), /Leave with what we have/), "on");
});
