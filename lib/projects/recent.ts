import type { ProjectScope } from "./model";
import { isEmptyRound, openProjectRepository, type ProjectListItem, type ProjectRepository } from "./storage";
import { roomStillUses } from "../rtc/local-cleanup";

/** What to open when somebody continues with a project. A round that its room can still change opens as a copy, because the room can't use it any more once it's edited here. */
export async function projectToEdit(id: string, scope: ProjectScope, open: (scope: ProjectScope) => Promise<Pick<ProjectRepository, "duplicate" | "close">> = openProjectRepository, inRoom: (scope: ProjectScope, id: string) => Promise<boolean> = roomStillUses): Promise<string> {
  if (!await inRoom(scope, id).catch(() => false)) return id;
  const repository = await open(scope);
  try { return (await repository.duplicate(id, { name: "My room copy" })).id; } finally { repository.close(); }
}
export interface RecentProject extends ProjectListItem { scope: ProjectScope; key: string }
export async function loadRecentProjects(ownerId: string | null, assertActive: () => void, open: (scope: ProjectScope) => Promise<Pick<ProjectRepository, "list" | "close">> = openProjectRepository): Promise<RecentProject[]> {
  const scopes: ProjectScope[] = [{ kind: "device" }, ...(ownerId ? [{ kind: "account" as const, ownerId }] : [])];
  const recent: RecentProject[] = [];
  for (const scope of scopes) {
    assertActive();
    const repository = await open(scope);
    try {
      assertActive();
      const rows = await repository.list();
      assertActive();
      for (const row of rows) if (!isEmptyRound(row)) recent.push({ ...row, scope, key: `${scope.kind === "device" ? "device" : scope.ownerId}/${row.id}` });
    } finally { repository.close(); }
  }
  return recent.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.key.localeCompare(b.key)).slice(0, 3);
}
