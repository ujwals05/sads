import { authedHandler, parseOrThrow } from "../../utils/http.js";
import {
  listProjectsQuerySchema,
  projectParamsSchema,
  projectWorkspaceParamsSchema,
  registerProjectSchema,
} from "./project.validation.js";
import { projectService } from "./project.service.js";

export const projectController = {
  list: authedHandler(async (req, res, userId) => {
    const { workspaceId } = parseOrThrow(
      projectWorkspaceParamsSchema,
      req.params,
      "Invalid workspace ID.",
    );
    const query = parseOrThrow(listProjectsQuerySchema, req.query, "Invalid project filter.");
    const projects = await projectService.list(workspaceId, userId, query.identityKey);
    res.status(200).json({ data: projects });
  }),

  get: authedHandler(async (req, res, userId) => {
    const { workspaceId, projectId } = parseOrThrow(
      projectParamsSchema,
      req.params,
      "Invalid workspace or project ID.",
    );
    const project = await projectService.get(workspaceId, projectId, userId);
    res.status(200).json({ data: project });
  }),

  register: authedHandler(async (req, res, userId) => {
    const { workspaceId } = parseOrThrow(
      projectWorkspaceParamsSchema,
      req.params,
      "Invalid workspace ID.",
    );
    const body = parseOrThrow(registerProjectSchema, req.body, "Invalid project data.");
    const project = await projectService.register(workspaceId, userId, body);
    res.status(201).json({ data: project });
  }),
};
