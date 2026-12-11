import { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  Link2,
  Loader2,
  Package,
  RefreshCw,
  Undo2,
  UploadCloud,
} from 'lucide-react';
import NoticeBanner from '../workspace/NoticeBanner.tsx';
import {
  describeIdentity,
  describeStack,
  panelState,
  projectErrorMessage,
} from '../../lib/projects.ts';
import type { Notice } from '../../types/workspace.ts';
import type { Project, ProjectContext, ProjectError } from '../../types/project.ts';

interface ProjectPanelProps {
  workspaceId: string | null;
  workspaceName?: string;
  context: ProjectContext | null;
  loading: boolean;
  action: string | null;
  error: ProjectError | null;
  notice: Notice | null;
  projects: Project[] | null;
  projectsLoading: boolean;
  onRefresh: () => void;
  onSelectFolder: (uri: string) => void;
  onRegister: () => void;
  onLink: (projectId: string) => void;
  onUnlink: () => void;
  onLoadProjects: () => void;
  onClearNotice: () => void;
}

/**
 * Shows the folder open in VS Code, what was detected about it, and whether
 * it is registered in the selected SADS workspace.
 */
export default function ProjectPanel(props: ProjectPanelProps) {
  const { workspaceId, workspaceName, context, loading, action, error, notice } = props;
  const state = panelState({ workspaceId, context, loading, error });
  const [expanded, setExpanded] = useState(true);
  const [linking, setLinking] = useState(false);
  const busy = action !== null;

  const detected = context?.detected ?? null;
  const project = context?.project ?? null;

  const title =
    state === 'registered' || state === 'unregistered'
      ? detected?.name ?? 'Project'
      : 'Local project';

  const statusPill =
    state === 'registered' ? (
      <span className="project-status project-status-connected">Connected</span>
    ) : state === 'unregistered' ? (
      <span className="project-status project-status-pending">Not registered</span>
    ) : null;

  const canExpand = state !== 'no-workspace';

  return (
    <section className="project-panel" aria-label="Local project">
      <div className="project-panel-bar">
        <button
          type="button"
          className="project-panel-toggle"
          onClick={() => canExpand && setExpanded((v) => !v)}
          aria-expanded={canExpand ? expanded : undefined}
          disabled={!canExpand}
          title={detected?.rootPath}
        >
          <Package size={14} className="project-icon" />
          <span className="project-title">{title}</span>
          {statusPill}
          {canExpand && (
            <ChevronDown size={13} className={`ws-chevron ${expanded ? 'rotated' : ''}`} />
          )}
        </button>
        {canExpand && (
          <button
            type="button"
            className="icon-button"
            onClick={props.onRefresh}
            disabled={loading || busy}
            title="Detect project again"
            aria-label="Detect project again"
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
        )}
      </div>

      {state === 'no-workspace' && (
        <p className="project-hint">Select a workspace to connect the open project.</p>
      )}

      {canExpand && expanded && (
        <div className="project-panel-body">
          <NoticeBanner notice={notice} onDismiss={props.onClearNotice} />

          {state === 'loading' && (
            <div className="project-hint" role="status">
              <Loader2 size={12} className="spin" /> Detecting project…
            </div>
          )}

          {state === 'error' && (
            <div className="project-error" role="alert">
              <AlertCircle size={13} />
              <span>{projectErrorMessage(error)}</span>
              <button type="button" className="secondary-btn compact-btn" onClick={props.onRefresh}>
                Retry
              </button>
            </div>
          )}

          {state === 'no-folder' && (
            <p className="project-hint">
              {context?.unsupportedFolders.length
                ? `The open folder (${context.unsupportedFolders.join(', ')}) is not on the local file system and cannot be inspected.`
                : 'Open a project folder in VS Code to connect it to SADS.'}
            </p>
          )}

          {context && context.folders.length > 1 && (
            <label className="project-folder-picker">
              <span className="meta-label">
                {state === 'choose-folder'
                  ? 'Several folders are open. Which one is the project?'
                  : 'Project folder'}
              </span>
              <select
                className="role-select"
                value={context.selectedFolder?.uri ?? ''}
                disabled={busy}
                onChange={(e) => e.target.value && props.onSelectFolder(e.target.value)}
              >
                {!context.selectedFolder && <option value="">Choose a folder…</option>}
                {context.folders.map((f) => (
                  <option key={f.uri} value={f.uri} title={f.fsPath}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {detected && (state === 'registered' || state === 'unregistered') && (
            <>
              <div className="metadata-grid project-details">
                <Detail label="Type" value={describeStack(detected)} />
                <Detail label="Folder" value={detected.rootPath} title={detected.rootPath} />
                <Detail label="Identity" value={describeIdentity(detected)} />
                {detected.manifestFiles.length > 0 && (
                  <Detail label="Manifests" value={detected.manifestFiles.join(', ')} />
                )}
                <Detail
                  label="Lockfiles"
                  value={detected.lockfiles.length ? detected.lockfiles.join(', ') : 'None found'}
                />
                {project && (
                  <>
                    <Detail label="Workspace" value={workspaceName ?? '—'} />
                    <Detail
                      label="Registered"
                      value={`${project.name}${project.createdBy ? ` · by ${project.createdBy.email}` : ''}`}
                    />
                  </>
                )}
              </div>

              {detected.warnings.map((w) => (
                <p key={w} className="project-warning">
                  <AlertCircle size={11} /> {w}
                </p>
              ))}

              {state === 'registered' && context?.connection === 'manual' && (
                <p className="project-hint">
                  Linked manually to a project with a different identity.
                </p>
              )}

              <div className="project-actions">
                {state === 'unregistered' && (
                  <button
                    type="button"
                    className="primary-action-btn"
                    onClick={props.onRegister}
                    disabled={busy}
                  >
                    {action === 'register' ? <Loader2 size={12} className="spin" /> : <UploadCloud size={12} />}
                    Register in {workspaceName ?? 'workspace'}
                  </button>
                )}
                {state === 'unregistered' && !linking && (
                  <button
                    type="button"
                    className="secondary-btn compact-btn"
                    disabled={busy}
                    onClick={() => {
                      setLinking(true);
                      props.onLoadProjects();
                    }}
                  >
                    <Link2 size={12} /> Link existing…
                  </button>
                )}
                {state === 'registered' && context?.connection === 'manual' && (
                  <button
                    type="button"
                    className="secondary-btn compact-btn"
                    disabled={busy}
                    onClick={props.onUnlink}
                    title="Forget this link and match the project automatically"
                  >
                    <Undo2 size={12} /> Use automatic match
                  </button>
                )}
              </div>

              {state === 'unregistered' && linking && (
                <LinkPicker
                  projects={props.projects}
                  loading={props.projectsLoading}
                  disabled={busy}
                  onLink={(id) => {
                    setLinking(false);
                    props.onLink(id);
                  }}
                  onCancel={() => setLinking(false)}
                />
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function Detail({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="meta-item">
      <span className="meta-label">{label}</span>
      <span className="meta-value" title={title ?? value}>
        {value}
      </span>
    </div>
  );
}

function LinkPicker({
  projects,
  loading,
  disabled,
  onLink,
  onCancel,
}: {
  projects: Project[] | null;
  loading: boolean;
  disabled: boolean;
  onLink: (projectId: string) => void;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState('');

  if (loading || projects === null) {
    return (
      <div className="project-hint" role="status">
        <Loader2 size={12} className="spin" /> Loading workspace projects…
      </div>
    );
  }

  return (
    <div className="project-link-picker">
      {projects.length === 0 ? (
        <span className="project-hint">No projects are registered in this workspace yet.</span>
      ) : (
        <select
          className="role-select"
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
          aria-label="Existing project"
        >
          <option value="">Choose a project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.repositoryUrl ? ` (${p.repositoryUrl.replace(/^https:\/\//, '')})` : ''}
            </option>
          ))}
        </select>
      )}
      <div className="project-actions">
        <button
          type="button"
          className="primary-action-btn"
          disabled={!selected || disabled}
          onClick={() => onLink(selected)}
        >
          Link
        </button>
        <button type="button" className="secondary-btn compact-btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
