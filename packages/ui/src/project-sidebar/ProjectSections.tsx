import { useContext, type ReactNode } from "react";
import { ProjectTaskListContext } from "@/project-sidebar/ProjectTaskListContext.js";
import { SortableProjects } from "@/project-sidebar/SortableProjects.js";
import type {
  ProjectSidebarProps,
  ProjectTree,
  RemoteProjectDirectory,
  VirtualProject,
} from "@/project-sidebar/contract.js";
import { isLocalTaskHost, selectProjectRows } from "@/project-sidebar/view.js";
import { ProjectTaskRows } from "@/project-sidebar/ProjectTaskRows.js";
import { PurposeSections } from "@/project-sidebar/PurposeSections.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
export function ProjectSections({
  tree,
  projects,
  directory,
  renderProject,
  onSelect,
  refresh,
  onCreate,
  onAddProject,
  hasExpandedProjects,
  canToggleProjects,
  onToggleProjects,
  onReorder,
  loading,
}: {
  tree: ProjectTree;
  projects: VirtualProject[];
  directory: RemoteProjectDirectory;
  renderProject(project: VirtualProject): ReactNode;
  onSelect: ProjectSidebarProps["onSelectTask"];
  refresh(): Promise<void>;
  onCreate(): void;
  onAddProject(): void;
  hasExpandedProjects: boolean;
  canToggleProjects: boolean;
  onToggleProjects(): void;
  onReorder(active: string, over: string): void;
  loading: boolean;
}) {
  const baseWorkspaceHostIds = useRemoteWorkspaceSessionStore(
    (state) => state.baseWorkspaceHostIds,
  );
  const foreignHosts = new Set(directory.hosts.map((host) => host.id));
  // 无项目任务区只放本机（字面 local 或 base host）的无项目任务，与未读可见性同一判据。
  const reveal = useContext(ProjectTaskListContext).revealTask;
  const revealSection =
    reveal && !reveal.pinned
      ? reveal.projectId
        ? projects.some(
            (project) =>
              project.id === reveal.projectId &&
              project.hostId === reveal.hostId &&
              !project.pinned,
          )
          ? "projects"
          : undefined
        : "conversations"
      : undefined;
  const localTasks = selectProjectRows(tree, { kind: "project", projectId: null }).filter(
    (task) => isLocalTaskHost(task.hostId, baseWorkspaceHostIds) && !foreignHosts.has(task.hostId),
  );
  return (
    <PurposeSections
      revealSection={revealSection}
      onAdd={onAddProject}
      hasExpandedProjects={hasExpandedProjects}
      canToggleProjects={canToggleProjects}
      onToggleProjects={onToggleProjects}
      onCreate={onCreate}
      projects={
        <SortableProjects
          projects={projects.filter((project) => !project.pinned)}
          renderProject={renderProject}
          onReorder={onReorder}
        />
      }
      tasks={
        // 原因：任务分区遗漏项目内列表的左侧留白，导致整行背景和文字贴左；统一内缩 8px。
        <div className="pl-2">
          <ProjectTaskRows
            tasks={localTasks}
            onSelect={onSelect}
            refresh={refresh}
            showEmptyState={!loading}
          />
        </div>
      }
    />
  );
}
